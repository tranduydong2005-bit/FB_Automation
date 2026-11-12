/**
 * Module skeleton: audit (`/api/v1/audit-logs`)
 * (Logic tra cứu nhật ký kiểm toán sẽ cài đặt ở Bước g.6)
 */

import { Router } from 'express';
import { AppError } from '../../common/errors.mjs';

export function createAuditRouter() {
  const router = Router();
  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Module audit sẽ được cài đặt ở Bước (g.6)'));

  router.get('/', notImplemented);

  return { router };
}
