/**
 * Module Audit Logs Router (`/api/v1/audit-logs` — Bước g.6, chỉ Admin)
 * - M8.13: GET /api/v1/audit-logs
 */

import { Router } from 'express';
import { z } from 'zod';
import { AppError, buildSuccessBody } from '../../common/errors.mjs';
import { createRequireAuth, requireRole } from '../../middleware/security.mjs';
import { createDbSessionResolver } from '../auth/index.mjs';
import { listAuditLogs } from './service.mjs';

export const ListAuditLogsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().trim().min(8).max(512).optional(),
    user_id: z.string().uuid().optional(),
    page_id: z.string().uuid().optional(),
    action: z.string().trim().min(1).max(128).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
  })
  .strict()
  .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to), {
    path: ['to'],
    message: 'Thời gian to phải lớn hơn hoặc bằng from',
  });

function parseWithSchema(schema, payload) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      result.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
      result.error.issues.map((i) => ({ path: i.path, message: i.message }))
    );
  }
  return result.data;
}

export function createAuditRouter({ config, dbPool = null, sessionResolver = null }) {
  const router = Router();
  const resolvedSessionFn =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);

  const requireAuth = createRequireAuth({
    config,
    sessionResolver: resolvedSessionFn,
  });
  const requireAdmin = requireRole('admin');

  // M8.13: GET /api/v1/audit-logs
  router.get('/', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const query = parseWithSchema(ListAuditLogsQuerySchema, req.query || {});
      const data = await listAuditLogs({ dbPool, query });
      return res.status(200).json(
        buildSuccessBody({
          dryRun: req.effectiveDryRun,
          requestId: req.requestId,
          data,
        })
      );
    } catch (err) {
      return next(err);
    }
  });

  return { router };
}
