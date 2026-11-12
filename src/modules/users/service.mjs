/**
 * Service Quản lý Người dùng & Phân quyền RBAC (`src/modules/users/service.mjs` — Bước g.6)
 * - Chỉ `admin` được phép truy cập.
 * - `is_active = false` hoặc đổi mật khẩu/role tự động thu hồi mọi phiên đăng nhập (`sessions.revoked_at = NOW()`).
 * - Chặn admin tự khóa/tự hạ quyền chính mình và bảo vệ admin hoạt động cuối cùng.
 * - Quyền theo Page mặc định `false`, bỏ giới hạn 50, cấm trùng `page_id`, user đích bắt buộc `role = 'sub_user'`.
 */

import { extractClientIp, extractSafeUserAgent, writeAuditLog } from '../../common/audit.mjs';
import { AppError } from '../../common/errors.mjs';
import { hashPasswordScrypt } from '../../common/password.mjs';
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

export function serializeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    full_name: row.full_name,
    role: row.role,
    is_active: Boolean(row.is_active),
    failed_login_attempts: Number(row.failed_login_attempts ?? 0),
    last_failed_login_at: row.last_failed_login_at ?? null,
    locked_until: row.locked_until ?? null,
    last_login_at: row.last_login_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * M8.1: GET /api/v1/users
 */
export async function listUsers({ dbPool, query }) {
  const conditions = [];
  const params = [];

  if (query.role) {
    params.push(query.role);
    conditions.push(`role = $${params.length}`);
  }
  if (query.is_active !== undefined) {
    params.push(Boolean(query.is_active));
    conditions.push(`is_active = $${params.length}`);
  }
  if (query.search) {
    params.push(`%${query.search}%`);
    conditions.push(`(email ILIKE $${params.length} OR full_name ILIKE $${params.length})`);
  }
  if (query.cursor) {
    const c = decodeCursor(query.cursor);
    params.push(c.createdAt, c.id);
    conditions.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }

  const limit = Number(query.limit || 20);
  params.push(limit + 1);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const res = await dbPool.query(
    `SELECT id, email, full_name, role, is_active, failed_login_attempts,
            last_failed_login_at, locked_until, last_login_at, created_at, updated_at
     FROM users
     ${whereClause}
     ORDER BY created_at DESC, id DESC
     LIMIT $${params.length}`,
    params
  );

  const hasMore = res.rows.length > limit;
  const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
  const lastRow = rows[rows.length - 1];

  return {
    items: rows.map(serializeUser),
    next_cursor: hasMore && lastRow ? encodeCursor(lastRow) : null,
    has_more: hasMore,
  };
}

/**
 * M8.2: POST /api/v1/users
 */
export async function createUserAccount({ dbPool, req, body }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);
  const passwordHash = hashPasswordScrypt(body.password);

  try {
    const created = await withTransaction(dbPool, async (client) => {
      const insertRes = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role)
         VALUES (lower($1), $2, $3, $4)
         RETURNING id, email, full_name, role, is_active, failed_login_attempts,
                   last_failed_login_at, locked_until, last_login_at, created_at, updated_at`,
        [body.email, passwordHash, body.full_name, body.role]
      );
      const user = insertRes.rows[0];

      await writeAuditLog(client, {
        userId: req.user.id,
        action: 'USER_CREATED',
        entityType: 'user',
        entityId: user.id,
        ipAddress: ip,
        userAgent,
        metadata: {
          target_email: user.email,
          target_role: user.role,
        },
      });

      return user;
    });

    return { user: serializeUser(created) };
  } catch (err) {
    if (err?.code === '23505') {
      throw new AppError(409, 'USER_EMAIL_EXISTS', 'Email người dùng đã tồn tại trong hệ thống');
    }
    throw err;
  }
}

/**
 * M8.3: PATCH /api/v1/users/:userId
 */
export async function updateUserAccount({ dbPool, req, userId, patch }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const result = await withTransaction(dbPool, async (client) => {
    const targetRes = await client.query(
      `SELECT id, email, full_name, role, is_active, failed_login_attempts,
              last_failed_login_at, locked_until, last_login_at, created_at, updated_at
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [userId]
    );
    if (targetRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy người dùng');
    }

    const target = targetRes.rows[0];
    if (target.id === req.user.id && patch.is_active === false) {
      throw new AppError(409, 'CANNOT_DEACTIVATE_SELF', 'Admin không thể tự khóa tài khoản của chính mình');
    }
    if (target.id === req.user.id && patch.role !== undefined && patch.role !== target.role) {
      throw new AppError(409, 'CANNOT_DEMOTE_SELF', 'Admin không thể tự hạ quyền của chính mình');
    }

    const deactivatingAdmin = target.role === 'admin' && target.is_active && patch.is_active === false;
    const demotingAdmin = target.role === 'admin' && target.is_active && patch.role === 'sub_user';
    if (deactivatingAdmin || demotingAdmin) {
      const adminsRes = await client.query(
        `SELECT id FROM users WHERE role = 'admin' AND is_active = TRUE FOR UPDATE`
      );
      const remainingAdmins = adminsRes.rows.filter((r) => r.id !== target.id).length;
      if (remainingAdmins < 1) {
        throw new AppError(
          409,
          'LAST_ADMIN_PROTECTED',
          'Không thể khóa hoặc hạ quyền quản trị viên (admin) hoạt động cuối cùng'
        );
      }
    }

    const sets = [];
    const values = [];
    if (patch.full_name !== undefined) {
      values.push(patch.full_name);
      sets.push(`full_name = $${values.length}`);
    }
    if (patch.password !== undefined) {
      values.push(hashPasswordScrypt(patch.password));
      sets.push(`password_hash = $${values.length}`);
    }
    if (patch.is_active !== undefined) {
      values.push(patch.is_active);
      sets.push(`is_active = $${values.length}`);
    }
    if (patch.role !== undefined) {
      values.push(patch.role);
      sets.push(`role = $${values.length}`);
    }
    sets.push('updated_at = NOW()');

    values.push(userId);
    const updateRes = await client.query(
      `UPDATE users
       SET ${sets.join(', ')}
       WHERE id = $${values.length}
       RETURNING id, email, full_name, role, is_active, failed_login_attempts,
                 last_failed_login_at, locked_until, last_login_at, created_at, updated_at`,
      values
    );

    let revokedSessionsCount = 0;
    const mustRevokeSessions =
      patch.is_active === false ||
      patch.password !== undefined ||
      (patch.role !== undefined && patch.role !== target.role);

    if (mustRevokeSessions) {
      const revokeRes = await client.query(
        `UPDATE sessions
         SET revoked_at = NOW()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId]
      );
      revokedSessionsCount = revokeRes.rowCount ?? 0;
    }

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'USER_UPDATED',
      entityType: 'user',
      entityId: userId,
      ipAddress: ip,
      userAgent,
      metadata: {
        updated_fields: Object.keys(patch).filter((k) => k !== 'password'),
        password_reset: patch.password !== undefined,
        revoked_sessions_count: revokedSessionsCount,
      },
    });

    return {
      user: serializeUser(updateRes.rows[0]),
      revoked_sessions_count: revokedSessionsCount,
    };
  });

  return result;
}

/**
 * M8.4: POST /api/v1/users/:userId/unlock
 */
export async function unlockUserAccount({ dbPool, req, userId }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const unlocked = await withTransaction(dbPool, async (client) => {
    const res = await client.query(
      `UPDATE users
       SET failed_login_attempts = 0,
           last_failed_login_at = NULL,
           locked_until = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, email, full_name, role, is_active, failed_login_attempts,
                 last_failed_login_at, locked_until, last_login_at, created_at, updated_at`,
      [userId]
    );
    if (res.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy người dùng để mở khóa');
    }

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'USER_UNLOCKED',
      entityType: 'user',
      entityId: userId,
      ipAddress: ip,
      userAgent,
      metadata: { target_email: res.rows[0].email },
    });

    return res.rows[0];
  });

  return { user: serializeUser(unlocked) };
}

/**
 * M8.5: GET /api/v1/users/:userId/page-permissions
 */
export async function getUserPagePermissions({ dbPool, userId }) {
  const userRes = await dbPool.query(
    `SELECT id, email, full_name, role, is_active FROM users WHERE id = $1 LIMIT 1`,
    [userId]
  );
  if (userRes.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy người dùng');
  }
  const targetUser = userRes.rows[0];
  if (targetUser.role !== 'sub_user') {
    throw new AppError(
      400,
      'TARGET_USER_NOT_SUB_USER',
      'Chỉ người dùng có vai trò sub_user mới dùng bảng phân quyền theo Page'
    );
  }

  const permsRes = await dbPool.query(
    `SELECT upp.id, upp.user_id, upp.page_id,
            upp.can_create_post, upp.can_schedule_post, upp.can_publish_now, upp.can_view_insights,
            upp.granted_by, upp.created_at, upp.updated_at,
            fp.fb_page_id, fp.page_name, fp.status AS page_status
     FROM user_page_permissions upp
     INNER JOIN fb_pages fp ON fp.id = upp.page_id
     WHERE upp.user_id = $1
     ORDER BY fp.page_name ASC, upp.page_id ASC`,
    [userId]
  );

  return {
    user: {
      id: targetUser.id,
      email: targetUser.email,
      full_name: targetUser.full_name,
      role: targetUser.role,
      is_active: Boolean(targetUser.is_active),
    },
    permissions: permsRes.rows.map((r) => ({
      page_id: r.page_id,
      fb_page_id: r.fb_page_id,
      page_name: r.page_name,
      page_status: r.page_status,
      can_create_post: Boolean(r.can_create_post),
      can_schedule_post: Boolean(r.can_schedule_post),
      can_publish_now: Boolean(r.can_publish_now),
      can_view_insights: Boolean(r.can_view_insights),
      granted_by: r.granted_by,
      updated_at: r.updated_at,
    })),
  };
}

/**
 * M8.6: PUT /api/v1/users/:userId/page-permissions
 */
export async function setUserPagePermissions({ dbPool, req, userId, permissions }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const result = await withTransaction(dbPool, async (client) => {
    const userRes = await client.query(
      `SELECT id, email, full_name, role, is_active FROM users WHERE id = $1 FOR UPDATE`,
      [userId]
    );
    if (userRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy người dùng');
    }
    const targetUser = userRes.rows[0];
    if (targetUser.role !== 'sub_user') {
      throw new AppError(
        400,
        'TARGET_USER_NOT_SUB_USER',
        'Chỉ được gán quyền theo Page cho người dùng có vai trò sub_user'
      );
    }

    const pageIds = permissions.map((p) => p.page_id);
    const pageMetaById = new Map();
    if (pageIds.length > 0) {
      const pagesRes = await client.query(
        `SELECT id, fb_page_id, page_name, status FROM fb_pages WHERE id = ANY($1::uuid[])`,
        [pageIds]
      );
      for (const row of pagesRes.rows) {
        pageMetaById.set(row.id, row);
      }
      const missingIds = pageIds.filter((pid) => !pageMetaById.has(pid));
      if (missingIds.length > 0) {
        throw new AppError(404, 'RESOURCE_NOT_FOUND', `Không tìm thấy Page: ${missingIds.join(', ')}`, {
          missing_page_ids: missingIds,
        });
      }
    }

    await client.query(`DELETE FROM user_page_permissions WHERE user_id = $1`, [userId]);

    const saved = [];
    for (const item of permissions) {
      const insertRes = await client.query(
        `INSERT INTO user_page_permissions (
           user_id, page_id, can_create_post, can_schedule_post, can_publish_now, can_view_insights, granted_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING page_id, can_create_post, can_schedule_post, can_publish_now, can_view_insights, granted_by, updated_at`,
        [
          userId,
          item.page_id,
          Boolean(item.can_create_post),
          Boolean(item.can_schedule_post),
          Boolean(item.can_publish_now),
          Boolean(item.can_view_insights),
          req.user.id,
        ]
      );
      const r = insertRes.rows[0];
      const meta = pageMetaById.get(r.page_id);
      saved.push({
        page_id: r.page_id,
        fb_page_id: meta.fb_page_id,
        page_name: meta.page_name,
        page_status: meta.status,
        can_create_post: Boolean(r.can_create_post),
        can_schedule_post: Boolean(r.can_schedule_post),
        can_publish_now: Boolean(r.can_publish_now),
        can_view_insights: Boolean(r.can_view_insights),
        granted_by: r.granted_by,
        updated_at: r.updated_at,
      });
    }

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'USER_PAGE_PERMISSIONS_UPDATED',
      entityType: 'user',
      entityId: userId,
      ipAddress: ip,
      userAgent,
      metadata: {
        target_email: targetUser.email,
        page_count: saved.length,
        page_ids: pageIds,
      },
    });

    return {
      user: {
        id: targetUser.id,
        email: targetUser.email,
        full_name: targetUser.full_name,
        role: targetUser.role,
        is_active: Boolean(targetUser.is_active),
      },
      permissions: saved,
    };
  });

  return result;
}

/**
 * M8.7: POST /api/v1/users/:userId/revoke-sessions
 */
export async function revokeUserSessionsByAdmin({ dbPool, req, userId }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  return withTransaction(dbPool, async (client) => {
    const userRes = await client.query(`SELECT id, email FROM users WHERE id = $1 LIMIT 1`, [userId]);
    if (userRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy người dùng');
    }

    const revokeRes = await client.query(
      `UPDATE sessions
       SET revoked_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId]
    );
    const revokedCount = revokeRes.rowCount ?? 0;

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'USER_SESSIONS_REVOKED_BY_ADMIN',
      entityType: 'user',
      entityId: userId,
      ipAddress: ip,
      userAgent,
      metadata: {
        target_email: userRes.rows[0].email,
        revoked_count: revokedCount,
      },
    });

    return {
      user_id: userId,
      revoked_count: revokedCount,
    };
  });
}
