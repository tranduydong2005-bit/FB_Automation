/**
 * Module Insights Router (`src/modules/insights/index.mjs` — Bước g.4)
 * - M6.1: GET  /api/v1/post-targets/:targetId/insights
 * - M6.2: POST /api/v1/post-targets/:targetId/insights/sync
 * - M6.3: GET  /api/v1/pages/:pageId/insights/summary
 */

import { Router } from 'express';
import { z } from 'zod';
import { AppError, buildSuccessBody } from '../../common/errors.mjs';
import { createGraphClient } from '../../infra/graph-client.mjs';
import {
  createRequireAuth,
  createRequireCsrfAndOrigin,
} from '../../middleware/security.mjs';
import { createDbSessionResolver } from '../auth/index.mjs';
import {
  getPageInsightsSummary,
  getPostTargetInsights,
  syncPostTargetInsights,
} from './service.mjs';

const UuidSchema = z.string().uuid('ID phải là UUID hợp lệ');

const StrictQueryBooleanDefaultFalseSchema = z
  .enum(['true', 'false'])
  .default('false')
  .transform((val) => val === 'true');

export const InsightsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().trim().min(8).max(512).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    include_dry_run: StrictQueryBooleanDefaultFalseSchema,
  })
  .strict()
  .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to), {
    path: ['to'],
    message: 'Thời gian kết thúc (to) phải lớn hơn hoặc bằng thời gian bắt đầu (from)',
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

export function createInsightsRouter({
  config,
  dbPool = null,
  queueAdapter = null,
  sessionResolver = null,
  graphClient = null,
  fetchImpl = null,
}) {
  const router = Router();
  const resolvedSessionFn =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);
  const resolvedGraphClient =
    graphClient || createGraphClient({ config, fetchImpl: fetchImpl || globalThis.fetch });

  const requireAuth = createRequireAuth({
    config,
    sessionResolver: resolvedSessionFn,
  });
  const requireCsrfAndOrigin = createRequireCsrfAndOrigin(config);

  // M6.1: GET /api/v1/post-targets/:targetId/insights
  router.get('/post-targets/:targetId/insights', requireAuth, async (req, res, next) => {
    try {
      const targetId = parseWithSchema(UuidSchema, req.params.targetId);
      const query = parseWithSchema(InsightsQuerySchema, req.query || {});
      const data = await getPostTargetInsights({
        dbPool,
        user: req.user,
        targetId,
        query,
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
  });

  // M6.2: POST /api/v1/post-targets/:targetId/insights/sync
  router.post(
    '/post-targets/:targetId/insights/sync',
    requireAuth,
    requireCsrfAndOrigin,
    async (req, res, next) => {
      try {
        const targetId = parseWithSchema(UuidSchema, req.params.targetId);
        const data = await syncPostTargetInsights({
          dbPool,
          queueAdapter,
          req,
          targetId,
        });
        return res.status(202).json(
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

  // M6.3: GET /api/v1/pages/:pageId/insights/summary
  router.get('/pages/:pageId/insights/summary', requireAuth, async (req, res, next) => {
    try {
      const pageId = parseWithSchema(UuidSchema, req.params.pageId);
      const query = parseWithSchema(InsightsQuerySchema, req.query || {});
      const data = await getPageInsightsSummary({
        dbPool,
        user: req.user,
        pageId,
        query,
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
  });

  return { router, graphClient: resolvedGraphClient };
}
