/**
 * Module skeleton: webhooks (`/api/v1/webhooks/facebook`)
 * (Logic xác thực X-Hub-Signature-256 trên raw body 32B Buffer sẽ cài đặt ở Bước g.5)
 */

import express, { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createWebhooksRouter() {
  const router = Router();
  const rawBodyParser = express.raw({ type: 'application/json', limit: '1mb' });
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module webhooks sẽ được cài đặt ở Bước (g.5)'));

  router.get('/facebook', notImplemented);
  router.post('/facebook', rawBodyParser, notImplemented);
  router.post('/facebook/deauthorize', notImplemented);
  router.post('/facebook/data-deletion', notImplemented);
  router.get('/facebook/data-deletion/:confirmationCode', notImplemented);

  return { router };
}
