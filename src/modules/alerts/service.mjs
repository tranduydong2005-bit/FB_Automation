/**
 * Service Cảnh báo Vận hành (`src/modules/alerts/service.mjs` — Bước g.6)
 * - M8.11: GET /api/v1/alerts (`admin` xem toàn bộ; `sub_user` chỉ xem cảnh báo gắn với Page được cấp quyền)
 * - M8.12: PATCH /api/v1/alerts/:alertId/resolve (chỉ `admin`)
 */

import { extractClientIp, extractSafeUserAgent, writeAuditLog } from '../../common/audit.mjs';
import { AppError } from '../../common/errors.mjs';
import { withTransaction } from '../../infra/db.mjs';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function encodeCursor({ created_at, id }) {
  const iso = created_at instanceof Date ? created_at.toISOString() : String(created_at);
  return Buffer.from(JSON.stringify({ created_at: iso, id }), 'utf8').toString('base64url');
}

function decodeCursor(token) {
  try {
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      typeof decoded.created_at !== 'string' ||
      Number.isNaN(Date.parse(decoded.created_at)) ||
      typeof decoded.id !== 'string' ||
      !UUID_RE.test(decoded.id)
    ) {
      throw new Error('invalid_cursor_shape');
    }
    return { createdAt: new Date(decoded.created_at).toISOString(), id: decoded.id };
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'Cursor phân trang không hợp lệ');
  }
}

export function serializeAlert(row) {
  if (!row) return null;
  return {
    id: row.id,
    alert_type: row.alert_type,
    severity: row.severity,
    connected_account_id: row.connected_account_id ?? null,
    page_id: row.page_id ?? null,
    page_name: row.page_name ?? null,
    post_target_id: row.post_target_id ?? null,
    title: row.title,
    message: row.message,
    action_instructions: row.action_instructions ?? null,
    is_resolved: Boolean(row.is_resolved),
    resolved_at: row.resolved_at ?? null,
    resolved_by: row.resolved_by ?? null,
    created_at: row.created_at,
  };
}

/**
 * M8.11: GET /api/v1/alerts
 */
export async function listAlerts({ dbPool, user, query }) {
  const conditions = [];
  const params = [];

  if (user.role !== 'admin') {
    if (query.page_id) {
      const permRes = await dbPool.query(
        `SELECT 1 FROM user_page_permissions WHERE user_id = $1 AND page_id = $2 LIMIT 1`,
        [user.id, query.page_id]
      );
      if (permRes.rowCount === 0) {
        throw new AppError(403, 'PAGE_ACCESS_DENIED', 'Bạn không có quyền xem cảnh báo của Page này');
      }
    }
    params.push(user.id);
    conditions.push(
      `sa.page_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM user_page_permissions upp
         WHERE upp.user_id = $${params.length} AND upp.page_id = sa.page_id
       )`
    );
  }

  if (query.resolved !== undefined) {
    params.push(Boolean(query.resolved));
    conditions.push(`sa.is_resolved = $${params.length}`);
  }
  if (query.severity) {
    params.push(query.severity);
    conditions.push(`sa.severity = $${params.length}`);
  }
  if (query.page_id) {
    params.push(query.page_id);
    conditions.push(`sa.page_id = $${params.length}`);
  }
  if (query.alert_type) {
    params.push(query.alert_type);
    conditions.push(`sa.alert_type = $${params.length}`);
  }
  if (query.cursor) {
    const c = decodeCursor(query.cursor);
    params.push(c.createdAt, c.id);
    conditions.push(`(sa.created_at, sa.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }

  const limit = Number(query.limit || 20);
  params.push(limit + 1);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const res = await dbPool.query(
    `SELECT sa.*, fp.page_name
     FROM system_alerts sa
     LEFT JOIN fb_pages fp ON fp.id = sa.page_id
     ${whereClause}
     ORDER BY sa.created_at DESC, sa.id DESC
     LIMIT $${params.length}`,
    params
  );

  const hasMore = res.rows.length > limit;
  const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
  const lastRow = rows[rows.length - 1];

  return {
    items: rows.map(serializeAlert),
    next_cursor: hasMore && lastRow ? encodeCursor(lastRow) : null,
    has_more: hasMore,
  };
}

/**
 * M8.12: PATCH /api/v1/alerts/:alertId/resolve (chỉ admin)
 */
export async function resolveAlert({ dbPool, req, alertId, resolutionNote = null }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  return withTransaction(dbPool, async (client) => {
    const existingRes = await client.query(
      `SELECT id, page_id, alert_type, is_resolved
       FROM system_alerts
       WHERE id = $1
       FOR UPDATE`,
      [alertId]
    );
    if (existingRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy cảnh báo');
    }

    const updateRes = await client.query(
      `UPDATE system_alerts
       SET is_resolved = TRUE,
           resolved_at = COALESCE(resolved_at, NOW()),
           resolved_by = COALESCE(resolved_by, $2)
       WHERE id = $1
       RETURNING *`,
      [alertId, req.user.id]
    );

    const resolvedRow = updateRes.rows[0];
    await writeAuditLog(client, {
      userId: req.user.id,
      pageId: resolvedRow.page_id,
      action: 'ALERT_RESOLVED',
      entityType: 'system_alert',
      entityId: alertId,
      ipAddress: ip,
      userAgent,
      metadata: {
        alert_type: resolvedRow.alert_type,
        already_resolved: Boolean(existingRes.rows[0].is_resolved),
        resolution_note: resolutionNote ?? null,
      },
    });

    return {
      alert: serializeAlert(resolvedRow),
      resolution_note: resolutionNote ?? null,
    };
  });
}
