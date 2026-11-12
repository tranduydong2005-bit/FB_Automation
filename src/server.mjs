/**
 * Điểm vào HTTP API Server (`src/server.mjs`)
 * - Load cấu hình môi trường bằng Zod (fail-fast).
 * - Khởi tạo 1 pg.Pool (`max = config.DB_POOL_MAX_API`).
 * - Khởi tạo Queue Adapter với `migrate: false` (fail-fast nếu Worker chưa cài schema `pgboss` hoặc thiếu queue).
 */

import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { logger } from './common/logger.mjs';
import { loadEnvConfig } from './config/env.mjs';
import { createDbPool } from './infra/db.mjs';
import { createApiQueueAdapter } from './infra/queue.mjs';

export async function startApiServer(rawEnv = process.env) {
  const config = loadEnvConfig(rawEnv);
  const dbPool = createDbPool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX_API,
    applicationName: 'fb_automation_api',
  });

  let queueAdapter;
  try {
    await dbPool.query('SELECT 1');
    queueAdapter = await createApiQueueAdapter({ pool: dbPool });
  } catch (err) {
    logger.error('API Server fail-fast startup check failed (DB or pg-boss schema/queues not ready)', {
      error: err?.message,
      code: err?.code,
    });
    await dbPool.end().catch(() => {});
    throw err;
  }

  const app = createApp({ config, dbPool, queueAdapter });

  const server = await new Promise((resolve, reject) => {
    const srv = app.listen(config.PORT, config.HOST, () => resolve(srv));
    srv.on('error', reject);
  });

  logger.info('API Server started', {
    host: config.HOST,
    port: config.PORT,
    node_env: config.NODE_ENV,
    dry_run: config.DRY_RUN,
    cookie_secure: config.COOKIE_SECURE,
  });

  async function shutdown() {
    await new Promise((resolve) => server.close(resolve));
    await queueAdapter.stop().catch(() => {});
    await dbPool.end().catch(() => {});
  }

  return { app, server, dbPool, queueAdapter, shutdown };
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  startApiServer().catch((err) => {
    logger.error('Fatal API Server startup error', { error: err?.message });
    process.exit(1);
  });
}
