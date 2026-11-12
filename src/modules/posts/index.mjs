/**
 * Module Posts Router (`/api/v1/posts`, `/api/v1/post-targets`, `/api/v1/recurring-schedules`)
 * - Đợt 2 (Module 2 — P0):
 *   + M2.1: POST   /api/v1/posts
 *   + M2.2: GET    /api/v1/posts
 *   + M2.3: GET    /api/v1/posts/:postId
 *   + M2.4: GET    /api/v1/post-targets/:targetId
 *   + M2.5: PATCH  /api/v1/posts/:postId
 *   + M2.6: DELETE /api/v1/posts/:postId
 *   + M2.7: POST   /api/v1/posts/:postId/publish-now
 *   + M2.8: POST   /api/v1/post-targets/:targetId/retry
 * - Các endpoint schedule / cancel / recurring-schedules giữ `501 NOT_IMPLEMENTED` cho Đợt 4.
 */

import { Router } from 'express';
import { z } from 'zod';
import { AppError, buildSuccessBody } from '../../common/errors.mjs';
import { extractAndValidateIdempotencyKey } from '../../common/idempotency.mjs';
import { createGraphClient } from '../../infra/graph-client.mjs';
import {
  createRequireAuth,
  createRequireCsrfAndOrigin,
} from '../../middleware/security.mjs';
import { createDbSessionResolver } from '../auth/index.mjs';
import {
  createPost,
  deletePostForUser,
  getPostDetailsForUser,
  getPostTargetDetailsForUser,
  listPostsForUser,
  publishPostNow,
  retryPostTarget,
  updatePostForUser,
} from './service.mjs';

const hasUniqueElements = (arr) => new Set(arr).size === arr.length;

const HttpOrHttpsUrlSchema = z
  .string()
  .trim()
  .url()
  .max(2048)
  .refine((u) => {
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'URL chỉ được phép sử dụng giao thức http:// hoặc https://');

const StrictQueryBooleanSchema = z
  .enum(['true', 'false'])
  .transform((val) => val === 'true');

const CursorTokenSchema = z
  .string()
  .trim()
  .min(16)
  .max(512)
  .refine((token) => {
    try {
      const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
      return (
        typeof decoded === 'object' &&
        decoded !== null &&
        typeof decoded.created_at === 'string' &&
        !Number.isNaN(Date.parse(decoded.created_at)) &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          decoded.id
        )
      );
    } catch {
      return false;
    }
  }, 'Cursor phân trang không hợp lệ');

const RequestDryRunFieldSchema = z
  .literal(true, {
    errorMap: () => ({
      message: 'Request chỉ được phép truyền dry_run=true; đăng thật chỉ khi DRY_RUN=false trên server',
    }),
  })
  .optional();

export function validatePostContentFields(val, ctx) {
  if (!hasUniqueElements(val.media_asset_ids)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['media_asset_ids'],
      message: 'Danh sách media_asset_ids không được chứa phần tử trùng lặp',
    });
  }
  if (val.post_type === 'text') {
    if (val.base_message.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['base_message'],
        message: 'Bài text bắt buộc có base_message',
      });
    }
    if (val.link_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['link_url'],
        message: 'Bài text không được có link_url (hãy chọn post_type=link)',
      });
    }
    if (val.media_asset_ids.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['media_asset_ids'],
        message: 'Bài text không đính kèm media_asset_ids',
      });
    }
  } else if (val.post_type === 'link') {
    if (!val.link_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['link_url'],
        message: 'Bài link bắt buộc có link_url',
      });
    }
    if (val.media_asset_ids.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['media_asset_ids'],
        message: 'Bài link không đính kèm media_asset_ids',
      });
    }
  } else if (val.post_type === 'photo') {
    if (val.link_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['link_url'],
        message: 'Bài photo không dùng trường link_url riêng',
      });
    }
    if (val.media_asset_ids.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['media_asset_ids'],
        message: 'Bài photo đơn bắt buộc có đúng 1 media_asset_id (loại image)',
      });
    }
  } else if (val.post_type === 'multi_photo') {
    if (val.link_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['link_url'],
        message: 'Bài multi_photo không dùng trường link_url riêng',
      });
    }
    if (val.media_asset_ids.length < 2 || val.media_asset_ids.length > 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['media_asset_ids'],
        message: 'Bài multi_photo cần từ 2 đến 10 media_asset_ids (loại image)',
      });
    }
  } else if (val.post_type === 'video') {
    if (val.link_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['link_url'],
        message: 'Bài video không dùng trường link_url riêng',
      });
    }
    if (val.media_asset_ids.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['media_asset_ids'],
        message: 'Bài video bắt buộc có đúng 1 media_asset_id (loại video)',
      });
    }
  }
}

export const CreatePostBodySchema = z
  .object({
    title: z.string().trim().max(255).optional(),
    post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']),
    base_message: z.string().trim().max(63206).default(''),
    link_url: HttpOrHttpsUrlSchema.optional(),
    media_asset_ids: z.array(z.string().uuid()).max(10).default([]),
    dedup_window_hours: z.number().int().min(0).max(720).default(24),
    dry_run: RequestDryRunFieldSchema,
    targets: z
      .array(
        z
          .object({
            page_id: z.string().uuid(),
            variant_message: z.string().trim().min(1).max(63206).optional(),
          })
          .strict()
      )
      .max(50)
      .refine(
        (items) => hasUniqueElements(items.map((i) => i.page_id)),
        'Danh sách targets không được trùng page_id'
      )
      .default([]),
  })
  .strict()
  .superRefine((val, ctx) => {
    validatePostContentFields(val, ctx);
  });

export const UpdatePostBodySchema = z
  .object({
    title: z.string().trim().max(255).nullable().optional(),
    post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']).optional(),
    base_message: z.string().trim().max(63206).optional(),
    link_url: HttpOrHttpsUrlSchema.nullable().optional(),
    media_asset_ids: z
      .array(z.string().uuid())
      .max(10)
      .refine(hasUniqueElements, 'media_asset_ids không được trùng lặp')
      .optional(),
    dedup_window_hours: z.number().int().min(0).max(720).optional(),
    targets: z
      .array(
        z
          .object({
            page_id: z.string().uuid(),
            variant_message: z.string().trim().min(1).max(63206).optional(),
          })
          .strict()
      )
      .max(50)
      .refine(
        (items) => hasUniqueElements(items.map((i) => i.page_id)),
        'targets không được trùng page_id'
      )
      .optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, 'Cần truyền ít nhất 1 trường để cập nhật');

export const ListPostsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: CursorTokenSchema.optional(),
    status: z
      .enum(['draft', 'scheduled', 'processing', 'completed', 'partial_failed', 'failed', 'cancelled'])
      .optional(),
    page_id: z.string().uuid().optional(),
    include_dry_run: z
      .enum(['true', 'false'])
      .default('false')
      .transform((val) => val === 'true'),
  })
  .strict();

export const PublishNowBodySchema = z
  .object({
    dry_run: RequestDryRunFieldSchema,
    stagger_delay_sec: z.number().int().min(0).max(3600).default(0),
    jitter_max_sec: z.number().int().min(0).max(600).default(0),
  })
  .strict();

const UuidParamSchema = z.string().uuid('ID phải là UUID hợp lệ');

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

export function createPostsRouter({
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
  const resolvedSessionFn =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);

  const requireAuth = createRequireAuth({
    config,
    sessionResolver: resolvedSessionFn,
  });
  const requireCsrfAndOrigin = createRequireCsrfAndOrigin(config);

  // M2.1: POST /api/v1/posts
  router.post('/posts', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const rawIdempotencyKey = extractAndValidateIdempotencyKey(req);
      const body = parseWithSchema(CreatePostBodySchema, req.body || {});
      const result = await createPost({
        dbPool,
        config,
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

  // M2.2: GET /api/v1/posts
  router.get('/posts', requireAuth, async (req, res, next) => {
    try {
      const query = parseWithSchema(ListPostsQuerySchema, req.query || {});
      const data = await listPostsForUser({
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

  // M2.3: GET /api/v1/posts/:postId
  router.get('/posts/:postId', requireAuth, async (req, res, next) => {
    try {
      const postId = parseWithSchema(UuidParamSchema, req.params.postId);
      const data = await getPostDetailsForUser({
        dbPool,
        user: req.user,
        postId,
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

  // M2.4: GET /api/v1/post-targets/:targetId
  router.get('/post-targets/:targetId', requireAuth, async (req, res, next) => {
    try {
      const targetId = parseWithSchema(UuidParamSchema, req.params.targetId);
      const data = await getPostTargetDetailsForUser({
        dbPool,
        user: req.user,
        targetId,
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

  // M2.5: PATCH /api/v1/posts/:postId
  router.patch('/posts/:postId', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const postId = parseWithSchema(UuidParamSchema, req.params.postId);
      const patch = parseWithSchema(UpdatePostBodySchema, req.body || {});
      const data = await updatePostForUser({
        dbPool,
        config,
        req,
        postId,
        patch,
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

  // M2.6: DELETE /api/v1/posts/:postId
  router.delete('/posts/:postId', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const postId = parseWithSchema(UuidParamSchema, req.params.postId);
      const data = await deletePostForUser({
        dbPool,
        req,
        postId,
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

  // M2.7: POST /api/v1/posts/:postId/publish-now
  router.post(
    '/posts/:postId/publish-now',
    requireAuth,
    requireCsrfAndOrigin,
    async (req, res, next) => {
      try {
        const rawIdempotencyKey = extractAndValidateIdempotencyKey(req);
        const postId = parseWithSchema(UuidParamSchema, req.params.postId);
        const body = parseWithSchema(PublishNowBodySchema, req.body || {});
        const result = await publishPostNow({
          dbPool,
          config,
          queueAdapter,
          req,
          postId,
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
    }
  );

  // M2.8: POST /api/v1/post-targets/:targetId/retry
  router.post(
    '/post-targets/:targetId/retry',
    requireAuth,
    requireCsrfAndOrigin,
    async (req, res, next) => {
      try {
        const targetId = parseWithSchema(UuidParamSchema, req.params.targetId);
        const data = await retryPostTarget({
          dbPool,
          config,
          graphClient: resolvedGraphClient,
          queueAdapter,
          req,
          targetId,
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

  const notImplemented = (_req, _res, next) =>
    next(new AppError(501, 'NOT_IMPLEMENTED', 'Endpoint schedule/cancel/recurring sẽ được cài đặt ở Đợt 4'));

  router.post('/posts/:postId/schedule', notImplemented);
  router.post('/posts/:postId/cancel', notImplemented);
  router.post('/post-targets/:targetId/cancel', notImplemented);

  router.get('/recurring-schedules', notImplemented);
  router.get('/recurring-schedules/:scheduleId', notImplemented);
  router.post('/recurring-schedules', notImplemented);
  router.patch('/recurring-schedules/:scheduleId', notImplemented);
  router.delete('/recurring-schedules/:scheduleId', notImplemented);

  return { router, queueAdapter };
}
