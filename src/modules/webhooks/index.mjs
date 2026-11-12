/**
 * Module Webhooks Router (`/api/v1/webhooks` — Bước g.5)
 * - M7.1: GET  /api/v1/webhooks/facebook
 * - M7.2: POST /api/v1/webhooks/facebook (`express.raw` 1mb -> `req.rawBody` -> 32B `timingSafeEqual`)
 * - M7.5: POST /api/v1/webhooks/facebook/deauthorize
 * - M7.6: POST /api/v1/webhooks/facebook/data-deletion
 * - M7.7: GET  /api/v1/webhooks/facebook/data-deletion/:confirmationCode
 */

import express, { Router } from 'express';
import { z } from 'zod';
import { AppError, buildSuccessBody } from '../../common/errors.mjs';
import {
  getDataDeletionStatus,
  handleMetaDataDeletion,
  handleMetaDeauthorize,
  ingestFacebookWebhook,
  verifyWebhookSignature,
  verifyWebhookSubscription,
} from './service.mjs';

export const WebhookVerifyQuerySchema = z.object({
  'hub.mode': z.literal('subscribe'),
  'hub.verify_token': z.string().min(1).max(256),
  'hub.challenge': z.string().min(1).max(256),
});

export const WebhookPostBodySchema = z.object({
  object: z.literal('page'),
  entry: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        time: z.number().int().optional(),
        changes: z.array(z.record(z.string(), z.any())).optional(),
        messaging: z.array(z.record(z.string(), z.any())).optional(),
      })
    )
    .min(1)
    .max(100),
});

export const MetaSignedRequestBodySchema = z.object({
  signed_request: z.string().trim().min(16).max(8192),
});

const ConfirmationCodeSchema = z
  .string()
  .trim()
  .regex(/^[a-fA-F0-9]{16,64}$/, 'confirmationCode không hợp lệ');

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

export function createWebhooksRouter({ config, dbPool = null, queueAdapter = null }) {
  const router = Router();
  const rawBodyParser = express.raw({
    type: 'application/json',
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  });
  const callbackUrlEncoded = express.urlencoded({ extended: false, limit: '64kb' });
  const callbackJson = express.json({ limit: '64kb' });

  // M7.1: GET /api/v1/webhooks/facebook — trả về hub.challenge dạng text/plain thuần
  router.get('/facebook', (req, res, next) => {
    try {
      const q = parseWithSchema(WebhookVerifyQuerySchema, req.query || {});
      const challenge = verifyWebhookSubscription({
        config,
        mode: q['hub.mode'],
        verifyToken: q['hub.verify_token'],
        challenge: q['hub.challenge'],
      });
      return res.status(200).type('text/plain').send(challenge);
    } catch (err) {
      return next(err);
    }
  });

  // M7.2: POST /api/v1/webhooks/facebook — xác thực X-Hub-Signature-256 trước khi parse JSON
  router.post('/facebook', rawBodyParser, async (req, res, next) => {
    try {
      const rawBody = Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.isBuffer(req.body)
          ? req.body
          : null;

      verifyWebhookSignature({
        rawBody,
        signatureHeader: req.get('x-hub-signature-256'),
        appSecret: config.FB_APP_SECRET,
      });

      let parsedJson;
      try {
        parsedJson = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new AppError(400, 'VALIDATION_ERROR', 'Webhook payload không phải JSON hợp lệ');
      }

      const body = parseWithSchema(WebhookPostBodySchema, parsedJson);
      const data = await ingestFacebookWebhook({
        dbPool,
        queueAdapter,
        body,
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

  // M7.5: POST /api/v1/webhooks/facebook/deauthorize
  router.post(
    '/facebook/deauthorize',
    callbackUrlEncoded,
    callbackJson,
    async (req, res, next) => {
      try {
        const body = parseWithSchema(MetaSignedRequestBodySchema, req.body || {});
        const data = await handleMetaDeauthorize({
          dbPool,
          config,
          req,
          signedRequest: body.signed_request,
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

  // M7.6: POST /api/v1/webhooks/facebook/data-deletion (trả { url, confirmation_code } theo chuẩn Meta)
  router.post(
    '/facebook/data-deletion',
    callbackUrlEncoded,
    callbackJson,
    async (req, res, next) => {
      try {
        const body = parseWithSchema(MetaSignedRequestBodySchema, req.body || {});
        const result = await handleMetaDataDeletion({
          dbPool,
          config,
          req,
          signedRequest: body.signed_request,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    }
  );

  // M7.7: GET /api/v1/webhooks/facebook/data-deletion/:confirmationCode
  router.get('/facebook/data-deletion/:confirmationCode', async (req, res, next) => {
    try {
      const confirmationCode = parseWithSchema(
        ConfirmationCodeSchema,
        req.params.confirmationCode
      );
      const data = await getDataDeletionStatus({ dbPool, confirmationCode });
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
