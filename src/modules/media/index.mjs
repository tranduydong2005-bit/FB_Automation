/**
 * Module skeleton: media (`/api/v1/media`)
 * - Áp dụng đúng chuỗi middleware: auth → CSRF/Origin → rate limit → quyền → multer
 * (Logic kiểm tra magic bytes, lưu file ngoài public, chống SSRF sẽ cài đặt ở Bước g.1)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';
import { createProtectedMediaUploadChain } from '../../middleware/security.mjs';

export function createMediaRouter({ config, sessionResolver }) {
  const router = Router();
  const uploadChain = createProtectedMediaUploadChain({ config, sessionResolver });
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module media sẽ được cài đặt ở Bước (g.1)'));

  router.post('/upload', ...uploadChain, notImplemented);
  router.post('/from-url', notImplemented);
  router.get('/', notImplemented);
  router.get('/:mediaId', notImplemented);
  router.delete('/:mediaId', notImplemented);

  return { router };
}
