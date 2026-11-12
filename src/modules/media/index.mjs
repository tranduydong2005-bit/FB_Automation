/**
 * Module Media Router (`/api/v1/media`)
 * - M3.1: POST   /api/v1/media/upload
 * - M3.2: POST   /api/v1/media/from-url
 * - M3.3: GET    /api/v1/media
 * - M3.4: GET    /api/v1/media/:mediaId
 * - M3.5: DELETE /api/v1/media/:mediaId
 */

import dns from 'node:dns';
import { Router } from 'express';
import { z } from 'zod';
import { AppError, buildSuccessBody } from '../../common/errors.mjs';
import {
  createProtectedMediaUploadChain,
  createRequireAuth,
  createRequireCsrfAndOrigin,
} from '../../middleware/security.mjs';
import { createDbSessionResolver } from '../auth/index.mjs';
import {
  createMediaFromUpload,
  createMediaFromUrl,
  deleteMediaForUser,
  getMediaDetailsForUser,
  listMediaForUser,
} from './service.mjs';

const UuidParamSchema = z.string().uuid('ID media không đúng định dạng UUID');

const MediaFromUrlBodySchema = z
  .object({
    media_type: z.enum(['image', 'video']),
    remote_url: z
      .string()
      .trim()
      .url()
      .max(2048)
      .refine((u) => {
        try {
          const parsed = new URL(u);
          return (
            parsed.protocol === 'https:' &&
            (parsed.port === '' || parsed.port === '443') &&
            parsed.username === '' &&
            parsed.password === ''
          );
        } catch {
          return false;
        }
      }, 'Chỉ chấp nhận URL HTTPS trên cổng chuẩn 443 và không chứa thông tin xác thực trong URL'),
    mime_type: z.enum([
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'video/mp4',
      'video/quicktime',
    ]),
  })
  .strict()
  .refine(
    (v) =>
      (v.media_type === 'image' && v.mime_type.startsWith('image/')) ||
      (v.media_type === 'video' && v.mime_type.startsWith('video/')),
    'mime_type phải khớp với media_type (image/* hoặc video/*)'
  );

const ListMediaQuerySchema = z
  .object({
    media_type: z.enum(['image', 'video']).optional(),
    status: z.enum(['ready', 'archived', 'deleted']).optional(),
    cursor: z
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
            typeof decoded.id === 'string' &&
            z.string().uuid().safeParse(decoded.id).success
          );
        } catch {
          return false;
        }
      }, 'Cursor phân trang không hợp lệ')
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

function parseWithSchema(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Dữ liệu đầu vào không hợp lệ', {
      issues: result.error.issues,
    });
  }
  return result.data;
}

export function createMediaRouter({
  config,
  dbPool,
  sessionResolver = null,
  fetchImpl = globalThis.fetch,
  dnsLookup = dns.promises.lookup,
}) {
  const router = Router();
  const resolvedResolver =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);
  const requireAuth = createRequireAuth({ config, sessionResolver: resolvedResolver });
  const requireCsrfAndOrigin = createRequireCsrfAndOrigin(config);
  const protectedUploadChain = createProtectedMediaUploadChain({
    config,
    sessionResolver: resolvedResolver,
    rateLimitMax: 20,
  });

  // M3.1: POST /api/v1/media/upload
  router.post('/upload', ...protectedUploadChain, async (req, res, next) => {
    try {
      const data = await createMediaFromUpload({ dbPool, config, req });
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

  // M3.2: POST /api/v1/media/from-url
  router.post('/from-url', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const body = parseWithSchema(MediaFromUrlBodySchema, req.body || {});
      const data = await createMediaFromUrl({
        dbPool,
        config,
        req,
        body,
        fetchImpl,
        dnsLookup,
      });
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

  // M3.3: GET /api/v1/media
  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const query = parseWithSchema(ListMediaQuerySchema, req.query || {});
      const data = await listMediaForUser({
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

  // M3.4: GET /api/v1/media/:mediaId
  router.get('/:mediaId', requireAuth, async (req, res, next) => {
    try {
      const mediaId = parseWithSchema(UuidParamSchema, req.params.mediaId);
      const data = await getMediaDetailsForUser({
        dbPool,
        user: req.user,
        mediaId,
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

  // M3.5: DELETE /api/v1/media/:mediaId
  router.delete('/:mediaId', requireAuth, requireCsrfAndOrigin, async (req, res, next) => {
    try {
      const mediaId = parseWithSchema(UuidParamSchema, req.params.mediaId);
      const data = await deleteMediaForUser({
        dbPool,
        config,
        req,
        mediaId,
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

  return { router };
}
