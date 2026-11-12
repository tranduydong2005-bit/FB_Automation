/**
 * Module skeleton: alerts (`/api/v1/alerts`)
 * (Logic cảnh báo vận hành REAUTH_REQUIRED, PAGE_PAUSED_368... sẽ cài đặt ở Bước g.6)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createAlertsRouter() {
  const router = Router();
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module alerts sẽ được cài đặt ở Bước (g.6)'));

  router.get('/', notImplemented);
  router.patch('/:alertId/resolve', notImplemented);

  return { router };
}
