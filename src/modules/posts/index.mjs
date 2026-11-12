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
  cancelPostTargets,
  cancelSinglePostTarget,
  createPost,
  deletePostForUser,
  getPostDetailsForUser,
  getPostTargetDetailsForUser,
  listPostsForUser,
  publishPostNow,
  retryPostTarget,
  schedulePost,
  updatePostForUser,
} from './service.mjs';
import {
  createRecurringSchedule,
  deleteRecurringScheduleForUser,
  getRecurringScheduleDetailsForUser,
  listRecurringSchedulesForUser,
  updateRecurringScheduleForUser,
} from './recurring.mjs';

export const hasUniqueElements = (arr) => new Set(arr).size === arr.length;

export const HttpOrHttpsUrlSchema = z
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

export const CursorTokenSchema = z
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

export const RequestDryRunFieldSchema = z
  .literal(true, {
    errorMap: () => ({
      message: 'Request chỉ được phép truyền dry_run=true; đăng thật chỉ khi DRY_RUN=false trên server',
    }),
  })
  .optional();

export const TimezoneAsiaHoChiMinhSchema = z
  .literal('Asia/Ho_Chi_Minh')
  .default('Asia/Ho_Chi_Minh');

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

export const SchedulePostBodySchema = z
  .object({
    schedule_mode: z.enum(['internal', 'fb_native']).default('internal'),
    scheduled_at: z.string().datetime({ offset: true }),
    timezone: TimezoneAsiaHoChiMinhSchema,
    stagger_delay_sec: z.number().int().min(0).max(3600).default(0),
    jitter_max_sec: z.number().int().min(0).max(600).default(0),
    dry_run: RequestDryRunFieldSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    const targetMs = Date.parse(val.scheduled_at);
    const nowMs = Date.now();
    if (val.schedule_mode === 'fb_native') {
      const minMs = nowMs + 10 * 60 * 1000;
      const maxMs = nowMs + 30 * 24 * 60 * 60 * 1000;
      if (targetMs < minMs || targetMs > maxMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['scheduled_at'],
          message:
            'Khi dùng schedule_mode=fb_native, scheduled_at phải cách hiện tại từ 10 phút đến 30 ngày',
        });
      }
    } else if (targetMs <= nowMs + 30 * 1000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scheduled_at'],
        message: 'Thời gian hẹn giờ phải lớn hơn thời điểm hiện tại ít nhất 30 giây',
      });
    }
  });

export const CreateRecurringScheduleBodySchema = z
  .object({
    title: z.string().trim().min(2).max(255),
    post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']),
    base_message: z.string().trim().max(63206).default(''),
    link_url: HttpOrHttpsUrlSchema.optional(),
    media_asset_ids: z.array(z.string().uuid()).max(10).default([]),
    frequency: z.enum(['daily', 'weekly']),
    days_of_week: z
      .array(z.number().int().min(1).max(7))
      .max(7)
      .refine(hasUniqueElements, 'days_of_week không được chứa ngày trùng lặp')
      .default([]),
    time_of_day: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'Định dạng HH:mm hoặc HH:mm:ss'),
    timezone: TimezoneAsiaHoChiMinhSchema,
    start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    stagger_delay_sec: z.number().int().min(0).max(3600).default(60),
    jitter_max_sec: z.number().int().min(0).max(600).default(30),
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
    dry_run: RequestDryRunFieldSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    validatePostContentFields(val, ctx);

    if (val.target_page_ids.length === 0 && val.target_group_ids.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target_page_ids'],
        message: 'Phải chọn ít nhất 1 target_page_ids hoặc 1 target_group_ids',
      });
    }
    if (val.frequency === 'daily' && val.days_of_week.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['days_of_week'],
        message: 'Khi frequency=daily, mảng days_of_week bắt buộc phải để rỗng ([])',
      });
    }
    if (val.frequency === 'weekly' && val.days_of_week.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['days_of_week'],
        message: 'Khi frequency=weekly, bắt buộc chọn ít nhất 1 ngày trong days_of_week (1..7)',
      });
    }
    if (val.end_date && val.end_date < val.start_date) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end_date'],
        message: 'end_date phải lớn hơn hoặc bằng start_date',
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
  });

export const UpdateRecurringScheduleBodySchema = z
  .object({
    title: z.string().trim().min(2).max(255).optional(),
    base_message: z.string().trim().max(63206).optional(),
    link_url: HttpOrHttpsUrlSchema.nullable().optional(),
    media_asset_ids: z.array(z.string().uuid()).max(10).refine(hasUniqueElements).optional(),
    frequency: z.enum(['daily', 'weekly']).optional(),
    days_of_week: z.array(z.number().int().min(1).max(7)).max(7).refine(hasUniqueElements).optional(),
    time_of_day: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/).optional(),
    start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    stagger_delay_sec: z.number().int().min(0).max(3600).optional(),
    jitter_max_sec: z.number().int().min(0).max(600).optional(),
    target_page_ids: z.array(z.string().uuid()).max(50).refine(hasUniqueElements).optional(),
    target_group_ids: z.array(z.string().uuid()).max(20).refine(hasUniqueElements).optional(),
    page_variants: z.record(z.string().uuid(), z.string().trim().min(1).max(63206)).optional(),
    is_active: z.boolean().optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, 'Cần truyền ít nhất 1 trường để cập nhật');

export const ListRecurringSchedulesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: CursorTokenSchema.optional(),
    is_active: StrictQueryBooleanSchema.optional(),
  })
  .strict();

export const UuidParamSchema = z.string().uuid('ID phải là UUID hợp lệ');

export function parseWithSchema(schema, payload) {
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

  // M4.1: POST /api/v1/posts/:postId/schedule
  router.post(
    '/posts/:postId/schedule',
    requireAuth,
    requireCsrfAndOrigin,
    async (req, res, next) => {
      try {
        const rawIdempotencyKey = extractAndValidateIdempotencyKey(req);
        const postId = parseWithSchema(UuidParamSchema, req.params.postId);
        const body = parseWithSchema(SchedulePostBodySchema, req.body || {});
        const result = await schedulePost({
          dbPool,
          config,
          queueAdapter,
          graphClient: resolvedGraphClient,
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

  // M4.2: POST /api/v1/posts/:postId/cancel
  router.post(
    '/posts/:postId/cancel',
    requireAuth,
    requireCsrfAndOrigin,
    async (req, res, next) => {
      try {
        const postId = parseWithSchema(UuidParamSchema, req.params.postId);
        const data = await cancelPostTargets({
          dbPool,
          config,
          queueAdapter,
          graphClient: resolvedGraphClient,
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
    }
  );

  // POST /api/v1/post-targets/:targetId/cancel
  router.post(
    '/post-targets/:targetId/cancel',
    requireAuth,
    requireCsrfAndOrigin,
    async (req, res, next) => {
      try {
        const targetId = parseWithSchema(UuidParamSchema, req.params.targetId);
        const data = await cancelSinglePostTarget({
          dbPool,
          config,
          queueAdapter,
          graphClient: resolvedGraphClient,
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

  // M4.3: GET /api/v1/recurring-schedules
  router.get('/recurring-schedules', requireAuth, async (req, res, next) => {
    try {
      const query = parseWithSchema(ListRecurringSchedulesQuerySchema, req.query || {});
      const data = await listRecurringSchedulesForUser({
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

  // M4.4: GET /api/v1/recurring-schedules/:scheduleId
  router.get('/recurring-schedules/:scheduleId', requireAuth, async (req, res, next) => {
    try {
      const scheduleId = parseWithSchema(UuidParamSchema, req.params.scheduleId);
      const data = await getRecurringScheduleDetailsForUser({
        dbPool,
        user: req.user,
        scheduleId,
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

  // M4.5: POST /api/v1/recurring-schedules
  router.post('/recurring-schedules', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const rawIdempotencyKey = extractAndValidateIdempotencyKey(req);
      const body = parseWithSchema(CreateRecurringScheduleBodySchema, req.body || {});
      const result = await createRecurringSchedule({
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

  // M4.6: PATCH /api/v1/recurring-schedules/:scheduleId
  router.patch(
    '/recurring-schedules/:scheduleId',
    requireAuth,
    requireCsrfAndOrigin,
    async (req, res, next) => {
      try {
        const scheduleId = parseWithSchema(UuidParamSchema, req.params.scheduleId);
        const body = parseWithSchema(UpdateRecurringScheduleBodySchema, req.body || {});
        const data = await updateRecurringScheduleForUser({
          dbPool,
          config,
          req,
          scheduleId,
          patch: body,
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

  // M4.7: DELETE /api/v1/recurring-schedules/:scheduleId
  router.delete(
    '/recurring-schedules/:scheduleId',
    requireAuth,
    requireCsrfAndOrigin,
    async (req, res, next) => {
      try {
        const scheduleId = parseWithSchema(UuidParamSchema, req.params.scheduleId);
        const data = await deleteRecurringScheduleForUser({
          dbPool,
          req,
          scheduleId,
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
