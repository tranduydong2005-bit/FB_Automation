/**
 * Module skeleton: users (`/api/v1/users`)
 * (Logic quản lý sub_user, mở khóa user, phân quyền theo Page sẽ cài đặt ở Bước g.6)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createUsersRouter() {
  const router = Router();
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module users sẽ được cài đặt ở Bước (g.6)'));

  router.get('/', notImplemented);
  router.post('/', notImplemented);
  router.patch('/:userId', notImplemented);
  router.post('/:userId/unlock', notImplemented);
  router.get('/:userId/page-permissions', notImplemented);
  router.put('/:userId/page-permissions', notImplemented);
  router.post('/:userId/revoke-sessions', notImplemented);

  return { router };
}
