import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
import { deriveCsrfToken } from '../../src/middleware/security.mjs';

const TEST_BOSS_SCHEMA = 'pgboss_app_test';

function makeTestConfig() {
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
    MEDIA_STORAGE_DIR: './storage/media',
    MAX_IMAGE_SIZE_BYTES: '10485760',
    MAX_VIDEO_SIZE_BYTES: '209715200',
    MAX_BULK_TARGET_PAGES: '50',
  });
}

describe('Integration Test: Khung Express, /health, /ready, Định dạng Lỗi, CORS & Thứ tự Middleware trước Multer', () => {
  let pool;
  let workerQueue;
  let apiQueue;
  let server;
  let baseUrl;
  let config;

  const validSessionToken = 'valid_session_token_32_bytes_1234567890';
  const validTokenHash = crypto
    .createHash('sha256')
    .update(validSessionToken, 'utf8')
    .digest('hex');
  const fakeSessionId = '11111111-2222-4333-8444-555555555555';

  before(async () => {
    const dbName = resolveTargetDatabaseName({
      database: process.env.PGDATABASE || 'fb_automation_test',
    });
    assertTestDatabaseAllowed(dbName);

    config = makeTestConfig();
    pool = new pg.Pool({ database: dbName, max: 6 });

    await pool.query(`DROP SCHEMA IF EXISTS ${TEST_BOSS_SCHEMA} CASCADE`);

    // Khởi tạo Worker Queue (migrate: true, tạo đủ 7 queues)
    workerQueue = await createWorkerQueueAdapter({
      pool,
      schema: TEST_BOSS_SCHEMA,
    });

    // Khởi tạo API Queue (migrate: false, verifyQueuesReady)
    apiQueue = await createApiQueueAdapter({
      pool,
      schema: TEST_BOSS_SCHEMA,
    });

    const app = createApp({
      config,
      dbPool: pool,
      queueAdapter: apiQueue,
      sessionResolver: async ({ tokenHash }) => {
        if (tokenHash === validTokenHash) {
          return {
            session: { id: fakeSessionId },
            user: {
              id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
              email: 'sub@example.com',
              role: 'sub_user',
              is_active: true,
              pagePermissions: [], // Chưa có can_create_post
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
      await pool.query(`DROP SCHEMA IF EXISTS ${TEST_BOSS_SCHEMA} CASCADE`);
      await pool.end();
    }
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

  it('2. Định dạng lỗi thống nhất (404 NOT_FOUND, 403 ORIGIN_MISMATCH từ CORS allowlist)', async () => {
    const notFoundRes = await fetch(`${baseUrl}/api/v1/does-not-exist`);
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = await notFoundRes.json();
    assert.equal(notFoundBody.ok, false);
    assert.equal(notFoundBody.dry_run, true);
    assert.ok(notFoundBody.request_id);
    assert.equal(notFoundBody.error.code, 'NOT_FOUND');

    const badOriginRes = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(badOriginRes.status, 403);
    const badOriginBody = await badOriginRes.json();
    assert.equal(badOriginBody.ok, false);
    assert.equal(badOriginBody.error.code, 'ORIGIN_MISMATCH');
  });

  it('3. Thứ tự middleware trên POST /api/v1/media/upload: chặn Auth (401) -> CSRF/Origin (403) -> Quyền Page (403) trước khi chạm vào multer', async () => {
    // 3a. Chưa đăng nhập -> 401 UNAUTHORIZED
    const unauthRes = await fetch(`${baseUrl}/api/v1/media/upload`, {
      method: 'POST',
    });
    assert.equal(unauthRes.status, 401);
    const unauthBody = await unauthRes.json();
    assert.equal(unauthBody.error.code, 'UNAUTHORIZED');

    // 3b. Dùng Cookie nhưng thiếu X-CSRF-Token -> 403 CSRF_INVALID
    const noCsrfRes = await fetch(`${baseUrl}/api/v1/media/upload`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        Cookie: `fb_session=${validSessionToken}`,
      },
    });
    assert.equal(noCsrfRes.status, 403);
    const noCsrfBody = await noCsrfRes.json();
    assert.equal(noCsrfBody.error.code, 'CSRF_INVALID');

    // 3c. Dùng Cookie + đúng X-CSRF-Token + đúng Origin, nhưng sub_user chưa có quyền can_create_post -> 403 PAGE_PERMISSION_DENIED
    const csrfToken = deriveCsrfToken(config.CSRF_SERVER_SECRET, fakeSessionId);
    const noPermRes = await fetch(`${baseUrl}/api/v1/media/upload`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        Cookie: `fb_session=${validSessionToken}`,
        'X-CSRF-Token': csrfToken,
      },
    });
    assert.equal(noPermRes.status, 403);
    const noPermBody = await noPermRes.json();
    assert.equal(noPermBody.error.code, 'PAGE_PERMISSION_DENIED');
  });
});
