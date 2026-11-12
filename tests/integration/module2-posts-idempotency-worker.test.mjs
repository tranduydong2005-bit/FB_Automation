import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import {
  assertTestDatabaseAllowed,
  resolveTargetDatabaseName,
} from '../../scripts/migrate.mjs';
import { createApp } from '../../src/app.mjs';
import { encryptToken } from '../../src/common/crypto.mjs';
import { hashPasswordScrypt } from '../../src/common/password.mjs';
import { loadEnvConfig } from '../../src/config/env.mjs';
import { GraphApiError, createGraphClient } from '../../src/infra/graph-client.mjs';
import {
  QUEUE_NAMES,
  createApiQueueAdapter,
  createWorkerQueueAdapter,
} from '../../src/infra/queue.mjs';
import {
  classifyGraphError,
  computeNextValidSlot,
  getVnMinuteOfDay,
  isWithinAllowedWindows,
  processPostPublishPageJob,
  runStuckPublishingReconcileJob,
} from '../../src/modules/posts/worker.mjs';

function makeIntegrationConfig(overrides = {}) {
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
      keys: {
        k1: 'aa'.repeat(32),
      },
    }),
    GRAPH_API_VERSION: 'v22.0',
    FB_APP_ID: '1234567890',
    FB_APP_SECRET: 'app_secret_for_module2_test',
    FB_LOGIN_MODE: 'business',
    FB_LOGIN_CONFIG_ID: 'biz_cfg_222',
    FB_OAUTH_REDIRECT_URI: 'http://localhost:3000/api/v1/oauth/facebook/callback',
    WEBHOOK_VERIFY_TOKEN: 'verify_token_module2',
    MEDIA_STORAGE_DIR: './storage/test_media_module2',
    ...overrides,
  });
}

describe('Integration Test (fb_automation_test): Module 2 Posts, Idempotency & Worker', () => {
  let pool;
  let workerQueue;
  let workerBoss;
  let apiQueue;
  let config;
  let dryConfig;
  let server;
  let baseUrl;
  let graphClient;

  const testSuffix = Date.now();
  const strongPassword = 'StrongPassword#2026!';
  let adminId;
  let subUserId;
  let adminToken;
  let subToken;
  let accountId;
  let pageAId;
  let pageBId;
  let pageRevokedId;
  let pageReauthId;

  const createdPostIds = [];

  // Chế độ mock Facebook Graph API linh hoạt theo từng test case
  let mockPublishBehavior = 'ok';
  let mockPublishedPostsList = [];
  let mockScheduledPostsList = [];
  const publishedCalls = [];

  const mockFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('/feed') && init.method === 'POST') {
      publishedCalls.push({ pathname: u.pathname, body: init.body });
      if (mockPublishBehavior === 'error_190') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Error validating access token: Session has expired',
              type: 'OAuthException',
              code: 190,
              error_subcode: 463,
              fbtrace_id: 'TRACE_190',
            },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        );
      }
      if (mockPublishBehavior === 'error_368') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Temporary block due to spam policy',
              type: 'OAuthException',
              code: 368,
              fbtrace_id: 'TRACE_368',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      if (mockPublishBehavior === 'error_80001') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Calls to this api have exceeded the rate limit',
              type: 'OAuthException',
              code: 80001,
              fbtrace_id: 'TRACE_80001',
            },
          }),
          {
            status: 400,
            headers: {
              'content-type': 'application/json',
              'x-business-use-case-usage': JSON.stringify({
                page_100: [
                  {
                    type: 'pages',
                    call_count: 100,
                    total_cputime: 90,
                    total_time: 100,
                    estimated_time_to_regain_access: 12,
                  },
                ],
              }),
            },
          }
        );
      }
      if (mockPublishBehavior === 'error_500') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Facebook temporary internal failure',
              code: 1,
              fbtrace_id: 'TRACE_500',
            },
          }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }
      const nextId = `fb_post_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      return new Response(JSON.stringify({ id: nextId }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (u.pathname.endsWith('/published_posts')) {
      return new Response(JSON.stringify({ data: mockPublishedPostsList }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (u.pathname.endsWith('/scheduled_posts')) {
      return new Response(JSON.stringify({ data: mockScheduledPostsList }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: { message: 'Unexpected mock route' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };

  async function apiCall(path, { method = 'GET', token, body, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    if (body !== undefined) reqHeaders['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  }

  before(async () => {
    const dbName = resolveTargetDatabaseName();
    assertTestDatabaseAllowed(dbName);

    config = makeIntegrationConfig({ DRY_RUN: 'false' });
    dryConfig = makeIntegrationConfig({ DRY_RUN: 'true' });

    pool = new pg.Pool({
      connectionString: config.DATABASE_URL,
      max: 5,
    });

    workerQueue = await createWorkerQueueAdapter({ pool, schema: 'pgboss' });
    workerBoss = workerQueue.boss;
    apiQueue = await createApiQueueAdapter({ pool, schema: 'pgboss' });
    graphClient = createGraphClient({ config, fetchImpl: mockFetch });

    // Seed users + connected_account + fb_pages + user_page_permissions
    const pwdHash = await hashPasswordScrypt(strongPassword);
    const encUser = encryptToken('EAAB_USER_TOKEN_MOCK', config.ENCRYPTION_KEYS_JSON);
    const encPage = encryptToken('EAAB_PAGE_TOKEN_MOCK', config.ENCRYPTION_KEYS_JSON);

    const adminRes = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role, is_active)
       VALUES ($1, $2, 'M2 Admin', 'admin', TRUE)
       RETURNING id`,
      [`m2_admin_${testSuffix}@example.com`, pwdHash]
    );
    adminId = adminRes.rows[0].id;

    const subRes = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role, is_active)
       VALUES ($1, $2, 'M2 Sub User', 'sub_user', TRUE)
       RETURNING id`,
      [`m2_sub_${testSuffix}@example.com`, pwdHash]
    );
    subUserId = subRes.rows[0].id;

    const accRes = await pool.query(
      `INSERT INTO fb_connected_accounts (
         fb_user_id, fb_user_name, login_mode, encrypted_user_token,
         encryption_iv, encryption_auth_tag, encryption_key_id,
         token_status, connected_by_user_id
       )
       VALUES ($1, 'M2 Main Account', 'business', $2, $3, $4, $5, 'valid', $6)
       RETURNING id`,
      [
        `fb_u_${testSuffix}`,
        encUser.ciphertext,
        encUser.iv,
        encUser.authTag,
        encUser.keyId,
        adminId,
      ]
    );
    accountId = accRes.rows[0].id;

    const insertPage = async ({
      fbPageId,
      name,
      status = 'active',
      tokenStatus = 'valid',
      autoPost = true,
      pauseReason = null,
      templateVariables = {},
      allowedWindows = [{ start: '00:00', end: '23:59' }],
      maxPerDay = 20,
      minInterval = 0,
    }) => {
      const r = await pool.query(
        `INSERT INTO fb_pages (
           connected_account_id, fb_page_id, page_name, tasks,
           encrypted_page_token, encryption_iv, encryption_auth_tag, encryption_key_id,
           status, token_status, is_auto_post_enabled, pause_reason,
           max_posts_per_day, min_interval_seconds, allowed_time_windows, template_variables
         )
         VALUES ($1, $2, $3, $4::text[], $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16::jsonb)
         RETURNING id`,
        [
          accountId,
          fbPageId,
          name,
          ['CREATE_CONTENT', 'MANAGE'],
          encPage.ciphertext,
          encPage.iv,
          encPage.authTag,
          encPage.keyId,
          status,
          tokenStatus,
          autoPost,
          pauseReason,
          maxPerDay,
          minInterval,
          JSON.stringify(allowedWindows),
          JSON.stringify(templateVariables),
        ]
      );
      return r.rows[0].id;
    };

    pageAId = await insertPage({
      fbPageId: `pg_a_${testSuffix}`,
      name: 'Page A Brand',
      templateVariables: { brand: 'Brand A' },
    });
    pageBId = await insertPage({
      fbPageId: `pg_b_${testSuffix}`,
      name: 'Page B Brand',
      templateVariables: { brand: 'Brand B' },
    });
    pageRevokedId = await insertPage({
      fbPageId: `pg_rev_${testSuffix}`,
      name: 'Page Revoked',
      status: 'revoked',
      tokenStatus: 'revoked',
      autoPost: false,
      pauseReason: 'WEBHOOK_PERMISSION_REVOKED',
    });
    pageReauthId = await insertPage({
      fbPageId: `pg_reauth_${testSuffix}`,
      name: 'Page Reauth',
      status: 'reauth_required',
      tokenStatus: 'reauth_required',
      autoPost: false,
      pauseReason: 'TOKEN_EXPIRED_190',
    });

    await pool.query(
      `INSERT INTO user_page_permissions (
         user_id, page_id, can_create_post, can_schedule_post, can_publish_now, can_view_insights
       )
       VALUES ($1, $2, TRUE, TRUE, TRUE, TRUE)`,
      [subUserId, pageAId]
    );

    const app = createApp({
      config,
      dbPool: pool,
      queueAdapter: apiQueue,
      fetchImpl: mockFetch,
      graphClient,
    });

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const loginAdmin = await apiCall('/api/v1/auth/login', {
      method: 'POST',
      headers: { Origin: 'http://localhost:3000' },
      body: { email: `m2_admin_${testSuffix}@example.com`, password: strongPassword },
    });
    assert.equal(loginAdmin.status, 200);
    adminToken = loginAdmin.json.data.token;

    const loginSub = await apiCall('/api/v1/auth/login', {
      method: 'POST',
      headers: { Origin: 'http://localhost:3000' },
      body: { email: `m2_sub_${testSuffix}@example.com`, password: strongPassword },
    });
    assert.equal(loginSub.status, 200);
    subToken = loginSub.json.data.token;
  });

  after(async () => {
    try {
      if (workerQueue) {
        await workerQueue.stop();
      }
      if (apiQueue) {
        await apiQueue.stop();
      }
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
      if (pool) {
        const testPageIds = [pageAId, pageBId, pageRevokedId, pageReauthId].filter(Boolean);
        const testUserIds = [adminId, subUserId].filter(Boolean);
        if (testPageIds.length > 0) {
          await pool.query(`DELETE FROM post_targets WHERE page_id = ANY($1::uuid[])`, [testPageIds]);
          await pool.query(`DELETE FROM system_alerts WHERE page_id = ANY($1::uuid[])`, [testPageIds]);
        }
        if (createdPostIds.length > 0) {
          await pool.query(`DELETE FROM posts WHERE id = ANY($1::uuid[])`, [createdPostIds]);
        }
        if (testUserIds.length > 0) {
          await pool.query(`DELETE FROM posts WHERE author_id = ANY($1::uuid[])`, [testUserIds]);
          await pool.query(`DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])`, [testUserIds]);
          await pool.query(`DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])`, [testUserIds]);
        }
        if (accountId) {
          await pool.query(`DELETE FROM fb_pages WHERE connected_account_id = $1`, [accountId]);
          await pool.query(`DELETE FROM fb_connected_accounts WHERE id = $1`, [accountId]);
        }
        if (testUserIds.length > 0) {
          await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [testUserIds]);
        }
        await pool.end();
      }
    } catch {
      // Ignore cleanup errors during shutdown
    }
  });

  it('1. Idempotency-Key: replay cùng payload trả 201 + Idempotent-Replayed, khác payload 409, in-flight 409, mất quyền khi replay 403, và không lưu 500', async () => {
    const idemKey = `idem_create_${testSuffix}_1`;
    const body1 = {
      title: 'Bài test idempotency',
      post_type: 'text',
      base_message: 'Xin chào {{brand}}!',
      targets: [{ page_id: pageAId }],
    };

    const res1 = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: subToken,
      headers: { 'Idempotency-Key': idemKey },
      body: body1,
    });
    assert.equal(res1.status, 201);
    assert.equal(res1.headers.get('idempotent-replayed'), null);
    const createdPostId = res1.json.data.post.id;
    createdPostIds.push(createdPostId);
    assert.equal(res1.json.data.post.targets[0].rendered_message, 'Xin chào Brand A!');

    // Replay cùng Idempotency-Key + cùng payload
    const replay = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: subToken,
      headers: { 'Idempotency-Key': idemKey },
      body: body1,
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotent-replayed'), 'true');
    assert.equal(replay.json.data.post.id, createdPostId);
    assert.notEqual(replay.json.request_id, res1.json.request_id);

    // Khác payload với cùng Idempotency-Key -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: subToken,
      headers: { 'Idempotency-Key': idemKey },
      body: { ...body1, base_message: 'Nội dung khác!' },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error.code, 'IDEMPOTENCY_CONFLICT');

    // Khóa in-flight (response_body IS NULL, locked_until > NOW()) -> 409 IDEMPOTENCY_CONFLICT
    const inFlightKey = `idem_inflight_${testSuffix}`;
    const keyHashInFlight = crypto.createHash('sha256').update(inFlightKey).digest('hex');
    const dummyReqHash = crypto.createHash('sha256').update('dummy').digest('hex');
    await pool.query(
      `INSERT INTO idempotency_keys (
         user_id, endpoint, key_hash, request_hash, status_code, response_body, locked_until, expires_at
       )
       VALUES ($1, 'POST /api/v1/posts', $2, $3, NULL, NULL, NOW() + INTERVAL '5 minutes', NOW() + INTERVAL '24 hours')`,
      [subUserId, keyHashInFlight, dummyReqHash]
    );
    const inFlightRes = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: subToken,
      headers: { 'Idempotency-Key': inFlightKey },
      body: body1,
    });
    assert.equal(inFlightRes.status, 409);
    assert.equal(inFlightRes.json.error.code, 'IDEMPOTENCY_CONFLICT');

    // DB constraint không cho lưu status_code 500 với response_body IS NOT NULL
    await assert.rejects(
      pool.query(
        `INSERT INTO idempotency_keys (
           user_id, endpoint, key_hash, request_hash, status_code, response_body, locked_until, expires_at
         )
         VALUES ($1, 'POST /api/v1/posts', $2, $3, 500, '{"error_code":"INTERNAL_ERROR"}'::jsonb, NOW(), NOW() + INTERVAL '1 hour')`,
        [
          subUserId,
          crypto.createHash('sha256').update(`k500_${testSuffix}`).digest('hex'),
          dummyReqHash,
        ]
      ),
      /chk_idempotency_response_status_pair/
    );

    // Thu hồi quyền Page của sub_user -> replay phải trả 403 PAGE_ACCESS_DENIED (chống rò rỉ dữ liệu)
    await pool.query(
      `UPDATE user_page_permissions SET can_create_post = FALSE WHERE user_id = $1 AND page_id = $2`,
      [subUserId, pageAId]
    );
    const revokedReplay = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: subToken,
      headers: { 'Idempotency-Key': idemKey },
      body: body1,
    });
    assert.equal(revokedReplay.status, 403);
    assert.equal(revokedReplay.json.error.code, 'PAGE_ACCESS_DENIED');

    // Khôi phục lại quyền cho các test sau
    await pool.query(
      `UPDATE user_page_permissions SET can_create_post = TRUE WHERE user_id = $1 AND page_id = $2`,
      [subUserId, pageAId]
    );
  });

  it('2. sub_user ownership, lọc post_targets, quy tắc xóa cứng DELETE & one-way dry_run -> real target mới', async () => {
    // Admin tạo bài đăng trên cả Page A (sub_user được gán) và Page B (sub_user không được gán)
    const adminCreate = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: adminToken,
      headers: { 'Idempotency-Key': `admin_post_${testSuffix}` },
      body: {
        title: 'Admin Multi-Target Post',
        post_type: 'link',
        base_message: 'Đọc bài trên {{brand}}',
        link_url: 'https://example.com/news',
        dry_run: true,
        targets: [{ page_id: pageAId }, { page_id: pageBId }],
      },
    });
    assert.equal(adminCreate.status, 201);
    const adminPostId = adminCreate.json.data.post.id;
    createdPostIds.push(adminPostId);
    assert.equal(adminCreate.json.data.post.targets.length, 2);

    // sub_user xem GET /posts/:postId -> chỉ thấy target của Page A
    const subGet = await apiCall(`/api/v1/posts/${adminPostId}`, { token: subToken });
    assert.equal(subGet.status, 200);
    assert.equal(subGet.json.data.post.targets.length, 1);
    assert.equal(subGet.json.data.post.targets[0].page_id, pageAId);

    // sub_user không thể GET post_target của Page B
    const pageBTargetId = adminCreate.json.data.post.targets.find((t) => t.page_id === pageBId).id;
    const subGetForbiddenTarget = await apiCall(`/api/v1/post-targets/${pageBTargetId}`, {
      token: subToken,
    });
    assert.equal(subGetForbiddenTarget.status, 403);

    // sub_user không thể PATCH hoặc DELETE bài của Admin
    const subPatchAdmin = await apiCall(`/api/v1/posts/${adminPostId}`, {
      method: 'PATCH',
      token: subToken,
      body: { title: 'Hacked title' },
    });
    assert.equal(subPatchAdmin.status, 403);

    const subDelAdmin = await apiCall(`/api/v1/posts/${adminPostId}`, {
      method: 'DELETE',
      token: subToken,
    });
    assert.equal(subDelAdmin.status, 403);

    // Admin publish-now ở chế độ dry_run=true -> chạy worker ghi fb_post_id=NULL, dry_run_payload != NULL
    const pubDry = await apiCall(`/api/v1/posts/${adminPostId}/publish-now`, {
      method: 'POST',
      token: adminToken,
      headers: { 'Idempotency-Key': `pub_dry_${testSuffix}` },
      body: { dry_run: true },
    });
    assert.equal(pubDry.status, 202);
    const dryTargetAId = pubDry.json.data.queued_target_ids[0];

    await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      boss: workerBoss,
      job: {
        id: crypto.randomUUID(),
        data: { postTargetId: dryTargetAId, dryRun: true },
        signal: new AbortController().signal,
      },
    });

    const dryCheck = await pool.query(
      `SELECT status, is_dry_run, fb_post_id, dry_run_payload FROM post_targets WHERE id = $1`,
      [dryTargetAId]
    );
    assert.equal(dryCheck.rows[0].status, 'published');
    assert.equal(dryCheck.rows[0].is_dry_run, true);
    assert.equal(dryCheck.rows[0].fb_post_id, null);
    assert.ok(dryCheck.rows[0].dry_run_payload);

    // One-way dry_run: nay Admin gọi publish-now THẬT (không truyền dry_run, server DRY_RUN=false)
    // Hệ thống giữ nguyên bản ghi dry_run=TRUE đã hoàn thành và TẠO BẢN GHI MỚI is_dry_run=FALSE!
    const pubReal = await apiCall(`/api/v1/posts/${adminPostId}/publish-now`, {
      method: 'POST',
      token: adminToken,
      headers: { 'Idempotency-Key': `pub_real_after_dry_${testSuffix}` },
      body: {},
    });
    assert.equal(pubReal.status, 202);
    assert.equal(pubReal.json.data.queued_target_ids.length, 2);
    for (const newRealTargetId of pubReal.json.data.queued_target_ids) {
      assert.notEqual(newRealTargetId, dryTargetAId);
    }

    const targetsAllRes = await pool.query(
      `SELECT id, page_id, is_dry_run, status FROM post_targets WHERE post_id = $1`,
      [adminPostId]
    );
    assert.equal(targetsAllRes.rowCount, 4, 'Phải có 2 dry-run target cũ + 2 real target mới');

    // GET /posts mặc định include_dry_run='false' chỉ trả targets is_dry_run=FALSE
    const listDefault = await apiCall(`/api/v1/posts?page_id=${pageAId}`, { token: adminToken });
    assert.equal(listDefault.status, 200);
    const foundAdminPost = listDefault.json.data.items.find((p) => p.id === adminPostId);
    assert.ok(foundAdminPost);
    assert.ok(foundAdminPost.targets.every((t) => t.is_dry_run === false));

    // Quy tắc xóa cứng DELETE: bài nháp sạch xóa được; bài đã có fb_post_id bị từ chối 409
    const cleanDraft = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: subToken,
      headers: { 'Idempotency-Key': `clean_draft_${testSuffix}` },
      body: { post_type: 'text', base_message: 'Bản nháp để xóa cứng', targets: [] },
    });
    assert.equal(cleanDraft.status, 201);
    const delOk = await apiCall(`/api/v1/posts/${cleanDraft.json.data.post.id}`, {
      method: 'DELETE',
      token: subToken,
    });
    assert.equal(delOk.status, 200);
    assert.equal(delOk.json.data.deleted, true);

    // Bài adminPostId đang processing -> DELETE bị từ chối 409
    const delBlocked = await apiCall(`/api/v1/posts/${adminPostId}`, {
      method: 'DELETE',
      token: adminToken,
    });
    assert.equal(delBlocked.status, 409);
  });

  it('3. Dedup content_hash + pg_advisory_xact_lock (dry_run không chặn bài thật; real chặn real trùng)', async () => {
    const uniqueMsg = `Thông báo ưu đãi duy nhất ${testSuffix}`;
    // Tạo & publish 1 bài thật lên Page A
    const rReal1 = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: adminToken,
      headers: { 'Idempotency-Key': `dedup_r1_${testSuffix}` },
      body: {
        post_type: 'text',
        base_message: uniqueMsg,
        dedup_window_hours: 24,
        targets: [{ page_id: pageAId }],
      },
    });
    assert.equal(rReal1.status, 201);
    createdPostIds.push(rReal1.json.data.post.id);

    // Thử tạo bài thứ 2 trùng content_hash trong chế độ dry_run=true -> được phép (dry_run không bị chặn & không chặn bài thật)
    const rDry = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: adminToken,
      headers: { 'Idempotency-Key': `dedup_dry_${testSuffix}` },
      body: {
        post_type: 'text',
        base_message: uniqueMsg,
        dry_run: true,
        targets: [{ page_id: pageAId }],
      },
    });
    assert.equal(rDry.status, 201);
    createdPostIds.push(rDry.json.data.post.id);

    // Chuyển bài rReal1 sang published (có fb_post_id) và tạo bài real trùng -> 409 CONTENT_DUPLICATE
    await pool.query(
      `UPDATE post_targets
       SET status = 'published', fb_post_id = $2, published_at = NOW()
       WHERE post_id = $1`,
      [rReal1.json.data.post.id, `fb_real_dup_${testSuffix}`]
    );
    const rRealDup = await apiCall('/api/v1/posts', {
      method: 'POST',
      token: adminToken,
      headers: { 'Idempotency-Key': `dedup_r2_${testSuffix}` },
      body: {
        post_type: 'text',
        base_message: uniqueMsg,
        targets: [{ page_id: pageAId }],
      },
    });
    assert.equal(rRealDup.status, 409);
    assert.equal(rRealDup.json.error.code, 'CONTENT_DUPLICATE');
  });

  it('4. POST /pages/:pageId/resume (chỉ admin, chặn revoked/reauth_required) & POST /pages/:pageId/reconcile-posts', async () => {
    const subResume = await apiCall(`/api/v1/pages/${pageAId}/resume`, {
      method: 'POST',
      token: subToken,
      body: {},
    });
    assert.equal(subResume.status, 403);

    const revRes = await apiCall(`/api/v1/pages/${pageRevokedId}/resume`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(revRes.status, 409);
    assert.equal(revRes.json.error.code, 'PAGE_REVOKED');

    const reauthRes = await apiCall(`/api/v1/pages/${pageReauthId}/resume`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(reauthRes.status, 409);
    assert.equal(reauthRes.json.error.code, 'PAGE_REAUTH_REQUIRED');

    // Tạm tắt Page B rồi resume hợp lệ khi status='paused', token_status='valid'
    await pool.query(
      `UPDATE fb_pages SET status = 'paused', is_auto_post_enabled = FALSE, pause_reason = 'MANUAL_ADMIN' WHERE id = $1`,
      [pageBId]
    );
    const okRes = await apiCall(`/api/v1/pages/${pageBId}/resume`, {
      method: 'POST',
      token: adminToken,
      body: { note: 'Đã kiểm tra xong, mở lại Page B' },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.data.page.status, 'active');
    assert.equal(okRes.json.data.page.is_auto_post_enabled, true);
    assert.equal(okRes.json.data.page.pause_reason, null);
  });

  it('5. Worker post-publish-page: chạy thật với pg-boss, recovery 23505 (DUPLICATE_REAL_TARGET), overnight window 22:00->02:00, Error Classifier & Stuck Reconcile', async () => {
    // 5a. Overnight allowed_time_windows & computeNextValidSlot (Asia/Ho_Chi_Minh)
    const overnight = [{ start: '22:00', end: '02:00' }];
    // 16:30Z = 23:30 Asia/Ho_Chi_Minh -> nằm TRONG 22:00->02:00
    assert.equal(getVnMinuteOfDay(new Date('2026-11-13T16:30:00Z')), 23 * 60 + 30);
    assert.equal(isWithinAllowedWindows(new Date('2026-11-13T16:30:00Z'), overnight), true);
    // 06:00Z = 13:00 Asia/Ho_Chi_Minh -> nằm NGOÀI 22:00->02:00
    assert.equal(isWithinAllowedWindows(new Date('2026-11-13T06:00:00Z'), overnight), false);
    const nextSlot = computeNextValidSlot({
      now: new Date('2026-11-13T06:00:00Z'),
      allowedTimeWindows: overnight,
      minIntervalSeconds: 0,
    });
    assert.equal(getVnMinuteOfDay(nextSlot), 22 * 60);

    // 5b. Recovery lỗi 23505 khi đổi is_dry_run TRUE->FALSE trùng (post_id, page_id, FALSE)
    const pDup = await pool.query(
      `INSERT INTO posts (author_id, title, post_type, base_message, status)
       VALUES ($1, '23505 test', 'text', 'Hello 23505', 'processing')
       RETURNING id`,
      [adminId]
    );
    const pDupId = pDup.rows[0].id;
    createdPostIds.push(pDupId);

    const sha64 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
    const kReal = crypto.randomBytes(32).toString('hex');
    const kDry = crypto.randomBytes(32).toString('hex');
    await pool.query(
      `INSERT INTO post_targets (
         post_id, page_id, rendered_message, content_hash, schedule_mode, status,
         fb_post_id, idempotency_key, is_dry_run, published_at
       )
       VALUES ($1, $2, 'Hello 23505', $3, 'immediate', 'published', $4, $5, FALSE, NOW())`,
      [pDupId, pageBId, sha64(`h_real_${testSuffix}`), `fb_23505_${testSuffix}`, kReal]
    );
    const dryTargetRes = await pool.query(
      `INSERT INTO post_targets (
         post_id, page_id, rendered_message, content_hash, schedule_mode, status, idempotency_key, is_dry_run
       )
       VALUES ($1, $2, 'Hello 23505', $3, 'immediate', 'scheduled', $4, TRUE)
       RETURNING id`,
      [pDupId, pageBId, sha64(`h_dry_${testSuffix}`), kDry]
    );
    const dryConflictTargetId = dryTargetRes.rows[0].id;

    // Mô phỏng lỗi PG unique_violation 23505 (ví dụ khi xung đột real target) bằng trigger tạm trên test DB,
    // giữ nguyên công thức một chiều `effectiveDryRun = config.DRY_RUN || currentTarget.is_dry_run`
    const fnName = `test_sim_23505_${String(testSuffix).replace(/[^a-zA-Z0-9_]/g, '_')}`;
    const trgName = `trg_${fnName}`;
    await pool.query(
      `CREATE OR REPLACE FUNCTION ${fnName}() RETURNS trigger AS $$
       BEGIN
         IF NEW.id = '${dryConflictTargetId}'::uuid AND NEW.status = 'publishing' THEN
           RAISE EXCEPTION 'duplicate key value violates unique constraint uq_post_targets_real_once'
             USING ERRCODE = '23505';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`
    );
    await pool.query(
      `CREATE TRIGGER ${trgName}
       BEFORE UPDATE ON post_targets
       FOR EACH ROW EXECUTE FUNCTION ${fnName}()`
    );

    let dupOutcome;
    try {
      dupOutcome = await processPostPublishPageJob({
        dbPool: pool,
        config,
        graphClient,
        boss: null,
        job: {
          id: crypto.randomUUID(),
          data: { postTargetId: dryConflictTargetId },
          signal: new AbortController().signal,
        },
      });
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${trgName} ON post_targets`);
      await pool.query(`DROP FUNCTION IF EXISTS ${fnName}()`);
    }
    assert.equal(dupOutcome.outcome, 'cancelled_duplicate_23505');

    const after23505 = await pool.query(
      `SELECT status, last_error_code, last_error_category, last_error_message
       FROM post_targets WHERE id = $1`,
      [dryConflictTargetId]
    );
    assert.equal(after23505.rows[0].status, 'cancelled');
    assert.equal(after23505.rows[0].last_error_code, null);
    assert.equal(after23505.rows[0].last_error_category, 'DUPLICATE_REAL_TARGET');

    // 5c. Worker pg-boss THẬT với complete() + send() khi ngoài khung giờ -> deferred KHÔNG tăng attempt_count
    const pDefer = await pool.query(
      `INSERT INTO posts (author_id, title, post_type, base_message, status)
       VALUES ($1, 'Defer test', 'text', 'Hello Defer', 'processing')
       RETURNING id`,
      [adminId]
    );
    const pDeferId = pDefer.rows[0].id;
    createdPostIds.push(pDeferId);
    const tDeferRes = await pool.query(
      `INSERT INTO post_targets (
         post_id, page_id, rendered_message, content_hash, schedule_mode, status, idempotency_key, is_dry_run
       )
       VALUES ($1, $2, 'Hello Defer', $3, 'immediate', 'scheduled', $4, FALSE)
       RETURNING id`,
      [pDeferId, pageBId, sha64(`h_defer_${testSuffix}`), crypto.randomBytes(32).toString('hex')]
    );
    const tDeferId = tDeferRes.rows[0].id;

    // Đặt cửa sổPage B chỉ nhận giờ chắc chắn không phải hiện tại (1 phút sau hết hạn ngay hoặc 1 cửa sổ cách xa hiện tại)
    const nowMin = getVnMinuteOfDay(new Date());
    const farStartMin = (nowMin + 120) % 1440;
    const farEndMin = (farStartMin + 60) % 1440;
    const fmtMin = (m) =>
      `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    await pool.query(`UPDATE fb_pages SET allowed_time_windows = $2::jsonb WHERE id = $1`, [
      pageBId,
      JSON.stringify([{ start: fmtMin(farStartMin), end: fmtMin(farEndMin) }]),
    ]);

    const realJobId = await apiQueue.enqueueNewPostTarget(
      tDeferId,
      { dryRun: false },
      { scheduledFor: new Date(), txDb: { executeSql: (t, v) => pool.query(t, v) } }
    );
    assert.ok(realJobId);

    // Đăng ký worker thật chạy đúng 1 batch cho queue post-publish-page
    await new Promise((resolve, reject) => {
      let handled = false;
      workerBoss
        .work(
          QUEUE_NAMES.POST_PUBLISH_PAGE,
          { batchSize: 1, pollingIntervalSeconds: 0.5 },
          async ([job]) => {
            if (handled || job.data?.postTargetId !== tDeferId) {
              return;
            }
            handled = true;
            try {
              const res = await processPostPublishPageJob({
                dbPool: pool,
                config,
                graphClient,
                boss: workerBoss,
                job,
              });
              resolve(res);
            } catch (e) {
              reject(e);
            }
          }
        )
        .catch(reject);
    });
    await workerBoss.offWork(QUEUE_NAMES.POST_PUBLISH_PAGE, { wait: false }).catch(() => {});

    const afterDefer = await pool.query(
      `SELECT status, attempt_count, scheduled_for, queue_job_id FROM post_targets WHERE id = $1`,
      [tDeferId]
    );
    assert.equal(afterDefer.rows[0].status, 'scheduled');
    assert.equal(afterDefer.rows[0].attempt_count, 0, 'Dời lịch do window không được tăng attempt_count');
    assert.notEqual(afterDefer.rows[0].queue_job_id, String(realJobId));

    // Khôi phục window Page B về 00:00->23:59
    await pool.query(
      `UPDATE fb_pages SET allowed_time_windows = '[{"start":"00:00","end":"23:59"}]'::jsonb WHERE id = $1`,
      [pageBId]
    );

    // 5d. Error Classifier & Graph Error handling: 80001 (BUC cooldown), 368 (pause page), 190 (reauth), 5xx (needs_reconcile + backoff)
    const c500 = classifyGraphError(
      new GraphApiError({ httpStatus: 500, fbCode: 1, message: 'Server error' }),
      1,
      () => 0
    );
    assert.equal(c500.category, 'TRANSIENT_NETWORK_OR_5XX');
    assert.equal(c500.retryable, true);
    assert.equal(c500.needsReconcile, true);
    assert.equal(c500.retryDelaySeconds, 60);

    // 500 trên worker thật -> failed_retryable + needs_reconcile = TRUE -> reconcile tìm thấy trên /published_posts -> thành published!
    const pRec = await pool.query(
      `INSERT INTO posts (author_id, title, post_type, base_message, status)
       VALUES ($1, 'Reconcile 5xx', 'text', 'MsgNeedReconcile', 'processing')
       RETURNING id`,
      [adminId]
    );
    createdPostIds.push(pRec.rows[0].id);
    const tRecRes = await pool.query(
      `INSERT INTO post_targets (
         post_id, page_id, rendered_message, content_hash, schedule_mode, status, idempotency_key, is_dry_run
       )
       VALUES ($1, $2, 'MsgNeedReconcile', $3, 'immediate', 'scheduled', $4, FALSE)
       RETURNING id`,
      [pRec.rows[0].id, pageBId, sha64(`h_rec_${testSuffix}`), crypto.randomBytes(32).toString('hex')]
    );
    const tRecId = tRecRes.rows[0].id;

    mockPublishBehavior = 'error_500';
    await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      boss: null,
      job: {
        id: crypto.randomUUID(),
        data: { postTargetId: tRecId, dryRun: false },
        signal: new AbortController().signal,
      },
      jitterFn: () => 0,
    });

    const after500 = await pool.query(
      `SELECT status, attempt_count, needs_reconcile, last_error_category FROM post_targets WHERE id = $1`,
      [tRecId]
    );
    assert.equal(after500.rows[0].status, 'failed_retryable');
    assert.equal(after500.rows[0].attempt_count, 1);
    assert.equal(after500.rows[0].needs_reconcile, true);
    assert.equal(after500.rows[0].last_error_category, 'TRANSIENT_NETWORK_OR_5XX');

    // Mock /published_posts trả về bài khớp message -> gọi POST /pages/:pageId/reconcile-posts -> cập nhật published!
    mockPublishBehavior = 'ok';
    mockPublishedPostsList = [
      {
        id: `fb_reconciled_${testSuffix}`,
        message: 'MsgNeedReconcile',
        permalink_url: 'https://facebook.com/reconciled_post',
        created_time: new Date().toISOString(),
      },
    ];
    const recApiRes = await apiCall(`/api/v1/pages/${pageBId}/reconcile-posts`, {
      method: 'POST',
      token: adminToken,
      body: { limit: 10 },
    });
    assert.equal(recApiRes.status, 200);
    const afterReconcile = await pool.query(
      `SELECT status, needs_reconcile, fb_post_id, reconcile_status FROM post_targets WHERE id = $1`,
      [tRecId]
    );
    assert.equal(afterReconcile.rows[0].status, 'published');
    assert.equal(afterReconcile.rows[0].needs_reconcile, false);
    assert.equal(afterReconcile.rows[0].fb_post_id, `fb_reconciled_${testSuffix}`);
    assert.equal(afterReconcile.rows[0].reconcile_status, 'matched_published');

    const createWorkerTestTarget = async (msg, targetPageId, status = 'scheduled', extraColsSql = '', extraValsSql = '') => {
      const p = await pool.query(
        `INSERT INTO posts (author_id, title, post_type, base_message, status)
         VALUES ($1, $2, 'text', $3, 'processing')
         RETURNING id`,
        [adminId, msg, msg]
      );
      createdPostIds.push(p.rows[0].id);
      const t = await pool.query(
        `INSERT INTO post_targets (
           post_id, page_id, rendered_message, content_hash, schedule_mode, status,
           idempotency_key, is_dry_run${extraColsSql ? `, ${extraColsSql}` : ''}
         )
         VALUES ($1, $2, $3, $4, 'immediate', $5, $6, FALSE${extraValsSql ? `, ${extraValsSql}` : ''})
         RETURNING id`,
        [
          p.rows[0].id,
          targetPageId,
          msg,
          sha64(`${msg}_${testSuffix}_${Math.random()}`),
          status,
          crypto.randomBytes(32).toString('hex'),
        ]
      );
      return t.rows[0].id;
    };

    // Stuck publishing lease hết hạn nhưng KHÔNG thấy trên FB -> runStuckPublishingReconcileJob chuyển failed + STUCK_POST_UNCONFIRMED
    mockPublishedPostsList = [];
    mockScheduledPostsList = [];
    const tStuckId = await createWorkerTestTarget(
      'UnconfirmedStuckMsg',
      pageBId,
      'publishing',
      'attempt_count, max_attempts, publishing_started_at, publishing_lease_expires_at',
      `5, 5, NOW() - INTERVAL '15 minutes', NOW() - INTERVAL '10 minutes'`
    );

    await runStuckPublishingReconcileJob({
      dbPool: pool,
      config,
      graphClient,
      boss: workerBoss,
    });

    const afterStuck = await pool.query(
      `SELECT status, needs_reconcile, reconcile_status, last_error_category FROM post_targets WHERE id = $1`,
      [tStuckId]
    );
    assert.equal(afterStuck.rows[0].status, 'failed');
    assert.equal(afterStuck.rows[0].needs_reconcile, false);
    assert.equal(afterStuck.rows[0].reconcile_status, 'not_found_failed');
    assert.equal(afterStuck.rows[0].last_error_category, 'STUCK_RECONCILE_UNCONFIRMED');

    const stuckAlerts = await pool.query(
      `SELECT alert_type FROM system_alerts WHERE page_id = $1 AND alert_type = 'STUCK_POST_UNCONFIRMED'`,
      [pageBId]
    );
    assert.ok(stuckAlerts.rowCount >= 1);

    // Retry thủ công 1 target đang có needs_reconcile = TRUE -> phải đối soát trước rồi mới đẩy job
    await pool.query(`UPDATE post_targets SET needs_reconcile = TRUE WHERE id = $1`, [tStuckId]);
    const retryRes = await apiCall(`/api/v1/post-targets/${tStuckId}/retry`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.json.data.reconciled_before_retry, true);
    assert.equal(retryRes.json.data.queued, true);
    assert.equal(retryRes.json.data.post_target.status, 'scheduled');

    // Kiểm tra lỗi 80001 BUC cooldown, 368 Auto-Pause Page, 190 Reauth trên worker
    const tErr80001Id = await createWorkerTestTarget('Msg80001', pageAId);
    mockPublishBehavior = 'error_80001';
    await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      boss: null,
      job: {
        id: crypto.randomUUID(),
        data: { postTargetId: tErr80001Id, dryRun: false },
        signal: new AbortController().signal,
      },
      jitterFn: () => 0,
    });
    const pageA80001 = await pool.query(
      `SELECT buc_cooldown_until, last_buc_usage_json FROM fb_pages WHERE id = $1`,
      [pageAId]
    );
    assert.ok(pageA80001.rows[0].buc_cooldown_until);
    assert.ok(pageA80001.rows[0].last_buc_usage_json);

    // Reset cooldown Page A rồi kiểm tra lỗi 368 -> auto-pause Page
    await pool.query(`UPDATE fb_pages SET buc_cooldown_until = NULL WHERE id = $1`, [pageAId]);
    const tErr368Id = await createWorkerTestTarget('Msg368', pageAId);
    mockPublishBehavior = 'error_368';
    await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      boss: null,
      job: {
        id: crypto.randomUUID(),
        data: { postTargetId: tErr368Id, dryRun: false },
        signal: new AbortController().signal,
      },
      jitterFn: () => 0,
    });
    const pageA368 = await pool.query(
      `SELECT is_auto_post_enabled, pause_reason FROM fb_pages WHERE id = $1`,
      [pageAId]
    );
    assert.equal(pageA368.rows[0].is_auto_post_enabled, false);
    assert.equal(pageA368.rows[0].pause_reason, 'META_ERROR_368');

    // Khôi phục Page A rồi kiểm tra lỗi 190 -> token_status='reauth_required'
    await pool.query(
      `UPDATE fb_pages SET status = 'active', is_auto_post_enabled = TRUE, pause_reason = NULL WHERE id = $1`,
      [pageAId]
    );
    const tErr190Id = await createWorkerTestTarget('Msg190', pageAId);
    mockPublishBehavior = 'error_190';
    await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      boss: null,
      job: {
        id: crypto.randomUUID(),
        data: { postTargetId: tErr190Id, dryRun: false },
        signal: new AbortController().signal,
      },
      jitterFn: () => 0,
    });
    const pageA190 = await pool.query(
      `SELECT status, token_status, is_auto_post_enabled, pause_reason FROM fb_pages WHERE id = $1`,
      [pageAId]
    );
    assert.equal(pageA190.rows[0].token_status, 'reauth_required');
    assert.equal(pageA190.rows[0].is_auto_post_enabled, false);
    assert.equal(pageA190.rows[0].pause_reason, 'TOKEN_EXPIRED_190');

    // Kiểm tra job.signal abort trước khi hoàn tất -> needs_reconcile = TRUE
    await pool.query(
      `UPDATE fb_pages SET status = 'active', token_status = 'valid', is_auto_post_enabled = TRUE, pause_reason = NULL WHERE id = $1`,
      [pageAId]
    );
    const tAbortId = await createWorkerTestTarget('MsgAbort', pageAId);
    mockPublishBehavior = 'ok';
    const abortCtrl = new AbortController();
    abortCtrl.abort('TIMEOUT_TEST');
    const abortOutcome = await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      boss: null,
      job: {
        id: crypto.randomUUID(),
        data: { postTargetId: tAbortId, dryRun: false },
        signal: abortCtrl.signal,
      },
    });
    assert.equal(abortOutcome.outcome, 'aborted_before_http');
    const afterAbort = await pool.query(
      `SELECT needs_reconcile, last_error_category FROM post_targets WHERE id = $1`,
      [tAbortId]
    );
    assert.equal(afterAbort.rows[0].needs_reconcile, true);
    assert.equal(afterAbort.rows[0].last_error_category, 'STUCK_RECONCILE_UNCONFIRMED');
  });
});
