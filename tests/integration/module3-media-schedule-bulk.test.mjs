import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
import { createGraphClient } from '../../src/infra/graph-client.mjs';
import {
  QUEUE_NAMES,
  createApiQueueAdapter,
  createWorkerQueueAdapter,
} from '../../src/infra/queue.mjs';
import {
  computeNextRunAt,
  runRecurringScheduleTickJob,
} from '../../src/modules/posts/recurring.mjs';
import { processPostPublishPageJob } from '../../src/modules/posts/worker.mjs';

const TEST_MEDIA_DIR = './storage/test_media_module3';

function makePngBytes(extraLen = 32) {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    Buffer.alloc(extraLen, 0x41),
  ]);
}

function makeJpegBytes(extraLen = 32) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
    Buffer.alloc(extraLen, 0x42),
  ]);
}

function makeMp4Bytes(extraLen = 64) {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypmp42', 'ascii'),
    Buffer.alloc(extraLen, 0x43),
  ]);
}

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
        k1: 'bb'.repeat(32),
      },
    }),
    GRAPH_API_VERSION: 'v22.0',
    FB_APP_ID: '1234567890',
    FB_APP_SECRET: 'app_secret_for_module3_test',
    FB_LOGIN_MODE: 'business',
    FB_LOGIN_CONFIG_ID: 'biz_cfg_333',
    FB_OAUTH_REDIRECT_URI: 'http://localhost:3000/api/v1/oauth/facebook/callback',
    WEBHOOK_VERIFY_TOKEN: 'verify_token_module3',
    MEDIA_STORAGE_DIR: TEST_MEDIA_DIR,
    MAX_IMAGE_SIZE_BYTES: '4096',
    MAX_VIDEO_SIZE_BYTES: '8192',
    MAX_BULK_TARGET_PAGES: '50',
    ...overrides,
  });
}

describe('Integration Test (fb_automation_test): Module 3 Media, Schedule, Recurring & Bulk', () => {
  let pool;
  let workerQueue;
  let workerBoss;
  let apiQueue;
  let config;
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
  let page1Id;
  let page2Id;
  let pageInactiveId;

  const createdPostIds = [];
  const createdMediaIds = [];
  const createdGroupIds = [];
  const createdScheduleIds = [];

  // Mock state cho remote URLs & Graph API
  const graphCalls = [];
  let slowAbortVideo = false;
  let videoTransferAbortedCount = 0;

  const mockDnsLookup = async (hostname) => {
    if (hostname === 'rebind-local.example.com') {
      return [{ address: '127.0.0.1', family: 4 }];
    }
    if (hostname === 'rebind-metadata.example.com') {
      return [{ address: '169.254.169.254', family: 4 }];
    }
    if (hostname === 'rebind-ipv6-ula.example.com') {
      return [{ address: 'fd00::1', family: 6 }];
    }
    if (hostname === 'rebind-v4mapped.example.com') {
      return [{ address: '::ffff:10.0.0.8', family: 6 }];
    }
    return [{ address: '93.184.216.34', family: 4 }];
  };

  const mockFetch = async (url, init = {}) => {
    const urlStr = String(url);
    const u = new URL(urlStr);

    // 1. Mock remote URL download (`/from-url`)
    if (u.origin === 'https://cdn.example.com') {
      if (u.pathname === '/redirect.jpg') {
        return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } });
      }
      if (u.pathname === '/bad-magic.jpg') {
        return new Response(Buffer.from('<html>not an image</html>'), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        });
      }
      if (u.pathname === '/valid-photo.jpg') {
        return new Response(makeJpegBytes(48), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        });
      }
    }

    // 2. Mock Meta Graph API (`https://graph.facebook.com/...` & `https://graph-video.facebook.com/...`)
    if (
      u.origin === 'https://graph.facebook.com' ||
      u.origin === 'https://graph-video.facebook.com'
    ) {
      const method = (init.method || 'GET').toUpperCase();
      if (method === 'POST' && u.pathname.endsWith('/photos')) {
        const isUnpublished =
          init.body instanceof FormData && init.body.get('published') === 'false';
        const caption = init.body instanceof FormData ? init.body.get('caption') : null;
        const schedTime =
          init.body instanceof FormData ? init.body.get('scheduled_publish_time') : null;
        graphCalls.push({ kind: 'photos', pathname: u.pathname, isUnpublished, caption, schedTime });
        if (isUnpublished) {
          const mediaFbid = `fb_media_${graphCalls.length}_${testSuffix}`;
          return new Response(JSON.stringify({ id: mediaFbid }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const photoId = `fb_photo_${graphCalls.length}_${testSuffix}`;
        const postId = `pg_${graphCalls.length}_${photoId}`;
        return new Response(JSON.stringify({ id: photoId, post_id: postId }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'POST' && u.pathname.endsWith('/feed')) {
        const params = new URLSearchParams(String(init.body || ''));
        const attached = [];
        for (const [k, v] of params.entries()) {
          if (k.startsWith('attached_media[')) attached.push(JSON.parse(v));
        }
        graphCalls.push({
          kind: 'feed',
          pathname: u.pathname,
          message: params.get('message'),
          published: params.get('published'),
          scheduled_publish_time: params.get('scheduled_publish_time'),
          attached_media: attached,
        });
        return new Response(
          JSON.stringify({ id: `fb_feed_${graphCalls.length}_${testSuffix}` }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (method === 'POST' && u.pathname.endsWith('/videos')) {
        let uploadPhase;
        if (init.body instanceof FormData) {
          uploadPhase = init.body.get('upload_phase');
        } else {
          uploadPhase = new URLSearchParams(String(init.body || '')).get('upload_phase');
        }
        graphCalls.push({ kind: 'videos', uploadPhase, pathname: u.pathname });

        if (uploadPhase === 'start') {
          const fileSize = Number(new URLSearchParams(String(init.body || '')).get('file_size') || 64);
          return new Response(
            JSON.stringify({
              upload_session_id: `sess_${testSuffix}`,
              video_id: `99887766${graphCalls.length}`,
              start_offset: '0',
              end_offset: String(Math.ceil(fileSize / 2)),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (uploadPhase === 'transfer') {
          if (slowAbortVideo) {
            return new Promise((_resolve, reject) => {
              const onAbort = () => {
                videoTransferAbortedCount += 1;
                reject(new DOMException('The operation was aborted', 'AbortError'));
              };
              if (init.signal?.aborted) return onAbort();
              init.signal?.addEventListener('abort', onAbort, { once: true });
            });
          }
          const startOff = Number(init.body.get('start_offset') || 0);
          return new Response(
            JSON.stringify({
              start_offset: String(startOff === 0 ? 38 : 999999),
              end_offset: '999999',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (uploadPhase === 'finish') {
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
      }

      if (method === 'GET' && u.searchParams.get('fields') === 'permalink_url') {
        const nodeId = u.pathname.split('/').pop();
        if (nodeId && nodeId.startsWith('pg_')) {
          return new Response(
            JSON.stringify({
              id: nodeId,
              permalink_url: `https://www.facebook.com/page1/posts/${nodeId}`,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        // Mô phỏng video mới upload chưa có permalink_url ngay -> worker tự fallback /<fb_page_id>/videos/<video_id>
        return new Response(JSON.stringify({ error: { message: 'Not ready yet' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'DELETE') {
        graphCalls.push({ kind: 'delete', pathname: u.pathname });
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }

    return new Response(JSON.stringify({ error: { message: 'Unexpected mock URL' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };

  async function api(method, reqPath, { token, body, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    if (body !== undefined && !(body instanceof FormData)) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: reqHeaders,
      body:
        body === undefined
          ? undefined
          : body instanceof FormData
            ? body
            : JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, headers: res.headers, json };
  }

  before(async () => {
    config = makeIntegrationConfig();
    const dbName = resolveTargetDatabaseName(config.DATABASE_URL);
    assertTestDatabaseAllowed(dbName);

    await fs.promises.rm(path.resolve(TEST_MEDIA_DIR), { recursive: true, force: true });
    await fs.promises.mkdir(path.resolve(TEST_MEDIA_DIR), { recursive: true });

    pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 6 });

    workerQueue = await createWorkerQueueAdapter({ pool });
    workerBoss = workerQueue.boss;
    apiQueue = await createApiQueueAdapter({ pool });

    graphClient = createGraphClient({ config, fetchImpl: mockFetch });

    const app = createApp({
      config,
      dbPool: pool,
      queueAdapter: apiQueue,
      graphClient,
      fetchImpl: mockFetch,
      dnsLookup: mockDnsLookup,
    });

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const pwdHash = await hashPasswordScrypt(strongPassword);
    const adminRes = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role, is_active)
       VALUES ($1, $2, 'Module 3 Admin', 'admin', TRUE)
       RETURNING id`,
      [`m3-admin-${testSuffix}@example.com`, pwdHash]
    );
    adminId = adminRes.rows[0].id;

    const subRes = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role, is_active)
       VALUES ($1, $2, 'Module 3 Sub', 'sub_user', TRUE)
       RETURNING id`,
      [`m3-sub-${testSuffix}@example.com`, pwdHash]
    );
    subUserId = subRes.rows[0].id;

    const loginAdmin = await api('POST', '/api/v1/auth/login', {
      body: { email: `m3-admin-${testSuffix}@example.com`, password: strongPassword },
    });
    adminToken = loginAdmin.json.data.token;

    const loginSub = await api('POST', '/api/v1/auth/login', {
      body: { email: `m3-sub-${testSuffix}@example.com`, password: strongPassword },
    });
    subToken = loginSub.json.data.token;

    const encUserTok = encryptToken(`user_tok_m3_${testSuffix}`, config.ENCRYPTION_KEYS_JSON);
    const accRes = await pool.query(
      `INSERT INTO fb_connected_accounts (
         fb_user_id, fb_user_name, connected_by_user_id, encrypted_user_token, encryption_key_id, encryption_iv,
         encryption_auth_tag, granted_scopes, token_status, token_expires_at
       )
       VALUES ($1, 'M3 Connector', $6, $2, $3, $4, $5, ARRAY['pages_manage_posts'], 'valid', NOW() + INTERVAL '50 days')
       RETURNING id`,
      [
        `fb_u_m3_${testSuffix}`,
        encUserTok.ciphertext,
        encUserTok.keyId,
        encUserTok.iv,
        encUserTok.authTag,
        adminId,
      ]
    );
    accountId = accRes.rows[0].id;

    const insertPage = async (fbId, name, activeAuto = true, maxPerDay = 10, vars = {}) => {
      const encPageTok = encryptToken(`page_tok_${fbId}`, config.ENCRYPTION_KEYS_JSON);
      const r = await pool.query(
        `INSERT INTO fb_pages (
           connected_account_id, fb_page_id, page_name, encrypted_page_token, encryption_key_id,
           encryption_iv, encryption_auth_tag, tasks, status, token_status, is_auto_post_enabled,
           max_posts_per_day, min_interval_seconds, allowed_time_windows, template_variables
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, ARRAY['CREATE_CONTENT','MANAGE'], 'active', 'valid', $8, $9, 0, '[]'::jsonb, $10::jsonb)
         RETURNING id`,
        [
          accountId,
          fbId,
          name,
          encPageTok.ciphertext,
          encPageTok.keyId,
          encPageTok.iv,
          encPageTok.authTag,
          activeAuto,
          maxPerDay,
          JSON.stringify(vars),
        ]
      );
      return r.rows[0].id;
    };

    page1Id = await insertPage(`pg_m3_1_${testSuffix}`, 'Shop Hanoi', true, 10, { hotline: '0901-111' });
    page2Id = await insertPage(`pg_m3_2_${testSuffix}`, 'Shop Saigon', true, 10, { hotline: '0902-222' });
    pageInactiveId = await insertPage(`pg_m3_3_${testSuffix}`, 'Shop Inactive', false, 10, {});

    // sub_user có quyền trên Page 1 (đủ create/publish/schedule) và KHÔNG có quyền trên Page 2
    await pool.query(
      `INSERT INTO user_page_permissions (
         user_id, page_id, can_create_post, can_schedule_post, can_publish_now, can_view_insights
       )
       VALUES ($1, $2, TRUE, TRUE, TRUE, TRUE)`,
      [subUserId, page1Id]
    );
  });

  after(async () => {
    try {
      await Promise.all([
        workerBoss?.offWork(QUEUE_NAMES.POST_PUBLISH_PAGE, { wait: false }).catch(() => {}),
        workerBoss?.offWork(QUEUE_NAMES.RECURRING_SCHEDULE_TICK, { wait: false }).catch(() => {}),
      ]);
      await apiQueue?.stop();
      await workerQueue?.stop();
    } catch {
      // ignore
    }

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }

    if (pool) {
      if (createdPostIds.length > 0) {
        await pool.query(`DELETE FROM post_targets WHERE post_id = ANY($1::uuid[])`, [createdPostIds]);
        await pool.query(`DELETE FROM post_media WHERE post_id = ANY($1::uuid[])`, [createdPostIds]);
        await pool.query(`DELETE FROM posts WHERE id = ANY($1::uuid[])`, [createdPostIds]);
      }
      if (createdScheduleIds.length > 0) {
        await pool.query(`DELETE FROM recurring_schedules WHERE id = ANY($1::uuid[])`, [
          createdScheduleIds,
        ]);
      }
      if (createdGroupIds.length > 0) {
        await pool.query(`DELETE FROM page_groups WHERE id = ANY($1::uuid[])`, [createdGroupIds]);
      }
      if (createdMediaIds.length > 0) {
        await pool.query(`DELETE FROM media_assets WHERE id = ANY($1::uuid[])`, [createdMediaIds]);
      }
      const pageIdsToClean = [page1Id, page2Id, pageInactiveId].filter(Boolean);
      if (pageIdsToClean.length > 0) {
        await pool.query(`DELETE FROM fb_pages WHERE id = ANY($1::uuid[])`, [pageIdsToClean]);
      }
      if (accountId) {
        await pool.query(`DELETE FROM fb_connected_accounts WHERE id = $1`, [accountId]);
      }
      const userIdsToClean = [adminId, subUserId].filter(Boolean);
      if (userIdsToClean.length > 0) {
        await pool.query(`DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])`, [userIdsToClean]);
        await pool.query(`DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])`, [userIdsToClean]);
        await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [userIdsToClean]);
      }
      await pool.end();
    }

    await fs.promises.rm(path.resolve(TEST_MEDIA_DIR), { recursive: true, force: true });
  });

  it('1. Media upload (diskStorage + magic bytes + limits), from-url anti-SSRF, RBAC & DELETE 409/soft-delete', async () => {
    // 1a. Upload ảnh PNG hợp lệ -> lưu MEDIA_STORAGE_DIR/YYYY/MM/<uuid>.png, storage_path tương đối
    const pngBuf = makePngBytes(64);
    const expectedSha = crypto.createHash('sha256').update(pngBuf).digest('hex');
    const fdPng = new FormData();
    fdPng.set('file', new Blob([pngBuf], { type: 'image/png' }), 'banner.png');
    const upPng = await api('POST', '/api/v1/media/upload', { token: adminToken, body: fdPng });
    assert.equal(upPng.status, 201);
    const adminPngMedia = upPng.json.data.media;
    createdMediaIds.push(adminPngMedia.id);

    assert.equal(adminPngMedia.media_type, 'image');
    assert.equal(adminPngMedia.mime_type, 'image/png');
    assert.equal(adminPngMedia.sha256_checksum, expectedSha);
    assert.match(adminPngMedia.storage_path, /^\d{4}\/\d{2}\/[0-9a-f-]+\.png$/);
    assert.equal(path.isAbsolute(adminPngMedia.storage_path), false);
    assert.equal(fs.existsSync(path.resolve(TEST_MEDIA_DIR, adminPngMedia.storage_path)), true);

    // 1b. Upload sai magic bytes -> 400 UNSUPPORTED_MEDIA_TYPE và không còn file tạm
    const fdFake = new FormData();
    fdFake.set('file', new Blob([Buffer.from('not-a-real-jpeg-file-123456')], { type: 'image/jpeg' }), 'fake.jpg');
    const upFake = await api('POST', '/api/v1/media/upload', { token: adminToken, body: fdFake });
    assert.equal(upFake.status, 400);
    assert.equal(upFake.json.error.code, 'UNSUPPORTED_MEDIA_TYPE');
    const tmpFilesAfterFake = await fs.promises.readdir(path.resolve(TEST_MEDIA_DIR, 'tmp'));
    assert.equal(tmpFilesAfterFake.length, 0);

    // 1c. Upload ảnh vượt MAX_IMAGE_SIZE_BYTES (4096) nhưng nhỏ hơn MAX_VIDEO_SIZE_BYTES (8192) -> 413
    const bigPng = makePngBytes(4500);
    const fdBigImg = new FormData();
    fdBigImg.set('file', new Blob([bigPng], { type: 'image/png' }), 'huge.png');
    const upBigImg = await api('POST', '/api/v1/media/upload', { token: adminToken, body: fdBigImg });
    assert.equal(upBigImg.status, 413);
    assert.equal(upBigImg.json.error.code, 'MEDIA_FILE_TOO_LARGE');

    // 1d. Upload video MP4 hợp lệ (kích thước > 4096 và <= 8192) -> 201
    const mp4Buf = makeMp4Bytes(5000);
    const fdVid = new FormData();
    fdVid.set('file', new Blob([mp4Buf], { type: 'video/mp4' }), 'clip.mp4');
    const upVid = await api('POST', '/api/v1/media/upload', { token: adminToken, body: fdVid });
    assert.equal(upVid.status, 201);
    const adminVidMedia = upVid.json.data.media;
    createdMediaIds.push(adminVidMedia.id);
    assert.equal(adminVidMedia.media_type, 'video');
    assert.equal(adminVidMedia.mime_type, 'video/mp4');

    // 1e. from-url anti-SSRF (chặn http://, metadata 169.254, DNS nội bộ IPv4/IPv6/v4-mapped, redirect)
    for (const ssrfUrl of [
      'https://169.254.169.254/latest/meta-data',
      'https://rebind-local.example.com/a.jpg',
      'https://rebind-metadata.example.com/a.jpg',
      'https://rebind-ipv6-ula.example.com/a.jpg',
      'https://rebind-v4mapped.example.com/a.jpg',
      'https://cdn.example.com/redirect.jpg',
    ]) {
      const res = await api('POST', '/api/v1/media/from-url', {
        token: subToken,
        body: { media_type: 'image', remote_url: ssrfUrl, mime_type: 'image/jpeg' },
      });
      assert.equal(res.status, 400, `Phải chặn SSRF URL: ${ssrfUrl}`);
      assert.ok(
        ['SSRF_BLOCKED', 'REMOTE_MEDIA_FETCH_FAILED', 'VALIDATION_ERROR'].includes(res.json.error.code)
      );
    }

    // URL giả magic bytes -> 400 UNSUPPORTED_MEDIA_TYPE
    const badRemote = await api('POST', '/api/v1/media/from-url', {
      token: subToken,
      body: {
        media_type: 'image',
        remote_url: 'https://cdn.example.com/bad-magic.jpg',
        mime_type: 'image/jpeg',
      },
    });
    assert.equal(badRemote.status, 400);
    assert.equal(badRemote.json.error.code, 'UNSUPPORTED_MEDIA_TYPE');

    // URL HTTPS hợp lệ -> 201 cho sub_user
    const goodRemote = await api('POST', '/api/v1/media/from-url', {
      token: subToken,
      body: {
        media_type: 'image',
        remote_url: 'https://cdn.example.com/valid-photo.jpg',
        mime_type: 'image/jpeg',
      },
    });
    assert.equal(goodRemote.status, 201);
    const subJpgMedia = goodRemote.json.data.media;
    createdMediaIds.push(subJpgMedia.id);
    assert.equal(subJpgMedia.source_type, 'remote_url');
    assert.equal(subJpgMedia.uploaded_by, subUserId);

    // 1f. RBAC: sub_user không xem/xóa được media của admin và không đính kèm được vào posts
    const getOtherMedia = await api('GET', `/api/v1/media/${adminPngMedia.id}`, { token: subToken });
    assert.equal(getOtherMedia.status, 403);
    assert.equal(getOtherMedia.json.error.code, 'MEDIA_ACCESS_DENIED');

    const attachForeign = await api('POST', '/api/v1/posts', {
      token: subToken,
      headers: { 'Idempotency-Key': `m3-foreign-media-${testSuffix}` },
      body: {
        post_type: 'photo',
        base_message: 'Trying foreign image',
        media_asset_ids: [adminPngMedia.id],
        targets: [{ page_id: page1Id }],
      },
    });
    assert.equal(attachForeign.status, 403);
    assert.equal(attachForeign.json.error.code, 'MEDIA_ACCESS_DENIED');

    // sub_user đính kèm ảnh của chính mình vào bài `photo` -> thành công, DELETE media trả 409 MEDIA_IN_USE
    const createPhotoPost = await api('POST', '/api/v1/posts', {
      token: subToken,
      headers: { 'Idempotency-Key': `m3-own-photo-${testSuffix}` },
      body: {
        post_type: 'photo',
        base_message: 'Own photo',
        media_asset_ids: [subJpgMedia.id],
        targets: [{ page_id: page1Id }],
      },
    });
    assert.equal(createPhotoPost.status, 201);
    createdPostIds.push(createPhotoPost.json.data.post.id);

    const delInUse = await api('DELETE', `/api/v1/media/${subJpgMedia.id}`, { token: subToken });
    assert.equal(delInUse.status, 409);
    assert.equal(delInUse.json.error.code, 'MEDIA_IN_USE');

    // Upload 1 media riêng khác rồi DELETE -> soft delete & xóa file vật lý
    const fdDel = new FormData();
    fdDel.set('file', new Blob([makePngBytes(20)], { type: 'image/png' }), 'del.png');
    const upDel = await api('POST', '/api/v1/media/upload', { token: subToken, body: fdDel });
    assert.equal(upDel.status, 201);
    const delAsset = upDel.json.data.media;
    createdMediaIds.push(delAsset.id);
    const absDelPath = path.resolve(TEST_MEDIA_DIR, delAsset.storage_path);
    assert.equal(fs.existsSync(absDelPath), true);

    const delOk = await api('DELETE', `/api/v1/media/${delAsset.id}`, { token: subToken });
    assert.equal(delOk.status, 200);
    assert.equal(delOk.json.data.media.status, 'deleted');
    assert.equal(fs.existsSync(absDelPath), false);
  });

  it('2. Worker đăng photo, multi_photo, video (resumable + dry-run) & abort qua job.signal', async () => {
    graphCalls.length = 0;

    // Tạo 2 ảnh + 1 video của admin
    const uploadAsset = async (buf, mime, name) => {
      const fd = new FormData();
      fd.set('file', new Blob([buf], { type: mime }), name);
      const r = await api('POST', '/api/v1/media/upload', { token: adminToken, body: fd });
      assert.equal(r.status, 201);
      createdMediaIds.push(r.json.data.media.id);
      return r.json.data.media.id;
    };
    const img1Id = await uploadAsset(makePngBytes(30), 'image/png', 'p1.png');
    const img2Id = await uploadAsset(makeJpegBytes(30), 'image/jpeg', 'p2.jpg');
    const vidId = await uploadAsset(makeMp4Bytes(64), 'video/mp4', 'v1.mp4');

    // 2a. Dry-run photo post: không gọi Graph API, ghi dry_run_payload có media_asset_ids
    const dryPhotoRes = await api('POST', '/api/v1/posts', {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-dry-photo-${testSuffix}` },
      body: {
        post_type: 'photo',
        base_message: 'Dry photo {page_name}',
        media_asset_ids: [img1Id],
        targets: [{ page_id: page1Id }],
        dry_run: true,
      },
    });
    assert.equal(dryPhotoRes.status, 201);
    const dryPhotoPostId = dryPhotoRes.json.data.post.id;
    createdPostIds.push(dryPhotoPostId);
    const dryPhotoTargetId = dryPhotoRes.json.data.post.targets[0].id;

    await pool.query(`UPDATE post_targets SET status = 'scheduled' WHERE id = $1`, [dryPhotoTargetId]);
    const dryOut = await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      job: { id: crypto.randomUUID(), data: { postTargetId: dryPhotoTargetId }, signal: new AbortController().signal },
    });
    assert.equal(dryOut.outcome, 'published_dry_run');
    assert.equal(graphCalls.length, 0);

    // 2b. Real `photo` (`POST /{page-id}/photos`)
    const photoPost = await api('POST', '/api/v1/posts', {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-real-photo-${testSuffix}` },
      body: {
        post_type: 'photo',
        base_message: 'Real photo on {page_name} ({hotline})',
        media_asset_ids: [img1Id],
        targets: [{ page_id: page1Id }],
      },
    });
    assert.equal(photoPost.status, 201);
    createdPostIds.push(photoPost.json.data.post.id);
    const photoTargetId = photoPost.json.data.post.targets[0].id;
    await pool.query(`UPDATE post_targets SET status = 'scheduled' WHERE id = $1`, [photoTargetId]);
    const photoOut = await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      job: { id: crypto.randomUUID(), data: { postTargetId: photoTargetId }, signal: new AbortController().signal },
    });
    assert.equal(photoOut.outcome, 'published_real');
    assert.equal(graphCalls.some((c) => c.kind === 'photos' && c.isUnpublished === false), true);
    assert.match(photoOut.fb_post_id, /^pg_/);
    assert.equal(
      photoOut.fb_permalink_url,
      `https://www.facebook.com/page1/posts/${photoOut.fb_post_id}`
    );

    // 2c. Real `multi_photo` (2 ảnh `published=false` + `/feed` với `attached_media`)
    graphCalls.length = 0;
    const multiPost = await api('POST', '/api/v1/posts', {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-multi-${testSuffix}` },
      body: {
        post_type: 'multi_photo',
        base_message: 'Album {page_name}',
        media_asset_ids: [img1Id, img2Id],
        targets: [{ page_id: page2Id }],
      },
    });
    assert.equal(multiPost.status, 201);
    createdPostIds.push(multiPost.json.data.post.id);
    const multiTargetId = multiPost.json.data.post.targets[0].id;
    await pool.query(`UPDATE post_targets SET status = 'scheduled' WHERE id = $1`, [multiTargetId]);
    const multiOut = await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      job: { id: crypto.randomUUID(), data: { postTargetId: multiTargetId }, signal: new AbortController().signal },
    });
    assert.equal(multiOut.outcome, 'published_real');
    const unpubCalls = graphCalls.filter((c) => c.kind === 'photos' && c.isUnpublished);
    const feedCalls = graphCalls.filter((c) => c.kind === 'feed');
    assert.equal(unpubCalls.length, 2);
    assert.equal(feedCalls.length, 1);
    assert.equal(feedCalls[0].attached_media.length, 2);
    assert.equal(feedCalls[0].message, 'Album Shop Saigon');

    // 2d. Real `video` Resumable Upload (`start` -> `transfer` -> `finish`)
    graphCalls.length = 0;
    const vidPost = await api('POST', '/api/v1/posts', {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-vid-${testSuffix}` },
      body: {
        title: 'Launch Video',
        post_type: 'video',
        base_message: 'Video demo {page_name}',
        media_asset_ids: [vidId],
        targets: [{ page_id: page1Id }],
      },
    });
    assert.equal(vidPost.status, 201);
    createdPostIds.push(vidPost.json.data.post.id);
    const vidTargetId = vidPost.json.data.post.targets[0].id;
    await pool.query(`UPDATE post_targets SET status = 'scheduled' WHERE id = $1`, [vidTargetId]);
    const vidOut = await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      job: { id: crypto.randomUUID(), data: { postTargetId: vidTargetId }, signal: new AbortController().signal },
    });
    assert.equal(vidOut.outcome, 'published_real');
    assert.deepEqual(
      graphCalls.filter((c) => c.kind === 'videos').map((c) => c.uploadPhase),
      ['start', 'transfer', 'transfer', 'finish']
    );
    assert.equal(
      vidOut.fb_permalink_url,
      `https://www.facebook.com/pg_m3_1_${testSuffix}/videos/${vidOut.fb_post_id}`
    );
    const vidTargetRow = await pool.query(
      `SELECT fb_permalink_url FROM post_targets WHERE id = $1`,
      [vidTargetId]
    );
    assert.equal(vidTargetRow.rows[0].fb_permalink_url, vidOut.fb_permalink_url);

    // 2e. Truyền `job.signal` xuống `graphClient` hủy ngay chunk transfer video khi timeout
    slowAbortVideo = true;
    const vidAbortPost = await api('POST', '/api/v1/posts', {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-vid-abort-${testSuffix}` },
      body: {
        title: 'Abort Video',
        post_type: 'video',
        base_message: 'Video abort test',
        media_asset_ids: [vidId],
        targets: [{ page_id: page2Id }],
      },
    });
    assert.equal(vidAbortPost.status, 201);
    createdPostIds.push(vidAbortPost.json.data.post.id);
    const vidAbortTargetId = vidAbortPost.json.data.post.targets[0].id;
    await pool.query(`UPDATE post_targets SET status = 'scheduled' WHERE id = $1`, [vidAbortTargetId]);

    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 40);
    const abortOutcome = await processPostPublishPageJob({
      dbPool: pool,
      config,
      graphClient,
      job: { id: crypto.randomUUID(), data: { postTargetId: vidAbortTargetId }, signal: abortCtrl.signal },
    });
    slowAbortVideo = false;
    assert.equal(abortOutcome.outcome, 'aborted_marked_needs_reconcile');
    assert.ok(videoTransferAbortedCount >= 1);
    const afterAbort = await pool.query(`SELECT needs_reconcile FROM post_targets WHERE id = $1`, [
      vidAbortTargetId,
    ]);
    assert.equal(afterAbort.rows[0].needs_reconcile, true);
  });

  it('3. Schedule (internal & fb_native 10m..30d + quota), Cancel (job + DELETE /{fb_post_id}) & Recurring Schedules + tick', async () => {
    graphCalls.length = 0;

    // 3a. Tạo post + hẹn lịch `internal`
    const pInternal = await api('POST', '/api/v1/posts', {
      token: subToken,
      headers: { 'Idempotency-Key': `m3-sched-int-c-${testSuffix}` },
      body: {
        post_type: 'text',
        base_message: 'Scheduled internal {page_name}',
        targets: [{ page_id: page1Id }],
      },
    });
    assert.equal(pInternal.status, 201);
    const postIntId = pInternal.json.data.post.id;
    createdPostIds.push(postIntId);

    const internalTime = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const schedInt = await api('POST', `/api/v1/posts/${postIntId}/schedule`, {
      token: subToken,
      headers: { 'Idempotency-Key': `m3-sched-int-run-${testSuffix}` },
      body: {
        schedule_mode: 'internal',
        scheduled_at: internalTime,
        timezone: 'Asia/Ho_Chi_Minh',
      },
    });
    assert.equal(schedInt.status, 200);
    assert.equal(schedInt.json.data.post.status, 'scheduled');
    assert.equal(schedInt.json.data.post.targets[0].status, 'scheduled');
    assert.ok(schedInt.json.data.post.targets[0].queue_job_id);

    // Hủy lịch `internal` -> hủy job pg-boss + status='cancelled'
    const cancelInt = await api('POST', `/api/v1/posts/${postIntId}/cancel`, {
      token: subToken,
    });
    assert.equal(cancelInt.status, 200);
    assert.equal(cancelInt.json.data.post.status, 'cancelled');
    assert.equal(cancelInt.json.data.post.targets[0].status, 'cancelled');

    // 3b. Hẹn lịch `fb_native`: từ chối < 10 phút; hợp lệ lưu `fb_post_id`, `scheduled_on_fb`, tính vào quota ngày đích; cancel gọi DELETE /{fb_post_id}
    const pNative = await api('POST', '/api/v1/posts', {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-sched-nat-c-${testSuffix}` },
      body: {
        post_type: 'text',
        base_message: 'Scheduled native FB {page_name}',
        targets: [{ page_id: page1Id }],
      },
    });
    assert.equal(pNative.status, 201);
    const postNatId = pNative.json.data.post.id;
    createdPostIds.push(postNatId);

    const tooSoonRes = await api('POST', `/api/v1/posts/${postNatId}/schedule`, {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-sched-soon-${testSuffix}` },
      body: {
        schedule_mode: 'fb_native',
        scheduled_at: new Date(Date.now() + 2 * 60 * 1000).toISOString(),
        timezone: 'Asia/Ho_Chi_Minh',
      },
    });
    assert.equal(tooSoonRes.status, 400);

    // Chọn giờ +20 phút để nằm trong [10m..30d]
    const nativeTime = new Date(Date.now() + 20 * 60 * 1000).toISOString();
    const schedNat = await api('POST', `/api/v1/posts/${postNatId}/schedule`, {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-sched-nat-run-${testSuffix}` },
      body: {
        schedule_mode: 'fb_native',
        scheduled_at: nativeTime,
        timezone: 'Asia/Ho_Chi_Minh',
      },
    });
    assert.equal(schedNat.status, 200);
    const natTarget = schedNat.json.data.post.targets[0];
    assert.equal(natTarget.status, 'scheduled_on_fb');
    assert.ok(natTarget.fb_post_id);
    assert.equal(schedNat.json.data.post.status, 'scheduled');

    // Kiểm tra replay Idempotency-Key của schedule
    const replayNat = await api('POST', `/api/v1/posts/${postNatId}/schedule`, {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-sched-nat-run-${testSuffix}` },
      body: {
        schedule_mode: 'fb_native',
        scheduled_at: nativeTime,
        timezone: 'Asia/Ho_Chi_Minh',
      },
    });
    assert.equal(replayNat.status, 200);
    assert.equal(replayNat.headers.get('idempotent-replayed'), 'true');

    // Hủy target đơn lẻ `/post-targets/:targetId/cancel` -> gọi DELETE /{fb_post_id}
    graphCalls.length = 0;
    const cancelNat = await api('POST', `/api/v1/post-targets/${natTarget.id}/cancel`, {
      token: adminToken,
    });
    assert.equal(cancelNat.status, 200);
    assert.equal(cancelNat.json.data.post_target.status, 'cancelled');
    assert.equal(graphCalls.some((c) => c.kind === 'delete' && c.pathname.endsWith(`/${natTarget.fb_post_id}`)), true);

    // 3c. Recurring Schedules CRUD + Misfire + `recurring-schedule-tick` không tạo trùng
    const nextRunCheck = computeNextRunAt({
      frequency: 'daily',
      daysOfWeek: [],
      timeOfDay: '09:00:00',
      startDate: '2026-11-10',
      endDate: '2026-11-20',
      afterDate: new Date('2026-11-12T10:00:00Z'), // 17:00 VN ngày 12 -> kế tiếp 09:00 VN ngày 13 = 02:00 UTC
    });
    assert.equal(nextRunCheck.toISOString(), '2026-11-13T02:00:00.000Z');

    // Validation sai (`daily` có `days_of_week`) -> 400
    const badRec = await api('POST', '/api/v1/recurring-schedules', {
      token: subToken,
      headers: { 'Idempotency-Key': `m3-rec-bad-${testSuffix}` },
      body: {
        title: 'Bad Daily',
        post_type: 'text',
        base_message: 'Hi',
        frequency: 'daily',
        days_of_week: [1],
        time_of_day: '09:00',
        timezone: 'Asia/Ho_Chi_Minh',
        start_date: '2026-11-01',
        target_page_ids: [page1Id],
      },
    });
    assert.equal(badRec.status, 400);

    // Tạo recurring schedule hợp lệ cho sub_user trên Page 1
    const okRec = await api('POST', '/api/v1/recurring-schedules', {
      token: subToken,
      headers: { 'Idempotency-Key': `m3-rec-ok-${testSuffix}` },
      body: {
        title: 'Morning Greeting',
        post_type: 'text',
        base_message: 'Chào buổi sáng từ {page_name} - {hotline}',
        frequency: 'daily',
        days_of_week: [],
        time_of_day: '09:00:00',
        timezone: 'Asia/Ho_Chi_Minh',
        start_date: '2026-11-01',
        stagger_delay_sec: 10,
        jitter_max_sec: 0,
        target_page_ids: [page1Id],
      },
    });
    assert.equal(okRec.status, 201);
    const recId = okRec.json.data.recurring_schedule.id;
    createdScheduleIds.push(recId);

    // Đặt `next_run_at` lùi về 2 ngày trước để test misfire + non-duplicate execution
    await pool.query(
      `UPDATE recurring_schedules SET next_run_at = NOW() - INTERVAL '2 days' WHERE id = $1`,
      [recId]
    );

    const tick1 = await runRecurringScheduleTickJob({
      dbPool: pool,
      config,
      boss: workerBoss,
    });
    assert.equal(tick1.processed_count, 1);
    assert.equal(tick1.items[0].outcome, 'enqueued');
    const generatedPostId = tick1.items[0].post_id;
    createdPostIds.push(generatedPostId);

    // Chạy tick lần 2 ngay sau đó -> không được chạy lặp lại vì next_run_at đã nhảy tới tương lai > NOW()
    const tick2 = await runRecurringScheduleTickJob({
      dbPool: pool,
      config,
      boss: workerBoss,
    });
    assert.equal(tick2.processed_count, 0);

    const postGenRes = await pool.query(
      `SELECT pt.rendered_message, p.recurring_schedule_id
       FROM posts p
       JOIN post_targets pt ON pt.post_id = p.id
       WHERE p.id = $1`,
      [generatedPostId]
    );
    assert.equal(postGenRes.rows[0].recurring_schedule_id, recId);
    assert.equal(postGenRes.rows[0].rendered_message, 'Chào buổi sáng từ Shop Hanoi - 0901-111');

    // PATCH + GET list + DELETE (soft deactivate) giữ nguyên bài đã sinh
    const patchRec = await api('PATCH', `/api/v1/recurring-schedules/${recId}`, {
      token: subToken,
      body: { title: 'Morning Greeting V2' },
    });
    assert.equal(patchRec.status, 200);
    assert.equal(patchRec.json.data.recurring_schedule.title, 'Morning Greeting V2');

    const delRec = await api('DELETE', `/api/v1/recurring-schedules/${recId}`, {
      token: subToken,
    });
    assert.equal(delRec.status, 200);
    assert.equal(delRec.json.data.recurring_schedule.is_active, false);

    const stillExistsPost = await pool.query(`SELECT id, recurring_schedule_id FROM posts WHERE id = $1`, [
      generatedPostId,
    ]);
    assert.equal(stillExistsPost.rowCount, 1);
  });

  it('4. Page Groups RBAC (100% thành viên) & Bulk Publishing (>50 Page, variants, stagger, All-or-Nothing rollback)', async () => {
    // 4a. sub_user bị chặn tạo nhóm Page -> 403
    const subCreateGrp = await api('POST', '/api/v1/page-groups', {
      token: subToken,
      body: { name: `Sub Fail ${testSuffix}`, page_ids: [page1Id] },
    });
    assert.equal(subCreateGrp.status, 403);

    // Admin tạo 2 nhóm: GrpA = [Page1], GrpMixed = [Page1, Page2]
    const gA = await api('POST', '/api/v1/page-groups', {
      token: adminToken,
      body: { name: `Group Hanoi ${testSuffix}`, page_ids: [page1Id] },
    });
    assert.equal(gA.status, 201);
    const grpAId = gA.json.data.page_group.id;
    createdGroupIds.push(grpAId);

    const gMixed = await api('POST', '/api/v1/page-groups', {
      token: adminToken,
      body: { name: `Group Mixed ${testSuffix}`, page_ids: [page1Id, page2Id] },
    });
    assert.equal(gMixed.status, 201);
    const grpMixedId = gMixed.json.data.page_group.id;
    createdGroupIds.push(grpMixedId);

    // sub_user chỉ thấy GrpA (100% quyền), không thấy GrpMixed (thiếu quyền Page2)
    const listSubGrp = await api('GET', '/api/v1/page-groups', { token: subToken });
    assert.equal(listSubGrp.status, 200);
    const subVisibleIds = listSubGrp.json.data.items.map((g) => g.id);
    assert.equal(subVisibleIds.includes(grpAId), true);
    assert.equal(subVisibleIds.includes(grpMixedId), false);

    const getMixedSub = await api('GET', `/api/v1/page-groups/${grpMixedId}`, { token: subToken });
    assert.equal(getMixedSub.status, 403);

    // 4b. Bulk-posts vượt 50 Page sau khi gộp nhóm -> 400 BULK_PAGE_LIMIT_EXCEEDED
    // Tạo nhóm với 50 Page (tạm tái dụng page fake? dùng direct list + group! Đếm merged > 50 bằng test config override không cần insert 50 Page? Wait: có 48? Thực tế Page1+Page2 + tạo tạm Group khác? Với config.MAX_BULK_TARGET_PAGES=50, chỉ cần test cả 51 Page giả trong target_page_ids ở Zod hoặc insert 49 page? Thực ra test >50 qua 2 nhóm hoặc config — let's check!)
    const tempPageIds = [];
    const encTemp = encryptToken('temp_tok', config.ENCRYPTION_KEYS_JSON);
    for (let i = 0; i < 49; i += 1) {
      const r = await pool.query(
        `INSERT INTO fb_pages (
           connected_account_id, fb_page_id, page_name, encrypted_page_token, encryption_key_id,
           encryption_iv, encryption_auth_tag, tasks, status, token_status, is_auto_post_enabled
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, ARRAY['CREATE_CONTENT'], 'active', 'valid', TRUE)
         RETURNING id`,
        [
          accountId,
          `pg_m3_bulk_${i}_${testSuffix}`,
          `Bulk Temp ${i}`,
          encTemp.ciphertext,
          encTemp.keyId,
          encTemp.iv,
          encTemp.authTag,
        ]
      );
      tempPageIds.push(r.rows[0].id);
    }

    try {
      // Nhóm 50 page (49 temp + page1) + target_page_ids = [page2] -> tổng sau gộp = 51 > 50 -> BULK_PAGE_LIMIT_EXCEEDED
      const grp50 = await api('POST', '/api/v1/page-groups', {
        token: adminToken,
        body: { name: `Group 50 ${testSuffix}`, page_ids: [page1Id, ...tempPageIds] },
      });
      assert.equal(grp50.status, 201);
      createdGroupIds.push(grp50.json.data.page_group.id);

      const overLimit = await api('POST', '/api/v1/bulk-posts', {
        token: adminToken,
        headers: { 'Idempotency-Key': `m3-bulk-over50-${testSuffix}` },
        body: {
          post_type: 'text',
          base_message: 'Over 50 limit',
          target_page_ids: [page2Id],
          target_group_ids: [grp50.json.data.page_group.id],
          schedule_mode: 'immediate',
        },
      });
      assert.equal(overLimit.status, 400);
      assert.equal(overLimit.json.error.code, 'BULK_PAGE_LIMIT_EXCEEDED');

      // Xóa nhóm 50 trước khi dọn 49 temp pages
      await api('DELETE', `/api/v1/page-groups/${grp50.json.data.page_group.id}`, {
        token: adminToken,
      });
    } finally {
      await pool.query(`DELETE FROM fb_pages WHERE id = ANY($1::uuid[])`, [tempPageIds]);
    }

    // 4c. All-or-Nothing rollback: nếu có 1 Page tắt auto_post (pageInactiveId) -> từ chối toàn bộ 409, 0 record
    const beforeCount = Number(
      (await pool.query(`SELECT COUNT(*)::int AS c FROM posts WHERE author_id = $1`, [adminId])).rows[0].c
    );
    const bulkFailRollback = await api('POST', '/api/v1/bulk-posts', {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-bulk-rollback-${testSuffix}` },
      body: {
        post_type: 'text',
        base_message: 'All or nothing',
        target_page_ids: [page1Id, pageInactiveId],
        schedule_mode: 'immediate',
      },
    });
    assert.equal(bulkFailRollback.status, 409);
    assert.equal(bulkFailRollback.json.error.code, 'PAGE_NOT_PUBLISHABLE');
    const afterFailCount = Number(
      (await pool.query(`SELECT COUNT(*)::int AS c FROM posts WHERE author_id = $1`, [adminId])).rows[0].c
    );
    assert.equal(afterFailCount, beforeCount);

    // 4d. Bulk-post thành công: gộp nhóm + trùng target_page_ids khử trùng lặp, page_variants + {page_name} + stagger + jitter + Idempotency-Key
    const bulkOk = await api('POST', '/api/v1/bulk-posts', {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-bulk-ok-${testSuffix}` },
      body: {
        title: 'Campaign Summer',
        post_type: 'text',
        base_message: 'Ưu đãi chung cho {page_name} ({hotline})',
        target_page_ids: [page1Id], // Trùng với Page1 trong GrpMixed -> khử còn [Page1, Page2]
        target_group_ids: [grpMixedId],
        page_variants: {
          [page2Id]: 'Biến thể riêng {page_name}: Hotline {hotline}',
        },
        schedule_mode: 'immediate',
        stagger_delay_sec: 120,
        jitter_max_sec: 5,
      },
    });
    assert.equal(bulkOk.status, 202);
    const bulkPost = bulkOk.json.data.post;
    createdPostIds.push(bulkPost.id);
    assert.equal(bulkOk.json.data.resolved_page_ids.length, 2);
    assert.equal(bulkPost.targets.length, 2);

    const t1 = bulkPost.targets.find((t) => t.page_id === page1Id);
    const t2 = bulkPost.targets.find((t) => t.page_id === page2Id);
    assert.equal(t1.rendered_message, 'Ưu đãi chung cho Shop Hanoi (0901-111)');
    assert.equal(t2.rendered_message, 'Biến thể riêng Shop Saigon: Hotline 0902-222');
    assert.ok(t1.queue_job_id && t2.queue_job_id);
    // Page thứ 2 được giãn cách >= 120s (trừ jitter của Page 1 tối đa 5s -> >= 115s)
    const diffMs = new Date(t2.scheduled_for).getTime() - new Date(t1.scheduled_for).getTime();
    assert.ok(diffMs >= 115_000, `Expected stagger diff >= 115s, got ${diffMs}ms`);

    // Replay Idempotency-Key trả lại nguyên vẹn không tạo thêm post
    const bulkReplay = await api('POST', '/api/v1/bulk-posts', {
      token: adminToken,
      headers: { 'Idempotency-Key': `m3-bulk-ok-${testSuffix}` },
      body: {
        title: 'Campaign Summer',
        post_type: 'text',
        base_message: 'Ưu đãi chung cho {page_name} ({hotline})',
        target_page_ids: [page1Id],
        target_group_ids: [grpMixedId],
        page_variants: {
          [page2Id]: 'Biến thể riêng {page_name}: Hotline {hotline}',
        },
        schedule_mode: 'immediate',
        stagger_delay_sec: 120,
        jitter_max_sec: 5,
      },
    });
    assert.equal(bulkReplay.status, 202);
    assert.equal(bulkReplay.headers.get('idempotent-replayed'), 'true');
  });
});
