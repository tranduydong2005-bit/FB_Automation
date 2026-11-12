/**
 * Module skeleton: posts (`/api/v1/posts`, `/api/v1/post-targets`, `/api/v1/recurring-schedules`)
 * (Logic tạo bài, lên lịch, đăng bài, đối soát sẽ cài đặt ở Bước f & g.2)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createPostsRouter() {
  const router = Router();
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module posts sẽ được cài đặt ở Bước (f) & (g.2)'));

  router.post('/posts', notImplemented);
  router.get('/posts', notImplemented);
  router.get('/posts/:postId', notImplemented);
  router.patch('/posts/:postId', notImplemented);
  router.delete('/posts/:postId', notImplemented);
  router.post('/posts/:postId/publish-now', notImplemented);
  router.post('/posts/:postId/schedule', notImplemented);
  router.post('/posts/:postId/cancel', notImplemented);

  router.get('/post-targets/:targetId', notImplemented);
  router.post('/post-targets/:targetId/retry', notImplemented);
  router.post('/post-targets/:targetId/cancel', notImplemented);

  router.get('/recurring-schedules', notImplemented);
  router.get('/recurring-schedules/:scheduleId', notImplemented);
  router.post('/recurring-schedules', notImplemented);
  router.patch('/recurring-schedules/:scheduleId', notImplemented);
  router.delete('/recurring-schedules/:scheduleId', notImplemented);

  return { router };
}
