/**
 * Service Webhooks & Meta Callbacks (`src/modules/webhooks/service.mjs` — Bước g.5)
 * - GET /webhooks/facebook: xác minh `hub.verify_token` bằng `crypto.timingSafeEqual` (so độ dài trước),
 *   trả `hub.challenge` dạng `text/plain` (ngoại lệ duy nhất không bọc JSON `dry_run`).
 * - POST /webhooks/facebook: kiểm tra `X-Hub-Signature-256` (`^sha256=[a-fA-F0-9]{64}$`), decode hex sang Buffer 32B,
 *   so sánh `crypto.timingSafeEqual` với HMAC-SHA256(rawBody, FB_APP_SECRET), lưu `webhook_events`
 *   (`expires_at = NOW() + 30 days`, chống trùng qua `delivery_hash`), đẩy job `webhook-event-process` & trả `200 OK` ngay.
 * - Worker `webhook-event-process`: xử lý `feed` (chuyển `scheduled_on_fb` -> `published` nếu khớp — cần đối chiếu tài liệu Meta),
 *   và khi hết retry chuyển `failed` phải đặt `expires_at = NOW() + INTERVAL '90 days'`.
 * - Callback `deauthorize` & `data-deletion`: xác thực `signed_request` HMAC-SHA256 bằng `FB_APP_SECRET` (cần đối chiếu tài liệu Meta).
 */

import crypto from 'node:crypto';
import { extractClientIp, extractSafeUserAgent, writeAuditLog } from '../../common/audit.mjs';
import { sha256Hex } from '../../common/crypto.mjs';
import { AppError } from '../../common/errors.mjs';
import { redactString } from '../../common/logger.mjs';
import { withTransaction } from '../../infra/db.mjs';
import { QUEUE_NAMES } from '../../infra/queue.mjs';
import { syncMasterPostStatus } from '../posts/worker.mjs';

const SIGNATURE_HEADER_RE = /^sha256=([a-fA-F0-9]{64})$/;
const HOST_HEADER_RE = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/;

/**
 * M7.1: Xác minh Webhook Subscription (`hub.mode === 'subscribe'`, `timingSafeEqual`).
 */
export function verifyWebhookSubscription({ config, mode, verifyToken, challenge }) {
  if (mode !== 'subscribe' || typeof verifyToken !== 'string' || typeof challenge !== 'string') {
    throw new AppError(400, 'VALIDATION_ERROR', 'Tham số xác minh Webhook không hợp lệ');
  }

  const providedBuf = Buffer.from(verifyToken, 'utf8');
  const expectedBuf = Buffer.from(config.WEBHOOK_VERIFY_TOKEN, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    throw new AppError(403, 'WEBHOOK_VERIFY_FAILED', 'Verify token của Webhook không khớp');
  }

  return challenge;
}

/**
 * Kiểm tra header `X-Hub-Signature-256` trên raw body Buffer (32 bytes).
 */
export function verifyWebhookSignature({ rawBody, signatureHeader, appSecret }) {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Thiếu raw body hoặc chữ ký Webhook không hợp lệ');
  }

  const match = SIGNATURE_HEADER_RE.exec(typeof signatureHeader === 'string' ? signatureHeader.trim() : '');
  if (!match) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Header X-Hub-Signature-256 thiếu hoặc sai định dạng');
  }

  const sigBuf = Buffer.from(match[1], 'hex'); // 32 bytes
  const expectedBuf = crypto.createHmac('sha256', String(appSecret)).update(rawBody).digest(); // 32 bytes

  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Chữ ký X-Hub-Signature-256 không khớp');
  }

  return true;
}

/**
 * Giải mã & xác thực Meta `signed_request` (`<base64url_sig>.<base64url_payload>`).
 * (Cơ chế signed_request HMAC-SHA256 cần đối chiếu tài liệu Meta khi chuyển Production).
 */
export function parseAndVerifySignedRequest(signedRequest, appSecret) {
  if (typeof signedRequest !== 'string') {
    throw new AppError(401, 'INVALID_SIGNED_REQUEST', 'signed_request không hợp lệ');
  }
  const parts = signedRequest.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AppError(401, 'INVALID_SIGNED_REQUEST', 'Định dạng signed_request không hợp lệ');
  }

  const [encodedSig, encodedPayload] = parts;
  let sigBuf;
  let payload;
  try {
    sigBuf = Buffer.from(encodedSig, 'base64url');
    const payloadJson = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    payload = JSON.parse(payloadJson);
  } catch {
    throw new AppError(401, 'INVALID_SIGNED_REQUEST', 'Không thể giải mã signed_request');
  }

  if (!payload || typeof payload !== 'object' || String(payload.algorithm || '').toUpperCase() !== 'HMAC-SHA256') {
    throw new AppError(401, 'INVALID_SIGNED_REQUEST', 'Thuật toán signed_request không phải HMAC-SHA256');
  }

  const expectedBuf = crypto
    .createHmac('sha256', String(appSecret))
    .update(encodedPayload)
    .digest();

  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new AppError(401, 'INVALID_SIGNED_REQUEST', 'Chữ ký signed_request không khớp');
  }

  return payload;
}

function normalizeWebhookEntries(body) {
  const records = [];
  for (const entry of body.entry || []) {
    const fbPageId = String(entry.id);
    const fallbackTime = typeof entry.time === 'number' && Number.isFinite(entry.time)
      ? new Date(entry.time * 1000)
      : null;

    if (Array.isArray(entry.changes) && entry.changes.length > 0) {
      entry.changes.forEach((change, idx) => {
        const val = change && typeof change.value === 'object' && change.value !== null ? change.value : {};
        const createdTimeSec = typeof val.created_time === 'number' && Number.isFinite(val.created_time)
          ? new Date(val.created_time * 1000)
          : fallbackTime;
        const deliveryHash = sha256Hex(
          JSON.stringify({
            object: body.object,
            entry_id: fbPageId,
            time: entry.time ?? null,
            idx,
            change,
          })
        );
        records.push({
          deliveryHash,
          objectType: body.object,
          fbPageId,
          field: change?.field ? String(change.field).slice(0, 64) : null,
          itemType: val?.item ? String(val.item).slice(0, 64) : null,
          verb: val?.verb ? String(val.verb).slice(0, 32) : null,
          fbPostId: val?.post_id ? String(val.post_id).slice(0, 128) : null,
          fbCommentId: val?.comment_id ? String(val.comment_id).slice(0, 128) : null,
          eventTimestamp: createdTimeSec,
          payload: { object: body.object, entry_id: fbPageId, time: entry.time ?? null, change },
        });
      });
    } else if (Array.isArray(entry.messaging) && entry.messaging.length > 0) {
      entry.messaging.forEach((msg, idx) => {
        const deliveryHash = sha256Hex(
          JSON.stringify({
            object: body.object,
            entry_id: fbPageId,
            time: entry.time ?? null,
            idx,
            messaging: msg,
          })
        );
        records.push({
          deliveryHash,
          objectType: body.object,
          fbPageId,
          field: 'messaging',
          itemType: 'messaging',
          verb: null,
          fbPostId: null,
          fbCommentId: null,
          eventTimestamp: fallbackTime,
          payload: { object: body.object, entry_id: fbPageId, time: entry.time ?? null, messaging: msg },
        });
      });
    } else {
      const deliveryHash = sha256Hex(
        JSON.stringify({
          object: body.object,
          entry_id: fbPageId,
          time: entry.time ?? null,
        })
      );
      records.push({
        deliveryHash,
        objectType: body.object,
        fbPageId,
        field: 'entry',
        itemType: null,
        verb: null,
        fbPostId: null,
        fbCommentId: null,
        eventTimestamp: fallbackTime,
        payload: { object: body.object, entry },
      });
    }
  }
  return records;
}

/**
 * M7.2: Lưu webhook events (`expires_at = NOW() + 30 days`) và đẩy job `webhook-event-process`.
 */
export async function ingestFacebookWebhook({ dbPool, queueAdapter = null, body }) {
  const records = normalizeWebhookEntries(body);
  if (records.length === 0) {
    return { received: true, stored_events: 0, duplicated_events: 0, event_ids: [] };
  }

  return withTransaction(dbPool, async (client) => {
    const txDb = {
      executeSql: (text, values) => client.query(text, values),
    };

    const pageIdsCache = new Map();
    const eventIds = [];
    let duplicatedCount = 0;

    for (const rec of records) {
      let pageId = pageIdsCache.get(rec.fbPageId);
      if (pageId === undefined) {
        const pageRes = await client.query(
          `SELECT id FROM fb_pages WHERE fb_page_id = $1 LIMIT 1`,
          [rec.fbPageId]
        );
        pageId = pageRes.rowCount > 0 ? pageRes.rows[0].id : null;
        pageIdsCache.set(rec.fbPageId, pageId);
      }

      const insertRes = await client.query(
        `INSERT INTO webhook_events (
           delivery_hash, object_type, fb_page_id, page_id, field, item_type, verb,
           fb_post_id, fb_comment_id, event_timestamp, payload, status, expires_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'pending', NOW() + INTERVAL '30 days'
         )
         ON CONFLICT (delivery_hash) DO NOTHING
         RETURNING id`,
        [
          rec.deliveryHash,
          rec.objectType,
          rec.fbPageId,
          pageId,
          rec.field,
          rec.itemType,
          rec.verb,
          rec.fbPostId,
          rec.fbCommentId,
          rec.eventTimestamp,
          JSON.stringify(rec.payload),
        ]
      );

      if (insertRes.rowCount === 0) {
        duplicatedCount += 1;
        continue;
      }

      const eventId = insertRes.rows[0].id;
      eventIds.push(eventId);

      if (queueAdapter?.boss) {
        await queueAdapter.boss.send(
          QUEUE_NAMES.WEBHOOK_EVENT_PROCESS,
          { webhookEventId: eventId },
          { singletonKey: String(eventId), db: txDb }
        );
      }
    }

    return {
      received: true,
      stored_events: eventIds.length,
      duplicated_events: duplicatedCount,
      event_ids: eventIds,
    };
  });
}

/**
 * Worker handler cho queue `webhook-event-process`.
 * - Xử lý sự kiện `feed` (chuyển `scheduled_on_fb` -> `published` nếu khớp — cần đối chiếu tài liệu Meta).
 * - Khi hết retry (`retryCount >= retryLimit`) chuyển `failed` phải đặt `expires_at = NOW() + INTERVAL '90 days'`.
 */
export async function processWebhookEventJob({
  dbPool,
  job = null,
  onEventHook = null,
}) {
  const webhookEventId = job?.data?.webhookEventId;
  if (!webhookEventId) {
    return { skipped: true, reason: 'missing_webhook_event_id' };
  }

  const retryCount = Number(job?.retryCount ?? 0);
  const retryLimit = Number(job?.retryLimit ?? 3);

  try {
    return await withTransaction(dbPool, async (client) => {
      const evRes = await client.query(
        `SELECT * FROM webhook_events WHERE id = $1 FOR UPDATE`,
        [webhookEventId]
      );
      if (evRes.rowCount === 0) {
        return { skipped: true, reason: 'event_not_found' };
      }

      const ev = evRes.rows[0];
      if (ev.status === 'processed' || ev.status === 'ignored') {
        return { skipped: true, reason: `already_${ev.status}` };
      }

      await client.query(
        `UPDATE webhook_events SET status = 'processing' WHERE id = $1`,
        [webhookEventId]
      );

      if (typeof onEventHook === 'function') {
        await onEventHook(ev, client);
      }

      let resolvedPageId = ev.page_id;
      if (!resolvedPageId && ev.fb_page_id) {
        const pageRes = await client.query(
          `SELECT id FROM fb_pages WHERE fb_page_id = $1 LIMIT 1`,
          [ev.fb_page_id]
        );
        resolvedPageId = pageRes.rowCount > 0 ? pageRes.rows[0].id : null;
      }

      // Xử lý sự kiện `feed` cho bài đăng theo dõi (cần đối chiếu tài liệu Meta về cấu trúc webhook feed)
      if (ev.field === 'feed' && ev.fb_post_id) {
        const targetRes = await client.query(
          `SELECT id, post_id, status
           FROM post_targets
           WHERE fb_post_id = $1 AND is_dry_run = FALSE
           LIMIT 1
           FOR UPDATE`,
          [ev.fb_post_id]
        );

        if (targetRes.rowCount > 0) {
          const target = targetRes.rows[0];
          if (target.status === 'scheduled_on_fb' && ev.verb !== 'remove') {
            await client.query(
              `UPDATE post_targets
               SET status = 'published',
                   published_at = COALESCE(published_at, $2, NOW()),
                   updated_at = NOW()
               WHERE id = $1`,
              [target.id, ev.event_timestamp]
            );
            await syncMasterPostStatus(client, target.post_id);
          }

          await client.query(
            `UPDATE webhook_events
             SET status = 'processed',
                 page_id = COALESCE(page_id, $2),
                 processed_at = NOW(),
                 error_message = NULL
             WHERE id = $1`,
            [webhookEventId, resolvedPageId]
          );
          return { outcome: 'processed', matched_target_id: target.id };
        }
      }

      await client.query(
        `UPDATE webhook_events
         SET status = 'ignored',
             page_id = COALESCE(page_id, $2),
             processed_at = NOW(),
             error_message = NULL
         WHERE id = $1`,
        [webhookEventId, resolvedPageId]
      );
      return { outcome: 'ignored' };
    });
  } catch (err) {
    const safeMsg = redactString(err?.message || 'Webhook processing failed').slice(0, 1000);
    if (retryCount >= retryLimit) {
      await dbPool.query(
        `UPDATE webhook_events
         SET status = 'failed',
             expires_at = NOW() + INTERVAL '90 days',
             error_message = $2
         WHERE id = $1`,
        [webhookEventId, safeMsg]
      );
    } else {
      await dbPool.query(
        `UPDATE webhook_events
         SET status = 'pending',
             error_message = $2
         WHERE id = $1`,
        [webhookEventId, safeMsg]
      );
    }
    throw err;
  }
}

export async function registerWebhookWorkers({
  boss,
  dbPool,
  pollingIntervalSeconds = 1,
  onEventHook = null,
}) {
  await boss.work(
    QUEUE_NAMES.WEBHOOK_EVENT_PROCESS,
    { pollingIntervalSeconds, batchSize: 1, includeMetadata: true },
    async ([job]) => {
      return processWebhookEventJob({ dbPool, job, onEventHook });
    }
  );
}

/**
 * M7.5: POST /api/v1/webhooks/facebook/deauthorize
 * Xác thực `signed_request`, đánh dấu tài khoản & Page liên kết `revoked`.
 */
export async function handleMetaDeauthorize({ dbPool, config, req, signedRequest }) {
  const payload = parseAndVerifySignedRequest(signedRequest, config.FB_APP_SECRET);
  const fbUserId = payload.user_id ? String(payload.user_id) : null;
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const result = await withTransaction(dbPool, async (client) => {
    let revokedPages = [];
    let accountId = null;

    if (fbUserId) {
      const accRes = await client.query(
        `UPDATE fb_connected_accounts
         SET token_status = 'revoked',
             reauth_reason = 'Người dùng đã gỡ quyền ứng dụng từ Facebook (Deauthorize Callback)',
             updated_at = NOW()
         WHERE fb_user_id = $1
         RETURNING id`,
        [fbUserId]
      );

      if (accRes.rowCount > 0) {
        accountId = accRes.rows[0].id;
        const pageRes = await client.query(
          `UPDATE fb_pages
           SET status = 'revoked',
               token_status = 'revoked',
               is_auto_post_enabled = FALSE,
               pause_reason = 'USER_DEAUTHORIZED_APP',
               paused_at = COALESCE(paused_at, NOW()),
               reauth_reason = 'Ứng dụng đã bị gỡ quyền qua Meta Deauthorize Callback',
               updated_at = NOW()
           WHERE connected_account_id = $1
           RETURNING id, page_name`,
          [accountId]
        );
        revokedPages = pageRes.rows;

        for (const p of revokedPages) {
          await client.query(
            `INSERT INTO system_alerts (
               alert_type, severity, connected_account_id, page_id, title, message, action_instructions
             ) VALUES (
               'PAGE_REVOKED', 'critical', $1, $2, $3, $4, $5
             )`,
            [
              accountId,
              p.id,
              `Page "${p.page_name}" bị thu hồi do gỡ ứng dụng Facebook`,
              'Meta đã gửi Deauthorize Callback. Auto-post đã bị tắt an toàn.',
              'Kết nối lại tài khoản Facebook qua OAuth trong bảng điều khiển Admin.',
            ]
          );
        }
      }
    }

    const deliveryHash = sha256Hex(`deauthorize:${fbUserId || 'unknown'}:${Date.now()}:${crypto.randomUUID()}`);
    await client.query(
      `INSERT INTO webhook_events (
         delivery_hash, object_type, field, payload, status, processed_at, expires_at
       ) VALUES ($1, 'deauthorize', 'deauthorize', $2::jsonb, 'processed', NOW(), NOW() + INTERVAL '90 days')`,
      [deliveryHash, JSON.stringify({ fb_user_id: fbUserId, issued_at: payload.issued_at ?? null })]
    );

    await writeAuditLog(client, {
      action: 'META_APP_DEAUTHORIZED',
      entityType: 'fb_connected_account',
      entityId: accountId || fbUserId || 'unknown',
      ipAddress: ip,
      userAgent,
      metadata: {
        fb_user_id: fbUserId,
        revoked_page_count: revokedPages.length,
      },
    });

    return {
      deauthorized: true,
      fb_user_id: fbUserId,
      revoked_page_count: revokedPages.length,
    };
  });

  return result;
}

function resolvePublicStatusUrl(req, confirmationCode, config = null) {
  const configuredBase = typeof config?.PUBLIC_BASE_URL === 'string' ? config.PUBLIC_BASE_URL.trim() : '';
  if (configuredBase) {
    return `${configuredBase.replace(/\/+$/, '')}/api/v1/webhooks/facebook/data-deletion/${confirmationCode}`;
  }
  const hostHeader = req.get('host');
  const proto = req.protocol === 'https' ? 'https' : 'http';
  if (typeof hostHeader === 'string' && HOST_HEADER_RE.test(hostHeader.trim())) {
    return `${proto}://${hostHeader.trim()}/api/v1/webhooks/facebook/data-deletion/${confirmationCode}`;
  }
  return `/api/v1/webhooks/facebook/data-deletion/${confirmationCode}`;
}

/**
 * M7.6: POST /api/v1/webhooks/facebook/data-deletion
 * Trả `{ url, confirmation_code }` theo chuẩn Meta (cần đối chiếu tài liệu Meta).
 */
export async function handleMetaDataDeletion({ dbPool, config, req, signedRequest }) {
  const payload = parseAndVerifySignedRequest(signedRequest, config.FB_APP_SECRET);
  const fbUserId = payload.user_id ? String(payload.user_id) : null;
  const confirmationCode = crypto.randomBytes(16).toString('hex');
  const statusUrl = resolvePublicStatusUrl(req, confirmationCode, config);
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  await withTransaction(dbPool, async (client) => {
    let accountId = null;
    if (fbUserId) {
      const accRes = await client.query(
        `UPDATE fb_connected_accounts
         SET token_status = 'revoked',
             reauth_reason = 'Yêu cầu xóa dữ liệu qua Meta Data Deletion Callback',
             updated_at = NOW()
         WHERE fb_user_id = $1
         RETURNING id`,
        [fbUserId]
      );
      if (accRes.rowCount > 0) {
        accountId = accRes.rows[0].id;
        await client.query(
          `UPDATE fb_pages
           SET status = 'revoked',
               token_status = 'revoked',
               is_auto_post_enabled = FALSE,
               pause_reason = 'META_DATA_DELETION',
               paused_at = COALESCE(paused_at, NOW()),
               updated_at = NOW()
           WHERE connected_account_id = $1`,
          [accountId]
        );
      }
    }

    const deliveryHash = sha256Hex(`data_deletion:${confirmationCode}`);
    await client.query(
      `INSERT INTO webhook_events (
         delivery_hash, object_type, field, payload, status, processed_at, expires_at
       ) VALUES (
         $1, 'data_deletion', 'data_deletion', $2::jsonb, 'processed', NOW(), NOW() + INTERVAL '365 days'
       )`,
      [
        deliveryHash,
        JSON.stringify({
          confirmation_code: confirmationCode,
          fb_user_id: fbUserId,
          issued_at: payload.issued_at ?? null,
          deletion_status: 'completed',
        }),
      ]
    );

    await writeAuditLog(client, {
      action: 'META_DATA_DELETION_REQUESTED',
      entityType: 'data_deletion',
      entityId: confirmationCode,
      ipAddress: ip,
      userAgent,
      metadata: {
        confirmation_code: confirmationCode,
        fb_user_id: fbUserId,
        connected_account_id: accountId,
      },
    });
  });

  return {
    url: statusUrl,
    confirmation_code: confirmationCode,
  };
}

/**
 * M7.7: GET /api/v1/webhooks/facebook/data-deletion/:confirmationCode
 */
export async function getDataDeletionStatus({ dbPool, confirmationCode }) {
  const res = await dbPool.query(
    `SELECT received_at, processed_at, payload
     FROM webhook_events
     WHERE object_type = 'data_deletion'
       AND payload->>'confirmation_code' = $1
     LIMIT 1`,
    [confirmationCode]
  );

  if (res.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy yêu cầu xóa dữ liệu theo confirmation_code');
  }

  const row = res.rows[0];
  return {
    confirmation_code: confirmationCode,
    status: row.payload?.deletion_status || 'completed',
    requested_at: row.received_at,
    processed_at: row.processed_at,
  };
}
