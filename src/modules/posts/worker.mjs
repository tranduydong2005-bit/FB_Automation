/**
 * Worker thực thi đăng bài & đối soát bài kẹt (`src/modules/posts/worker.mjs`)
 * - Hàng đợi `post-publish-page`: `policy: 'exclusive'`, `retryLimit: 0`, `expireInSeconds: 900`, `singletonKey: targetId`.
 * - Xử lý lỗi 23505 khi đổi `is_dry_run` TRUE -> FALSE qua SAVEPOINT trong transaction.
 * - Khóa Page `FOR UPDATE`, kiểm tra `is_auto_post_enabled`, khung giờ `Asia/Ho_Chi_Minh` (kể cả qua đêm), quota `max_posts_per_day`, `min_interval_seconds` (chỉ tính `is_dry_run = FALSE`).
 * - Lease trượt 5 phút + heartbeat 60s + xử lý `job.signal` abort -> `needs_reconcile = TRUE`.
 * - Error Classifier chuẩn: 190, 368, 100/200/10, 80001/4/17/32/613/429, 5xx/timeout/1/2 (backoff 1m/5m/15m/45m + jitter).
 * - Cron `stuck-publishing-reconcile` (5 phút/lần) & đối soát thủ công qua `/published_posts` / `/scheduled_posts`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeAuditLog } from '../../common/audit.mjs';
import { decryptToken } from '../../common/crypto.mjs';
import { AppError } from '../../common/errors.mjs';
import { logger, redactString } from '../../common/logger.mjs';
import { withTransaction } from '../../infra/db.mjs';
import { GraphApiError } from '../../infra/graph-client.mjs';
import { markTargetNeedsReconcileOnTimeout, QUEUE_NAMES } from '../../infra/queue.mjs';
import { runRecurringScheduleTickJob } from './recurring.mjs';

export const VN_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const RETRY_BACKOFF_SECONDS = Object.freeze([60, 300, 900, 2700]); // 1m -> 5m -> 15m -> 45m
const HEARTBEAT_INTERVAL_MS = 60_000;

function parseHhMmToMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}

export function getVnMinuteOfDay(date) {
  const vnDate = new Date(date.getTime() + VN_UTC_OFFSET_MS);
  return vnDate.getUTCHours() * 60 + vnDate.getUTCMinutes();
}

export function isMinuteInWindow(minuteOfDay, startHhMm, endHhMm) {
  const startMin = parseHhMmToMinutes(startHhMm);
  const endMin = parseHhMmToMinutes(endHhMm);
  if (startMin < endMin) {
    return minuteOfDay >= startMin && minuteOfDay < endMin;
  }
  // Khung giờ qua đêm (ví dụ 22:00 -> 02:00)
  return minuteOfDay >= startMin || minuteOfDay < endMin;
}

export function isWithinAllowedWindows(date, windows) {
  if (!Array.isArray(windows) || windows.length === 0) {
    return true;
  }
  const minute = getVnMinuteOfDay(date);
  return windows.some((w) => isMinuteInWindow(minute, w.start, w.end));
}

function startOfNextVnDayUtc(date) {
  const vnMs = date.getTime() + VN_UTC_OFFSET_MS;
  const vnDate = new Date(vnMs);
  const nextMidnightVnAsUtc = Date.UTC(
    vnDate.getUTCFullYear(),
    vnDate.getUTCMonth(),
    vnDate.getUTCDate() + 1,
    0,
    0,
    0,
    0
  );
  return new Date(nextMidnightVnAsUtc - VN_UTC_OFFSET_MS);
}

/**
 * Tính thời điểm thực thi hợp lệ kế tiếp theo giờ `Asia/Ho_Chi_Minh`.
 */
export function computeNextValidSlot({
  now,
  allowedTimeWindows = [],
  minIntervalSeconds = 0,
  lastPostAt = null,
  quotaExhaustedToday = false,
  bucCooldownUntil = null,
}) {
  let candidateMs = now.getTime() + 10_000;

  if (bucCooldownUntil) {
    const bucMs = new Date(bucCooldownUntil).getTime();
    if (Number.isFinite(bucMs) && bucMs > candidateMs) {
      candidateMs = bucMs;
    }
  }

  if (lastPostAt && minIntervalSeconds > 0) {
    const intervalMs = new Date(lastPostAt).getTime() + minIntervalSeconds * 1000;
    if (Number.isFinite(intervalMs) && intervalMs > candidateMs) {
      candidateMs = intervalMs;
    }
  }

  if (quotaExhaustedToday) {
    const nextDayMs = startOfNextVnDayUtc(now).getTime();
    if (nextDayMs > candidateMs) {
      candidateMs = nextDayMs;
    }
  }

  if (Array.isArray(allowedTimeWindows) && allowedTimeWindows.length > 0) {
    let cursorDate = new Date(candidateMs);
    if (!isWithinAllowedWindows(cursorDate, allowedTimeWindows)) {
      // Quét tối đa 48 giờ theo từng phút bước tới mốc start gần nhất
      for (let step = 1; step <= 48 * 60; step += 1) {
        const probe = new Date(candidateMs + step * 60_000);
        // Căn tròn xuống đầu phút VN
        const probeAligned = new Date(probe.getTime() - (probe.getUTCSeconds() * 1000 + probe.getUTCMilliseconds()));
        if (probeAligned.getTime() >= candidateMs && isWithinAllowedWindows(probeAligned, allowedTimeWindows)) {
          cursorDate = probeAligned;
          break;
        }
      }
      candidateMs = cursorDate.getTime();
    }
  }

  return new Date(candidateMs);
}

/**
 * Bộ phân loại lỗi Graph API theo chuẩn Error Classifier của kiến trúc.
 * Lưu ý: các mã lỗi Meta (190, 368, 80001...) *cần đối chiếu tài liệu Meta* cho từng phiên bản Graph API.
 */
export function classifyGraphError(err, attemptCount = 1, jitterFn = () => 0) {
  const fbCode = err instanceof GraphApiError && err.fbCode !== null ? Number(err.fbCode) : null;
  const fbSubcode =
    err instanceof GraphApiError && err.fbSubcode !== null ? Number(err.fbSubcode) : null;
  const httpStatus = err instanceof GraphApiError ? Number(err.httpStatus || 0) : 0;
  const fbtraceId = err instanceof GraphApiError ? err.fbtraceId : null;

  // 1. Lỗi 190: Token hết hạn / bị thu hồi
  if (fbCode === 190) {
    return {
      category: 'TOKEN_EXPIRED_190',
      retryable: false,
      needsReconcile: false,
      disablePageReason: 'TOKEN_EXPIRED_190',
      alertType: 'REAUTH_REQUIRED',
      fbCode,
      fbSubcode,
      fbtraceId,
    };
  }

  // 2. Lỗi 368: Page bị Meta tạm chặn / đánh dấu lạm dụng
  if (fbCode === 368) {
    return {
      category: 'PAGE_BLOCKED_368',
      retryable: false,
      needsReconcile: false,
      disablePageReason: 'META_ERROR_368',
      alertType: 'PAGE_PAUSED_368',
      fbCode,
      fbSubcode,
      fbtraceId,
    };
  }

  // 3. Lỗi 100, 200, 10: Sai tham số hoặc thiếu permission/task
  if (fbCode === 100 || fbCode === 200 || fbCode === 10) {
    return {
      category: 'INVALID_INPUT_OR_PERMISSION',
      retryable: false,
      needsReconcile: false,
      disablePageReason: null,
      alertType: null,
      fbCode,
      fbSubcode,
      fbtraceId,
    };
  }

  // 4. Lỗi Rate limit / BUC: 80001, 4, 17, 32, 613 hoặc HTTP 429
  if ([80001, 4, 17, 32, 613].includes(fbCode) || httpStatus === 429) {
    const idx = Math.min(Math.max(0, attemptCount - 1), RETRY_BACKOFF_SECONDS.length - 1);
    const defaultDelaySec = RETRY_BACKOFF_SECONDS[idx];
    const regainMin = err instanceof GraphApiError ? err.estimatedTimeToRegainAccessMinutes : null;
    const cooldownSec =
      typeof regainMin === 'number' && regainMin > 0
        ? Math.max(defaultDelaySec, regainMin * 60)
        : defaultDelaySec;
    const jitterSec = Math.max(0, Math.min(30, Number(jitterFn()) || 0));

    return {
      category: 'RATE_LIMIT_OR_BUC',
      retryable: true,
      needsReconcile: false,
      disablePageReason: null,
      alertType: fbCode === 80001 ? 'RATE_LIMIT_BUC_80001' : null,
      retryDelaySeconds: cooldownSec + jitterSec,
      cooldownSeconds: cooldownSec,
      bucUsage: err instanceof GraphApiError ? err.bucUsage : null,
      fbCode: fbCode ?? (httpStatus === 429 ? 429 : null),
      fbSubcode,
      fbtraceId,
    };
  }

  // 5. Lỗi tạm thời / mơ hồ: Timeout, mạng, HTTP 5xx, Meta code 1, 2
  const idx = Math.min(Math.max(0, attemptCount - 1), RETRY_BACKOFF_SECONDS.length - 1);
  const baseDelaySec = RETRY_BACKOFF_SECONDS[idx];
  const jitterSec = Math.max(0, Math.min(15, Number(jitterFn()) || 0));
  const needsReconcile = Boolean(
    err?.isAmbiguousAfterSend ||
      err?.code === 'GRAPH_API_UNREACHABLE' ||
      httpStatus >= 500 ||
      fbCode === 1 ||
      fbCode === 2
  );

  return {
    category: 'TRANSIENT_NETWORK_OR_5XX',
    retryable: true,
    needsReconcile,
    disablePageReason: null,
    alertType: null,
    retryDelaySeconds: baseDelaySec + jitterSec,
    fbCode: fbCode ?? (httpStatus || null),
    fbSubcode,
    fbtraceId,
  };
}

/**
 * Đồng bộ lại `posts.status` tổng hợp từ danh sách `post_targets`.
 */
export async function syncMasterPostStatus(queryable, postId) {
  const res = await queryable.query(
    `SELECT status, is_dry_run FROM post_targets WHERE post_id = $1`,
    [postId]
  );
  const allRows = res.rows;
  if (allRows.length === 0) {
    return null;
  }
  const realRows = allRows.filter((r) => r.is_dry_run === false);
  const scopeRows = realRows.length > 0 ? realRows : allRows;

  let nextStatus = 'draft';
  const statuses = new Set(scopeRows.map((r) => r.status));

  if (statuses.has('publishing')) {
    nextStatus = 'processing';
  } else if (statuses.has('scheduled') || statuses.has('failed_retryable')) {
    nextStatus = statuses.has('published')
      ? 'processing'
      : 'scheduled';
  } else if (
    statuses.has('scheduled_on_fb') &&
    !statuses.has('published') &&
    !statuses.has('failed')
  ) {
    nextStatus = 'scheduled';
  } else if (
    scopeRows.every((r) => r.status === 'cancelled')
  ) {
    nextStatus = 'cancelled';
  } else if (
    scopeRows.every((r) => ['draft'].includes(r.status))
  ) {
    nextStatus = 'draft';
  } else {
    const hasSuccess = statuses.has('published') || statuses.has('scheduled_on_fb');
    const hasFailure = statuses.has('failed');
    if (hasSuccess && hasFailure) {
      nextStatus = 'partial_failed';
    } else if (hasSuccess) {
      nextStatus = 'completed';
    } else if (hasFailure) {
      nextStatus = 'failed';
    }
  }

  await queryable.query(
    `UPDATE posts SET status = $2, updated_at = NOW() WHERE id = $1 AND status != $2`,
    [postId, nextStatus]
  );
  return nextStatus;
}

function normalizeMessageForReconcile(msg) {
  return String(msg || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function isPostMatchingTarget(fbItem, target, now) {
  const targetNorm = normalizeMessageForReconcile(target.rendered_message);
  const fbNorm = normalizeMessageForReconcile(fbItem.message);
  if (!targetNorm || !fbNorm) {
    return false;
  }

  const textMatches =
    fbNorm === targetNorm ||
    (targetNorm.length >= 40 && fbNorm.startsWith(targetNorm.slice(0, 40))) ||
    (fbNorm.length >= 40 && targetNorm.startsWith(fbNorm.slice(0, 40)));

  if (!textMatches) {
    return false;
  }

  const startAnchor = target.publishing_started_at || target.created_at;
  const minTs = new Date(startAnchor).getTime() - 2 * 60_000;
  const maxTs = now.getTime() + 2 * 60_000;

  if (fbItem.created_time) {
    const fbTs = new Date(fbItem.created_time).getTime();
    if (Number.isFinite(fbTs) && (fbTs < minTs || fbTs > maxTs)) {
      return false;
    }
  }
  return true;
}

/**
 * Đối soát các target bị kẹt `publishing` hoặc `needs_reconcile = TRUE` của 1 Page
 * với `/published_posts` (và `/scheduled_posts`).
 */
export async function reconcileTargetsForPage({
  dbPool,
  config,
  graphClient,
  boss = null,
  pageId,
  targetIds = null,
  limit = 10,
  requeueIfRetryable = false,
  actorUserId = null,
  nowFn = () => new Date(),
}) {
  const now = nowFn();
  const pageRes = await dbPool.query(
    `SELECT * FROM fb_pages WHERE id = $1 LIMIT 1`,
    [pageId]
  );
  const page = pageRes.rows[0];
  if (!page) {
    return {
      page_id: pageId,
      checked: 0,
      matched_published: 0,
      matched_scheduled: 0,
      retried: 0,
      failed: 0,
    };
  }

  const targetParams = [pageId, limit];
  let targetFilterSql = `
    (status = 'publishing' AND (publishing_lease_expires_at < NOW() OR updated_at < NOW() - INTERVAL '5 minutes'))
    OR (needs_reconcile = TRUE AND status IN ('publishing', 'failed_retryable', 'failed'))
  `;
  if (Array.isArray(targetIds) && targetIds.length > 0) {
    targetParams.push(targetIds);
    targetFilterSql = `id = ANY($3::uuid[])`;
  }

  const targetsRes = await dbPool.query(
    `SELECT *
     FROM post_targets
     WHERE page_id = $1
       AND is_dry_run = FALSE
       AND (${targetFilterSql})
     ORDER BY updated_at ASC
     LIMIT $2`,
    targetParams
  );

  if (targetsRes.rowCount === 0) {
    return {
      page_id: pageId,
      checked: 0,
      matched_published: 0,
      matched_scheduled: 0,
      retried: 0,
      failed: 0,
    };
  }

  const pageAccessToken = decryptToken(
    {
      ciphertext: page.encrypted_page_token,
      keyId: page.encryption_key_id,
      iv: page.encryption_iv,
      authTag: page.encryption_auth_tag,
    },
    config.ENCRYPTION_KEYS_JSON
  );

  const publishedRes = await graphClient.listPublishedPosts({
    fbPageId: page.fb_page_id,
    pageAccessToken,
    limit: 15,
  });
  const publishedPosts = Array.isArray(publishedRes)
    ? publishedRes
    : Array.isArray(publishedRes?.items)
      ? publishedRes.items
      : [];

  const needsScheduledCheck = targetsRes.rows.some(
    (t) => t.schedule_mode === 'fb_native'
  );
  const scheduledPosts = needsScheduledCheck
    ? await graphClient.listScheduledPosts({
        fbPageId: page.fb_page_id,
        pageAccessToken,
        limit: 15,
      })
    : [];

  const summary = {
    page_id: pageId,
    checked: targetsRes.rows.length,
    matched_published: 0,
    matched_scheduled: 0,
    retried: 0,
    failed: 0,
    items: [],
  };

  for (const target of targetsRes.rows) {
    const matchedPub = publishedPosts.find((p) => isPostMatchingTarget(p, target, now));
    const matchedSched = !matchedPub
      ? scheduledPosts.find((p) => isPostMatchingTarget(p, target, now))
      : null;

    await withTransaction(dbPool, async (client, txDb) => {
      if (matchedPub) {
        await client.query(
          `UPDATE post_targets
           SET status = 'published',
               fb_post_id = $2,
               fb_permalink_url = $3,
               published_at = COALESCE(published_at, $4::timestamptz, NOW()),
               needs_reconcile = FALSE,
               reconciled_at = NOW(),
               reconcile_status = 'matched_published',
               reconcile_note = 'Đối soát khớp bài đã xuất hiện trên /{page-id}/published_posts',
               publishing_lease_expires_at = NULL,
               last_error_code = NULL,
               last_error_subcode = NULL,
               last_error_category = NULL,
               last_error_message = NULL,
               updated_at = NOW()
           WHERE id = $1`,
          [
            target.id,
            String(matchedPub.id),
            matchedPub.permalink_url || null,
            matchedPub.created_time || null,
          ]
        );
        await syncMasterPostStatus(client, target.post_id);
        summary.matched_published += 1;
        summary.items.push({ target_id: target.id, outcome: 'matched_published', fb_post_id: String(matchedPub.id) });
      } else if (matchedSched) {
        await client.query(
          `UPDATE post_targets
           SET status = 'scheduled_on_fb',
               fb_post_id = $2,
               fb_permalink_url = $3,
               needs_reconcile = FALSE,
               reconciled_at = NOW(),
               reconcile_status = 'matched_scheduled',
               reconcile_note = 'Đối soát khớp bài hẹn giờ trên /{page-id}/scheduled_posts',
               publishing_lease_expires_at = NULL,
               last_error_code = NULL,
               last_error_subcode = NULL,
               last_error_category = NULL,
               last_error_message = NULL,
               updated_at = NOW()
           WHERE id = $1`,
          [target.id, String(matchedSched.id), matchedSched.permalink_url || null]
        );
        await syncMasterPostStatus(client, target.post_id);
        summary.matched_scheduled += 1;
        summary.items.push({ target_id: target.id, outcome: 'matched_scheduled', fb_post_id: String(matchedSched.id) });
      } else if (target.attempt_count < target.max_attempts) {
        await client.query(
          `UPDATE post_targets
           SET status = 'failed_retryable',
               needs_reconcile = FALSE,
               reconciled_at = NOW(),
               reconcile_status = 'not_found_retried',
               reconcile_note = 'Không thấy bài trên Facebook khi đối soát, trả về failed_retryable để thử lại',
               publishing_lease_expires_at = NULL,
               next_retry_at = NOW() + INTERVAL '1 minute',
               updated_at = NOW()
           WHERE id = $1`,
          [target.id]
        );
        if (requeueIfRetryable && boss) {
          await boss.send(
            QUEUE_NAMES.POST_PUBLISH_PAGE,
            { postTargetId: target.id, retryAfterReconcile: true },
            { singletonKey: String(target.id), startAfter: 60, db: txDb }
          );
        }
        await syncMasterPostStatus(client, target.post_id);
        summary.retried += 1;
        summary.items.push({ target_id: target.id, outcome: 'not_found_retried' });
      } else {
        await client.query(
          `UPDATE post_targets
           SET status = 'failed',
               needs_reconcile = FALSE,
               reconciled_at = NOW(),
               reconcile_status = 'not_found_failed',
               reconcile_note = 'Hết lượt thử lại và không tìm thấy bài trên Facebook khi đối soát',
               publishing_lease_expires_at = NULL,
               last_error_category = 'STUCK_RECONCILE_UNCONFIRMED',
               last_error_message = 'Không xác nhận được bài trên Facebook sau khi kẹt publishing / timeout',
               updated_at = NOW()
           WHERE id = $1`,
          [target.id]
        );

        await client.query(
          `INSERT INTO system_alerts (
             alert_type, severity, connected_account_id, page_id, post_target_id, title, message, action_instructions
           ) VALUES (
             'STUCK_POST_UNCONFIRMED',
             'warning',
             $1,
             $2,
             $3,
             $4,
             $5,
             $6
           )`,
          [
            page.connected_account_id,
            page.id,
            target.id,
            `Bài đăng kẹt không xác nhận được trên Page "${page.page_name}"`,
            `Target ${target.id} kẹt ở trạng thái publishing/needs_reconcile và không tìm thấy trong /{page-id}/published_posts sau khi hết max_attempts.`,
            'Admin vui lòng kiểm tra trực tiếp trên Facebook Page trước khi bấm Retry thủ công.',
          ]
        );

        await syncMasterPostStatus(client, target.post_id);
        summary.failed += 1;
        summary.items.push({ target_id: target.id, outcome: 'not_found_failed' });
      }

      if (actorUserId) {
        await writeAuditLog(client, {
          userId: actorUserId,
          pageId,
          action: 'POST_TARGET_RECONCILED',
          entityType: 'post_target',
          entityId: target.id,
          metadata: summary.items[summary.items.length - 1],
        });
      }
    });
  }

  return summary;
}

/**
 * Cron job `stuck-publishing-reconcile`: quét toàn bộ Page có bài kẹt hoặc `needs_reconcile = TRUE`.
 */
export async function runStuckPublishingReconcileJob({
  dbPool,
  config,
  graphClient,
  boss = null,
  nowFn = () => new Date(),
}) {
  const pagesRes = await dbPool.query(
    `SELECT DISTINCT page_id
     FROM post_targets
     WHERE is_dry_run = FALSE
       AND (
         (status = 'publishing' AND (publishing_lease_expires_at < NOW() OR updated_at < NOW() - INTERVAL '5 minutes'))
         OR (needs_reconcile = TRUE AND status IN ('publishing', 'failed_retryable'))
       )`
  );

  const results = [];
  for (const row of pagesRes.rows) {
    try {
      const r = await reconcileTargetsForPage({
        dbPool,
        config,
        graphClient,
        boss,
        pageId: row.page_id,
        limit: 20,
        requeueIfRetryable: true,
        nowFn,
      });
      results.push(r);
    } catch (err) {
      logger.error('stuck-publishing-reconcile failed for page', {
        page_id: row.page_id,
        error: redactString(err?.message || 'Unknown error', [config.FB_APP_SECRET]),
      });
    }
  }

  return {
    scanned_pages: pagesRes.rowCount ?? 0,
    results,
  };
}

function resolveMediaAbsolutePath(storageDir, relStoragePath) {
  if (!relStoragePath || typeof relStoragePath !== 'string') {
    return null;
  }
  const baseDir = path.resolve(storageDir);
  const absPath = path.resolve(baseDir, relStoragePath);
  if (!absPath.startsWith(`${baseDir}${path.sep}`)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'storage_path không hợp lệ (thoát khỏi MEDIA_STORAGE_DIR)');
  }
  return absPath;
}

async function resolveAssetInput(config, asset) {
  if (asset.storage_path) {
    const absPath = resolveMediaAbsolutePath(config.MEDIA_STORAGE_DIR, asset.storage_path);
    try {
      const stat = await fs.promises.stat(absPath);
      return {
        localPath: absPath,
        fileSize: stat.size,
        filename: path.basename(absPath),
        mimeType: asset.mime_type,
        remoteUrl: asset.remote_url || null,
      };
    } catch {
      if (asset.source_type === 'remote_url' && asset.remote_url) {
        return {
          localPath: null,
          fileSize: asset.file_size_bytes ? Number(asset.file_size_bytes) : null,
          filename: 'remote-media',
          mimeType: asset.mime_type,
          remoteUrl: asset.remote_url,
        };
      }
      throw new AppError(
        400,
        'MEDIA_FILE_MISSING',
        `File media vật lý không tồn tại trên đĩa cho asset ${asset.id}`
      );
    }
  }
  if (asset.remote_url) {
    return {
      localPath: null,
      fileSize: asset.file_size_bytes ? Number(asset.file_size_bytes) : null,
      filename: 'remote-media',
      mimeType: asset.mime_type,
      remoteUrl: asset.remote_url,
    };
  }
  throw new AppError(400, 'MEDIA_FILE_MISSING', `Media asset ${asset.id} thiếu cả storage_path lẫn remote_url`);
}

/**
 * Handler cho hàng đợi `post-publish-page` (`policy: 'exclusive'`, `retryLimit: 0`).
 */
export async function processPostPublishPageJob({
  dbPool,
  config,
  graphClient,
  boss = null,
  job,
  nowFn = () => new Date(),
  jitterFn = () => Math.floor(Math.random() * 15),
}) {
  const postTargetId = job?.data?.postTargetId;
  if (!postTargetId) {
    return { outcome: 'ignored_missing_target_id' };
  }

  const initialRes = await dbPool.query(
    `SELECT t.*, p.post_type, p.link_url, p.title AS post_title
     FROM post_targets t
     INNER JOIN posts p ON p.id = t.post_id
     WHERE t.id = $1
     LIMIT 1`,
    [postTargetId]
  );
  const initialTarget = initialRes.rows[0];
  if (!initialTarget) {
    return { outcome: 'ignored_target_not_found' };
  }

  // Bước 0: Bắt buộc đối soát nếu `needs_reconcile = TRUE` trước khi thử gửi lại POST
  if (initialTarget.needs_reconcile === true && initialTarget.is_dry_run === false) {
    const recSummary = await reconcileTargetsForPage({
      dbPool,
      config,
      graphClient,
      boss,
      pageId: initialTarget.page_id,
      targetIds: [postTargetId],
      limit: 1,
      requeueIfRetryable: false,
      nowFn,
    });
    const outcome = recSummary.items?.[0]?.outcome;
    if (
      outcome === 'matched_published' ||
      outcome === 'matched_scheduled' ||
      outcome === 'not_found_failed'
    ) {
      return { outcome: `reconcile_${outcome}` };
    }
  }

  // Bước 1 & Bước 2: Khóa Page `FOR UPDATE`, kiểm tra khung giờ/quota, và khóa target (bắt 23505 qua SAVEPOINT)
  const prepResult = await withTransaction(dbPool, async (client, txDb) => {
    const tRes = await client.query(
      `SELECT t.*, p.post_type, p.link_url, p.title AS post_title
       FROM post_targets t
       INNER JOIN posts p ON p.id = t.post_id
       WHERE t.id = $1
       FOR UPDATE OF t`,
      [postTargetId]
    );
    const currentTarget = tRes.rows[0];
    if (!currentTarget) {
      return { action: 'not_found' };
    }
    if (!['scheduled', 'failed_retryable'].includes(currentTarget.status) || currentTarget.fb_post_id) {
      return { action: 'skipped_status', status: currentTarget.status };
    }

    const pageRes = await client.query(
      `SELECT * FROM fb_pages WHERE id = $1 FOR UPDATE`,
      [currentTarget.page_id]
    );
    const page = pageRes.rows[0];
    if (!page) {
      return { action: 'page_not_found' };
    }

    if (
      !page.is_auto_post_enabled ||
      page.status !== 'active' ||
      page.token_status === 'reauth_required' ||
      page.token_status === 'revoked'
    ) {
      await client.query(
        `UPDATE post_targets
         SET status = 'cancelled',
             last_error_message = 'Page đang tạm dừng auto-post hoặc token không hợp lệ',
             updated_at = NOW()
         WHERE id = $1`,
        [postTargetId]
      );
      await syncMasterPostStatus(client, currentTarget.post_id);
      if (boss && job?.id) {
        await boss.complete(QUEUE_NAMES.POST_PUBLISH_PAGE, job.id, { cancelled: true }, { db: txDb });
      }
      return { action: 'cancelled_page_inactive' };
    }

    const effectiveDryRun = Boolean(
      config.DRY_RUN === true || currentTarget.is_dry_run === true
    );
    const now = nowFn();

    if (!effectiveDryRun) {
      const windows = Array.isArray(page.allowed_time_windows)
        ? page.allowed_time_windows
        : [];
      const outsideWindow = !isWithinAllowedWindows(now, windows);
      const inBucCooldown = Boolean(
        page.buc_cooldown_until && new Date(page.buc_cooldown_until).getTime() > now.getTime()
      );

      // Đếm quota hôm nay (Asia/Ho_Chi_Minh) CHỈ với `is_dry_run = FALSE`
      const quotaRes = await client.query(
        `SELECT
           COUNT(*) FILTER (
             WHERE (status = 'published' AND (published_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = ($2::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
                OR status = 'publishing'
                OR (status = 'scheduled_on_fb' AND fb_scheduled_publish_time IS NOT NULL AND (to_timestamp(fb_scheduled_publish_time) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = ($2::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
           ) AS used_today,
           MAX(COALESCE(published_at, publishing_started_at)) FILTER (
             WHERE status IN ('published', 'publishing')
           ) AS last_post_at
         FROM post_targets
         WHERE page_id = $1
           AND is_dry_run = FALSE
           AND id != $3`,
        [page.id, now.toISOString(), postTargetId]
      );

      const usedToday = Number(quotaRes.rows[0]?.used_today || 0);
      const lastPostAt = quotaRes.rows[0]?.last_post_at
        ? new Date(quotaRes.rows[0].last_post_at)
        : null;
      const quotaExhausted = usedToday >= Number(page.max_posts_per_day);
      const tooSoon = Boolean(
        lastPostAt &&
          Number(page.min_interval_seconds) > 0 &&
          now.getTime() - lastPostAt.getTime() < Number(page.min_interval_seconds) * 1000
      );

      if (outsideWindow || inBucCooldown || quotaExhausted || tooSoon) {
        const nextSlot = computeNextValidSlot({
          now,
          allowedTimeWindows: windows,
          minIntervalSeconds: Number(page.min_interval_seconds),
          lastPostAt,
          quotaExhaustedToday: quotaExhausted,
          bucCooldownUntil: page.buc_cooldown_until,
        });

        await client.query(
          `UPDATE post_targets
           SET scheduled_for = $2,
               status = 'scheduled',
               updated_at = NOW()
           WHERE id = $1`,
          [postTargetId, nextSlot.toISOString()]
        );

        if (boss && job?.id) {
          await boss.complete(
            QUEUE_NAMES.POST_PUBLISH_PAGE,
            job.id,
            { rescheduled: true, nextSlot: nextSlot.toISOString() },
            { db: txDb }
          );
          const nextJobId = await boss.send(
            QUEUE_NAMES.POST_PUBLISH_PAGE,
            { postTargetId },
            { singletonKey: String(postTargetId), startAfter: nextSlot, db: txDb }
          );
          if (nextJobId) {
            await client.query(
              `UPDATE post_targets SET queue_job_id = $2, updated_at = NOW() WHERE id = $1`,
              [postTargetId, String(nextJobId)]
            );
          }
        }

        return {
          action: 'rescheduled',
          reason: outsideWindow
            ? 'outside_time_window'
            : inBucCooldown
              ? 'buc_cooldown'
              : quotaExhausted
                ? 'quota_exhausted'
                : 'min_interval',
          nextSlot,
        };
      }
    }

    // Bước 2: Khóa nguyên tử `status = 'publishing'` kèm SAVEPOINT bắt SQLSTATE 23505
    await client.query('SAVEPOINT sp_lock_target');
    try {
      const lockRes = await client.query(
        `UPDATE post_targets
         SET status = 'publishing',
             is_dry_run = $2,
             attempt_count = attempt_count + 1,
             publishing_started_at = NOW(),
             publishing_heartbeat_at = NOW(),
             publishing_lease_expires_at = NOW() + INTERVAL '5 minutes',
             updated_at = NOW()
         WHERE id = $1
           AND status IN ('scheduled', 'failed_retryable')
           AND fb_post_id IS NULL
         RETURNING *`,
        [postTargetId, effectiveDryRun]
      );
      await client.query('RELEASE SAVEPOINT sp_lock_target');

      if (lockRes.rowCount === 0) {
        return { action: 'skipped_concurrent_lock' };
      }

      const mediaRes = await client.query(
        `SELECT pm.sort_order, ma.id, ma.source_type, ma.media_type, ma.mime_type,
                ma.file_size_bytes, ma.storage_path, ma.remote_url, ma.status
         FROM post_media pm
         INNER JOIN media_assets ma ON ma.id = pm.media_asset_id
         WHERE pm.post_id = $1
         ORDER BY pm.sort_order ASC`,
        [currentTarget.post_id]
      );

      await syncMasterPostStatus(client, currentTarget.post_id);
      return {
        action: 'locked',
        target: lockRes.rows[0],
        page,
        effectiveDryRun,
        postType: currentTarget.post_type,
        linkUrl: currentTarget.link_url,
        postTitle: currentTarget.post_title,
        mediaAssets: mediaRes.rows,
      };
    } catch (err) {
      if (err?.code === '23505') {
        await client.query('ROLLBACK TO SAVEPOINT sp_lock_target');
        // Hủy dòng dry-run đang cố đổi cờ sang FALSE; tuyệt đối không retry mù
        await client.query(
          `UPDATE post_targets
           SET status = 'cancelled',
               last_error_code = NULL,
               last_error_subcode = NULL,
               last_error_category = 'DUPLICATE_REAL_TARGET',
               last_error_message = 'Dòng dry-run cố chuyển sang is_dry_run=FALSE nhưng bản ghi đăng thật (post_id, page_id, FALSE) đã tồn tại (SQLSTATE 23505)',
               updated_at = NOW()
           WHERE id = $1
             AND is_dry_run = TRUE`,
          [postTargetId]
        );
        await syncMasterPostStatus(client, currentTarget.post_id);
        if (boss && job?.id) {
          await boss.complete(
            QUEUE_NAMES.POST_PUBLISH_PAGE,
            job.id,
            { cancelledDuplicate23505: true },
            { db: txDb }
          );
        }
        logger.warn('Cancelled dry-run target due to SQLSTATE 23505 duplicate real target', {
          post_target_id: postTargetId,
          post_id: currentTarget.post_id,
          page_id: currentTarget.page_id,
        });
        return { action: 'cancelled_duplicate_23505' };
      }
      throw err;
    }
  });

  if (prepResult.action !== 'locked') {
    return { outcome: prepResult.action, ...prepResult };
  }

  const { target, page, effectiveDryRun, postType, linkUrl, postTitle, mediaAssets } = prepResult;

  // Bước 3A: Chế độ Dry-Run -> không gọi Graph API, ghi `dry_run_payload`, giữ `fb_post_id = NULL`
  if (effectiveDryRun) {
    const dryRunPayload = {
      simulated: true,
      fb_page_id: page.fb_page_id,
      page_name: page.page_name,
      post_type: postType,
      message: target.rendered_message,
      link: linkUrl || null,
      media_asset_ids: Array.isArray(mediaAssets) ? mediaAssets.map((m) => m.id) : [],
      media_count: Array.isArray(mediaAssets) ? mediaAssets.length : 0,
      evaluated_at: nowFn().toISOString(),
    };

    await withTransaction(dbPool, async (client) => {
      await client.query(
        `UPDATE post_targets
         SET status = 'published',
             fb_post_id = NULL,
             published_at = NOW(),
             publishing_lease_expires_at = NULL,
             dry_run_payload = $2::jsonb,
             last_error_code = NULL,
             last_error_subcode = NULL,
             last_error_category = NULL,
             last_error_message = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [target.id, JSON.stringify(dryRunPayload)]
      );
      await syncMasterPostStatus(client, target.post_id);
    });

    return { outcome: 'published_dry_run', target_id: target.id };
  }

  // Bước 3B: Đăng thật lên Meta Graph API + Lease/Heartbeat + job.signal Abort
  let abortTriggered = false;
  const onAbort = () => {
    abortTriggered = true;
    void markTargetNeedsReconcileOnTimeout(dbPool, target.id, 'JOB_SIGNAL_ABORTED');
  };
  if (job?.signal) {
    if (job.signal.aborted) {
      abortTriggered = true;
      await markTargetNeedsReconcileOnTimeout(dbPool, target.id, 'JOB_SIGNAL_ABORTED');
      return { outcome: 'aborted_before_http' };
    }
    job.signal.addEventListener('abort', onAbort, { once: true });
  }

  const heartbeatTimer = setInterval(() => {
    void dbPool
      .query(
        `UPDATE post_targets
         SET publishing_heartbeat_at = NOW(),
             publishing_lease_expires_at = NOW() + INTERVAL '5 minutes',
             updated_at = NOW()
         WHERE id = $1 AND status = 'publishing'`,
        [target.id]
      )
      .catch(() => {});
  }, HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  try {
    const pageAccessToken = decryptToken(
      {
        ciphertext: page.encrypted_page_token,
        keyId: page.encryption_key_id,
        iv: page.encryption_iv,
        authTag: page.encryption_auth_tag,
      },
      config.ENCRYPTION_KEYS_JSON
    );

    let fbRes;
    if (postType === 'text' || postType === 'link') {
      fbRes = await graphClient.publishFeedPost({
        fbPageId: page.fb_page_id,
        pageAccessToken,
        message: target.rendered_message,
        link: postType === 'link' ? linkUrl : undefined,
        published: true,
        signal: job?.signal,
      });
    } else if (postType === 'photo') {
      if (!mediaAssets || mediaAssets.length !== 1) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Bài photo thiếu đúng 1 media asset');
      }
      const mediaInput = await resolveAssetInput(config, mediaAssets[0]);
      fbRes = await graphClient.publishPhotoPost({
        fbPageId: page.fb_page_id,
        pageAccessToken,
        caption: target.rendered_message || undefined,
        imagePath: mediaInput.localPath || undefined,
        imageUrl: mediaInput.localPath ? undefined : mediaInput.remoteUrl,
        filename: mediaInput.filename,
        mimeType: mediaInput.mimeType,
        published: true,
        signal: job?.signal,
      });
    } else if (postType === 'multi_photo') {
      if (!mediaAssets || mediaAssets.length < 2) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Bài multi_photo cần ít nhất 2 media assets');
      }
      const uploadedIds = Array.isArray(target.fb_unpublished_media_ids)
        ? [...target.fb_unpublished_media_ids]
        : [];
      for (let idx = uploadedIds.length; idx < mediaAssets.length; idx += 1) {
        const asset = mediaAssets[idx];
        const mediaInput = await resolveAssetInput(config, asset);
        const upRes = await graphClient.uploadUnpublishedPhoto({
          fbPageId: page.fb_page_id,
          pageAccessToken,
          imagePath: mediaInput.localPath || undefined,
          imageUrl: mediaInput.localPath ? undefined : mediaInput.remoteUrl,
          filename: mediaInput.filename,
          mimeType: mediaInput.mimeType,
          signal: job?.signal,
        });
        if (!upRes?.id) {
          throw new GraphApiError({
            statusCode: 502,
            code: 'GRAPH_API_INVALID_RESPONSE',
            message: 'Meta Graph API không trả về id ảnh tạm (published=false)',
            isAmbiguousAfterSend: true,
          });
        }
        uploadedIds.push(String(upRes.id));
        await dbPool.query(
          `UPDATE post_targets
           SET fb_unpublished_media_ids = $2::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [target.id, JSON.stringify(uploadedIds)]
        );
      }
      fbRes = await graphClient.publishFeedPost({
        fbPageId: page.fb_page_id,
        pageAccessToken,
        message: target.rendered_message || undefined,
        attachedMediaIds: uploadedIds,
        published: true,
        signal: job?.signal,
      });
    } else if (postType === 'video') {
      if (!mediaAssets || mediaAssets.length !== 1) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Bài video thiếu đúng 1 media asset');
      }
      const mediaInput = await resolveAssetInput(config, mediaAssets[0]);
      fbRes = await graphClient.publishVideoResumable({
        fbPageId: page.fb_page_id,
        pageAccessToken,
        videoPath: mediaInput.localPath || undefined,
        videoUrl: mediaInput.localPath ? undefined : mediaInput.remoteUrl,
        fileSize: mediaInput.fileSize ?? undefined,
        title: postTitle || undefined,
        description: target.rendered_message || undefined,
        filename: mediaInput.filename,
        mimeType: mediaInput.mimeType,
        published: true,
        signal: job?.signal,
      });
    } else {
      throw new AppError(400, 'VALIDATION_ERROR', `post_type không được hỗ trợ: ${postType}`);
    }

    if (abortTriggered || job?.signal?.aborted) {
      await markTargetNeedsReconcileOnTimeout(dbPool, target.id, 'JOB_SIGNAL_ABORTED_AFTER_HTTP');
      return { outcome: 'aborted_marked_needs_reconcile' };
    }

    const fbPostId =
      postType === 'photo'
        ? fbRes?.post_id
          ? String(fbRes.post_id)
          : fbRes?.id
            ? String(fbRes.id)
            : null
        : fbRes?.id
          ? String(fbRes.id)
          : null;
    if (!fbPostId) {
      throw new GraphApiError({
        statusCode: 502,
        code: 'GRAPH_API_INVALID_RESPONSE',
        message: 'Meta Graph API không trả về id bài đăng sau khi POST /{page-id}/feed',
        isAmbiguousAfterSend: true,
      });
    }

    let fbPermalinkUrl = null;
    if (typeof fbRes?.permalink_url === 'string' && fbRes.permalink_url.trim()) {
      const rawPermalink = fbRes.permalink_url.trim();
      fbPermalinkUrl = rawPermalink.startsWith('/')
        ? `https://www.facebook.com${rawPermalink}`
        : rawPermalink;
    }
    if (!fbPermalinkUrl && typeof graphClient.getNodePermalink === 'function') {
      try {
        fbPermalinkUrl = await graphClient.getNodePermalink({
          nodeId: fbPostId,
          pageAccessToken,
          signal: job?.signal,
        });
      } catch {
        // Best-effort: không làm fail job nếu Meta chưa kịp trả permalink_url
        fbPermalinkUrl = null;
      }
    }

    if (
      !fbPermalinkUrl &&
      postType === 'video' &&
      !fbPostId.includes('_') &&
      page.fb_page_id
    ) {
      fbPermalinkUrl = `https://www.facebook.com/${page.fb_page_id}/videos/${fbPostId}`;
    }

    await withTransaction(dbPool, async (client) => {
      await client.query(
        `UPDATE post_targets
         SET status = 'published',
             fb_post_id = $2,
             fb_permalink_url = COALESCE($3, fb_permalink_url),
             published_at = NOW(),
             needs_reconcile = FALSE,
             publishing_lease_expires_at = NULL,
             last_error_code = NULL,
             last_error_subcode = NULL,
             last_error_category = NULL,
             last_error_message = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [target.id, fbPostId, fbPermalinkUrl]
      );
      await syncMasterPostStatus(client, target.post_id);
    });

    return {
      outcome: 'published_real',
      target_id: target.id,
      fb_post_id: fbPostId,
      fb_permalink_url: fbPermalinkUrl,
    };
  } catch (err) {
    if (abortTriggered || job?.signal?.aborted) {
      await markTargetNeedsReconcileOnTimeout(dbPool, target.id, 'JOB_SIGNAL_ABORTED_IN_ERROR');
      return { outcome: 'aborted_marked_needs_reconcile' };
    }

    // Bước 4: Error Classifier
    const classified = classifyGraphError(err, Number(target.attempt_count || 1), jitterFn);
    const safeErrMsg = redactString(String(err?.message || 'Graph API Error'), [
      config.FB_APP_SECRET,
    ]).slice(0, 1000);

    const outcome = await withTransaction(dbPool, async (client, txDb) => {
      const canRetryMore =
        classified.retryable &&
        Number(target.attempt_count || 1) < Number(target.max_attempts || 5);

      if (classified.category === 'TOKEN_EXPIRED_190') {
        await client.query(
          `UPDATE fb_pages
           SET token_status = 'reauth_required',
               is_auto_post_enabled = FALSE,
               pause_reason = 'TOKEN_EXPIRED_190',
               paused_at = COALESCE(paused_at, NOW()),
               reauth_reason = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [page.id, safeErrMsg]
        );
        await client.query(
          `INSERT INTO system_alerts (
             alert_type, severity, connected_account_id, page_id, post_target_id, title, message, action_instructions
           ) VALUES ('REAUTH_REQUIRED', 'critical', $1, $2, $3, $4, $5, $6)`,
          [
            page.connected_account_id,
            page.id,
            target.id,
            `Token Page "${page.page_name}" hết hạn (lỗi 190)`,
            safeErrMsg,
            'Vào mục Kết nối Facebook và thực hiện OAuth lại để cấp token mới, sau đó gọi /resume trên Page.',
          ]
        );
      } else if (classified.category === 'PAGE_BLOCKED_368') {
        await client.query(
          `UPDATE fb_pages
           SET is_auto_post_enabled = FALSE,
               pause_reason = 'META_ERROR_368',
               paused_at = COALESCE(paused_at, NOW()),
               updated_at = NOW()
           WHERE id = $1`,
          [page.id]
        );
        await client.query(
          `INSERT INTO system_alerts (
             alert_type, severity, connected_account_id, page_id, post_target_id, title, message, action_instructions
           ) VALUES ('PAGE_PAUSED_368', 'critical', $1, $2, $3, $4, $5, $6)`,
          [
            page.connected_account_id,
            page.id,
            target.id,
            `Meta tạm chặn Page "${page.page_name}" (lỗi 368)`,
            safeErrMsg,
            'Hệ thống đã tự động tắt Auto-Post toàn Page. Kiểm tra chất lượng nội dung trên Page trước khi gọi /resume.',
          ]
        );
      } else if (classified.category === 'RATE_LIMIT_OR_BUC') {
        await client.query(
          `UPDATE fb_pages
           SET buc_cooldown_until = NOW() + ($2 * INTERVAL '1 second'),
               last_buc_usage_json = COALESCE($3::jsonb, last_buc_usage_json),
               updated_at = NOW()
           WHERE id = $1`,
          [
            page.id,
            classified.cooldownSeconds,
            classified.bucUsage ? JSON.stringify(classified.bucUsage) : null,
          ]
        );
        if (classified.alertType === 'RATE_LIMIT_BUC_80001') {
          await client.query(
            `INSERT INTO system_alerts (
               alert_type, severity, connected_account_id, page_id, post_target_id, title, message, action_instructions
             ) VALUES ('RATE_LIMIT_BUC_80001', 'warning', $1, $2, $3, $4, $5, $6)`,
            [
              page.connected_account_id,
              page.id,
              target.id,
              `Page "${page.page_name}" chạm ngưỡng BUC (80001)`,
              safeErrMsg,
              'Hệ thống tự đặt cooldown theo X-Business-Use-Case-Usage và sẽ tự động thử lại sau cooldown.',
            ]
          );
        }
      }

      if (canRetryMore) {
        const delaySec = classified.retryDelaySeconds;
        await client.query(
          `UPDATE post_targets
           SET status = 'failed_retryable',
               needs_reconcile = $2,
               publishing_lease_expires_at = NULL,
               next_retry_at = NOW() + ($3 * INTERVAL '1 second'),
               last_error_code = $4,
               last_error_subcode = $5,
               last_error_category = $6,
               last_error_message = $7,
               last_fbtrace_id = $8,
               updated_at = NOW()
           WHERE id = $1`,
          [
            target.id,
            classified.needsReconcile,
            delaySec,
            classified.fbCode,
            classified.fbSubcode,
            classified.category,
            safeErrMsg,
            classified.fbtraceId,
          ]
        );

        if (boss && job?.id) {
          await boss.complete(
            QUEUE_NAMES.POST_PUBLISH_PAGE,
            job.id,
            { scheduledRetry: true, category: classified.category, delaySec },
            { db: txDb }
          );
          const retryJobId = await boss.send(
            QUEUE_NAMES.POST_PUBLISH_PAGE,
            { postTargetId: target.id, retryAttempt: Number(target.attempt_count) + 1 },
            { singletonKey: String(target.id), startAfter: delaySec, db: txDb }
          );
          if (retryJobId) {
            await client.query(
              `UPDATE post_targets SET queue_job_id = $2, updated_at = NOW() WHERE id = $1`,
              [target.id, String(retryJobId)]
            );
          }
        }

        await syncMasterPostStatus(client, target.post_id);
        return { outcome: 'failed_retryable_scheduled', category: classified.category, delaySec };
      }

      // Lỗi dứt điểm hoặc hết max_attempts
      await client.query(
        `UPDATE post_targets
         SET status = 'failed',
             needs_reconcile = $2,
             publishing_lease_expires_at = NULL,
             last_error_code = $3,
             last_error_subcode = $4,
             last_error_category = $5,
             last_error_message = $6,
             last_fbtrace_id = $7,
             updated_at = NOW()
         WHERE id = $1`,
        [
          target.id,
          classified.needsReconcile,
          classified.fbCode,
          classified.fbSubcode,
          classified.category,
          safeErrMsg,
          classified.fbtraceId,
        ]
      );

      if (classified.needsReconcile) {
        await client.query(
          `INSERT INTO system_alerts (
             alert_type, severity, connected_account_id, page_id, post_target_id, title, message, action_instructions
           ) VALUES ('STUCK_POST_UNCONFIRMED', 'warning', $1, $2, $3, $4, $5, $6)`,
          [
            page.connected_account_id,
            page.id,
            target.id,
            `Bài đăng hết lượt thử sau lỗi mơ hồ trên Page "${page.page_name}"`,
            safeErrMsg,
            'Chạy đối soát /reconcile-posts hoặc kiểm tra Page trước khi Retry.',
          ]
        );
      }

      await syncMasterPostStatus(client, target.post_id);
      return { outcome: 'failed_terminal', category: classified.category };
    });

    return outcome;
  } finally {
    clearInterval(heartbeatTimer);
    if (job?.signal) {
      job.signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Đăng ký worker handlers & cron cho `post-publish-page` và `stuck-publishing-reconcile`.
 */
export async function registerPostWorkers({
  boss,
  dbPool,
  config,
  graphClient,
  pollingIntervalSeconds = 1,
}) {
  await boss.work(
    QUEUE_NAMES.POST_PUBLISH_PAGE,
    { pollingIntervalSeconds, batchSize: 1 },
    async ([job]) => {
      return processPostPublishPageJob({ dbPool, config, graphClient, boss, job });
    }
  );

  await boss.schedule(
    QUEUE_NAMES.STUCK_PUBLISHING_RECONCILE,
    '*/5 * * * *',
    {},
    { tz: 'Asia/Ho_Chi_Minh' }
  );

  await boss.work(
    QUEUE_NAMES.STUCK_PUBLISHING_RECONCILE,
    { pollingIntervalSeconds: 2, batchSize: 1 },
    async () => {
      return runStuckPublishingReconcileJob({ dbPool, config, graphClient, boss });
    }
  );

  await boss.schedule(
    QUEUE_NAMES.RECURRING_SCHEDULE_TICK,
    '* * * * *',
    {},
    { tz: 'Asia/Ho_Chi_Minh' }
  );

  await boss.work(
    QUEUE_NAMES.RECURRING_SCHEDULE_TICK,
    { pollingIntervalSeconds: 2, batchSize: 1 },
    async () => {
      return runRecurringScheduleTickJob({ dbPool, config, boss });
    }
  );
}
