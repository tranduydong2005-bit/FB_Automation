/**
 * Service xác thực & quản lý phiên (`src/modules/auth/service.mjs`)
 * - Băm token 32B ngẫu nhiên bằng SHA-256 (`sessions.token_hash`).
 * - Kiểm tra TTL tuyệt đối (`expires_at`) và Idle Timeout (`last_activity_at`), throttle cập nhật `last_activity_at` mỗi 60s.
 * - Dẫn xuất CSRF token qua HMAC-SHA256(CSRF_SERVER_SECRET, session_id).
 * - Chống brute-force bằng `auth_login_throttles` (`ip_email` max 5/15m, `ip` max 15/15m) + `users.locked_until` + `DUMMY_SCRYPT_HASH`.
 */

import { writeAuditLog, extractClientIp, extractSafeUserAgent } from '../../common/audit.mjs';
import { generateOpaqueToken, sha256Hex } from '../../common/crypto.mjs';
import { AppError } from '../../common/errors.mjs';
import { hashPasswordScrypt, verifyPasswordScrypt } from '../../common/password.mjs';
import { withTransaction } from '../../infra/db.mjs';
import { deriveCsrfToken } from '../../middleware/security.mjs';

const THROTTLE_WINDOW_MINUTES = 15;
const IP_EMAIL_MAX_ATTEMPTS = 5;
const IP_ONLY_MAX_ATTEMPTS = 15;
const LAST_ACTIVITY_THROTTLE_SEC = 60;

// Hash giả sinh 1 lần bằng cùng tham số SCRYPT_DEFAULTS để cân bằng thời gian khi email không tồn tại
let cachedDummyScryptHash = null;
export function getDummyScryptHash() {
  if (!cachedDummyScryptHash) {
    cachedDummyScryptHash = hashPasswordScrypt('dummy_timing_protection_password_v1');
  }
  return cachedDummyScryptHash;
}

export function buildThrottleBuckets(ip, emailNormalized) {
  const safeIp = String(ip || 'unknown').slice(0, 64);
  const emailHash = sha256Hex(emailNormalized);
  return {
    ipEmailBucket: `ip_email:${safeIp}:${emailHash}`,
    ipBucket: `ip:${safeIp}`,
    emailHash,
  };
}

export function serializeSessionCookie(res, config, rawToken) {
  res.cookie(config.SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(config.COOKIE_SECURE),
    path: '/',
    maxAge: config.SESSION_ABSOLUTE_TTL_SEC * 1000,
  });
}

export function clearSessionCookie(res, config) {
  res.clearCookie(config.SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(config.COOKIE_SECURE),
    path: '/',
  });
}

export async function createUserSession(
  queryable,
  { userId, config, ipAddress, userAgent }
) {
  const rawToken = generateOpaqueToken(32);
  const tokenHash = sha256Hex(rawToken);

  const insertRes = await queryable.query(
    `INSERT INTO sessions (user_id, token_hash, expires_at, ip, user_agent)
     VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 second'), $4, $5)
     RETURNING id, created_at, expires_at`,
    [
      userId,
      tokenHash,
      config.SESSION_ABSOLUTE_TTL_SEC,
      ipAddress ? String(ipAddress).slice(0, 64) : null,
      userAgent ? String(userAgent).slice(0, 512) : null,
    ]
  );

  const session = insertRes.rows[0];
  const csrfToken = deriveCsrfToken(config.CSRF_SERVER_SECRET, session.id);

  return {
    rawToken,
    csrfToken,
    session,
  };
}

/**
 * Tạo `sessionResolver` kết nối PostgreSQL thật dùng cho `createRequireAuth`.
 * Tự động kiểm tra `revoked_at IS NULL`, `expires_at > NOW()`, idle timeout `SESSION_IDLE_TTL_SEC`,
 * throttle cập nhật `last_activity_at` (60s), và nạp `pagePermissions` cho `sub_user`.
 */
export function createDbSessionResolver({ dbPool, config }) {
  if (!dbPool) {
    return null;
  }

  return async function resolveSessionFromDb({ tokenHash }) {
    const res = await dbPool.query(
      `SELECT
         s.id AS session_id,
         s.user_id,
         s.created_at AS session_created_at,
         s.last_activity_at,
         s.expires_at,
         u.id AS u_id,
         u.email,
         u.full_name,
         u.role,
         u.is_active
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1
         AND s.revoked_at IS NULL
         AND s.expires_at > NOW()
         AND s.last_activity_at > NOW() - ($2 * INTERVAL '1 second')
       LIMIT 1`,
      [tokenHash, config.SESSION_IDLE_TTL_SEC]
    );

    const row = res.rows[0];
    if (!row) {
      return null;
    }

    if (row.is_active) {
      // Throttle cập nhật last_activity_at mỗi 60 giây để tránh ghi DB quá dày
      await dbPool.query(
        `UPDATE sessions
         SET last_activity_at = NOW()
         WHERE id = $1
           AND revoked_at IS NULL
           AND last_activity_at <= NOW() - ($2 * INTERVAL '1 second')`,
        [row.session_id, LAST_ACTIVITY_THROTTLE_SEC]
      );
    }

    let pagePermissions = [];
    if (row.role === 'sub_user' && row.is_active) {
      const permRes = await dbPool.query(
        `SELECT page_id, can_create_post, can_schedule_post, can_publish_now, can_view_insights
         FROM user_page_permissions
         WHERE user_id = $1`,
        [row.u_id]
      );
      pagePermissions = permRes.rows;
    }

    return {
      session: {
        id: row.session_id,
        created_at: row.session_created_at,
        expires_at: row.expires_at,
        last_activity_at: row.last_activity_at,
      },
      user: {
        id: row.u_id,
        email: row.email,
        full_name: row.full_name,
        role: row.role,
        is_active: row.is_active,
        pagePermissions,
      },
    };
  };
}

async function upsertLoginThrottleFailure(dbPool, bucketKey, maxAttempts) {
  const res = await dbPool.query(
    `INSERT INTO auth_login_throttles (
       bucket_key, attempt_count, window_started_at, window_expires_at, blocked_until
     )
     VALUES (
       $1,
       1,
       NOW(),
       NOW() + ($2 * INTERVAL '1 minute'),
       CASE WHEN 1 >= $3 THEN NOW() + ($2 * INTERVAL '1 minute') ELSE NULL END
     )
     ON CONFLICT (bucket_key) DO UPDATE SET
       attempt_count = CASE
         WHEN auth_login_throttles.window_expires_at <= NOW()
              AND (auth_login_throttles.blocked_until IS NULL OR auth_login_throttles.blocked_until <= NOW())
           THEN 1
         ELSE auth_login_throttles.attempt_count + 1
       END,
       window_started_at = CASE
         WHEN auth_login_throttles.window_expires_at <= NOW()
              AND (auth_login_throttles.blocked_until IS NULL OR auth_login_throttles.blocked_until <= NOW())
           THEN NOW()
         ELSE auth_login_throttles.window_started_at
       END,
       window_expires_at = CASE
         WHEN auth_login_throttles.window_expires_at <= NOW()
              AND (auth_login_throttles.blocked_until IS NULL OR auth_login_throttles.blocked_until <= NOW())
           THEN NOW() + ($2 * INTERVAL '1 minute')
         ELSE auth_login_throttles.window_expires_at
       END,
       blocked_until = CASE
         WHEN (
           CASE
             WHEN auth_login_throttles.window_expires_at <= NOW()
                  AND (auth_login_throttles.blocked_until IS NULL OR auth_login_throttles.blocked_until <= NOW())
               THEN 1
             ELSE auth_login_throttles.attempt_count + 1
           END
         ) >= $3
           THEN NOW() + ($2 * INTERVAL '1 minute')
         ELSE NULL
       END
     RETURNING attempt_count, blocked_until`,
    [bucketKey, THROTTLE_WINDOW_MINUTES, maxAttempts]
  );
  return res.rows[0];
}

function throwTemporarilyLockedError(res, blockedUntilDate, message) {
  const remainingMs = Math.max(1000, new Date(blockedUntilDate).getTime() - Date.now());
  const retryAfterSec = Math.max(1, Math.ceil(remainingMs / 1000));
  res.setHeader('Retry-After', String(retryAfterSec));
  throw new AppError(429, 'ACCOUNT_TEMPORARILY_LOCKED', message, {
    retry_after_seconds: retryAfterSec,
    locked_until: new Date(blockedUntilDate).toISOString(),
  });
}

export async function loginWithPassword({
  dbPool,
  config,
  req,
  res,
  email,
  password,
  requestOrigin,
}) {
  const emailNormalized = email.trim().toLowerCase();
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);
  const { ipEmailBucket, ipBucket, emailHash } = buildThrottleBuckets(ip, emailNormalized);

  // 1. Kiểm tra bộ đếm throttle (IP + email) và (IP)
  const throttleRes = await dbPool.query(
    `SELECT bucket_key, attempt_count, blocked_until
     FROM auth_login_throttles
     WHERE bucket_key = ANY($1::text[])
       AND blocked_until IS NOT NULL
       AND blocked_until > NOW()`,
    [[ipEmailBucket, ipBucket]]
  );

  if (throttleRes.rows.length > 0) {
    const maxBlockedUntil = throttleRes.rows.reduce((latest, row) => {
      const ts = new Date(row.blocked_until).getTime();
      return ts > latest ? ts : latest;
    }, 0);

    await writeAuditLog(dbPool, {
      action: 'LOGIN_THROTTLED',
      entityType: 'auth_throttle',
      entityId: ipEmailBucket,
      ipAddress: ip,
      userAgent,
      metadata: { email_hash: emailHash },
    });

    throwTemporarilyLockedError(
      res,
      maxBlockedUntil,
      'Quá nhiều lần đăng nhập sai, vui lòng thử lại sau 15 phút'
    );
  }

  // 2. Truy vấn user (kể cả khi user không tồn tại vẫn chạy verifyPasswordScrypt với DUMMY_SCRYPT_HASH)
  const userRes = await dbPool.query(
    `SELECT id, email, password_hash, full_name, role, is_active, failed_login_attempts, locked_until
     FROM users
     WHERE email = $1
     LIMIT 1`,
    [emailNormalized]
  );
  const user = userRes.rows[0] || null;

  if (user?.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    await writeAuditLog(dbPool, {
      userId: user.id,
      action: 'LOGIN_LOCKED_OUT',
      entityType: 'user',
      entityId: user.id,
      ipAddress: ip,
      userAgent,
      metadata: { locked_until: user.locked_until },
    });

    throwTemporarilyLockedError(
      res,
      user.locked_until,
      'Tài khoản đang bị tạm khóa do đăng nhập sai nhiều lần'
    );
  }

  const hashToCompare = user ? user.password_hash : getDummyScryptHash();
  const passwordValid = verifyPasswordScrypt(password, hashToCompare);

  if (!user || !passwordValid) {
    const [ipEmailState, ipState] = await Promise.all([
      upsertLoginThrottleFailure(dbPool, ipEmailBucket, IP_EMAIL_MAX_ATTEMPTS),
      upsertLoginThrottleFailure(dbPool, ipBucket, IP_ONLY_MAX_ATTEMPTS),
    ]);

    let updatedUserLock = null;
    if (user) {
      const userFailRes = await dbPool.query(
        `UPDATE users
         SET
           failed_login_attempts = CASE
             WHEN (locked_until IS NOT NULL AND locked_until <= NOW())
               OR last_failed_login_at IS NULL
               OR last_failed_login_at <= NOW() - ($2 * INTERVAL '1 minute')
               THEN 1
             ELSE failed_login_attempts + 1
           END,
           last_failed_login_at = NOW(),
           locked_until = CASE
             WHEN (
               CASE
                 WHEN (locked_until IS NOT NULL AND locked_until <= NOW())
                   OR last_failed_login_at IS NULL
                   OR last_failed_login_at <= NOW() - ($2 * INTERVAL '1 minute')
                   THEN 1
                 ELSE failed_login_attempts + 1
               END
             ) >= $3
               THEN NOW() + ($2 * INTERVAL '1 minute')
             ELSE NULL
           END,
           updated_at = NOW()
         WHERE id = $1
         RETURNING failed_login_attempts, locked_until`,
        [user.id, THROTTLE_WINDOW_MINUTES, IP_EMAIL_MAX_ATTEMPTS]
      );
      updatedUserLock = userFailRes.rows[0] || null;
    }

    await writeAuditLog(dbPool, {
      userId: user?.id ?? null,
      action: 'LOGIN_FAILED',
      entityType: 'user',
      entityId: user?.id ?? null,
      ipAddress: ip,
      userAgent,
      metadata: {
        email_hash: emailHash,
        user_found: Boolean(user),
        ip_email_attempts: ipEmailState?.attempt_count ?? 1,
        ip_attempts: ipState?.attempt_count ?? 1,
        locked_until: updatedUserLock?.locked_until || ipEmailState?.blocked_until || null,
      },
    });

    throw new AppError(401, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không chính xác');
  }

  if (!user.is_active) {
    await writeAuditLog(dbPool, {
      userId: user.id,
      action: 'LOGIN_DENIED_INACTIVE',
      entityType: 'user',
      entityId: user.id,
      ipAddress: ip,
      userAgent,
      metadata: {},
    });
    throw new AppError(403, 'USER_DEACTIVATED', 'Tài khoản đã bị vô hiệu hóa');
  }

  // 3. Thành công -> reset lockout, tạo phiên 32B & ghi audit trong 1 transaction
  const created = await withTransaction(dbPool, async (client) => {
    await client.query(
      `UPDATE users
       SET failed_login_attempts = 0,
           last_failed_login_at = NULL,
           locked_until = NULL,
           last_login_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [user.id]
    );

    await client.query(
      `DELETE FROM auth_login_throttles WHERE bucket_key = $1`,
      [ipEmailBucket]
    );

    const sessionBundle = await createUserSession(client, {
      userId: user.id,
      config,
      ipAddress: ip,
      userAgent,
    });

    await writeAuditLog(client, {
      userId: user.id,
      action: 'LOGIN_SUCCESS',
      entityType: 'session',
      entityId: sessionBundle.session.id,
      ipAddress: ip,
      userAgent,
      metadata: {
        via_origin: Boolean(requestOrigin),
      },
    });

    return sessionBundle;
  });

  if (requestOrigin) {
    serializeSessionCookie(res, config, created.rawToken);
  }

  return {
    user: {
      id: user.id,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
    },
    token: created.rawToken,
    csrf_token: created.csrfToken,
    expires_at: created.session.expires_at,
  };
}

export async function logoutCurrentSession({ dbPool, config, req, res }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  await withTransaction(dbPool, async (client) => {
    await client.query(
      `UPDATE sessions
       SET revoked_at = NOW()
       WHERE id = $1 AND revoked_at IS NULL`,
      [req.session.id]
    );

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'LOGOUT',
      entityType: 'session',
      entityId: req.session.id,
      ipAddress: ip,
      userAgent,
      metadata: {},
    });
  });

  clearSessionCookie(res, config);
  return { logged_out: true };
}

export async function getCurrentAuthProfile({ dbPool, config, req }) {
  const userRes = await dbPool.query(
    `SELECT id, email, full_name, role, is_active, last_login_at, created_at
     FROM users
     WHERE id = $1
     LIMIT 1`,
    [req.user.id]
  );
  const userRow = userRes.rows[0];
  if (!userRow) {
    throw new AppError(401, 'UNAUTHORIZED', 'Không tìm thấy tài khoản phiên đăng nhập');
  }

  let pagePermissions = [];
  if (userRow.role === 'sub_user') {
    const permRes = await dbPool.query(
      `SELECT page_id, can_create_post, can_schedule_post, can_publish_now, can_view_insights
       FROM user_page_permissions
       WHERE user_id = $1
       ORDER BY created_at ASC`,
      [userRow.id]
    );
    pagePermissions = permRes.rows;
  }

  const csrfToken = deriveCsrfToken(config.CSRF_SERVER_SECRET, req.session.id);

  return {
    user: {
      id: userRow.id,
      email: userRow.email,
      full_name: userRow.full_name,
      role: userRow.role,
      is_active: userRow.is_active,
      last_login_at: userRow.last_login_at,
      created_at: userRow.created_at,
      page_permissions: pagePermissions,
    },
    csrf_token: csrfToken,
    session: {
      id: req.session.id,
      expires_at: req.session.expires_at,
      last_activity_at: req.session.last_activity_at,
    },
  };
}

export async function changeOwnPassword({
  dbPool,
  config,
  req,
  res,
  currentPassword,
  newPassword,
}) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const userRes = await dbPool.query(
    `SELECT id, password_hash, is_active
     FROM users
     WHERE id = $1
     LIMIT 1`,
    [req.user.id]
  );
  const userRow = userRes.rows[0];
  if (!userRow) {
    throw new AppError(401, 'UNAUTHORIZED', 'Không tìm thấy người dùng');
  }
  if (!userRow.is_active) {
    throw new AppError(403, 'USER_DEACTIVATED', 'Tài khoản đã bị vô hiệu hóa');
  }

  const currentValid = verifyPasswordScrypt(currentPassword, userRow.password_hash);
  if (!currentValid) {
    await writeAuditLog(dbPool, {
      userId: req.user.id,
      action: 'PASSWORD_CHANGE_FAILED',
      entityType: 'user',
      entityId: req.user.id,
      ipAddress: ip,
      userAgent,
      metadata: { reason: 'invalid_current_password' },
    });
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Mật khẩu hiện tại không chính xác');
  }

  const newPasswordHash = hashPasswordScrypt(newPassword);

  const issued = await withTransaction(dbPool, async (client) => {
    await client.query(
      `UPDATE users
       SET password_hash = $1,
           updated_at = NOW()
       WHERE id = $2`,
      [newPasswordHash, req.user.id]
    );

    const revokedRes = await client.query(
      `UPDATE sessions
       SET revoked_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [req.user.id]
    );

    const newSessionBundle = await createUserSession(client, {
      userId: req.user.id,
      config,
      ipAddress: ip,
      userAgent,
    });

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'PASSWORD_CHANGED',
      entityType: 'user',
      entityId: req.user.id,
      ipAddress: ip,
      userAgent,
      metadata: {
        revoked_session_count: revokedRes.rowCount ?? 0,
        new_session_id: newSessionBundle.session.id,
      },
    });

    return {
      revokedCount: revokedRes.rowCount ?? 0,
      newSessionBundle,
    };
  });

  if (req.authTransport === 'cookie') {
    serializeSessionCookie(res, config, issued.newSessionBundle.rawToken);
  }

  const responseData = {
    password_changed: true,
    revoked_sessions_count: issued.revokedCount,
    csrf_token: issued.newSessionBundle.csrfToken,
    expires_at: issued.newSessionBundle.session.expires_at,
  };

  if (req.authTransport === 'bearer') {
    responseData.token = issued.newSessionBundle.rawToken;
  }

  return responseData;
}

/**
 * M8.9: GET /api/v1/auth/sessions (DTO whitelist, tuyệt đối không trả `token_hash`)
 */
export async function listOwnActiveSessions({ dbPool, config, req }) {
  const res = await dbPool.query(
    `SELECT id, created_at, last_activity_at, expires_at, ip, user_agent
     FROM sessions
     WHERE user_id = $1
       AND revoked_at IS NULL
       AND expires_at > NOW()
       AND last_activity_at > NOW() - ($2 * INTERVAL '1 second')
     ORDER BY last_activity_at DESC, created_at DESC`,
    [req.user.id, config.SESSION_IDLE_TTL_SEC]
  );

  return {
    items: res.rows.map((row) => ({
      id: row.id,
      created_at: row.created_at,
      last_activity_at: row.last_activity_at,
      expires_at: row.expires_at,
      ip: row.ip ?? null,
      user_agent: row.user_agent ?? null,
      is_current: row.id === req.session.id,
    })),
  };
}

/**
 * M8.8: POST /api/v1/auth/sessions/revoke-all
 */
export async function revokeAllOwnSessions({ dbPool, config, req, res }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const revokedCount = await withTransaction(dbPool, async (client) => {
    const revokeRes = await client.query(
      `UPDATE sessions
       SET revoked_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [req.user.id]
    );
    const count = revokeRes.rowCount ?? 0;

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'OWN_SESSIONS_REVOKED_ALL',
      entityType: 'user',
      entityId: req.user.id,
      ipAddress: ip,
      userAgent,
      metadata: {
        revoked_count: count,
      },
    });

    return count;
  });

  if (req.authTransport === 'cookie') {
    clearSessionCookie(res, config);
  }

  return {
    revoked_all: true,
    revoked_count: revokedCount,
  };
}

/**
 * M8.10: DELETE /api/v1/auth/sessions/:sessionId
 */
export async function revokeSingleOwnSession({ dbPool, config, req, res, sessionId }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  await withTransaction(dbPool, async (client) => {
    const updateRes = await client.query(
      `UPDATE sessions
       SET revoked_at = NOW()
       WHERE id = $1
         AND user_id = $2
         AND revoked_at IS NULL
       RETURNING id`,
      [sessionId, req.user.id]
    );

    if (updateRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy phiên đăng nhập đang hoạt động của bạn');
    }

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'OWN_SESSION_REVOKED',
      entityType: 'session',
      entityId: sessionId,
      ipAddress: ip,
      userAgent,
      metadata: {
        is_current_session: sessionId === req.session.id,
      },
    });
  });

  if (sessionId === req.session.id && req.authTransport === 'cookie') {
    clearSessionCookie(res, config);
  }

  return {
    revoked: true,
    session_id: sessionId,
  };
}
