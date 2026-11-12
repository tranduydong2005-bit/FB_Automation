/**
 * Điểm vào Tiến trình Worker (`src/worker.mjs`)
 * - Chỉ Worker được phép chạy `migrate: true`, `schedule: true`, `supervise: true` cho `pg-boss@12.38.2`.
 * - Dùng chung 1 pg.Pool (`max = config.DB_POOL_MAX_WORKER`).
 * (Logic xử lý từng job cụ thể sẽ cài đặt ở Bước e & f)
 */

import { fileURLToPath } from 'node:url';
import { logger } from './common/logger.mjs';
import { loadEnvConfig } from './config/env.mjs';
import { createDbPool } from './infra/db.mjs';
import { createGraphClient } from './infra/graph-client.mjs';
import { createWorkerQueueAdapter } from './infra/queue.mjs';
import { registerCleanupWorker } from './modules/cleanup/worker.mjs';
import { registerInsightsWorkers } from './modules/insights/service.mjs';
import { registerPostWorkers } from './modules/posts/worker.mjs';
import { registerWebhookWorkers } from './modules/webhooks/service.mjs';

export async function startWorkerProcess(rawEnv = process.env, { fetchImpl = undefined } = {}) {
  const config = loadEnvConfig(rawEnv);
  const dbPool = createDbPool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX_WORKER,
    applicationName: 'fb_automation_worker',
  });
  const graphClient = createGraphClient({
    config,
    fetchImpl: fetchImpl || globalThis.fetch,
  });

  let workerQueue;
  try {
    await dbPool.query('SELECT 1');
    workerQueue = await createWorkerQueueAdapter({ pool: dbPool });
    await registerPostWorkers({
      boss: workerQueue.boss,
      dbPool,
      config,
      graphClient,
    });
    await registerInsightsWorkers({
      boss: workerQueue.boss,
      dbPool,
      config,
      graphClient,
    });
    await registerWebhookWorkers({
      boss: workerQueue.boss,
      dbPool,
    });
    await registerCleanupWorker({
      boss: workerQueue.boss,
      dbPool,
    });
  } catch (err) {
    logger.error('Worker startup failed', { error: err?.message });
    await dbPool.end().catch(() => {});
    throw err;
  }

  logger.info('Worker started and pg-boss schema/queues initialized', {
    node_env: config.NODE_ENV,
    dry_run: config.DRY_RUN,
  });

  async function shutdown() {
    await workerQueue.stop().catch(() => {});
    await dbPool.end().catch(() => {});
  }

  return { config, dbPool, workerQueue, shutdown };
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  startWorkerProcess().catch((err) => {
    logger.error('Fatal Worker startup error', { error: err?.message });
    process.exit(1);
  });
}
