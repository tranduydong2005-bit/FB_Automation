/**
 * Module Users Router (`/api/v1/users` — Bước g.6, chỉ Admin)
 * - M8.1: GET  /api/v1/users
 * - M8.2: POST /api/v1/users
 * - M8.3: PATCH /api/v1/users/:userId
 * - M8.4: POST /api/v1/users/:userId/unlock
 * - M8.5: GET  /api/v1/users/:userId/page-permissions
 * - M8.6: PUT  /api/v1/users/:userId/page-permissions
 * - M8.7: POST /api/v1/users/:userId/revoke-sessions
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
import {
  createUserAccount,
  getUserPagePermissions,
  listUsers,
  revokeUserSessionsByAdmin,
  setUserPagePermissions,
  unlockUserAccount,
  updateUserAccount,
} from './service.mjs';

const UuidSchema = z.string().uuid('userId phải là UUID hợp lệ');
const hasUniqueElements = (arr) => new Set(arr).size === arr.length;

export const ListUsersQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().trim().min(8).max(512).optional(),
    role: z.enum(['admin', 'sub_user']).optional(),
    is_active: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    search: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export const CreateUserBodySchema = z
  .object({
    email: z.string().trim().toLowerCase().email('Email không hợp lệ').max(255),
    password: z
      .string()
      .min(10, 'Mật khẩu tối thiểu 10 ký tự')
      .max(128)
      .regex(/[A-Z]/, 'Phải có ít nhất 1 chữ hoa')
      .regex(/[a-z]/, 'Phải có ít nhất 1 chữ thường')
      .regex(/[0-9]/, 'Phải có ít nhất 1 chữ số'),
    full_name: z.string().trim().min(2).max(255),
    role: z.enum(['admin', 'sub_user']).default('sub_user'),
  })
  .strict();

export const UpdateUserBodySchema = z
  .object({
    full_name: z.string().trim().min(2).max(255).optional(),
    password: z
      .string()
      .min(10)
      .max(128)
      .regex(/[A-Z]/)
      .regex(/[a-z]/)
      .regex(/[0-9]/)
      .optional(),
    is_active: z.boolean().optional(),
    role: z.enum(['admin', 'sub_user']).optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, 'Cần ít nhất 1 trường để cập nhật');

export const SetUserPagePermissionsBodySchema = z
  .object({
    permissions: z
      .array(
        z
          .object({
            page_id: z.string().uuid(),
            can_create_post: z.boolean().default(false),
            can_schedule_post: z.boolean().default(false),
            can_publish_now: z.boolean().default(false),
            can_view_insights: z.boolean().default(false),
          })
          .strict()
      )
      .max(500)
      .refine(
        (items) => hasUniqueElements(items.map((i) => i.page_id)),
        'Danh sách permissions không được trùng page_id'
      ),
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

export function createUsersRouter({ config, dbPool = null, sessionResolver = null }) {
  const router = Router();
  const resolvedSessionFn =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);

  const requireAuth = createRequireAuth({
    config,
    sessionResolver: resolvedSessionFn,
  });
  const requireCsrfAndOrigin = createRequireCsrfAndOrigin(config);
  const requireAdmin = requireRole('admin');

  // M8.1: GET /api/v1/users
  router.get('/', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const query = parseWithSchema(ListUsersQuerySchema, req.query || {});
      const data = await listUsers({ dbPool, query });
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

  // M8.2: POST /api/v1/users
  router.post('/', requireAuth, requireCsrfAndOrigin, requireAdmin, async (req, res, next) => {
    try {
      const body = parseWithSchema(CreateUserBodySchema, req.body);
      const data = await createUserAccount({ dbPool, req, body });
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
  });

  // M8.3: PATCH /api/v1/users/:userId
  router.patch('/:userId', requireAuth, requireCsrfAndOrigin, requireAdmin, async (req, res, next) => {
    try {
      const userId = parseWithSchema(UuidSchema, req.params.userId);
      const patch = parseWithSchema(UpdateUserBodySchema, req.body);
      const data = await updateUserAccount({ dbPool, req, userId, patch });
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

  // M8.4: POST /api/v1/users/:userId/unlock
  router.post(
    '/:userId/unlock',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const userId = parseWithSchema(UuidSchema, req.params.userId);
        const data = await unlockUserAccount({ dbPool, req, userId });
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

  // M8.5: GET /api/v1/users/:userId/page-permissions
  router.get('/:userId/page-permissions', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const userId = parseWithSchema(UuidSchema, req.params.userId);
      const data = await getUserPagePermissions({ dbPool, userId });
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

  // M8.6: PUT /api/v1/users/:userId/page-permissions
  router.put(
    '/:userId/page-permissions',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const userId = parseWithSchema(UuidSchema, req.params.userId);
        const body = parseWithSchema(SetUserPagePermissionsBodySchema, req.body);
        const data = await setUserPagePermissions({
          dbPool,
          req,
          userId,
          permissions: body.permissions,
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

  // M8.7: POST /api/v1/users/:userId/revoke-sessions
  router.post(
    '/:userId/revoke-sessions',
    requireAuth,
    requireCsrfAndOrigin,
    requireAdmin,
    async (req, res, next) => {
      try {
        const userId = parseWithSchema(UuidSchema, req.params.userId);
        const data = await revokeUserSessionsByAdmin({ dbPool, req, userId });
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
