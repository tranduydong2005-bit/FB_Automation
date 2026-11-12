/**
 * Module Bulk Publishing & Page Groups Router (`/api/v1/bulk-posts`, `/api/v1/page-groups`)
 * - M5.1: POST   /api/v1/bulk-posts
 * - M5.2: GET    /api/v1/page-groups
 * - M5.3: GET    /api/v1/page-groups/:groupId
 * - M5.4: POST   /api/v1/page-groups (`admin` only)
 * - M5.5: PUT    /api/v1/page-groups/:groupId (`admin` only)
 * - M5.6: DELETE /api/v1/page-groups/:groupId (`admin` only)
 */

import { Router } from 'express';
import { z } from 'zod';
import { AppError, buildSuccessBody } from '../../common/errors.mjs';
import { extractAndValidateIdempotencyKey } from '../../common/idempotency.mjs';
import { createGraphClient } from '../../infra/graph-client.mjs';
import {
  createRequireAuth,
  createRequireCsrfAndOrigin,
  requireRole,
} from '../../middleware/security.mjs';
import { createDbSessionResolver } from '../auth/index.mjs';
import {
  CursorTokenSchema,
  HttpOrHttpsUrlSchema,
  RequestDryRunFieldSchema,
  TimezoneAsiaHoChiMinhSchema,
  UuidParamSchema,
  hasUniqueElements,
  parseWithSchema,
  validatePostContentFields,
} from '../posts/index.mjs';
import {
  createBulkPost,
  createPageGroup,
  deletePageGroup,
  getPageGroupDetailsForUser,
  listPageGroupsForUser,
  updatePageGroup,
} from './service.mjs';

export const BulkPostBodySchema = z
  .object({
    title: z.string().trim().max(255).optional(),
    post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']),
    base_message: z.string().trim().max(63206).default(''),
    link_url: HttpOrHttpsUrlSchema.optional(),
    media_asset_ids: z.array(z.string().uuid()).max(10).default([]),
    target_page_ids: z
      .array(z.string().uuid())
      .max(50)
      .refine(hasUniqueElements, 'target_page_ids không được trùng lặp')
      .default([]),
    target_group_ids: z
      .array(z.string().uuid())
      .max(20)
      .refine(hasUniqueElements, 'target_group_ids không được trùng lặp')
      .default([]),
    page_variants: z.record(z.string().uuid(), z.string().trim().min(1).max(63206)).default({}),
    schedule_mode: z.enum(['immediate', 'internal', 'fb_native']).default('internal'),
    scheduled_at: z.string().datetime({ offset: true }).optional(),
    timezone: TimezoneAsiaHoChiMinhSchema,
    stagger_delay_sec: z.number().int().min(0).max(3600).default(60),
    jitter_max_sec: z.number().int().min(0).max(600).default(30),
    dedup_window_hours: z.number().int().min(0).max(720).default(24),
    dry_run: RequestDryRunFieldSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    validatePostContentFields(val, ctx);

    if (val.target_page_ids.length === 0 && val.target_group_ids.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target_page_ids'],
        message: 'Phải chọn ít nhất 1 Page đích (target_page_ids) hoặc 1 Nhóm Page (target_group_ids)',
      });
    }

    if (val.target_group_ids.length === 0) {
      const pageSet = new Set(val.target_page_ids);
      for (const variantPageId of Object.keys(val.page_variants)) {
        if (!pageSet.has(variantPageId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['page_variants', variantPageId],
            message: `page_id ${variantPageId} trong page_variants không thuộc danh sách target_page_ids`,
          });
        }
      }
    }

    const nowMs = Date.now();
    if (val.schedule_mode === 'immediate') {
      if (val.scheduled_at !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['scheduled_at'],
          message: 'Khi schedule_mode=immediate, không được truyền scheduled_at',
        });
      }
    } else if (!val.scheduled_at) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scheduled_at'],
        message: `Khi schedule_mode=${val.schedule_mode}, bắt buộc phải truyền scheduled_at`,
      });
    } else {
      const baseMs = Date.parse(val.scheduled_at);
      if (val.schedule_mode === 'fb_native') {
        const minMs = nowMs + 10 * 60 * 1000;
        const maxMs = nowMs + 30 * 24 * 60 * 60 * 1000;
        const maxStaggerMs =
          (Math.max(1, val.target_page_ids.length) - 1) * val.stagger_delay_sec * 1000 +
          val.jitter_max_sec * 1000;
        if (baseMs < minMs || baseMs + maxStaggerMs > maxMs) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['scheduled_at'],
            message:
              'Với fb_native, thời điểm hẹn (kể cả cộng giãn cách + jitter) phải nằm trong khoảng 10 phút đến 30 ngày',
          });
        }
      } else if (baseMs <= nowMs + 30 * 1000) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['scheduled_at'],
          message: 'scheduled_at phải lớn hơn thời điểm hiện tại ít nhất 30 giây',
        });
      }
    }
  });

export const PageGroupBodySchema = z
  .object({
    name: z.string().trim().min(2).max(128),
    description: z.string().trim().max(500).optional(),
    page_ids: z
      .array(z.string().uuid())
      .min(1)
      .max(50)
      .refine(hasUniqueElements, 'Danh sách page_ids trong nhóm không được trùng lặp'),
  })
  .strict();

export const ListPageGroupsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: CursorTokenSchema.optional(),
    q: z.string().trim().max(128).optional(),
  })
  .strict();

export function createBulkRouter({
  config,
  dbPool = null,
  queueAdapter = null,
  sessionResolver = null,
  graphClient = null,
  fetchImpl = null,
}) {
  const router = Router();
  const resolvedGraphClient =
    graphClient || createGraphClient({ config, fetchImpl: fetchImpl || globalThis.fetch });
  const resolvedResolver =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);
  const requireAuth = createRequireAuth({ config, sessionResolver: resolvedResolver });
  const requireCsrfAndOrigin = createRequireCsrfAndOrigin(config);
  const requireAdmin = requireRole('admin');

  // M5.1: POST /api/v1/bulk-posts
  router.post('/bulk-posts', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const rawIdempotencyKey = extractAndValidateIdempotencyKey(req);
      const body = parseWithSchema(BulkPostBodySchema, req.body || {});
      const result = await createBulkPost({
        dbPool,
        config,
        queueAdapter,
        graphClient: resolvedGraphClient,
        req,
        body,
        rawIdempotencyKey,
      });
      if (result.replayed) {
        res.setHeader('Idempotent-Replayed', 'true');
      }
      return res.status(result.statusCode).json(
        buildSuccessBody({
          dryRun: req.effectiveDryRun,
          requestId: req.requestId,
          data: result.data,
        })
      );
    } catch (err) {
      if (err?.idempotentReplayed) {
        res.setHeader('Idempotent-Replayed', 'true');
      }
      return next(err);
    }
  });

  // M5.2: GET /api/v1/page-groups
  router.get('/page-groups', requireAuth, async (req, res, next) => {
    try {
      const query = parseWithSchema(ListPageGroupsQuerySchema, req.query || {});
      const data = await listPageGroupsForUser({
        dbPool,
        user: req.user,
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

  // M5.3: GET /api/v1/page-groups/:groupId
  router.get('/page-groups/:groupId', requireAuth, async (req, res, next) => {
    try {
      const groupId = parseWithSchema(UuidParamSchema, req.params.groupId);
      const data = await getPageGroupDetailsForUser({
        dbPool,
        user: req.user,
        groupId,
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

  // M5.4: POST /api/v1/page-groups (`admin` only)
  router.post(
    '/page-groups',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const body = parseWithSchema(PageGroupBodySchema, req.body || {});
        const data = await createPageGroup({ dbPool, req, body });
        return res.status(201).json(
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

  // M5.5: PUT /api/v1/page-groups/:groupId (`admin` only)
  router.put(
    '/page-groups/:groupId',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const groupId = parseWithSchema(UuidParamSchema, req.params.groupId);
        const body = parseWithSchema(PageGroupBodySchema, req.body || {});
        const data = await updatePageGroup({ dbPool, req, groupId, body });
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

  // M5.6: DELETE /api/v1/page-groups/:groupId (`admin` only)
  router.delete(
    '/page-groups/:groupId',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const groupId = parseWithSchema(UuidParamSchema, req.params.groupId);
        const data = await deletePageGroup({ dbPool, req, groupId });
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
