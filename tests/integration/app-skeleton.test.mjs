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
import { loadEnvConfig } from '../../src/config/env.mjs';
import {
  createApiQueueAdapter,
  createWorkerQueueAdapter,
} from '../../src/infra/queue.mjs';
import { deriveCsrfToken, getMediaTempDir } from '../../src/middleware/security.mjs';

const TEST_BOSS_SCHEMA = 'pgboss_app_test';
const TEST_STORAGE_DIR = './storage/test_media_skeleton';

function makeTestConfig(overrides = {}) {
  return loadEnvConfig({
    NODE_ENV: 'test',
    PORT: '0',
    HOST: '127.0.0.1',
    TRUST_PROXY: 'false',
    DRY_RUN: 'true',
    DATABASE_URL: `postgresql://127.0.0.1:5432/${process.env.PGDATABASE || 'fb_automation_test'}`,
    DB_POOL_MAX_API: '5',
    DB_POOL_MAX_WORKER: '5',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
    CSRF_SERVER_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
    API_IP_RATE_LIMIT_MAX: '50',
    ENCRYPTION_KEYS_JSON: JSON.stringify({
      currentKeyId: 'k1',
      keys: { k1: '0'.repeat(64) },
    }),
    GRAPH_API_VERSION: 'v22.0',
    FB_APP_ID: '1234567890',
    FB_APP_SECRET: 'secret_app_123456',
    FB_LOGIN_MODE: 'business',
    FB_LOGIN_CONFIG_ID: 'config_123456',
    WEBHOOK_VERIFY_TOKEN: 'verify_token_123456',
    MEDIA_STORAGE_DIR: TEST_STORAGE_DIR,
    // Giới hạn nhỏ trong integration test để kiểm chứng phân tách ảnh vs video tức thì không tốn 200MB RAM/đĩa
    MAX_IMAGE_SIZE_BYTES: '1024',
    MAX_VIDEO_SIZE_BYTES: '4096',
    MAX_CONCURRENT_UPLOADS: '2',
    MAX_BULK_TARGET_PAGES: '50',
    ...overrides,
  });
}

describe('Integration Test: Khung Express, /health, /ready, IP Rate Limit trước Auth, Disk Upload + Magic Bytes, & Bulk 4MB Limit', () => {
  let pool;
  let workerQueue;
  let apiQueue;
  let server;
  let baseUrl;
  let config;

  const subNoPermToken = 'sub_no_perm_token_32_bytes_1234567890';
  const subNoPermHash = crypto.createHash('sha256').update(subNoPermToken, 'utf8').digest('hex');
  const subNoPermSessionId = '11111111-2222-4333-8444-555555555555';

  const adminToken = 'admin_session_token_32_bytes_123456789';
  const adminHash = crypto.createHash('sha256').update(adminToken, 'utf8').digest('hex');
  const adminSessionId = '22222222-3333-4444-8555-666666666666';

  before(async () => {
    const dbName = resolveTargetDatabaseName({
      database: process.env.PGDATABASE || 'fb_automation_test',
    });
    assertTestDatabaseAllowed(dbName);

    config = makeTestConfig();
    await fs.promises.rm(path.resolve(TEST_STORAGE_DIR), { recursive: true, force: true });
    pool = new pg.Pool({ database: dbName, max: 6 });

    await pool.query(`DROP SCHEMA IF EXISTS ${TEST_BOSS_SCHEMA} CASCADE`);

    workerQueue = await createWorkerQueueAdapter({
      pool,
      schema: TEST_BOSS_SCHEMA,
    });

    apiQueue = await createApiQueueAdapter({
      pool,
      schema: TEST_BOSS_SCHEMA,
    });

    const app = createApp({
      config,
      dbPool: pool,
      queueAdapter: apiQueue,
      sessionResolver: async ({ tokenHash }) => {
        if (tokenHash === subNoPermHash) {
          return {
            session: { id: subNoPermSessionId },
            user: {
              id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
              email: 'sub@example.com',
              role: 'sub_user',
              is_active: true,
              pagePermissions: [],
            },
          };
        }
        if (tokenHash === adminHash) {
          return {
            session: { id: adminSessionId },
            user: {
              id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
              email: 'admin@example.com',
              role: 'admin',
              is_active: true,
              pagePermissions: [],
            },
          };
        }
        return null;
      },
    });

    server = await new Promise((resolve) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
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
      await pool.query(
        `DELETE FROM media_assets WHERE uploaded_by = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'`,
      );
      await pool.query(
        `DELETE FROM audit_logs WHERE user_id = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'`,
      );
      await pool.query(
        `DELETE FROM users WHERE id = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'`,
      );
      await pool.query(`DROP SCHEMA IF EXISTS ${TEST_BOSS_SCHEMA} CASCADE`);
      await pool.end();
    }
    await fs.promises.rm(path.resolve(TEST_STORAGE_DIR), { recursive: true, force: true });
  });

  it('1. GET /api/v1/health và GET /api/v1/ready trả về 200 với đúng cấu trúc { ok: true, dry_run: true, request_id, data }', async () => {
    const healthRes = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { 'X-Request-Id': 'req-health-001' },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-request-id'), 'req-health-001');
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.dry_run, true);
    assert.equal(healthBody.request_id, 'req-health-001');
    assert.deepEqual(healthBody.data, { status: 'alive' });

    const readyRes = await fetch(`${baseUrl}/api/v1/ready`);
    assert.equal(readyRes.status, 200);
    const readyBody = await readyRes.json();
    assert.equal(readyBody.ok, true);
    assert.equal(readyBody.dry_run, true);
    assert.ok(readyBody.request_id);
    assert.equal(readyBody.data.status, 'ready');
  });

  it('2. Định dạng lỗi thống nhất (404 RESOURCE_NOT_FOUND, 403 CORS_ORIGIN_DENIED từ CORS allowlist)', async () => {
    const notFoundRes = await fetch(`${baseUrl}/api/v1/does-not-exist`);
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = await notFoundRes.json();
    assert.equal(notFoundBody.ok, false);
    assert.equal(notFoundBody.dry_run, true);
    assert.ok(notFoundBody.request_id);
    assert.equal(notFoundBody.error.code, 'RESOURCE_NOT_FOUND');

    const badOriginRes = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(badOriginRes.status, 403);
    const badOriginBody = await badOriginRes.json();
    assert.equal(badOriginBody.ok, false);
    assert.equal(badOriginBody.error.code, 'CORS_ORIGIN_DENIED');
  });

  it('3. Thứ tự middleware + diskStorage upload: chặn Auth/CSRF/Quyền trước multer, kiểm tra magic bytes + giới hạn riêng ảnh/video và dọn sạch file tạm', async () => {
    // 3a. Chưa đăng nhập -> 401 UNAUTHORIZED
    const unauthRes = await fetch(`${baseUrl}/api/v1/media/upload`, {
      method: 'POST',
    });
    assert.equal(unauthRes.status, 401);

    // 3b. Cookie thiếu CSRF -> 403 CSRF_TOKEN_INVALID
    const noCsrfRes = await fetch(`${baseUrl}/api/v1/media/upload`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        Cookie: `fb_session=${subNoPermToken}`,
      },
    });
    assert.equal(noCsrfRes.status, 403);
    assert.equal((await noCsrfRes.json()).error.code, 'CSRF_TOKEN_INVALID');

    // 3c. Sub_user không có quyền can_create_post -> 403 PAGE_ACCESS_DENIED
    const subCsrf = deriveCsrfToken(config.CSRF_SERVER_SECRET, subNoPermSessionId);
    const noPermRes = await fetch(`${baseUrl}/api/v1/media/upload`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        Cookie: `fb_session=${subNoPermToken}`,
        'X-CSRF-Token': subCsrf,
      },
    });
    assert.equal(noPermRes.status, 403);
    assert.equal((await noPermRes.json()).error.code, 'PAGE_ACCESS_DENIED');

    // 3d. Upload file sai magic bytes (script giả PNG) -> 400 UNSUPPORTED_MEDIA_TYPE và xóa file tạm
    const badForm = new FormData();
    badForm.append('file', new Blob(['#!/bin/sh\necho bad\n'], { type: 'image/png' }), 'evil.png');
    const badMagicRes = await fetch(`${baseUrl}/api/v1/media/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: badForm,
    });
    assert.equal(badMagicRes.status, 400);
    assert.equal((await badMagicRes.json()).error.code, 'UNSUPPORTED_MEDIA_TYPE');

    // 3e. Upload ảnh PNG hợp lệ nhưng > MAX_IMAGE_SIZE_BYTES (1024B) -> 413 MEDIA_FILE_TOO_LARGE
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const bigImageBuf = Buffer.concat([pngSig, Buffer.alloc(1500, 1)]);
    const bigImgForm = new FormData();
    bigImgForm.append('file', new Blob([bigImageBuf], { type: 'image/png' }), 'big.png');
    const bigImgRes = await fetch(`${baseUrl}/api/v1/media/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: bigImgForm,
    });
    assert.equal(bigImgRes.status, 413);
    assert.equal((await bigImgRes.json()).error.code, 'MEDIA_FILE_TOO_LARGE');

    // 3f. Upload video MP4 cùng kích thước >1024B (<4096B MAX_VIDEO_SIZE_BYTES) -> vượt qua multer & magic-bytes check, lưu media thành công (201) và tự dọn file tạm
    await pool.query(
      `INSERT INTO users (id, email, password_hash, full_name, role)
       VALUES ('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', 'admin-skeleton-test@example.com', 'not-used', 'Skeleton Admin', 'admin')
       ON CONFLICT (id) DO NOTHING`,
    );
    const mp4Sig = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom', 'ascii'),
    ]);
    const validVideoBuf = Buffer.concat([mp4Sig, Buffer.alloc(1500, 2)]);
    const videoForm = new FormData();
    videoForm.append('file', new Blob([validVideoBuf], { type: 'video/mp4' }), 'ok.mp4');
    const videoRes = await fetch(`${baseUrl}/api/v1/media/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: videoForm,
    });
    assert.equal(videoRes.status, 201);

    // Xác minh thư mục tạm diskStorage sạch bóng sau mọi lỗi / kết thúc request
    const leftoverFiles = await fs.promises.readdir(getMediaTempDir(config));
    assert.equal(leftoverFiles.length, 0, 'Thư mục file tạm upload phải được dọn sạch hoàn toàn');
  });

  it('4. JSON body limit: route thường giới hạn 256kb (413), riêng bulk-posts & recurring-schedules cho phép tới 4mb', async () => {
    const bigPayload = JSON.stringify({
      data: 'x'.repeat(300 * 1024), // ~300 KB > 256 KB
    });

    const postRes = await fetch(`${baseUrl}/api/v1/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bigPayload,
    });
    assert.equal(postRes.status, 413);
    assert.equal((await postRes.json()).error.code, 'PAYLOAD_TOO_LARGE');

    const bulkRes = await fetch(`${baseUrl}/api/v1/bulk-posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bigPayload,
    });
    assert.equal(bulkRes.status, 401, 'bulk-posts phải chấp nhận payload > 256kb (vượt qua 413 và tới requireAuth)');
    assert.equal((await bulkRes.json()).error.code, 'UNAUTHORIZED');

    const recurringRes = await fetch(`${baseUrl}/api/v1/recurring-schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bigPayload,
    });
    assert.equal(recurringRes.status, 401, 'recurring-schedules phải chấp nhận payload > 256kb (vượt qua 413 và tới requireAuth)');
    assert.equal((await recurringRes.json()).error.code, 'UNAUTHORIZED');
  });

  it('5. IP Rate Limiter đặt TRƯỚC Auth: chặn các request chưa xác thực / quét endpoint bằng 429 RATE_LIMITED + Retry-After', async () => {
    const tightConfig = makeTestConfig({ API_IP_RATE_LIMIT_MAX: '2' });
    const tightApp = createApp({ config: tightConfig });
    const tightServer = await new Promise((resolve) => {
      const srv = tightApp.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const tightUrl = `http://127.0.0.1:${tightServer.address().port}`;

    try {
      const r1 = await fetch(`${tightUrl}/api/v1/posts`);
      const r2 = await fetch(`${tightUrl}/api/v1/posts`);
      const r3 = await fetch(`${tightUrl}/api/v1/posts`);

      assert.equal(r1.status, 401);
      assert.equal(r2.status, 401);
      assert.equal(r3.status, 429);
      assert.ok(Number(r3.headers.get('retry-after')) >= 1);
      const r3Body = await r3.json();
      assert.equal(r3Body.ok, false);
      assert.equal(r3Body.error.code, 'RATE_LIMITED');
    } finally {
      await new Promise((resolve) => tightServer.close(resolve));
    }
  });
});
