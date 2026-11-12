/**
 * Chuỗi Middleware bảo mật của Express theo đúng thứ tự kiến trúc:
 *   request_id → CORS allowlist → rate limit theo IP (trước Auth) → auth → CSRF/Origin → rate limit theo user → quyền (RBAC/Page) → giới hạn đồng thời → multer (diskStorage) → verifyMagicBytes
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { AppError, buildErrorBody, computeEffectiveDryRun } from '../common/errors.mjs';
import { logger } from '../common/logger.mjs';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

async function safeUnlinkTempFile(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return;
  }
  await fs.promises.unlink(filePath).catch(() => {});
}

/**
 * Nhận diện loại media (`image` | `video`) từ magic bytes thực tế ở đầu file.
 * Trả về `null` nếu không khớp các định dạng cho phép.
 */
export function detectMediaTypeFromMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mediaType: 'image', ext: 'jpg', mimeType: 'image/jpeg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mediaType: 'image', ext: 'png', mimeType: 'image/png' };
  }

  // GIF87a / GIF89a
  const header6 = buf.subarray(0, 6).toString('ascii');
  if (header6 === 'GIF87a' || header6 === 'GIF89a') {
    return { mediaType: 'image', ext: 'gif', mimeType: 'image/gif' };
  }

  // RIFF container: WEBP (image) hoặc AVI (video)
  const riffTag = buf.subarray(0, 4).toString('ascii');
  const formatTag = buf.subarray(8, 12).toString('ascii');
  if (riffTag === 'RIFF' && formatTag === 'WEBP') {
    return { mediaType: 'image', ext: 'webp', mimeType: 'image/webp' };
  }
  if (riffTag === 'RIFF' && formatTag === 'AVI ') {
    return { mediaType: 'video', ext: 'avi', mimeType: 'video/x-msvideo' };
  }

  // ISO Base Media File Format (MP4 / MOV): `ftyp` ở byte 4..7
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'qt  ') {
      return { mediaType: 'video', ext: 'mov', mimeType: 'video/quicktime' };
    }
    return { mediaType: 'video', ext: 'mp4', mimeType: 'video/mp4' };
  }

  // Matroska / WebM EBML header: 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mediaType: 'video', ext: 'webm', mimeType: 'video/webm' };
  }

  return null;
}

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
 * - Lưu ý: Khi dựng giao diện UI sau này, bắt buộc khai báo origin của UI vào `CORS_ALLOWED_ORIGINS`.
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
        'CORS_ORIGIN_DENIED',
        'Origin của request không nằm trong danh sách CORS_ALLOWED_ORIGINS'
      )
    );
  };
}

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

export function deriveCsrfToken(csrfServerSecret, sessionId) {
  return crypto
    .createHmac('sha256', csrfServerSecret)
    .update(String(sessionId), 'utf8')
    .digest('base64url');
}

/**
 * 3. Middleware xác thực (`requireAuth`):
 * - Nếu có mặt `Authorization: Bearer <token>`, chỉ dùng Bearer (không fallback sang Cookie).
 * - Nếu không có `Authorization`, đọc Cookie (`__Host-fb_session` / `fb_session`).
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
        throw new AppError(403, 'USER_DEACTIVATED', 'Tài khoản đã bị vô hiệu hóa');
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
          'CORS_ORIGIN_DENIED',
          'Origin hoặc Referer không khớp với CORS_ALLOWED_ORIGINS'
        )
      );
    }

    const csrfHeader = req.headers['x-csrf-token'];
    if (typeof csrfHeader !== 'string' || !csrfHeader.trim() || !req.session?.id) {
      return next(
        new AppError(403, 'CSRF_TOKEN_INVALID', 'Thiếu hoặc sai header X-CSRF-Token')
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
        new AppError(403, 'CSRF_TOKEN_INVALID', 'Token X-CSRF-Token không hợp lệ')
      );
    }

    return next();
  };
}

/**
 * 5. Rate Limiter trong RAM có dọn dẹp định kỳ + giới hạn maxBuckets (Khung tạm đơn tiến trình cho Bước d).
 * Lưu ý kiến trúc:
 * - Chống brute-force đăng nhập & giới hạn dùng chung đa tiến trình (API/Worker) được lưu trên PostgreSQL (`auth_login_throttles`, cài đặt ở Bước e).
 * - Hỗ trợ `keyBy: 'ip'` (đặt TRƯỚC `requireAuth` để chặn quét endpoint / token sai) và `keyBy: 'user_or_ip'` (đặt sau `requireAuth`).
 */
export function createRateLimiter({
  bucket,
  maxRequests = 60,
  windowMs = 60_000,
  keyBy = 'user_or_ip',
  cleanupIntervalMs = 60_000,
  maxBuckets = 10_000,
  nowFn = () => Date.now(),
}) {
  const counters = new Map();

  function pruneExpired(now = nowFn()) {
    let removed = 0;
    for (const [k, v] of counters.entries()) {
      if (v.expiresAt <= now) {
        counters.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  const timer =
    cleanupIntervalMs > 0
      ? setInterval(() => {
          pruneExpired();
        }, cleanupIntervalMs)
      : null;

  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }

  function rateLimiterMiddleware(req, res, next) {
    const now = nowFn();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const subject = keyBy === 'ip' ? ip : req.user?.id || ip;
    const key = `${bucket}:${subject}`;

    let entry = counters.get(key);
    if (!entry || entry.expiresAt <= now) {
      if (counters.size >= maxBuckets) {
        pruneExpired(now);
        while (counters.size >= maxBuckets) {
          const oldestKey = counters.keys().next().value;
          if (!oldestKey) break;
          counters.delete(oldestKey);
        }
      }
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
          'RATE_LIMITED',
          `Vượt quá giới hạn tần suất cho phép (${maxRequests} requests / ${Math.round(windowMs / 1000)}s)`
        )
      );
    }

    return next();
  }

  rateLimiterMiddleware.pruneExpired = pruneExpired;
  rateLimiterMiddleware.getBucketCount = () => counters.size;
  rateLimiterMiddleware.stop = () => {
    if (timer) {
      clearInterval(timer);
    }
    counters.clear();
  };

  return rateLimiterMiddleware;
}

/**
 * 6. Middleware kiểm tra vai trò (`requireRole`) và quyền trên Page (`requireAnyPagePermission`).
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
          'PAGE_ACCESS_DENIED',
          `Tài khoản sub_user cần quyền ${flagName}=true trên ít nhất 1 Page`
        )
      );
    }
    return next();
  };
}

/**
 * 7a. Giới hạn số lượng upload media đồng thời (chống cạn kiệt đĩa/FD khi nhiều client upload 200MB cùng lúc).
 */
export function createUploadConcurrencyLimiter(maxConcurrent = 4) {
  let activeUploads = 0;

  function limiter(req, res, next) {
    if (activeUploads >= maxConcurrent) {
      res.setHeader('Retry-After', '5');
      return next(
        new AppError(
          429,
          'UPLOAD_CONCURRENCY_LIMIT',
          `Hệ thống đang xử lý tối đa ${maxConcurrent} lượt upload đồng thời, vui lòng thử lại sau`
        )
      );
    }

    activeUploads += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeUploads = Math.max(0, activeUploads - 1);
    };

    res.once('finish', release);
    res.once('close', release);
    return next();
  }

  limiter.getActiveCount = () => activeUploads;
  return limiter;
}

/**
 * 7b. Middleware `multer` sử dụng `diskStorage` lưu file tạm ra đĩa (thư mục `MEDIA_STORAGE_DIR/tmp`, ngoài `public`),
 * tuyệt đối không giữ buffer 200MB trên RAM.
 */
export function getMediaTempDir(config) {
  return path.resolve(config.MEDIA_STORAGE_DIR, 'tmp');
}

export function createMediaUploadMulter(config) {
  const tempDir = getMediaTempDir(config);
  fs.mkdirSync(tempDir, { recursive: true });

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdir(tempDir, { recursive: true }, (err) => cb(err, tempDir));
    },
    filename: (_req, _file, cb) => {
      cb(null, `upload_${crypto.randomUUID()}.tmp`);
    },
  });

  const maxUploadBytes = Math.max(config.MAX_IMAGE_SIZE_BYTES, config.MAX_VIDEO_SIZE_BYTES);
  const upload = multer({
    storage,
    limits: {
      fileSize: maxUploadBytes,
      files: 1,
    },
  }).single('file');

  return function runDiskUpload(req, res, next) {
    // Đăng ký lắng nghe ngắt kết nối sớm TRƯỚC khi gọi multer stream ghi file tạm
    const cleanupOnDisconnect = () => {
      if (req.file?.path && !req.mediaFilePersisted) {
        void safeUnlinkTempFile(req.file.path);
      }
    };
    req.once('aborted', cleanupOnDisconnect);
    res.once('close', () => {
      if (!res.writableFinished) {
        cleanupOnDisconnect();
      }
    });

    upload(req, res, (err) => {
      if (err) {
        if (req.file?.path && !req.mediaFilePersisted) {
          void safeUnlinkTempFile(req.file.path).finally(() => next(err));
          return;
        }
        return next(err);
      }
      return next();
    });
  };
}

/**
 * 7c. Đọc magic bytes từ file tạm trên đĩa, áp dụng giới hạn dung lượng RIÊNG cho ảnh (`MAX_IMAGE_SIZE_BYTES`)
 * và video (`MAX_VIDEO_SIZE_BYTES`). Tự động xóa file tạm ngay nếu sai định dạng hoặc vượt dung lượng.
 */
export function createVerifyMediaMagicBytesAndLimits(config) {
  return async function verifyMediaMagicBytesAndLimits(req, _res, next) {
    if (!req.file?.path) {
      return next(
        new AppError(400, 'VALIDATION_ERROR', 'Thiếu trường file upload (field: file)')
      );
    }

    const tempPath = req.file.path;
    let fh;
    try {
      const headerBuf = Buffer.alloc(32);
      fh = await fs.promises.open(tempPath, 'r');
      const { bytesRead } = await fh.read(headerBuf, 0, 32, 0);
      await fh.close();
      fh = undefined;

      const detected = detectMediaTypeFromMagicBytes(headerBuf.subarray(0, bytesRead));
      if (!detected) {
        await safeUnlinkTempFile(tempPath);
        throw new AppError(
          400,
          'UNSUPPORTED_MEDIA_TYPE',
          'Định dạng file thực tế (magic bytes) không phải ảnh hoặc video hợp lệ'
        );
      }

      if (
        detected.mediaType === 'image' &&
        req.file.size > config.MAX_IMAGE_SIZE_BYTES
      ) {
        await safeUnlinkTempFile(tempPath);
        throw new AppError(
          413,
          'MEDIA_FILE_TOO_LARGE',
          `Dung lượng ảnh (${req.file.size} bytes) vượt quá giới hạn ${config.MAX_IMAGE_SIZE_BYTES} bytes`
        );
      }

      if (
        detected.mediaType === 'video' &&
        req.file.size > config.MAX_VIDEO_SIZE_BYTES
      ) {
        await safeUnlinkTempFile(tempPath);
        throw new AppError(
          413,
          'MEDIA_FILE_TOO_LARGE',
          `Dung lượng video (${req.file.size} bytes) vượt quá giới hạn ${config.MAX_VIDEO_SIZE_BYTES} bytes`
        );
      }

      req.validatedMedia = {
        tempPath,
        sizeBytes: req.file.size,
        mediaType: detected.mediaType,
        ext: detected.ext,
        mimeType: detected.mimeType,
      };

      return next();
    } catch (err) {
      if (fh) {
        await fh.close().catch(() => {});
      }
      await safeUnlinkTempFile(tempPath);
      return next(err);
    }
  };
}

/**
 * Chuỗi middleware chuẩn cho endpoint upload media theo đúng thứ tự bắt buộc:
 *   auth → CSRF/Origin → rate limit → quyền → concurrency limit → multer (diskStorage) → magic bytes & size check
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
    createUploadConcurrencyLimiter(config.MAX_CONCURRENT_UPLOADS),
    createMediaUploadMulter(config),
    createVerifyMediaMagicBytesAndLimits(config),
  ];
}

export function notFoundHandler(req, _res, next) {
  next(
    new AppError(
      404,
      'RESOURCE_NOT_FOUND',
      `Không tìm thấy endpoint: ${req.method} ${req.originalUrl}`
    )
  );
}

/**
 * Middleware xử lý lỗi tập trung — dọn file tạm upload nếu còn tồn tại và trả định dạng chuẩn.
 */
export function errorHandler(err, req, res, _next) {
  const dryRun =
    typeof req.effectiveDryRun === 'boolean'
      ? req.effectiveDryRun
      : Boolean(req.serverDryRun ?? true);
  const requestId = req.requestId || crypto.randomUUID();

  if (req.file?.path && !req.mediaFilePersisted) {
    void safeUnlinkTempFile(req.file.path);
  }

  if (err && err.name === 'MulterError') {
    const isSizeError = err.code === 'LIMIT_FILE_SIZE';
    const statusCode = isSizeError ? 413 : 400;
    const code = isSizeError ? 'MEDIA_FILE_TOO_LARGE' : 'UPLOAD_ERROR';
    return res.status(statusCode).json(
      buildErrorBody({
        dryRun,
        requestId,
        code,
        message: err.message,
      })
    );
  }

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
      code: 'INTERNAL_ERROR',
      message: 'Lỗi hệ thống nội bộ',
    })
  );
}
