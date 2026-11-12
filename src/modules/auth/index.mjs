/**
 * Module Auth Router (`/api/v1/auth`)
 * - M1.1: POST /api/v1/auth/login
 * - M1.2: POST /api/v1/auth/logout
 * - M1.3: GET /api/v1/auth/me
 * - M1.4: PATCH /api/v1/auth/password
 */

import { Router } from 'express';
import { z } from 'zod';
import { AppError, buildSuccessBody } from '../../common/errors.mjs';
import {
  createRateLimiter,
  createRequireAuth,
  createRequireCsrfAndOrigin,
  extractRequestOrigin,
} from '../../middleware/security.mjs';
import {
  changeOwnPassword,
  createDbSessionResolver,
  getCurrentAuthProfile,
  listOwnActiveSessions,
  loginWithPassword,
  logoutCurrentSession,
  revokeAllOwnSessions,
  revokeSingleOwnSession,
} from './service.mjs';

const SessionUuidParamSchema = z.string().uuid('sessionId phải là UUID hợp lệ');

export { createDbSessionResolver } from './service.mjs';

export const LoginBodySchema = z
  .object({
    email: z.string().trim().toLowerCase().email('Email không hợp lệ').max(255),
    password: z.string().min(1, 'Mật khẩu không được rỗng').max(200),
  })
  .strict();

export const ChangeOwnPasswordBodySchema = z
  .object({
    current_password: z.string().min(1, 'Mật khẩu hiện tại là bắt buộc').max(200),
    new_password: z
      .string()
      .min(12, 'Mật khẩu mới phải có tối thiểu 12 ký tự')
      .max(128, 'Mật khẩu mới tối đa 128 ký tự'),
  })
  .strict();

function parseWithSchema(schema, payload) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      result.error.issues.map((i) => ({ path: i.path, message: i.message }))
    );
  }
  return result.data;
}

export function createAuthRouter({ config, dbPool = null, sessionResolver = null }) {
  const router = Router();
  const resolvedSessionFn =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);

  const requireAuth = createRequireAuth({
    config,
    sessionResolver: resolvedSessionFn,
  });
  const requireCsrfAndOrigin = createRequireCsrfAndOrigin(config);
  const allowedOrigins = new Set(config.CORS_ALLOWED_ORIGINS);
  const loginRateLimiter = createRateLimiter({
    bucket: 'auth_login',
    keyBy: 'ip',
    maxRequests: 20,
    windowMs: 60_000,
  });

  // M1.1: POST /api/v1/auth/login (bỏ min(8) mật khẩu, kiểm tra Origin/Referer, không có ngoại lệ X-Client-Type: api)
  router.post('/login', loginRateLimiter, async (req, res, next) => {
    try {
      const requestOrigin = extractRequestOrigin(req);
      if (!requestOrigin) {
        if (config.NODE_ENV === 'production') {
          throw new AppError(
            403,
            'ORIGIN_REQUIRED',
            'Production bắt buộc có header Origin hoặc Referer hợp lệ khi đăng nhập'
          );
        }
      } else if (!allowedOrigins.has(requestOrigin)) {
        throw new AppError(
          403,
          'CORS_ORIGIN_DENIED',
          'Origin hoặc Referer không khớp với CORS_ALLOWED_ORIGINS'
        );
      }

      const body = parseWithSchema(LoginBodySchema, req.body);
      const data = await loginWithPassword({
        dbPool,
        config,
        req,
        res,
        email: body.email,
        password: body.password,
        requestOrigin,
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

  // M1.2: POST /api/v1/auth/logout
  router.post('/logout', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const data = await logoutCurrentSession({ dbPool, config, req, res });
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

  // M1.3: GET /api/v1/auth/me
  router.get('/me', requireAuth, async (req, res, next) => {
    try {
      const data = await getCurrentAuthProfile({ dbPool, config, req });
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

  // M1.4: PATCH /api/v1/auth/password
  router.patch('/password', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const body = parseWithSchema(ChangeOwnPasswordBodySchema, req.body);
      const data = await changeOwnPassword({
        dbPool,
        config,
        req,
        res,
        currentPassword: body.current_password,
        newPassword: body.new_password,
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

  // M8.9: GET /api/v1/auth/sessions
  router.get('/sessions', requireAuth, async (req, res, next) => {
    try {
      const data = await listOwnActiveSessions({ dbPool, config, req });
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

  // M8.8: POST /api/v1/auth/sessions/revoke-all
  router.post('/sessions/revoke-all', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const data = await revokeAllOwnSessions({ dbPool, config, req, res });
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

  // M8.10: DELETE /api/v1/auth/sessions/:sessionId
  router.delete('/sessions/:sessionId', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const sessionId = parseWithSchema(SessionUuidParamSchema, req.params.sessionId);
      const data = await revokeSingleOwnSession({
        dbPool,
        config,
        req,
        res,
        sessionId,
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

  return { router, config, sessionResolver: resolvedSessionFn };
}
