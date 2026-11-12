/**
 * Chuỗi Middleware bảo mật của Express theo đúng thứ tự kiến trúc:
 *   request_id → CORS allowlist → auth → CSRF/Origin → rate limit → quyền (RBAC/Page) → multer
 */

import crypto from 'node:crypto';
import multer from 'multer';
import { AppError, buildErrorBody, computeEffectiveDryRun } from '../common/errors.mjs';
import { logger } from '../common/logger.mjs';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * 1. Gán `req.requestId` (UUID v4) và `req.effectiveDryRun`, đính kèm header `X-Request-Id`.
 */
export function requestContextMiddleware(config) {
  return function onRequestContext(req, res, next) {
    const incomingId = req.headers['x-request-id'];
    const validIncoming =
      typeof incomingId === 'string' &&
      /^[A-Za-z0-9_.:-]{8,64}$/.test(incomingId.trim())
        ? incomingId.trim()
        : null;

    const requestId = validIncoming || crypto.randomUUID();
    req.requestId = requestId;
    req.serverDryRun = Boolean(config.DRY_RUN);
    req.effectiveDryRun = computeEffectiveDryRun(config.DRY_RUN, false);
    res.setHeader('X-Request-Id', requestId);
    next();
  };
}

/**
 * 2. CORS Allowlist chặt chẽ:
 * - Chỉ phản hồi `Access-Control-Allow-Origin` khi `Origin` nằm trong `config.CORS_ALLOWED_ORIGINS`.
 * - Nếu request gửi `Origin` không nằm trong allowlist tới API -> từ chối ngay với `403 ORIGIN_MISMATCH`
 *   (trừ các endpoint public của Meta Webhook không dùng CORS trình duyệt).
 */
export function corsAllowlistMiddleware(config) {
  const allowedSet = new Set(config.CORS_ALLOWED_ORIGINS);

  return function onCors(req, res, next) {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');

    if (!origin) {
      if (req.method === 'OPTIONS') {
        return res.status(204).end();
      }
      return next();
    }

    if (allowedSet.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, PATCH, DELETE, OPTIONS'
      );
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-CSRF-Token, Idempotency-Key, X-Request-Id'
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'X-Request-Id, Idempotent-Replayed, Retry-After'
      );
      if (req.method === 'OPTIONS') {
        return res.status(204).end();
      }
      return next();
    }

    return next(
      new AppError(
        403,
        'ORIGIN_MISMATCH',
        'Origin của request không nằm trong danh sách CORS_ALLOWED_ORIGINS'
      )
    );
  };
}

/**
 * Helper phân tích Cookie header.
 */
export function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) {
    return out;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

/**
 * Tính CSRF token dẫn xuất stateless bằng HMAC-SHA256(CSRF_SERVER_SECRET, session.id).
 */
export function deriveCsrfToken(csrfServerSecret, sessionId) {
  return crypto
    .createHmac('sha256', csrfServerSecret)
    .update(String(sessionId), 'utf8')
    .digest('base64url');
}

/**
 * 3. Middleware xác thực (`requireAuth`):
 * - Nếu có mặt `Authorization: Bearer <token>`, chỉ dùng Bearer (không fallback sang Cookie).
 * - Nếu không có `Authorization`, đọc Cookie (`__Host-fb_session` khi `COOKIE_SECURE=true`, `fb_session` khi `COOKIE_SECURE=false`).
 * - Hỗ trợ注入 `sessionResolver` để tra cứu DB ở Bước (e).
 */
export function createRequireAuth({ config, sessionResolver }) {
  return async function requireAuth(req, _res, next) {
    try {
      const authHeader = req.headers.authorization;
      let rawToken = null;
      let authTransport = null;

      if (typeof authHeader === 'string' && authHeader.trim() !== '') {
        if (!authHeader.startsWith('Bearer ')) {
          throw new AppError(401, 'UNAUTHORIZED', 'Header Authorization phải có định dạng Bearer <token>');
        }
        rawToken = authHeader.slice('Bearer '.length).trim();
        if (!rawToken) {
          throw new AppError(401, 'UNAUTHORIZED', 'Bearer token không được rỗng');
        }
        authTransport = 'bearer';
      } else {
        const cookies = parseCookies(req.headers.cookie);
        const cookieToken = cookies[config.SESSION_COOKIE_NAME];
        if (cookieToken) {
          rawToken = cookieToken;
          authTransport = 'cookie';
        }
      }

      if (!rawToken) {
        throw new AppError(401, 'UNAUTHORIZED', 'Yêu cầu đăng nhập để thực hiện thao tác này');
      }

      if (typeof sessionResolver !== 'function') {
        throw new AppError(401, 'UNAUTHORIZED', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn');
      }

      const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
      const authContext = await sessionResolver({ tokenHash, req, config });
      if (!authContext || !authContext.user || !authContext.session) {
        throw new AppError(401, 'UNAUTHORIZED', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn');
      }
      if (!authContext.user.is_active) {
        throw new AppError(403, 'USER_INACTIVE', 'Tài khoản đã bị vô hiệu hóa');
      }

      req.authTransport = authTransport;
      req.user = authContext.user;
      req.session = authContext.session;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Trích xuất origin từ header `Origin` hoặc `Referer`.
 */
export function extractRequestOrigin(req) {
  if (typeof req.headers.origin === 'string' && req.headers.origin.trim() !== '') {
    return req.headers.origin.trim();
  }
  if (typeof req.headers.referer === 'string' && req.headers.referer.trim() !== '') {
    try {
      return new URL(req.headers.referer.trim()).origin;
    } catch {
      return '__INVALID_REFERER__';
    }
  }
  return null;
}

/**
 * 4. Middleware kiểm tra CSRF & Origin (`requireCsrfAndOrigin`)
 * - Khi request xác thực qua `cookie` và phương thức thuộc nhóm thay đổi trạng thái (`POST`, `PUT`, `PATCH`, `DELETE`):
 *   1) Bắt buộc có `Origin` hoặc `Referer` khớp `CORS_ALLOWED_ORIGINS` (thiếu cả hai -> `403 ORIGIN_REQUIRED`).
 *   2) Bắt buộc có header `X-CSRF-Token` khớp `HMAC(CSRF_SERVER_SECRET, session.id)` qua `timingSafeEqual`.
 * - Khi request xác thực qua `bearer`: bỏ qua kiểm tra Cookie CSRF.
 */
export function createRequireCsrfAndOrigin(config) {
  const allowedOrigins = new Set(config.CORS_ALLOWED_ORIGINS);

  return function requireCsrfAndOrigin(req, _res, next) {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      return next();
    }

    if (req.authTransport !== 'cookie') {
      return next();
    }

    const requestOrigin = extractRequestOrigin(req);
    if (!requestOrigin) {
      return next(
        new AppError(
          403,
          'ORIGIN_REQUIRED',
          'Request sử dụng Cookie bắt buộc phải có header Origin hoặc Referer hợp lệ'
        )
      );
    }
    if (!allowedOrigins.has(requestOrigin)) {
      return next(
        new AppError(
          403,
          'ORIGIN_MISMATCH',
          'Origin hoặc Referer không khớp với CORS_ALLOWED_ORIGINS'
        )
      );
    }

    const csrfHeader = req.headers['x-csrf-token'];
    if (typeof csrfHeader !== 'string' || !csrfHeader.trim() || !req.session?.id) {
      return next(
        new AppError(403, 'CSRF_INVALID', 'Thiếu hoặc sai header X-CSRF-Token')
      );
    }

    const expectedToken = deriveCsrfToken(config.CSRF_SERVER_SECRET, req.session.id);
    const actualBuf = Buffer.from(csrfHeader.trim(), 'utf8');
    const expectedBuf = Buffer.from(expectedToken, 'utf8');

    if (
      actualBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(actualBuf, expectedBuf)
    ) {
      return next(
        new AppError(403, 'CSRF_INVALID', 'Token X-CSRF-Token không hợp lệ')
      );
    }

    return next();
  };
}

/**
 * 5. Middleware giới hạn tần suất (Rate Limiter theo bucket + key)
 */
export function createRateLimiter({ bucket, maxRequests = 60, windowMs = 60_000 }) {
  const counters = new Map();

  return function rateLimiterMiddleware(req, res, next) {
    const now = Date.now();
    const subject = req.user?.id || req.ip || 'anonymous';
    const key = `${bucket}:${subject}`;

    let entry = counters.get(key);
    if (!entry || entry.expiresAt <= now) {
      entry = { count: 0, expiresAt: now + windowMs };
      counters.set(key, entry);
    }

    entry.count += 1;
    if (entry.count > maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return next(
        new AppError(
          429,
          'RATE_LIMIT_EXCEEDED',
          `Vượt quá giới hạn tần suất cho phép (${maxRequests} requests / ${Math.round(windowMs / 1000)}s)`
        )
      );
    }

    return next();
  };
}

/**
 * 6. Middleware kiểm tra vai trò (`requireRole`) và quyền trên Page (`requirePermission`).
 */
export function requireRole(...allowedRoles) {
  const roleSet = new Set(allowedRoles);
  return function onRequireRole(req, _res, next) {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Chưa xác thực người dùng'));
    }
    if (!roleSet.has(req.user.role)) {
      return next(
        new AppError(403, 'FORBIDDEN', 'Bạn không có quyền truy cập chức năng này')
      );
    }
    return next();
  };
}

export function requireAnyPagePermission(flagName = 'can_create_post') {
  return function onRequireAnyPagePermission(req, _res, next) {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Chưa xác thực người dùng'));
    }
    if (req.user.role === 'admin') {
      return next();
    }
    const perms = Array.isArray(req.user.pagePermissions) ? req.user.pagePermissions : [];
    const hasPerm = perms.some((p) => Boolean(p?.[flagName]));
    if (!hasPerm) {
      return next(
        new AppError(
          403,
          'PAGE_PERMISSION_DENIED',
          `Tài khoản sub_user cần quyền ${flagName}=true trên ít nhất 1 Page`
        )
      );
    }
    return next();
  };
}

/**
 * 7. Middleware `multer` (chỉ chạy SAU Auth -> CSRF/Origin -> Rate Limit -> Quyền).
 */
export function createMediaUploadMulter(config) {
  const maxBytes = Math.max(config.MAX_IMAGE_SIZE_BYTES, config.MAX_VIDEO_SIZE_BYTES);
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxBytes,
      files: 1,
    },
  });
  return upload.single('file');
}

/**
 * Chuỗi middleware chuẩn cho endpoint upload media theo đúng thứ tự bắt buộc:
 *   auth → CSRF/Origin → rate limit → quyền → multer
 */
export function createProtectedMediaUploadChain({
  config,
  sessionResolver,
  rateLimitMax = 20,
}) {
  return [
    createRequireAuth({ config, sessionResolver }),
    createRequireCsrfAndOrigin(config),
    createRateLimiter({ bucket: 'media_upload', maxRequests: rateLimitMax, windowMs: 60_000 }),
    requireAnyPagePermission('can_create_post'),
    createMediaUploadMulter(config),
  ];
}

/**
 * Middleware xử lý lỗi 404 Not Found.
 */
export function notFoundHandler(req, _res, next) {
  next(
    new AppError(
      404,
      'NOT_FOUND',
      `Không tìm thấy endpoint: ${req.method} ${req.originalUrl}`
    )
  );
}

/**
 * Middleware xử lý lỗi tập trung — đảm bảo mọi lỗi đều trả về định dạng chuẩn:
 * `{ ok: false, dry_run, request_id, error: { code, message, details? } }`
 */
export function errorHandler(err, req, res, _next) {
  const dryRun =
    typeof req.effectiveDryRun === 'boolean'
      ? req.effectiveDryRun
      : Boolean(req.serverDryRun ?? true);
  const requestId = req.requestId || crypto.randomUUID();

  // Xử lý lỗi kích thước file từ multer
  if (err && err.name === 'MulterError') {
    const isSizeError = err.code === 'LIMIT_FILE_SIZE';
    const statusCode = isSizeError ? 413 : 400;
    const code = isSizeError ? 'PAYLOAD_TOO_LARGE' : 'UPLOAD_ERROR';
    return res.status(statusCode).json(
      buildErrorBody({
        dryRun,
        requestId,
        code,
        message: err.message,
      })
    );
  }

  // Xử lý lỗi JSON body quá lớn hoặc JSON cú pháp sai từ express.json()
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json(
      buildErrorBody({
        dryRun,
        requestId,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Kích thước request body vượt quá giới hạn cho phép',
      })
    );
  }

  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json(
      buildErrorBody({
        dryRun,
        requestId,
        code: 'INVALID_JSON',
        message: 'Payload JSON không đúng cú pháp',
      })
    );
  }

  if (err instanceof AppError) {
    return res.status(err.statusCode).json(
      buildErrorBody({
        dryRun,
        requestId,
        code: err.code,
        message: err.message,
        details: err.details,
      })
    );
  }

  logger.error('Unhandled application error', {
    request_id: requestId,
    method: req.method,
    path: req.originalUrl,
    error: err,
  });

  return res.status(500).json(
    buildErrorBody({
      dryRun,
      requestId,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Lỗi hệ thống nội bộ',
    })
  );
}
