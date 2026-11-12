/**
 * Module OAuth Router (`/api/v1/oauth/*` & `/api/v1/connected-accounts/*`)
 * - M1.5: GET  /api/v1/oauth/facebook/url (admin only)
 * - M1.6: GET  /api/v1/oauth/facebook/callback (admin only)
 * - M1.7: GET  /api/v1/connected-accounts (admin only)
 * - M1.8: POST /api/v1/connected-accounts/:accountId/sync (admin only, 30 req/min)
 * - M1.12: POST /api/v1/connected-accounts/:accountId/disconnect (admin only)
 */

import { Router } from 'express';
import { z } from 'zod';
import { AppError, buildSuccessBody } from '../../common/errors.mjs';
import { createGraphClient } from '../../infra/graph-client.mjs';
import {
  createRateLimiter,
  createRequireAuth,
  createRequireCsrfAndOrigin,
  requireRole,
} from '../../middleware/security.mjs';
import { createDbSessionResolver } from '../auth/index.mjs';
import {
  createOAuthAuthorizationUrl,
  disconnectConnectedAccountById,
  handleOAuthCallback,
  listConnectedAccounts,
  syncConnectedAccountById,
} from './service.mjs';

export { runPageSyncCheckJob, serializeConnectedAccount } from './service.mjs';

export const OAuthUrlQuerySchema = z.object({}).strict();

export const OAuthCallbackQuerySchema = z.object({
  state: z.string().min(16, 'Tham số state không hợp lệ').max(512),
  code: z.string().min(1).max(2048).optional(),
  error: z.string().max(200).optional(),
  error_code: z.string().max(50).optional(),
  error_description: z.string().max(1000).optional(),
  error_reason: z.string().max(200).optional(),
});

const UuidParamSchema = z.string().uuid('accountId phải là UUID hợp lệ');

function parseWithSchema(schema, payload) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      result.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; '),
      result.error.issues.map((i) => ({ path: i.path, message: i.message }))
    );
  }
  return result.data;
}

export function createOauthRouter({
  config,
  dbPool = null,
  sessionResolver = null,
  graphClient = null,
  fetchImpl = undefined,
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
  const requireAdmin = requireRole('admin');
  const syncRateLimiter = createRateLimiter({
    bucket: 'connected_account_sync',
    keyBy: 'user_or_ip',
    maxRequests: 30,
    windowMs: 60_000,
  });

  // M1.5: GET /api/v1/oauth/facebook/url
  router.get('/oauth/facebook/url', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      parseWithSchema(OAuthUrlQuerySchema, req.query || {});
      const data = await createOAuthAuthorizationUrl({ dbPool, config, req });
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

  // M1.6: GET /api/v1/oauth/facebook/callback
  router.get('/oauth/facebook/callback', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const query = parseWithSchema(OAuthCallbackQuerySchema, req.query || {});
      const data = await handleOAuthCallback({
        dbPool,
        config,
        graphClient: resolvedGraphClient,
        req,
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

  // M1.7: GET /api/v1/connected-accounts
  router.get('/connected-accounts', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const data = await listConnectedAccounts({ dbPool });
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

  // M1.8: POST /api/v1/connected-accounts/:accountId/sync
  router.post(
    '/connected-accounts/:accountId/sync',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    syncRateLimiter,
    async (req, res, next) => {
      try {
        const accountId = parseWithSchema(UuidParamSchema, req.params.accountId);
        const data = await syncConnectedAccountById({
          dbPool,
          config,
          graphClient: resolvedGraphClient,
          accountId,
          actorUserId: req.user.id,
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

  // M1.12: POST /api/v1/connected-accounts/:accountId/disconnect
  router.post(
    '/connected-accounts/:accountId/disconnect',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const accountId = parseWithSchema(UuidParamSchema, req.params.accountId);
        const data = await disconnectConnectedAccountById({
          dbPool,
          req,
          accountId,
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
