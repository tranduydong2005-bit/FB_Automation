/**
 * Module skeleton: bulk (`/api/v1/bulk-posts` & `/api/v1/page-groups`)
 * (Logic đăng hàng loạt, nhóm Page, giãn cách + jitter sẽ cài đặt ở Bước g.3)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createBulkRouter() {
  const router = Router();
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module bulk sẽ được cài đặt ở Bước (g.3)'));

  router.post('/bulk-posts', notImplemented);
  router.get('/page-groups', notImplemented);
  router.get('/page-groups/:groupId', notImplemented);
  router.post('/page-groups', notImplemented);
  router.put('/page-groups/:groupId', notImplemented);
  router.delete('/page-groups/:groupId', notImplemented);

  return { router };
}
