/**
 * Service Tra cứu Audit Logs (`src/modules/audit/service.mjs` — Bước g.6)
 * - M8.13: GET /api/v1/audit-logs (chỉ `admin`, lọc `user_id`, `page_id`, `action`, `from..to`, phân trang cursor)
 */

import { AppError } from '../../common/errors.mjs';
import { redactSensitiveData } from '../../common/logger.mjs';

function encodeAuditCursor({ created_at, id }) {
  const iso = created_at instanceof Date ? created_at.toISOString() : String(created_at);
  return Buffer.from(JSON.stringify({ created_at: iso, id: String(id) }), 'utf8').toString('base64url');
}

function decodeAuditCursor(token) {
  try {
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      typeof decoded.created_at !== 'string' ||
      Number.isNaN(Date.parse(decoded.created_at)) ||
      typeof decoded.id !== 'string' ||
      !/^\d+$/.test(decoded.id)
    ) {
      throw new Error('invalid_cursor_shape');
    }
    return {
      createdAt: new Date(decoded.created_at).toISOString(),
      id: decoded.id,
    };
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'Cursor phân trang không hợp lệ');
  }
}

export function serializeAuditLog(row) {
  return {
    id: String(row.id),
    user_id: row.user_id ?? null,
    page_id: row.page_id ?? null,
    action: row.action,
    entity_type: row.entity_type,
    entity_id: row.entity_id ?? null,
    ip_address: row.ip_address ?? null,
    user_agent: row.user_agent ?? null,
    metadata: redactSensitiveData(row.metadata ?? {}),
    created_at: row.created_at,
  };
}

/**
 * M8.13: GET /api/v1/audit-logs
 */
export async function listAuditLogs({ dbPool, query }) {
  const conditions = [];
  const params = [];

  if (query.user_id) {
    params.push(query.user_id);
    conditions.push(`user_id = $${params.length}`);
  }
  if (query.page_id) {
    params.push(query.page_id);
    conditions.push(`page_id = $${params.length}`);
  }
  if (query.action) {
    params.push(query.action);
    conditions.push(`action = $${params.length}`);
  }
  if (query.from) {
    params.push(query.from);
    conditions.push(`created_at >= $${params.length}::timestamptz`);
  }
  if (query.to) {
    params.push(query.to);
    conditions.push(`created_at <= $${params.length}::timestamptz`);
  }
  if (query.cursor) {
    const c = decodeAuditCursor(query.cursor);
    params.push(c.createdAt, c.id);
    conditions.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`);
  }

  const limit = Number(query.limit || 20);
  params.push(limit + 1);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const res = await dbPool.query(
    `SELECT id, user_id, page_id, action, entity_type, entity_id,
            ip_address, user_agent, metadata, created_at
     FROM audit_logs
     ${whereClause}
     ORDER BY created_at DESC, id DESC
     LIMIT $${params.length}`,
    params
  );

  const hasMore = res.rows.length > limit;
  const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
  const lastRow = rows[rows.length - 1];

  return {
    items: rows.map(serializeAuditLog),
    next_cursor: hasMore && lastRow ? encodeAuditCursor(lastRow) : null,
    has_more: hasMore,
  };
}
