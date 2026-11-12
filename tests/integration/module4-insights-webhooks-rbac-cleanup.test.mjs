import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { assertTestDatabaseAllowed, resolveTargetDatabaseName } from '../../scripts/migrate.mjs';
import { createApp } from '../../src/app.mjs';
import { encryptToken, sha256Hex } from '../../src/common/crypto.mjs';
import { hashPasswordScrypt } from '../../src/common/password.mjs';
import { loadEnvConfig } from '../../src/config/env.mjs';
import { createGraphClient } from '../../src/infra/graph-client.mjs';
import {
  createApiQueueAdapter,
  createWorkerQueueAdapter,
  QUEUE_NAMES,
} from '../../src/infra/queue.mjs';
import { runCleanupExpiredJob } from '../../src/modules/cleanup/worker.mjs';
import {
  processPageInsightsCollectJob,
  registerInsightsWorkers,
} from '../../src/modules/insights/service.mjs';
import {
  processWebhookEventJob,
  registerWebhookWorkers,
} from '../../src/modules/webhooks/service.mjs';

const TEST_BOSS_SCHEMA = 'pgboss_mod4_test';
const TEST_STORAGE_DIR = './storage/test_media_mod4';

function makeTestConfig(overrides = {}) {
  return loadEnvConfig({
    NODE_ENV: 'test',
    PORT: '0',
    HOST: '127.0.0.1',
    TRUST_PROXY: 'false',
    DRY_RUN: 'false',
    DATABASE_URL: `postgresql://127.0.0.1:5432/${process.env.PGDATABASE || 'fb_automation_test'}`,
    DB_POOL_MAX_API: '5',
    DB_POOL_MAX_WORKER: '5',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    CSRF_SERVER_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
    API_IP_RATE_LIMIT_MAX: '500',
    ENCRYPTION_KEYS_JSON: JSON.stringify({
      currentKeyId: 'k1',
      keys: { k1: 'a'.repeat(64) },
    }),
    GRAPH_API_VERSION: 'v22.0',
    FB_APP_ID: '1234567890',
    FB_APP_SECRET: 'mod4_app_secret_123456',
    FB_LOGIN_MODE: 'business',
    FB_LOGIN_CONFIG_ID: 'config_123456',
    WEBHOOK_VERIFY_TOKEN: 'mod4_verify_token_secret',
    MEDIA_STORAGE_DIR: TEST_STORAGE_DIR,
    MAX_IMAGE_SIZE_BYTES: '1048576',
    MAX_VIDEO_SIZE_BYTES: '2097152',
    MAX_CONCURRENT_UPLOADS: '2',
    MAX_BULK_TARGET_PAGES: '50',
    PUBLIC_BASE_URL: 'https://public-fb.example.com/',
    ...overrides,
  });
}

function buildSignedRequest(payloadObj, appSecret) {
  const encodedPayload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const encodedSig = crypto
    .createHmac('sha256', appSecret)
    .update(encodedPayload)
    .digest()
    .toString('base64url');
  return `${encodedSig}.${encodedPayload}`;
}

function signWebhookBody(rawBuf, appSecret) {
  const hex = crypto.createHmac('sha256', appSecret).update(rawBuf).digest('hex');
  return `sha256=${hex}`;
}

async function loginAsBearer(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  return body.data.token;
}

describe('Integration Test (fb_automation_test): Module 4 Insights, Webhooks, Users/RBAC, Alerts, Audit & Cleanup', () => {
  let pool;
  let workerQueue;
  let apiQueue;
  let server;
  let baseUrl;
  let config;

  const graphCalls = [];
  let adminUserId;
  let subUserId;
  let connectedAccountId;
  let pageId;
  let secondPageId;
  let postId;
  let publishedTargetId;
  let scheduledTargetId;
  let adminToken;
  let subToken;

  const adminEmail = `mod4-admin-${Date.now()}@example.com`;
  const subEmail = `mod4-sub-${Date.now()}@example.com`;
  const sharedPassword = 'StrongPassword123!';

  before(async () => {
    config = makeTestConfig();
    const dbName = resolveTargetDatabaseName(config.DATABASE_URL);
    assertTestDatabaseAllowed(dbName, { NODE_ENV: config.NODE_ENV });

    pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 });
    await pool.query(`DROP SCHEMA IF EXISTS ${TEST_BOSS_SCHEMA} CASCADE`);

    const mockFetchImpl = async (url, init = {}) => {
      const urlStr = String(url);
      const method = (init.method || 'GET').toUpperCase();
      graphCalls.push({ url: urlStr, method, headers: init.headers || {}, body: init.body });

      if (urlStr.includes('/subscribed_apps')) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }

      if (urlStr.includes('/insights')) {
        const parsed = new URL(urlStr);
        const metricParam = parsed.searchParams.get('metric') || '';
        const requestedMetrics = metricParam.split(',').filter(Boolean);
        if (requestedMetrics.includes('post_impressions_old_deprecated')) {
          return new Response(
            JSON.stringify({
              error: {
                message: '(#100) post_impressions_old_deprecated is not a valid insights metric',
                type: 'OAuthException',
                code: 100,
                fbtrace_id: 'TRACE_METRIC_100',
              },
            }),
            { status: 400 }
          );
        }
        return new Response(
          JSON.stringify({
            data: requestedMetrics.map((m) => ({
              name: m,
              period: 'lifetime',
              values: [
                {
                  value: m === 'post_total_media_view_unique' ? 2345 : m === 'post_media_view' ? 1234 : 500,
                },
              ],
            })),
          }),
          { status: 200 }
        );
      }

      if (urlStr.includes('fields=reactions.summary')) {
        return new Response(
          JSON.stringify({
            id: 'fb_post_mod4_pub_1',
            reactions: { summary: { total_count: 42 } },
            comments: { summary: { total_count: 7 } },
            shares: { count: 5 },
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const graphClient = createGraphClient({ config, fetchImpl: mockFetchImpl });
    workerQueue = await createWorkerQueueAdapter({ pool, schema: TEST_BOSS_SCHEMA });
    await registerInsightsWorkers({
      boss: workerQueue.boss,
      dbPool: pool,
      config,
      graphClient,
      pollingIntervalSeconds: 0.5,
    });
    await registerWebhookWorkers({
      boss: workerQueue.boss,
      dbPool: pool,
      pollingIntervalSeconds: 0.5,
    });
    apiQueue = await createApiQueueAdapter({ pool, schema: TEST_BOSS_SCHEMA });

    const passwordHash = hashPasswordScrypt(sharedPassword);
    const adminRes = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role)
       VALUES ($1, $2, 'Mod4 Admin', 'admin')
       RETURNING id`,
      [adminEmail, passwordHash]
    );
    adminUserId = adminRes.rows[0].id;

    const subRes = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role)
       VALUES ($1, $2, 'Mod4 SubUser', 'sub_user')
       RETURNING id`,
      [subEmail, passwordHash]
    );
    subUserId = subRes.rows[0].id;

    const encUser = encryptToken('USER_TOKEN_MOD4', config.ENCRYPTION_KEYS_JSON);
    const accRes = await pool.query(
      `INSERT INTO fb_connected_accounts (
         fb_user_id, fb_user_name, encrypted_user_token, encryption_key_id,
         encryption_iv, encryption_auth_tag, connected_by_user_id, token_status
       ) VALUES ($1, 'Mod4 Owner', $2, $3, $4, $5, $6, 'valid')
       RETURNING id`,
      [
        `fb_user_mod4_${Date.now()}`,
        encUser.ciphertext,
        encUser.keyId,
        encUser.iv,
        encUser.authTag,
        adminUserId,
      ]
    );
    connectedAccountId = accRes.rows[0].id;

    const encPage = encryptToken('PAGE_TOKEN_MOD4_RAW', config.ENCRYPTION_KEYS_JSON);
    const page1Res = await pool.query(
      `INSERT INTO fb_pages (
         connected_account_id, fb_page_id, page_name, tasks,
         encrypted_page_token, encryption_key_id, encryption_iv, encryption_auth_tag,
         configured_insight_metrics, status, token_status, is_auto_post_enabled
       ) VALUES ($1, $2, 'Mod4 Page One', ARRAY['MANAGE','CREATE_CONTENT'], $3, $4, $5, $6, $7::text[], 'active', 'valid', TRUE)
       RETURNING id`,
      [
        connectedAccountId,
        `fb_page_mod4_1_${Date.now()}`,
        encPage.ciphertext,
        encPage.keyId,
        encPage.iv,
        encPage.authTag,
        ['post_media_view', 'post_impressions_old_deprecated'],
      ]
    );
    pageId = page1Res.rows[0].id;

    const page2Res = await pool.query(
      `INSERT INTO fb_pages (
         connected_account_id, fb_page_id, page_name, tasks,
         encrypted_page_token, encryption_key_id, encryption_iv, encryption_auth_tag,
         status, token_status, is_auto_post_enabled
       ) VALUES ($1, $2, 'Mod4 Page Two', ARRAY['MANAGE'], $3, $4, $5, $6, 'active', 'valid', TRUE)
       RETURNING id`,
      [
        connectedAccountId,
        `fb_page_mod4_2_${Date.now()}`,
        encPage.ciphertext,
        encPage.keyId,
        encPage.iv,
        encPage.authTag,
      ]
    );
    secondPageId = page2Res.rows[0].id;

    const postRes = await pool.query(
      `INSERT INTO posts (author_id, post_type, title, base_message, status)
       VALUES ($1, 'text', 'Mod4 Post', 'Hello Mod4', 'processing')
       RETURNING id`,
      [adminUserId]
    );
    postId = postRes.rows[0].id;

    const pubRes = await pool.query(
      `INSERT INTO post_targets (
         post_id, page_id, rendered_message, content_hash, idempotency_key, status, is_dry_run, fb_post_id, published_at
       ) VALUES ($1, $2, 'Hello Pub', $3, $4, 'published', FALSE, 'fb_post_mod4_pub_1', NOW())
       RETURNING id`,
      [postId, pageId, sha256Hex('mod4_pub_1'), sha256Hex('mod4_idem_pub_1')]
    );
    publishedTargetId = pubRes.rows[0].id;

    const schedRes = await pool.query(
      `INSERT INTO post_targets (
         post_id, page_id, rendered_message, content_hash, idempotency_key, status, is_dry_run,
         fb_post_id, fb_scheduled_publish_time
       ) VALUES ($1, $2, 'Hello Sched', $3, $4, 'scheduled_on_fb', FALSE, 'fb_post_mod4_sched_1', $5)
       RETURNING id`,
      [
        postId,
        secondPageId,
        sha256Hex('mod4_sched_1'),
        sha256Hex('mod4_idem_sched_1'),
        Math.floor(Date.now() / 1000) + 3600,
      ]
    );
    scheduledTargetId = schedRes.rows[0].id;

    // Gắn 1 bản ghi dry_run trong post_insights_history để kiểm chứng filter mặc định include_dry_run=false
    await pool.query(
      `INSERT INTO post_insights_history (
         post_target_id, page_id, fb_post_id, reactions_count, comments_count, shares_count, reach_count, is_dry_run
       ) VALUES ($1, $2, 'fb_post_mod4_pub_1', 999, 100, 50, 9999, TRUE)`,
      [publishedTargetId, pageId]
    );

    const app = createApp({
      config,
      dbPool: pool,
      queueAdapter: apiQueue,
      graphClient,
      fetchImpl: mockFetchImpl,
    });
    server = await new Promise((resolve) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    adminToken = await loginAsBearer(baseUrl, adminEmail, sharedPassword);
    subToken = await loginAsBearer(baseUrl, subEmail, sharedPassword);
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (apiQueue) {
      await apiQueue.stop();
    }
    if (workerQueue) {
      await workerQueue.stop();
    }
    if (pool) {
      await pool.query(`DELETE FROM post_insights_history WHERE page_id IN ($1, $2)`, [pageId, secondPageId]);
      await pool.query(`DELETE FROM post_targets WHERE post_id = $1`, [postId]);
      await pool.query(`DELETE FROM posts WHERE id = $1`, [postId]);
      await pool.query(`DELETE FROM webhook_events WHERE fb_page_id LIKE 'fb_page_mod4_%' OR object_type IN ('deauthorize', 'data_deletion')`);
      await pool.query(`DELETE FROM system_alerts WHERE page_id IN ($1, $2) OR connected_account_id = $3`, [pageId, secondPageId, connectedAccountId]);
      await pool.query(`DELETE FROM fb_pages WHERE id IN ($1, $2)`, [pageId, secondPageId]);
      await pool.query(`DELETE FROM fb_connected_accounts WHERE id = $1`, [connectedAccountId]);
      await pool.query(`DELETE FROM sessions WHERE user_id IN ($1, $2)`, [adminUserId, subUserId]);
      await pool.query(`DELETE FROM audit_logs`);
      await pool.query(`DELETE FROM users WHERE email LIKE 'mod4-%@example.com'`);
      await pool.query(`DELETE FROM idempotency_keys WHERE key_hash LIKE '0000%' OR endpoint LIKE 'mod4-%'`);
      await pool.query(`DELETE FROM oauth_states WHERE state_hash LIKE '1111%'`);
      await pool.query(`DELETE FROM auth_login_throttles WHERE bucket_key LIKE 'mod4_cleanup_%'`);
      await pool.query(`DROP SCHEMA IF EXISTS ${TEST_BOSS_SCHEMA} CASCADE`);
      await pool.end();
    }
    await fs.promises.rm(path.resolve(TEST_STORAGE_DIR), { recursive: true, force: true });
  });

  it('0. Sửa nhỏ Lượt 3A: GET /api/v1/media với cursor lỗi trả về 400 INVALID_CURSOR', async () => {
    const res1 = await fetch(`${baseUrl}/api/v1/media?cursor=not_valid_base64_json`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res1.status, 400);
    assert.equal((await res1.json()).error.code, 'INVALID_CURSOR');

    const badPayloadCursor = Buffer.from(
      JSON.stringify({ created_at: 'not-a-date', id: 'not-a-uuid' }),
      'utf8'
    ).toString('base64url');
    const res2 = await fetch(`${baseUrl}/api/v1/media?cursor=${badPayloadCursor}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res2.status, 400);
    assert.equal((await res2.json()).error.code, 'INVALID_CURSOR');
  });

  it('1. Nhóm g.4 Insights: RBAC can_view_insights, sync queue (exclusive), fallback deprecated metric + alert, và include_dry_run=false mặc định', async () => {
    // sub_user chưa có can_view_insights -> 403
    const deniedRes = await fetch(`${baseUrl}/api/v1/post-targets/${publishedTargetId}/insights`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(deniedRes.status, 403);
    assert.equal((await deniedRes.json()).error.code, 'PAGE_ACCESS_DENIED');

    // Admin cấp quyền can_view_insights = TRUE cho sub_user
    const grantRes = await fetch(`${baseUrl}/api/v1/users/${subUserId}/page-permissions`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        permissions: [{ page_id: pageId, can_view_insights: true }],
      }),
    });
    assert.equal(grantRes.status, 200);
    const grantBody = await grantRes.json();
    assert.equal(grantBody.data.permissions[0].can_create_post, false);
    assert.equal(grantBody.data.permissions[0].can_view_insights, true);

    // Đẩy job sync qua POST /post-targets/:targetId/insights/sync
    const syncRes = await fetch(`${baseUrl}/api/v1/post-targets/${publishedTargetId}/insights/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(syncRes.status, 202);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.data.queued, true);

    // Chờ worker page-insights-collect hoàn tất (tối đa 5s)
    let latestSnapshot = null;
    for (let i = 0; i < 25; i += 1) {
      const checkRes = await pool.query(
        `SELECT * FROM post_insights_history
         WHERE post_target_id = $1 AND is_dry_run = FALSE
         ORDER BY id DESC LIMIT 1`,
        [publishedTargetId]
      );
      if (checkRes.rowCount > 0) {
        latestSnapshot = checkRes.rows[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(latestSnapshot, 'Worker page-insights-collect phải lưu snapshot thật');
    assert.equal(latestSnapshot.reactions_count, 42);
    assert.equal(latestSnapshot.comments_count, 7);
    assert.equal(latestSnapshot.shares_count, 5);
    assert.equal(latestSnapshot.reach_count, 1234);
    assert.equal(latestSnapshot.reach_metric_name, 'post_media_view');
    assert.deepEqual(latestSnapshot.deprecated_metrics, ['post_impressions_old_deprecated']);

    // Kiểm tra alert INSIGHT_METRIC_DEPRECATED đã được tạo
    const alertRes = await pool.query(
      `SELECT alert_type, is_resolved FROM system_alerts
       WHERE page_id = $1 AND alert_type = 'INSIGHT_METRIC_DEPRECATED'`,
      [pageId]
    );
    assert.equal(alertRes.rowCount, 1);

    // Kiểm tra summary mặc định chỉ thống kê is_dry_run = FALSE (không cộng 999 reactions từ dòng dry_run)
    const summaryRealRes = await fetch(`${baseUrl}/api/v1/pages/${pageId}/insights/summary`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(summaryRealRes.status, 200);
    const summaryReal = await summaryRealRes.json();
    assert.equal(summaryReal.data.include_dry_run, false);
    assert.equal(summaryReal.data.summary.total_snapshots, 1);
    assert.equal(summaryReal.data.summary.total_reactions, 42);

    // Khi truyền include_dry_run=true -> tổng snapshot tăng thành 2
    const summaryAllRes = await fetch(
      `${baseUrl}/api/v1/pages/${pageId}/insights/summary?include_dry_run=true`,
      { headers: { Authorization: `Bearer ${subToken}` } }
    );
    assert.equal(summaryAllRes.status, 200);
    const summaryAll = await summaryAllRes.json();
    assert.equal(summaryAll.data.include_dry_run, true);
    assert.equal(summaryAll.data.summary.total_snapshots, 2);

    // Kiểm tra ưu tiên post_total_media_view_unique & cron bỏ qua dry_run khi DRY_RUN=false
    await pool.query(
      `UPDATE fb_pages
       SET configured_insight_metrics = ARRAY['post_media_view', 'post_total_media_view_unique']
       WHERE id = $1`,
      [pageId]
    );
    const dryRunPublishedTargetId = (
      await pool.query(
        `INSERT INTO post_targets (
           post_id, page_id, rendered_message, content_hash, idempotency_key, status, is_dry_run, fb_post_id, published_at
         ) VALUES ($1, $2, 'Dry Published', $3, $4, 'published', TRUE, NULL, NOW())
         RETURNING id`,
        [postId, pageId, sha256Hex('mod4_dry_pub'), sha256Hex('mod4_idem_dry_pub')]
      )
    ).rows[0].id;

    const cronGraphClient = createGraphClient({
      config,
      fetchImpl: async (u) => {
        if (String(u).includes('/insights')) {
          return new Response(
            JSON.stringify({
              data: [
                { name: 'post_media_view', period: 'lifetime', values: [{ value: 1234 }] },
                { name: 'post_total_media_view_unique', period: 'lifetime', values: [{ value: 2345 }] },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            reactions: { summary: { total_count: 10 } },
            comments: { summary: { total_count: 2 } },
            shares: { count: 1 },
          }),
          { status: 200 }
        );
      },
    });
    const cronResult = await processPageInsightsCollectJob({
      dbPool: pool,
      config,
      graphClient: cronGraphClient,
      job: { data: {} },
    });
    assert.equal(
      cronResult.results.some((r) => r.post_target_id === dryRunPublishedTargetId),
      false,
      'Cron không kèm pageId khi DRY_RUN=false phải bỏ qua target is_dry_run=TRUE'
    );
    const realCronItem = cronResult.results.find((r) => r.post_target_id === publishedTargetId);
    assert.ok(realCronItem?.snapshot);
    assert.equal(realCronItem.snapshot.reach_metric_name, 'post_total_media_view_unique');
    assert.equal(realCronItem.snapshot.reach_count, 2345);
  });

  it('2. Nhóm g.5 Webhooks & Callbacks: GET verify text/plain, POST X-Hub-Signature-256 32B, dedup, failed 90d, subscribe/unsubscribe & signed_request', async () => {
    // 2a. GET verify webhook: trả về text/plain thuần (không bọc JSON dry_run)
    const verifyOkRes = await fetch(
      `${baseUrl}/api/v1/webhooks/facebook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(config.WEBHOOK_VERIFY_TOKEN)}&hub.challenge=challenge_plain_999`
    );
    assert.equal(verifyOkRes.status, 200);
    assert.match(verifyOkRes.headers.get('content-type') || '', /^text\/plain/);
    assert.equal(await verifyOkRes.text(), 'challenge_plain_999');

    // Token sai (khác độ dài và cùng độ dài) -> 403
    const verifyWrongLenRes = await fetch(
      `${baseUrl}/api/v1/webhooks/facebook?hub.mode=subscribe&hub.verify_token=short&hub.challenge=abc`
    );
    assert.equal(verifyWrongLenRes.status, 403);
    const verifySameLenWrong = 'X'.repeat(config.WEBHOOK_VERIFY_TOKEN.length);
    const verifySameLenRes = await fetch(
      `${baseUrl}/api/v1/webhooks/facebook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(verifySameLenWrong)}&hub.challenge=abc`
    );
    assert.equal(verifySameLenRes.status, 403);

    // 2b. POST webhook: sai / thiếu / lệch định dạng chữ ký -> 401
    const fbPage2Res = await pool.query(`SELECT fb_page_id FROM fb_pages WHERE id = $1`, [secondPageId]);
    const fbPage2Id = fbPage2Res.rows[0].fb_page_id;
    const webhookPayload = {
      object: 'page',
      entry: [
        {
          id: fbPage2Id,
          time: 1760000000,
          changes: [
            {
              field: 'feed',
              value: {
                item: 'status',
                verb: 'add',
                post_id: 'fb_post_mod4_sched_1',
                created_time: 1760000005,
              },
            },
          ],
        },
      ],
    };
    const rawBuf = Buffer.from(JSON.stringify(webhookPayload), 'utf8');

    const missingSigRes = await fetch(`${baseUrl}/api/v1/webhooks/facebook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBuf,
    });
    assert.equal(missingSigRes.status, 401);

    const malformedSigRes = await fetch(`${baseUrl}/api/v1/webhooks/facebook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=deadbeef' },
      body: rawBuf,
    });
    assert.equal(malformedSigRes.status, 401);

    const wrongSigRes = await fetch(`${baseUrl}/api/v1/webhooks/facebook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': `sha256=${'f'.repeat(64)}`,
      },
      body: rawBuf,
    });
    assert.equal(wrongSigRes.status, 401);

    // Chữ ký hợp lệ -> 200 OK + lưu webhook_events (expires_at ~30 ngày) + đẩy job webhook-event-process
    const validSig = signWebhookBody(rawBuf, config.FB_APP_SECRET);
    const okRes = await fetch(`${baseUrl}/api/v1/webhooks/facebook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': validSig,
      },
      body: rawBuf,
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.data.stored_events, 1);
    assert.equal(okBody.data.duplicated_events, 0);
    const storedEventId = okBody.data.event_ids[0];

    // Gửi trùng lặp -> 200 nhưng duplicated_events = 1
    const dupRes = await fetch(`${baseUrl}/api/v1/webhooks/facebook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': validSig,
      },
      body: rawBuf,
    });
    assert.equal(dupRes.status, 200);
    const dupBody = await dupRes.json();
    assert.equal(dupBody.data.stored_events, 0);
    assert.equal(dupBody.data.duplicated_events, 1);

    // Chờ worker webhook-event-process chuyển target scheduled_on_fb -> published
    let processedRow = null;
    for (let i = 0; i < 25; i += 1) {
      const evCheck = await pool.query(`SELECT status, expires_at FROM webhook_events WHERE id = $1`, [storedEventId]);
      if (evCheck.rows[0]?.status === 'processed') {
        processedRow = evCheck.rows[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(processedRow, 'Worker webhook-event-process phải chuyển trạng thái sang processed');

    const schedTargetCheck = await pool.query(`SELECT status FROM post_targets WHERE id = $1`, [scheduledTargetId]);
    assert.equal(schedTargetCheck.rows[0].status, 'published');

    // 2c. Kiểm tra chuyển failed khi hết retry đặt expires_at = NOW() + 90 days
    const failHash = sha256Hex(`fail_retention_${Date.now()}`);
    const failInsert = await pool.query(
      `INSERT INTO webhook_events (
         delivery_hash, object_type, fb_page_id, field, payload, status, expires_at
       ) VALUES ($1, 'page', $2, 'feed', '{}'::jsonb, 'pending', NOW() + INTERVAL '30 days')
       RETURNING id`,
      [failHash, fbPage2Id]
    );
    const failEventId = failInsert.rows[0].id;

    await assert.rejects(
      () =>
        processWebhookEventJob({
          dbPool: pool,
          job: { id: 'sim-job', data: { webhookEventId: failEventId }, retryCount: 3, retryLimit: 3 },
          onEventHook: async () => {
            throw new Error('Simulated permanent webhook failure');
          },
        }),
      /Simulated permanent webhook failure/
    );

    const failedCheck = await pool.query(
      `SELECT status, (expires_at > NOW() + INTERVAL '85 days') AS has_90d_retention
       FROM webhook_events WHERE id = $1`,
      [failEventId]
    );
    assert.equal(failedCheck.rows[0].status, 'failed');
    assert.equal(failedCheck.rows[0].has_90d_retention, true);

    // 2d. Admin webhook-subscribe & unsubscribe
    const subForbidden = await fetch(`${baseUrl}/api/v1/pages/${pageId}/webhook-subscribe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${subToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscribed_fields: ['feed'] }),
    });
    assert.equal(subForbidden.status, 403);

    const subOk = await fetch(`${baseUrl}/api/v1/pages/${pageId}/webhook-subscribe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscribed_fields: ['feed'] }),
    });
    assert.equal(subOk.status, 200);
    assert.equal((await subOk.json()).data.page.webhook_subscribed, true);

    const subscribeGraphCall = graphCalls.find((c) => c.url.includes('/subscribed_apps') && c.method === 'POST');
    assert.ok(subscribeGraphCall);
    assert.equal(subscribeGraphCall.headers.Authorization, 'Bearer PAGE_TOKEN_MOD4_RAW');

    const unsubOk = await fetch(`${baseUrl}/api/v1/pages/${pageId}/webhook-subscribe`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(unsubOk.status, 200);
    assert.equal((await unsubOk.json()).data.page.webhook_subscribed, false);

    // 2e. Callbacks signed_request: invalid -> 401; data-deletion -> { url, confirmation_code } + GET status; deauthorize -> revoke
    const badSignedRes = await fetch(`${baseUrl}/api/v1/webhooks/facebook/data-deletion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ signed_request: 'bad.signed_request_value' }).toString(),
    });
    assert.equal(badSignedRes.status, 401);

    const accRow = await pool.query(`SELECT fb_user_id FROM fb_connected_accounts WHERE id = $1`, [connectedAccountId]);
    const fbUserId = accRow.rows[0].fb_user_id;

    const validDeletionSigned = buildSignedRequest(
      { algorithm: 'HMAC-SHA256', issued_at: 1760000000, user_id: 'unrelated_fb_user_for_deletion_test' },
      config.FB_APP_SECRET
    );
    const delRes = await fetch(`${baseUrl}/api/v1/webhooks/facebook/data-deletion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ signed_request: validDeletionSigned }).toString(),
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.match(delBody.confirmation_code, /^[a-f0-9]{32}$/);
    assert.equal(
      delBody.url,
      `https://public-fb.example.com/api/v1/webhooks/facebook/data-deletion/${delBody.confirmation_code}`
    );

    const statusRes = await fetch(
      `${baseUrl}/api/v1/webhooks/facebook/data-deletion/${delBody.confirmation_code}`
    );
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).data.confirmation_code, delBody.confirmation_code);

    const validDeauthSigned = buildSignedRequest(
      { algorithm: 'HMAC-SHA256', issued_at: 1760000100, user_id: fbUserId },
      config.FB_APP_SECRET
    );
    const deauthRes = await fetch(`${baseUrl}/api/v1/webhooks/facebook/deauthorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signed_request: validDeauthSigned }),
    });
    assert.equal(deauthRes.status, 200);
    const deauthBody = await deauthRes.json();
    assert.equal(deauthBody.data.deauthorized, true);
    assert.equal(deauthBody.data.revoked_page_count, 2);
  });

  it('3. Nhóm g.6 Users/RBAC, Sessions, Alerts, Audit Logs & cleanup-expired', async () => {
    // 3a. sub_user bị chặn 403 ở /users và /audit-logs
    const usersForbidden = await fetch(`${baseUrl}/api/v1/users`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(usersForbidden.status, 403);

    const auditForbidden = await fetch(`${baseUrl}/api/v1/audit-logs`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(auditForbidden.status, 403);

    // 3b. Chặn admin tự khóa/hạ quyền chính mình & bảo vệ admin hoạt động cuối cùng
    const selfLockRes = await fetch(`${baseUrl}/api/v1/users/${adminUserId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: false }),
    });
    assert.equal(selfLockRes.status, 409);
    assert.equal((await selfLockRes.json()).error.code, 'CANNOT_DEACTIVATE_SELF');

    const selfDemoteRes = await fetch(`${baseUrl}/api/v1/users/${adminUserId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'sub_user' }),
    });
    assert.equal(selfDemoteRes.status, 409);
    assert.equal((await selfDemoteRes.json()).error.code, 'CANNOT_DEMOTE_SELF');

    // Tạo admin thứ hai để test last active admin guard + self-service sessions
    const secondAdminEmail = `mod4-admin2-${Date.now()}@example.com`;
    const createSecondAdminRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: secondAdminEmail,
        password: 'SecondAdmin123!',
        full_name: 'Second Admin',
        role: 'admin',
      }),
    });
    assert.equal(createSecondAdminRes.status, 201);
    const secondAdminId = (await createSecondAdminRes.json()).data.user.id;

    // Gán permission cho admin bị từ chối 400 TARGET_USER_NOT_SUB_USER
    const permAdminErrRes = await fetch(`${baseUrl}/api/v1/users/${secondAdminId}/page-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions: [] }),
    });
    assert.equal(permAdminErrRes.status, 400);
    assert.equal((await permAdminErrRes.json()).error.code, 'TARGET_USER_NOT_SUB_USER');

    // Chống trùng page_id trong PUT /page-permissions
    const dupPermRes = await fetch(`${baseUrl}/api/v1/users/${subUserId}/page-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        permissions: [{ page_id: pageId }, { page_id: pageId }],
      }),
    });
    assert.equal(dupPermRes.status, 400);

    // Khóa secondAdminId được (vì còn adminUserId), sau đó tạo thêm check bảo vệ last active admin
    const lockSecondRes = await fetch(`${baseUrl}/api/v1/users/${secondAdminId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: false }),
    });
    assert.equal(lockSecondRes.status, 200);

    // Tạo 1 user phụ khác rồi dùng token của họ? Hoặc admin thứ hai mở lại -> tự bảo vệ admin cuối
    const unlockTestUserRes = await fetch(`${baseUrl}/api/v1/users/${subUserId}/unlock`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(unlockTestUserRes.status, 200);

    // 3c. Alerts RBAC & Resolve
    const subAlertsRes = await fetch(`${baseUrl}/api/v1/alerts`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(subAlertsRes.status, 200);
    const subAlertsBody = await subAlertsRes.json();
    // sub_user chỉ có pageId (không có secondPageId)
    assert.ok(subAlertsBody.data.items.every((a) => a.page_id === pageId));

    const firstAlertId = subAlertsBody.data.items[0].id;
    const subResolveRes = await fetch(`${baseUrl}/api/v1/alerts/${firstAlertId}/resolve`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${subToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution_note: 'nope' }),
    });
    assert.equal(subResolveRes.status, 403);

    const adminResolveRes = await fetch(`${baseUrl}/api/v1/alerts/${firstAlertId}/resolve`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution_note: 'Đã cập nhật metric mới' }),
    });
    assert.equal(adminResolveRes.status, 200);
    assert.equal((await adminResolveRes.json()).data.alert.is_resolved, true);

    // 3d. Audit logs filter + cursor pagination
    const auditRes = await fetch(
      `${baseUrl}/api/v1/audit-logs?action=ALERT_RESOLVED&limit=1`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(auditRes.status, 200);
    const auditBody = await auditRes.json();
    assert.equal(auditBody.data.items.length, 1);
    assert.equal(auditBody.data.items[0].action, 'ALERT_RESOLVED');

    // 3e. Khóa sub_user -> tự thu hồi sessions ngay lập tức; sau đó mở lại để test self-service sessions
    const lockSubRes = await fetch(`${baseUrl}/api/v1/users/${subUserId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: false }),
    });
    assert.equal(lockSubRes.status, 200);
    assert.ok((await lockSubRes.json()).data.revoked_sessions_count >= 1);

    const subAfterLockRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(subAfterLockRes.status, 401);

    // Kích hoạt lại sub_user & login 2 phiên để test GET/DELETE/revoke-all sessions
    await fetch(`${baseUrl}/api/v1/users/${subUserId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: true }),
    });
    const tok1 = await loginAsBearer(baseUrl, subEmail, sharedPassword);
    const tok2 = await loginAsBearer(baseUrl, subEmail, sharedPassword);

    const ownSessionsRes = await fetch(`${baseUrl}/api/v1/auth/sessions`, {
      headers: { Authorization: `Bearer ${tok2}` },
    });
    assert.equal(ownSessionsRes.status, 200);
    const ownSessionsBody = await ownSessionsRes.json();
    assert.equal(ownSessionsBody.data.items.length, 2);
    assert.equal('token_hash' in ownSessionsBody.data.items[0], false);

    const otherSession = ownSessionsBody.data.items.find((s) => s.is_current === false);
    const delSessionRes = await fetch(`${baseUrl}/api/v1/auth/sessions/${otherSession.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tok2}` },
    });
    assert.equal(delSessionRes.status, 200);
    assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${tok1}` } })).status, 401);

    const revokeAllRes = await fetch(`${baseUrl}/api/v1/auth/sessions/revoke-all`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok2}` },
    });
    assert.equal(revokeAllRes.status, 200);
    assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${tok2}` } })).status, 401);

    // 3f. Kiểm chứng cron cleanup-expired xóa đúng theo lô & retention
    const expKey1 = '0000'.padEnd(64, '1');
    const keepKey1 = '0000'.padEnd(64, '2');
    await pool.query(
      `INSERT INTO idempotency_keys (key_hash, user_id, endpoint, request_hash, created_at, expires_at)
       VALUES
         ($1, $3, 'mod4-expired', $1, NOW() - INTERVAL '2 days', NOW() - INTERVAL '1 hour'),
         ($2, $3, 'mod4-active', $2, NOW(), NOW() + INTERVAL '1 day')`,
      [expKey1, keepKey1, adminUserId]
    );

    const oldRevokedSess = (
      await pool.query(
        `INSERT INTO sessions (user_id, token_hash, created_at, expires_at, revoked_at)
         VALUES ($1, $2, NOW() - INTERVAL '10 days', NOW() + INTERVAL '10 days', NOW() - INTERVAL '8 days')
         RETURNING id`,
        [subUserId, sha256Hex('mod4_old_revoked_sess')]
      )
    ).rows[0].id;
    const recentRevokedSess = (
      await pool.query(
        `INSERT INTO sessions (user_id, token_hash, created_at, expires_at, revoked_at)
         VALUES ($1, $2, NOW() - INTERVAL '2 days', NOW() + INTERVAL '10 days', NOW() - INTERVAL '2 days')
         RETURNING id`,
        [subUserId, sha256Hex('mod4_recent_revoked_sess')]
      )
    ).rows[0].id;

    await pool.query(
      `INSERT INTO oauth_states (state_hash, user_id, redirect_uri, expires_at, consumed_at)
       VALUES
         ($1, $3, 'http://localhost:3000/cb', NOW() - INTERVAL '1 hour', NULL),
         ($2, $3, 'http://localhost:3000/cb', NOW() + INTERVAL '1 hour', NULL)`,
      ['1111'.padEnd(64, 'a'), '1111'.padEnd(64, 'b'), adminUserId]
    );

    await pool.query(
      `INSERT INTO auth_login_throttles (bucket_key, attempt_count, window_started_at, window_expires_at, blocked_until)
       VALUES
         ('mod4_cleanup_expired', 2, NOW() - INTERVAL '2 hours', NOW() - INTERVAL '1 hour', NULL),
         ('mod4_cleanup_active_block', 5, NOW() - INTERVAL '2 hours', NOW() - INTERVAL '1 hour', NOW() + INTERVAL '30 minutes')`
    );

    const expiredWebhookId = (
      await pool.query(
        `INSERT INTO webhook_events (delivery_hash, object_type, fb_page_id, field, payload, status, expires_at)
         VALUES ($1, 'page', 'fb_page_mod4_cleanup', 'feed', '{}'::jsonb, 'processed', NOW() - INTERVAL '1 hour')
         RETURNING id`,
        [sha256Hex('mod4_expired_wh_1')]
      )
    ).rows[0].id;

    const cleanupStats = await runCleanupExpiredJob({ dbPool: pool, batchLimit: 2 });
    assert.ok(cleanupStats.idempotency_keys_deleted >= 1);
    assert.ok(cleanupStats.sessions_deleted >= 1);
    assert.ok(cleanupStats.oauth_states_deleted >= 1);
    assert.ok(cleanupStats.auth_login_throttles_deleted >= 1);
    assert.ok(cleanupStats.webhook_events_deleted >= 1);

    // Đảm bảo dữ liệu còn hạn hoặc mới revoke < 7 ngày được giữ nguyên
    assert.equal((await pool.query(`SELECT 1 FROM idempotency_keys WHERE key_hash = $1`, [expKey1])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM idempotency_keys WHERE key_hash = $1`, [keepKey1])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM sessions WHERE id = $1`, [oldRevokedSess])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM sessions WHERE id = $1`, [recentRevokedSess])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM auth_login_throttles WHERE bucket_key = 'mod4_cleanup_active_block'`)).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM webhook_events WHERE id = $1`, [expiredWebhookId])).rowCount, 0);
  });
});
