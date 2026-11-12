/**
 * Queue Adapter bọc quanh `pg-boss@12.38.2`
 * - Tên queue dùng đúng tên trong `docs/architecture.md` & `docs/api_spec.md`.
 * - Tên trạng thái/cột khớp 100% với `migrations/001_initial_schema.sql`:
 *   + `post_targets.status`: `'draft' | 'scheduled' | 'scheduled_on_fb' | 'publishing' | 'published' | 'failed_retryable' | 'failed' | 'cancelled'`
 *   + `post_targets.scheduled_for`
 *   + `post_targets.last_error_category` (8 giá trị trong `chk_post_targets_last_error_category`)
 * - Quy tắc phân tách:
 *   + Chỉ Worker chạy `migrate: true`, `createSchema: true`, `schedule: true`, `supervise: true` và tạo đủ 7 queues.
 *   + API Server chạy `migrate: false`, `createSchema: false`, `schedule: false`, `supervise: false` và fail-fast nếu schema `pgboss` hoặc queue chưa sẵn sàng.
 * - Quy tắc khi handler bị abort do quá `expireInSeconds` hoặc job bị fail do timeout:
 *   + Đặt `post_targets.needs_reconcile = TRUE` và để `stuck-publishing-reconcile` xử lý, tuyệt đối không retry thẳng.
 */

import { PgBoss } from 'pg-boss';
import { AppError } from '../common/errors.mjs';
import { logger } from '../common/logger.mjs';
import { createPgBossDbAdapter } from './db.mjs';

export const QUEUE_NAMES = Object.freeze({
  PAGE_SYNC_CHECK: 'page-sync-check',
  POST_PUBLISH_PAGE: 'post-publish-page',
  STUCK_PUBLISHING_RECONCILE: 'stuck-publishing-reconcile',
  RECURRING_SCHEDULE_TICK: 'recurring-schedule-tick',
  PAGE_INSIGHTS_COLLECT: 'page-insights-collect',
  WEBHOOK_EVENT_PROCESS: 'webhook-event-process',
  CLEANUP_EXPIRED: 'cleanup-expired',
});

export const QUEUE_DEFINITIONS = Object.freeze([
  {
    name: QUEUE_NAMES.PAGE_SYNC_CHECK,
    options: {
      policy: 'singleton',
      retryLimit: 2,
      retryDelay: 60,
      retryBackoff: true,
      expireInSeconds: 300,
    },
  },
  {
    name: QUEUE_NAMES.POST_PUBLISH_PAGE,
    options: {
      policy: 'exclusive',
      retryLimit: 0,
      expireInSeconds: 900,
    },
  },
  {
    name: QUEUE_NAMES.STUCK_PUBLISHING_RECONCILE,
    options: {
      policy: 'singleton',
      retryLimit: 1,
      expireInSeconds: 240,
    },
  },
  {
    name: QUEUE_NAMES.RECURRING_SCHEDULE_TICK,
    options: {
      policy: 'singleton',
      retryLimit: 0,
      expireInSeconds: 55,
    },
  },
  {
    name: QUEUE_NAMES.PAGE_INSIGHTS_COLLECT,
    options: {
      policy: 'exclusive',
      retryLimit: 2,
      retryDelay: 120,
      retryBackoff: true,
      expireInSeconds: 300,
    },
  },
  {
    name: QUEUE_NAMES.WEBHOOK_EVENT_PROCESS,
    options: {
      policy: 'exclusive',
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 120,
    },
  },
  {
    name: QUEUE_NAMES.CLEANUP_EXPIRED,
    options: {
      policy: 'singleton',
      retryLimit: 1,
      expireInSeconds: 300,
    },
  },
]);

/**
 * Đánh dấu `needs_reconcile = TRUE` trên `post_targets` khi handler bị abort do quá `expireInSeconds`
 * hoặc job bị fail do timeout, để `stuck-publishing-reconcile` xử lý đối soát trước (không retry thẳng).
 */
export async function markTargetNeedsReconcileOnTimeout(pool, postTargetId, reason = 'HANDLER_EXPIRE_TIMEOUT') {
  if (!postTargetId) {
    return 0;
  }
  const res = await pool.query(
    `UPDATE post_targets
     SET needs_reconcile = TRUE,
         last_error_category = 'STUCK_RECONCILE_UNCONFIRMED',
         last_error_message = $2,
         updated_at = NOW()
     WHERE id = $1`,
    [postTargetId, `Job vượt quá expireInSeconds (${reason}); bắt buộc stuck-publishing-reconcile đối soát trước khi thử lại`]
  );
  return res.rowCount;
}

/**
 * Kiểm tra toàn bộ 7 queue đã được Worker khởi tạo đầy đủ và khớp `policy`.
 * Dùng cho API Server (`migrate: false`) lúc khởi động và tại `/api/v1/ready`.
 */
export async function verifyQueuesReady(boss, requiredQueues = QUEUE_DEFINITIONS) {
  const missing = [];
  const policyMismatch = [];

  for (const def of requiredQueues) {
    const q = await boss.getQueue(def.name);
    if (!q) {
      missing.push(def.name);
    } else if (def.options?.policy && q.policy !== def.options.policy) {
      policyMismatch.push({
        name: def.name,
        expected: def.options.policy,
        actual: q.policy,
      });
    }
  }

  if (missing.length > 0 || policyMismatch.length > 0) {
    const err = new Error(
      `Queue pg-boss chưa sẵn sàng (missing: [${missing.join(', ')}], mismatch: ${JSON.stringify(policyMismatch)}). Hãy khởi động Worker trước để migrate và tạo queue.`
    );
    err.code = 'QUEUE_NOT_READY';
    err.details = { missing, policyMismatch };
    throw err;
  }

  return true;
}

/**
 * Đẩy job `post-publish-page` mới trong cùng DB transaction (`txDb`).
 * Nếu `send()` trả về `null` (vi phạm singletonKey), ném lỗi `409 QUEUE_ENQUEUE_CONFLICT` để rollback transaction.
 */
export async function sendPostPublishTargetJob(
  boss,
  targetId,
  payload = {},
  { scheduledFor = null, txDb } = {}
) {
  if (!boss) {
    throw new AppError(503, 'QUEUE_UNAVAILABLE', 'Hàng đợi pg-boss chưa sẵn sàng để xếp hàng đăng bài');
  }
  const options = {
    singletonKey: String(targetId),
    db: txDb,
  };
  if (scheduledFor) {
    options.startAfter = scheduledFor;
  }
  const jobId = await boss.send(
    QUEUE_NAMES.POST_PUBLISH_PAGE,
    { postTargetId: targetId, ...payload },
    options
  );
  if (!jobId) {
    throw new AppError(
      409,
      'QUEUE_ENQUEUE_CONFLICT',
      `Không thể tạo job mới cho post_target ${targetId} do xung đột singletonKey trên hàng đợi`
    );
  }
  return jobId;
}

/**
 * Khởi tạo Queue Adapter cho API Server (`migrate: false`, fail-fast nếu schema hoặc queue chưa sẵn sàng).
 */
export async function createApiQueueAdapter({ pool, schema = 'pgboss', startAttempts = 1 }) {
  const db = createPgBossDbAdapter(pool);
  const boss = new PgBoss({
    db,
    schema,
    migrate: false,
    createSchema: false,
    schedule: false,
    supervise: false,
    useListenNotify: false,
  });

  boss.on('error', (err) => {
    logger.error('pg-boss API adapter error', { error: err?.message });
  });

  await boss.start({ attempts: startAttempts });
  await verifyQueuesReady(boss);

  return {
    boss,
    /**
     * Đẩy job tạo mới target trong cùng DB transaction (`txDb`).
     * Nếu `send()` trả về `null` (vi phạm bất biến singletonKey mới), ném lỗi ngay để ROLLBACK transaction.
     */
    async enqueueNewPostTarget(targetId, payload, { scheduledFor, txDb }) {
      return sendPostPublishTargetJob(boss, targetId, payload, { scheduledFor, txDb });
    },
    async checkReady() {
      await verifyQueuesReady(boss);
      return true;
    },
    async stop() {
      await boss.stop({ close: false, graceful: false });
    },
  };
}

/**
 * Khởi tạo Queue Adapter cho Worker (`migrate: true`, `schedule: true`, `supervise: true`).
 * Worker tự migrate schema `pgboss` và tạo đầy đủ 7 queue chuẩn.
 */
export async function createWorkerQueueAdapter({ pool, schema = 'pgboss' }) {
  const db = createPgBossDbAdapter(pool);
  const boss = new PgBoss({
    db,
    schema,
    migrate: true,
    createSchema: true,
    schedule: true,
    supervise: true,
    useListenNotify: false,
  });

  boss.on('error', (err) => {
    logger.error('pg-boss Worker adapter error', { error: err?.message });
  });

  boss.on('warning', (warning) => {
    logger.warn('pg-boss Worker warning', { warning });
  });

  await boss.start();

  for (const def of QUEUE_DEFINITIONS) {
    await boss.createQueue(def.name, def.options);
  }

  return {
    boss,
    async stop() {
      await boss.stop({ close: false, graceful: true });
    },
  };
}
