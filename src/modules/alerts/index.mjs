/**
 * Module Alerts Router (`/api/v1/alerts` — Bước g.6)
 * - M8.11: GET   /api/v1/alerts
 * - M8.12: PATCH /api/v1/alerts/:alertId/resolve (`admin` only)
 */

import { Router } from 'express';
import { z } from 'zod';
import { AppError, buildSuccessBody } from '../../common/errors.mjs';
import {
  createRequireAuth,
  createRequireCsrfAndOrigin,
  requireRole,
} from '../../middleware/security.mjs';
import { createDbSessionResolver } from '../auth/index.mjs';
import { listAlerts, resolveAlert } from './service.mjs';

const UuidSchema = z.string().uuid('alertId phải là UUID hợp lệ');

export const ListAlertsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().trim().min(8).max(512).optional(),
    resolved: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    severity: z.enum(['info', 'warning', 'critical']).optional(),
    page_id: z.string().uuid().optional(),
    alert_type: z
      .enum([
        'REAUTH_REQUIRED',
        'PAGE_PAUSED_368',
        'PAGE_REVOKED',
        'RATE_LIMIT_BUC_80001',
        'STUCK_POST_UNCONFIRMED',
        'INSIGHT_METRIC_DEPRECATED',
      ])
      .optional(),
  })
  .strict();

export const ResolveAlertBodySchema = z
  .object({
    resolution_note: z.string().trim().max(500).optional(),
  })
  .strict();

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

export function createAlertsRouter({ config, dbPool = null, sessionResolver = null }) {
  const router = Router();
  const resolvedSessionFn =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);

  const requireAuth = createRequireAuth({
    config,
    sessionResolver: resolvedSessionFn,
  });
  const requireCsrfAndOrigin = createRequireCsrfAndOrigin(config);
  const requireAdmin = requireRole('admin');

  // M8.11: GET /api/v1/alerts
  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const query = parseWithSchema(ListAlertsQuerySchema, req.query || {});
      const data = await listAlerts({ dbPool, user: req.user, query });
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

  // M8.12: PATCH /api/v1/alerts/:alertId/resolve
  router.patch(
    '/:alertId/resolve',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const alertId = parseWithSchema(UuidSchema, req.params.alertId);
        const body = parseWithSchema(ResolveAlertBodySchema, req.body || {});
        const data = await resolveAlert({
          dbPool,
          req,
          alertId,
          resolutionNote: body.resolution_note ?? null,
        });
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
    }
  );

  return { router };
}
