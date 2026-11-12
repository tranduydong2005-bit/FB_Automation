/**
 * Worker Cron `cleanup-expired` (`0 * * * *`, `Asia/Ho_Chi_Minh`)
 * Xóa theo lô có `LIMIT` cho 5 bảng tạm / retention:
 * - `idempotency_keys`: `expires_at <= NOW()`
 * - `sessions`: `expires_at <= NOW()` hoặc `revoked_at <= NOW() - INTERVAL '7 days'`
 * - `oauth_states`: `expires_at <= NOW()` hoặc `consumed_at IS NOT NULL`
 * - `auth_login_throttles`: `window_expires_at <= NOW() AND (blocked_until IS NULL OR blocked_until <= NOW())`
 * - `webhook_events`: `status IN ('processed', 'ignored', 'failed') AND expires_at <= NOW()`
 */

import { QUEUE_NAMES } from '../../infra/queue.mjs';

const DEFAULT_BATCH_LIMIT = 1000;
const DEFAULT_MAX_BATCHES_PER_RUN = 20;

async function deleteInBatches(dbPool, selectAndDeleteSql, batchLimit, maxBatches) {
  let totalDeleted = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const res = await dbPool.query(selectAndDeleteSql, [batchLimit]);
    const deleted = res.rowCount ?? 0;
    totalDeleted += deleted;
    if (deleted < batchLimit) {
      break;
    }
  }
  return totalDeleted;
}

export async function runCleanupExpiredJob({
  dbPool,
  batchLimit = DEFAULT_BATCH_LIMIT,
  maxBatches = DEFAULT_MAX_BATCHES_PER_RUN,
}) {
  const safeBatchLimit = Math.max(1, Math.min(5000, Number(batchLimit) || DEFAULT_BATCH_LIMIT));
  const safeMaxBatches = Math.max(1, Math.min(100, Number(maxBatches) || DEFAULT_MAX_BATCHES_PER_RUN));

  const idempotencyKeysDeleted = await deleteInBatches(
    dbPool,
    `DELETE FROM idempotency_keys
     WHERE ctid IN (
       SELECT ctid FROM idempotency_keys
       WHERE expires_at <= NOW()
       ORDER BY expires_at ASC
       LIMIT $1
     )`,
    safeBatchLimit,
    safeMaxBatches
  );

  const sessionsDeleted = await deleteInBatches(
    dbPool,
    `DELETE FROM sessions
     WHERE id IN (
       SELECT id FROM sessions
       WHERE (revoked_at IS NOT NULL AND revoked_at <= NOW() - INTERVAL '7 days')
          OR (expires_at <= NOW())
       ORDER BY expires_at ASC
       LIMIT $1
     )`,
    safeBatchLimit,
    safeMaxBatches
  );

  const oauthStatesDeleted = await deleteInBatches(
    dbPool,
    `DELETE FROM oauth_states
     WHERE id IN (
       SELECT id FROM oauth_states
       WHERE expires_at <= NOW()
          OR consumed_at IS NOT NULL
       ORDER BY expires_at ASC
       LIMIT $1
     )`,
    safeBatchLimit,
    safeMaxBatches
  );

  const authLoginThrottlesDeleted = await deleteInBatches(
    dbPool,
    `DELETE FROM auth_login_throttles
     WHERE bucket_key IN (
       SELECT bucket_key FROM auth_login_throttles
       WHERE window_expires_at <= NOW()
         AND (blocked_until IS NULL OR blocked_until <= NOW())
       ORDER BY window_expires_at ASC
       LIMIT $1
     )`,
    safeBatchLimit,
    safeMaxBatches
  );

  const webhookEventsDeleted = await deleteInBatches(
    dbPool,
    `DELETE FROM webhook_events
     WHERE id IN (
       SELECT id FROM webhook_events
       WHERE status IN ('processed', 'ignored', 'failed')
         AND expires_at <= NOW()
       ORDER BY expires_at ASC
       LIMIT $1
     )`,
    safeBatchLimit,
    safeMaxBatches
  );

  return {
    idempotency_keys_deleted: idempotencyKeysDeleted,
    sessions_deleted: sessionsDeleted,
    oauth_states_deleted: oauthStatesDeleted,
    auth_login_throttles_deleted: authLoginThrottlesDeleted,
    webhook_events_deleted: webhookEventsDeleted,
  };
}

export async function registerCleanupWorker({
  boss,
  dbPool,
  pollingIntervalSeconds = 2,
  batchLimit = DEFAULT_BATCH_LIMIT,
}) {
  await boss.schedule(
    QUEUE_NAMES.CLEANUP_EXPIRED,
    '0 * * * *',
    {},
    { tz: 'Asia/Ho_Chi_Minh' }
  );

  await boss.work(
    QUEUE_NAMES.CLEANUP_EXPIRED,
    { pollingIntervalSeconds, batchSize: 1 },
    async () => {
      return runCleanupExpiredJob({ dbPool, batchLimit });
    }
  );
}
