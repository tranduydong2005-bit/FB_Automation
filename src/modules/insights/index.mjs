/**
 * Module skeleton: insights (`/api/v1/post-targets/:targetId/insights` & `/api/v1/pages/:pageId/insights/summary`)
 * (Logic thu thập thống kê bài đăng & Page sẽ cài đặt ở Bước g.4)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createInsightsRouter() {
  const router = Router();
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module insights sẽ được cài đặt ở Bước (g.4)'));

  router.get('/post-targets/:targetId/insights', notImplemented);
  router.post('/post-targets/:targetId/insights/sync', notImplemented);
  router.get('/pages/:pageId/insights/summary', notImplemented);

  return { router };
}
