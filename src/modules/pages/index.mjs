/**
 * Module Pages Router (`/api/v1/pages`)
 * - M1.9:  GET /api/v1/pages
 * - M1.10: GET /api/v1/pages/:pageId
 * - M1.11: PATCH /api/v1/pages/:pageId/config
 * (Các endpoint `/resume`, `/reconcile-posts`, `/webhook-subscribe` cài đặt ở các đợt sau)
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
import { createGraphClient } from '../../infra/graph-client.mjs';
import {
  deletePageFacebookPostForAdmin,
  getPageDetailsForUser,
  listPageFacebookPostsForUser,
  listPagesForUser,
  reconcilePagePosts,
  resumePageAutoPost,
  subscribePageWebhookForAdmin,
  unsubscribePageWebhookForAdmin,
  updatePageConfig,
} from './service.mjs';

export { serializePage } from './service.mjs';

const hasUniqueElements = (arr) => new Set(arr).size === arr.length;

export const PageWebhookSubscribeBodySchema = z
  .object({
    subscribed_fields: z
      .array(z.string().trim().regex(/^[a-z0-9_]{2,64}$/, 'Tên trường webhook chỉ gồm [a-z0-9_], dài 2-64 ký tự'))
      .min(1)
      .max(20)
      .refine(hasUniqueElements, 'subscribed_fields không được trùng lặp')
      .default(['feed']),
  })
  .strict();

export const ListPageFacebookPostsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
    after: z.string().trim().min(1).max(512).optional(),
  })
  .strict();

export const ListPagesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().min(1).max(512).optional(),
    status: z.enum(['active', 'revoked', 'paused', 'reauth_required']).optional(),
    token_status: z.enum(['valid', 'expiring_soon', 'reauth_required', 'revoked']).optional(),
    search: z.string().trim().min(1).max(100).optional(),
    is_auto_post_enabled: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
  })
  .strict();

const TimeWindowSchema = z
  .object({
    start: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Thời gian start phải đúng định dạng HH:MM (00:00-23:59)'),
    end: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Thời gian end phải đúng định dạng HH:MM (00:00-23:59)'),
  })
  .strict()
  .refine((w) => w.start !== w.end, {
    message: 'Thời gian start và end của khung giờ không được trùng nhau',
  });

export const UpdatePageConfigBodySchema = z
  .object({
    is_auto_post_enabled: z
      .boolean()
      .refine((v) => v === false, {
        message:
          'is_auto_post_enabled chỉ được đặt thành false qua /config; để bật lại bắt buộc gọi POST /api/v1/pages/:pageId/resume',
      })
      .optional(),
    max_posts_per_day: z.number().int().min(1).max(50).optional(),
    min_interval_seconds: z.number().int().min(60).max(86400).optional(),
    allowed_time_windows: z.array(TimeWindowSchema).max(10).optional(),
    template_variables: z
      .record(
        z
          .string()
          .trim()
          .regex(/^[a-zA-Z0-9_]{1,32}$/, 'Key của template_variables chỉ gồm [a-zA-Z0-9_], dài 1-32 ký tự'),
        z.string().max(1000)
      )
      .optional(),
    configured_insight_metrics: z
      .array(
        z
          .string()
          .trim()
          .regex(/^[a-z0-9_]{2,64}$/, 'Tên metric chỉ gồm [a-z0-9_], dài 2-64 ký tự')
      )
      .max(20)
      .optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, {
    message: 'Cần cung cấp ít nhất 1 trường cấu hình để cập nhật',
  });

const UuidParamSchema = z.string().uuid('pageId phải là UUID hợp lệ');
const FbPostIdParamSchema = z
  .string()
  .regex(/^[0-9]+(_[0-9]+)?$/, 'fbPostId phải đúng định dạng ID bài viết Facebook (ví dụ: 123456_789)');

export const ResumePageBodySchema = z
  .object({
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const ReconcilePostsBodySchema = z
  .object({
    limit: z.number().int().min(1).max(25).default(10),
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

export function createPagesRouter({
  config,
  dbPool = null,
  queueAdapter = null,
  sessionResolver = null,
  graphClient = null,
  fetchImpl = null,
}) {
  const resolvedGraphClient =
    graphClient || createGraphClient({ config, fetchImpl: fetchImpl || globalThis.fetch });
  const router = Router();
  const resolvedSessionFn =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);

  const requireAuth = createRequireAuth({
    config,
    sessionResolver: resolvedSessionFn,
  });
  const requireCsrfAndOrigin = createRequireCsrfAndOrigin(config);
  const requireAdmin = requireRole('admin');

  // M1.9: GET /api/v1/pages
  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const filters = parseWithSchema(ListPagesQuerySchema, req.query || {});
      const data = await listPagesForUser({ dbPool, user: req.user, filters });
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

  // M1.10: GET /api/v1/pages/:pageId
  router.get('/:pageId', requireAuth, async (req, res, next) => {
    try {
      const pageId = parseWithSchema(UuidParamSchema, req.params.pageId);
      const data = await getPageDetailsForUser({ dbPool, user: req.user, pageId });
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

  // GET /api/v1/pages/:pageId/facebook-posts
  router.get('/:pageId/facebook-posts', requireAuth, async (req, res, next) => {
    try {
      const pageId = parseWithSchema(UuidParamSchema, req.params.pageId);
      const query = parseWithSchema(ListPageFacebookPostsQuerySchema, req.query || {});
      const data = await listPageFacebookPostsForUser({
        dbPool,
        config,
        graphClient: resolvedGraphClient,
        user: req.user,
        pageId,
        limit: query.limit,
        after: query.after,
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

  // DELETE /api/v1/pages/:pageId/facebook-posts/:fbPostId (chỉ admin)
  router.delete(
    '/:pageId/facebook-posts/:fbPostId',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const pageId = parseWithSchema(UuidParamSchema, req.params.pageId);
        const fbPostId = parseWithSchema(FbPostIdParamSchema, req.params.fbPostId);
        const data = await deletePageFacebookPostForAdmin({
          dbPool,
          config,
          graphClient: resolvedGraphClient,
          req,
          pageId,
          fbPostId,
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

  // M1.11: PATCH /api/v1/pages/:pageId/config
  router.patch(
    '/:pageId/config',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const pageId = parseWithSchema(UuidParamSchema, req.params.pageId);
        const patch = parseWithSchema(UpdatePageConfigBodySchema, req.body);
        const data = await updatePageConfig({ dbPool, req, pageId, patch });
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

  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Endpoint mở rộng của pages sẽ cài đặt ở đợt sau'));

  // M2.10: POST /api/v1/pages/:pageId/resume
  router.post(
    '/:pageId/resume',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const pageId = parseWithSchema(UuidParamSchema, req.params.pageId);
        const body = parseWithSchema(ResumePageBodySchema, req.body || {});
        const data = await resumePageAutoPost({
          dbPool,
          req,
          pageId,
          note: body.note,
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

  // M2.11: POST /api/v1/pages/:pageId/reconcile-posts
  router.post(
    '/:pageId/reconcile-posts',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const pageId = parseWithSchema(UuidParamSchema, req.params.pageId);
        const body = parseWithSchema(ReconcilePostsBodySchema, req.body || {});
        const data = await reconcilePagePosts({
          dbPool,
          config,
          graphClient: resolvedGraphClient,
          queueAdapter,
          req,
          pageId,
          limit: body.limit,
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
  // M7.3: POST /api/v1/pages/:pageId/webhook-subscribe
  router.post(
    '/:pageId/webhook-subscribe',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const pageId = parseWithSchema(UuidParamSchema, req.params.pageId);
        const body = parseWithSchema(PageWebhookSubscribeBodySchema, req.body || {});
        const data = await subscribePageWebhookForAdmin({
          dbPool,
          config,
          graphClient: resolvedGraphClient,
          req,
          pageId,
          subscribedFields: body.subscribed_fields,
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

  // M7.4: DELETE /api/v1/pages/:pageId/webhook-subscribe
  router.delete(
    '/:pageId/webhook-subscribe',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const pageId = parseWithSchema(UuidParamSchema, req.params.pageId);
        const data = await unsubscribePageWebhookForAdmin({
          dbPool,
          config,
          graphClient: resolvedGraphClient,
          req,
          pageId,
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

  return { router, queueAdapter };
}
