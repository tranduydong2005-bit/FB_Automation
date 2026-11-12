/**
 * Express Application Factory (`src/app.mjs`)
 * - Gắn request_id, CORS allowlist chặt chẽ, body parser giới hạn 256kb (webhooks dùng raw 1mb riêng).
 * - Endpoint `/api/v1/health` và `/api/v1/ready` theo đúng đặc tả.
 * - Đăng ký đủ 11 module: auth, oauth, pages, posts, media, bulk, insights, webhooks, users, alerts, audit.
 * - Định dạng phản hồi & lỗi thống nhất có `ok`, `dry_run`, `request_id`.
 */

import express from 'express';
import { AppError, buildSuccessBody } from './common/errors.mjs';
import {
  corsAllowlistMiddleware,
  createRateLimiter,
  errorHandler,
  notFoundHandler,
  requestContextMiddleware,
} from './middleware/security.mjs';
import { createAlertsRouter } from './modules/alerts/index.mjs';
import { createAuditRouter } from './modules/audit/index.mjs';
import { createAuthRouter, createDbSessionResolver } from './modules/auth/index.mjs';
import { createBulkRouter } from './modules/bulk/index.mjs';
import { createInsightsRouter } from './modules/insights/index.mjs';
import { createMediaRouter } from './modules/media/index.mjs';
import { createOauthRouter } from './modules/oauth/index.mjs';
import { createPagesRouter } from './modules/pages/index.mjs';
import { createPostsRouter } from './modules/posts/index.mjs';
import { createUsersRouter } from './modules/users/index.mjs';
import { createWebhooksRouter } from './modules/webhooks/index.mjs';

export function createApp({
  config,
  dbPool = null,
  queueAdapter = null,
  sessionResolver = null,
  graphClient = null,
  fetchImpl = undefined,
  dnsLookup = undefined,
}) {
  const app = express();
  app.disable('x-powered-by');

  if (config.TRUST_PROXY) {
    app.set('trust proxy', 1);
  }

  // 1. Request Context (request_id + dry_run)
  app.use(requestContextMiddleware(config));

  // 2. CORS Allowlist chặt chẽ
  app.use(corsAllowlistMiddleware(config));

  // 3. Health & Readiness Probes (M0.1 & M0.2 — public, chạy trước IP rate limit)
  app.get('/api/v1/health', (req, res) => {
    return res.status(200).json(
      buildSuccessBody({
        dryRun: req.effectiveDryRun,
        requestId: req.requestId,
        data: { status: 'alive' },
      })
    );
  });

  app.get('/api/v1/ready', async (req, res, next) => {
    try {
      if (!dbPool || !queueAdapter) {
        throw new AppError(
          503,
          'SERVICE_NOT_READY',
          'Kết nối PostgreSQL hoặc pg-boss chưa được khởi tạo'
        );
      }

      await dbPool.query('SELECT 1');
      await queueAdapter.checkReady();

      return res.status(200).json(
        buildSuccessBody({
          dryRun: req.effectiveDryRun,
          requestId: req.requestId,
          data: {
            status: 'ready',
            database: 'ok',
            queue: 'ok',
          },
        })
      );
    } catch (err) {
      if (err instanceof AppError) {
        return next(err);
      }
      return next(
        new AppError(
          503,
          'SERVICE_NOT_READY',
          'Hệ thống chưa sẵn sàng (PostgreSQL hoặc pg-boss gặp sự cố)'
        )
      );
    }
  });

  // 4. Rate Limit theo IP đặt TRƯỚC Auth & Router để chặn request chưa xác thực / token sai / quét endpoint
  const apiIpRateLimiter = createRateLimiter({
    bucket: 'api_ip_preauth',
    keyBy: 'ip',
    maxRequests: config.API_IP_RATE_LIMIT_MAX,
    windowMs: 60_000,
  });
  app.use('/api/v1', apiIpRateLimiter);

  // 5. Đăng ký Webhooks Router trước express.json() để giữ nguyên rawBody Buffer cho X-Hub-Signature-256
  const webhooksModule = createWebhooksRouter({ config, dbPool, queueAdapter });
  app.use('/api/v1/webhooks', webhooksModule.router);

  // 6. Giới hạn JSON body 4mb riêng cho bulk-posts & recurring-schedules (đủ 50 Page x 63.206 ký tự page_variants),
  //    và 256kb cho mọi endpoint JSON thông thường khác
  const largeBulkJsonParser = express.json({ limit: '4mb' });
  const standardJsonParser = express.json({ limit: '256kb' });
  app.use('/api/v1/bulk-posts', largeBulkJsonParser);
  app.use('/api/v1/recurring-schedules', largeBulkJsonParser);
  app.use((req, res, next) => (req._body ? next() : standardJsonParser(req, res, next)));

  // 6. Đăng ký 10 module nghiệp vụ còn lại dưới `/api/v1`
  const resolvedSessionResolver =
    sessionResolver || (dbPool ? createDbSessionResolver({ dbPool, config }) : null);

  const authModule = createAuthRouter({
    config,
    dbPool,
    sessionResolver: resolvedSessionResolver,
  });
  const oauthModule = createOauthRouter({
    config,
    dbPool,
    sessionResolver: resolvedSessionResolver,
    graphClient,
    fetchImpl,
  });
  const pagesModule = createPagesRouter({
    config,
    dbPool,
    queueAdapter,
    sessionResolver: resolvedSessionResolver,
    graphClient,
    fetchImpl,
  });
  const postsModule = createPostsRouter({
    config,
    dbPool,
    queueAdapter,
    sessionResolver: resolvedSessionResolver,
    graphClient,
    fetchImpl,
  });
  const mediaModule = createMediaRouter({
    config,
    dbPool,
    sessionResolver: resolvedSessionResolver,
    fetchImpl,
    dnsLookup,
  });
  const bulkModule = createBulkRouter({
    config,
    dbPool,
    queueAdapter,
    sessionResolver: resolvedSessionResolver,
    graphClient,
    fetchImpl,
  });
  const insightsModule = createInsightsRouter({
    config,
    dbPool,
    queueAdapter,
    sessionResolver: resolvedSessionResolver,
    graphClient,
    fetchImpl,
  });
  const usersModule = createUsersRouter({
    config,
    dbPool,
    sessionResolver: resolvedSessionResolver,
  });
  const alertsModule = createAlertsRouter({
    config,
    dbPool,
    sessionResolver: resolvedSessionResolver,
  });
  const auditModule = createAuditRouter({
    config,
    dbPool,
    sessionResolver: resolvedSessionResolver,
  });

  app.use('/api/v1/auth', authModule.router);
  app.use('/api/v1', oauthModule.router);
  app.use('/api/v1/pages', pagesModule.router);
  app.use('/api/v1', postsModule.router);
  app.use('/api/v1/media', mediaModule.router);
  app.use('/api/v1', bulkModule.router);
  app.use('/api/v1', insightsModule.router);
  app.use('/api/v1/users', usersModule.router);
  app.use('/api/v1/alerts', alertsModule.router);
  app.use('/api/v1/audit-logs', auditModule.router);

  // 7. 404 & Error Handler thống nhất
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
