/**
 * Module skeleton: auth (`/api/v1/auth`)
 * (Logic đăng nhập, quản lý phiên, đổi mật khẩu sẽ cài đặt ở Bước e)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createAuthRouter({ config, sessionResolver }) {
  const router = Router();
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module auth sẽ được cài đặt ở Bước (e)'));

  router.post('/login', notImplemented);
  router.post('/logout', notImplemented);
  router.get('/me', notImplemented);
  router.patch('/password', notImplemented);
  router.get('/sessions', notImplemented);
  router.post('/sessions/revoke-all', notImplemented);
  router.delete('/sessions/:sessionId', notImplemented);

  return { router, config, sessionResolver };
}
