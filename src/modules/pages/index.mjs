/**
 * Module skeleton: pages (`/api/v1/pages`)
 * (Logic đồng bộ Page, cấu hình quota/time-windows, resume sau lỗi 368 sẽ cài đặt ở Bước e & f)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createPagesRouter() {
  const router = Router();
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module pages sẽ được cài đặt ở Bước (e) & (f)'));

  router.get('/', notImplemented);
  router.get('/:pageId', notImplemented);
  router.patch('/:pageId/config', notImplemented);
  router.post('/:pageId/resume', notImplemented);
  router.post('/:pageId/reconcile-posts', notImplemented);
  router.post('/:pageId/webhook-subscribe', notImplemented);
  router.delete('/:pageId/webhook-subscribe', notImplemented);

  return { router };
}
