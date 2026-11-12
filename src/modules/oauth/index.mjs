/**
 * Module skeleton: oauth (`/api/v1/oauth` & `/api/v1/connected-accounts`)
 * (Logic Facebook Login for Business, FB_LOGIN_CONFIG_ID, AES-256-GCM sẽ cài đặt ở Bước e)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createOauthRouter() {
  const router = Router();
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module oauth sẽ được cài đặt ở Bước (e)'));

  router.get('/oauth/facebook/url', notImplemented);
  router.get('/oauth/facebook/callback', notImplemented);
  router.get('/connected-accounts', notImplemented);
  router.post('/connected-accounts/:accountId/sync', notImplemented);
  router.post('/connected-accounts/:accountId/disconnect', notImplemented);

  return { router };
}
