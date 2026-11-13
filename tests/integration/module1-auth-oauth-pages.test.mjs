import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import {
  assertTestDatabaseAllowed,
  resolveTargetDatabaseName,
} from '../../scripts/migrate.mjs';
import { createApp } from '../../src/app.mjs';
import { decryptToken } from '../../src/common/crypto.mjs';
import { hashPasswordScrypt } from '../../src/common/password.mjs';
import { loadEnvConfig } from '../../src/config/env.mjs';
import { createGraphClient } from '../../src/infra/graph-client.mjs';
import { runPageSyncCheckJob } from '../../src/modules/oauth/index.mjs';

function makeIntegrationConfig(overrides = {}) {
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
    API_IP_RATE_LIMIT_MAX: '500',
    ENCRYPTION_KEYS_JSON: JSON.stringify({
      currentKeyId: 'k1',
      keys: {
        k1: 'aa'.repeat(32),
        k2: 'bb'.repeat(32),
      },
    }),
    GRAPH_API_VERSION: 'v22.0',
    FB_APP_ID: '1234567890',
    FB_APP_SECRET: 'app_secret_for_integration_test',
    FB_LOGIN_MODE: 'business',
    FB_LOGIN_CONFIG_ID: 'biz_cfg_111',
    FB_OAUTH_REDIRECT_URI: 'http://localhost:3000/api/v1/oauth/facebook/callback',
    WEBHOOK_VERIFY_TOKEN: 'verify_token_123456',
    MEDIA_STORAGE_DIR: './storage/test_media_module1',
    ...overrides,
  });
}

function extractCookieValue(setCookieHeader, cookieName) {
  if (!setCookieHeader) return null;
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader.join('; ') : String(setCookieHeader);
  const re = new RegExp(`(?:^|;\\s*)${cookieName.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}=([^;]+)`);
  const m = raw.match(re);
  return m ? decodeURIComponent(m[1]) : null;
}

describe('Integration Test (fb_automation_test): Module 1 Auth, OAuth & Pages', () => {
  let pool;
  let config;
  let server;
  let baseUrl;

  const createdUserIds = [];
  const createdAccountIds = [];
  const testPrefix = `m1_${Date.now()}`;
  const admin1Email = `${testPrefix}_admin1@example.com`;
  const admin2Email = `${testPrefix}_admin2@example.com`;
  const subEmail = `${testPrefix}_sub@example.com`;
  const inactiveEmail = `${testPrefix}_inactive@example.com`;
  const strongPassword = 'StrongPassword#2026!';

  let admin1Id;
  let admin2Id;
  let subUserId;
  let inactiveUserId;
  let sharedAdmin2Token;

  // Trạng thái mock Graph API có thể thay đổi linh hoạt giữa các test
  let mockGraphMode = 'happy_initial';

  const mockFetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('/oauth/access_token')) {
      const params = new URLSearchParams(init.body || '');
      if (params.get('grant_type') === 'fb_exchange_token') {
        return new Response(
          JSON.stringify({
            access_token: 'EAAG_long_lived_user_token_mock_1',
            token_type: 'bearer',
            expires_in: 5184000,
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          access_token: 'EAAG_short_lived_mock_1',
          token_type: 'bearer',
          expires_in: 3600,
        }),
        { status: 200 }
      );
    }

    if (u.pathname.endsWith('/debug_token')) {
      if (mockGraphMode === 'reauth_required') {
        return new Response(
          JSON.stringify({
            data: {
              is_valid: false,
              error: { code: 190, message: 'Session expired' },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            is_valid: true,
            user_id: `${testPrefix}_fb_user_1`,
            scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
            expires_at: Math.floor(Date.now() / 1000) + 60 * 86400,
            data_access_expires_at: Math.floor(Date.now() / 1000) + 90 * 86400,
          },
        }),
        { status: 200 }
      );
    }

    if (u.pathname.endsWith('/me')) {
      return new Response(
        JSON.stringify({
          id: `${testPrefix}_fb_user_1`,
          name: 'Mock Meta Admin',
        }),
        { status: 200 }
      );
    }

    if (u.pathname.endsWith('/me/accounts')) {
      const after = u.searchParams.get('after');
      if (mockGraphMode === 'drop_page_3') {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: `${testPrefix}_fb_page_1`,
                name: 'Alpha Page',
                category: 'Brand',
                tasks: ['MANAGE', 'CREATE_CONTENT'],
                access_token: 'EAAG_page_token_1_v2',
              },
              {
                id: `${testPrefix}_fb_page_2`,
                name: 'Beta Page',
                category: 'Media',
                tasks: ['CREATE_CONTENT'],
                access_token: 'EAAG_page_token_2_v2',
              },
            ],
          }),
          { status: 200 }
        );
      }

      if (!after) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: `${testPrefix}_fb_page_1`,
                name: 'Alpha Page',
                category: 'Brand',
                category_list: [{ id: '1', name: 'Brand' }],
                tasks: ['MANAGE', 'CREATE_CONTENT'],
                access_token: 'EAAG_page_token_1_v1',
              },
              {
                id: `${testPrefix}_fb_page_2`,
                name: 'Beta Page',
                category: 'Media',
                tasks: ['CREATE_CONTENT'],
                access_token: 'EAAG_page_token_2_v1',
              },
            ],
            paging: {
              next: 'https://graph.facebook.com/v22.0/me/accounts?after=page_cursor_2',
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: `${testPrefix}_fb_page_3`,
              name: 'Gamma Page',
              category: 'Community',
              tasks: ['MANAGE'],
              access_token: 'EAAG_page_token_3_v1',
            },
          ],
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ error: { message: 'Unhandled mock URL' } }), {
      status: 500,
    });
  };

  before(async () => {
    const dbName = resolveTargetDatabaseName({
      database: process.env.PGDATABASE || 'fb_automation_test',
    });
    assertTestDatabaseAllowed(dbName);

    config = makeIntegrationConfig();
    pool = new pg.Pool({ database: dbName, max: 6 });

    // Dọn sạch dữ liệu m1_% từ lần chạy trước nếu có (đảm bảo idempotent)
    await pool.query(`DELETE FROM post_targets WHERE page_id IN (SELECT id FROM fb_pages WHERE fb_page_id LIKE 'm1_%')`);
    await pool.query(`DELETE FROM posts WHERE base_message LIKE 'Quota test post%'`);
    await pool.query(`DELETE FROM system_alerts WHERE connected_account_id IN (SELECT id FROM fb_connected_accounts WHERE fb_user_id LIKE 'm1_%') OR page_id IN (SELECT id FROM fb_pages WHERE fb_page_id LIKE 'm1_%')`);
    await pool.query(`DELETE FROM audit_logs WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'm1_%') OR page_id IN (SELECT id FROM fb_pages WHERE fb_page_id LIKE 'm1_%')`);
    await pool.query(`DELETE FROM user_page_permissions WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'm1_%')`);
    await pool.query(`DELETE FROM fb_pages WHERE fb_page_id LIKE 'm1_%'`);
    await pool.query(`DELETE FROM fb_connected_accounts WHERE fb_user_id LIKE 'm1_%'`);
    await pool.query(`DELETE FROM oauth_states WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'm1_%')`);
    await pool.query(`DELETE FROM users WHERE email LIKE 'm1_%'`);
    await pool.query(`DELETE FROM auth_login_throttles`);

    const pwdHash = hashPasswordScrypt(strongPassword);
    const insertUser = async (email, fullName, role, isActive = true) => {
      const r = await pool.query(
        `INSERT INTO users (email, password_hash, full_name, role, is_active)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [email, pwdHash, fullName, role, isActive]
      );
      createdUserIds.push(r.rows[0].id);
      return r.rows[0].id;
    };

    admin1Id = await insertUser(admin1Email, 'Admin One', 'admin', true);
    admin2Id = await insertUser(admin2Email, 'Admin Two', 'admin', true);
    subUserId = await insertUser(subEmail, 'Sub User', 'sub_user', true);
    inactiveUserId = await insertUser(inactiveEmail, 'Inactive User', 'sub_user', false);

    const app = createApp({
      config,
      dbPool: pool,
      fetchImpl: mockFetch,
    });

    server = await new Promise((resolve) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (pool) {
      await pool.query(`DELETE FROM post_targets WHERE page_id IN (SELECT id FROM fb_pages WHERE fb_page_id LIKE 'm1_%')`);
      await pool.query(`DELETE FROM posts WHERE base_message LIKE 'Quota test post%'`);
      await pool.query(`DELETE FROM system_alerts WHERE connected_account_id IN (SELECT id FROM fb_connected_accounts WHERE fb_user_id LIKE 'm1_%') OR page_id IN (SELECT id FROM fb_pages WHERE fb_page_id LIKE 'm1_%')`);
      await pool.query(`DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[]) OR page_id IN (SELECT id FROM fb_pages WHERE fb_page_id LIKE 'm1_%')`, [
        createdUserIds,
      ]);
      await pool.query(`DELETE FROM user_page_permissions WHERE user_id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
      await pool.query(`DELETE FROM fb_pages WHERE fb_page_id LIKE 'm1_%'`);
      await pool.query(`DELETE FROM fb_connected_accounts WHERE fb_user_id LIKE 'm1_%'`);
      if (createdUserIds.length > 0) {
        await pool.query(`DELETE FROM oauth_states WHERE user_id = ANY($1::uuid[])`, [
          createdUserIds,
        ]);
        await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[]) OR email LIKE 'm1_%'`, [
          createdUserIds,
        ]);
      }
      await pool.query(`DELETE FROM auth_login_throttles`);
      await pool.end();
    }
  });

  it('1. POST /auth/login: Origin/Referer (không có ngoại lệ X-Client-Type: api), khóa tạm 5 lần sai + DUMMY_SCRYPT_HASH + user inactive', async () => {
    // 1a. Origin sai bị từ chối kể cả gửi kèm X-Client-Type: api
    const badOriginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
        'X-Client-Type': 'api',
      },
      body: JSON.stringify({ email: admin1Email, password: strongPassword }),
    });
    assert.equal(badOriginRes.status, 403);
    assert.equal((await badOriginRes.json()).error.code, 'CORS_ORIGIN_DENIED');

    // 1b. Môi trường production thiếu Origin & Referer -> 403 ORIGIN_REQUIRED
    const prodApp = createApp({
      config: makeIntegrationConfig({ NODE_ENV: 'production', COOKIE_SECURE: 'true' }),
      dbPool: pool,
    });
    const prodServer = await new Promise((resolve) => {
      const s = prodApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const prodRes = await fetch(
        `http://127.0.0.1:${prodServer.address().port}/api/v1/auth/login`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: admin1Email, password: strongPassword }),
        }
      );
      assert.equal(prodRes.status, 403);
      assert.equal((await prodRes.json()).error.code, 'ORIGIN_REQUIRED');
    } finally {
      await new Promise((resolve) => prodServer.close(resolve));
    }

    // 1c. Test/dev thiếu Origin -> được login API và KHÔNG set Set-Cookie
    const apiLoginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin1Email, password: strongPassword }),
    });
    assert.equal(apiLoginRes.status, 200);
    assert.equal(apiLoginRes.headers.get('set-cookie'), null);
    const apiLoginBody = await apiLoginRes.json();
    assert.ok(apiLoginBody.data.token);
    assert.ok(apiLoginBody.data.csrf_token);

    // 1d. Bỏ min(8) ở login + lockout 5 lần sai cho email không tồn tại (băm giả)
    const unknownEmail = `${testPrefix}_nobody@example.com`;
    for (let i = 1; i <= 5; i += 1) {
      const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: unknownEmail, password: 'x' }),
      });
      assert.equal(r.status, 401);
      assert.equal((await r.json()).error.code, 'INVALID_CREDENTIALS');
    }
    const lockedUnknownRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: unknownEmail, password: 'x' }),
    });
    assert.equal(lockedUnknownRes.status, 429);
    assert.equal((await lockedUnknownRes.json()).error.code, 'ACCOUNT_TEMPORARILY_LOCKED');
    assert.ok(Number(lockedUnknownRes.headers.get('retry-after')) >= 1);

    // 1e. User thật bị khóa tạm sau 5 lần sai, lần thứ 6 đúng mật khẩu vẫn bị chặn 429
    for (let i = 1; i <= 5; i += 1) {
      const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: inactiveEmail, password: 'wrong' }),
      });
      assert.equal(r.status, 401);
    }
    const blockedRealRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: inactiveEmail, password: strongPassword }),
    });
    assert.equal(blockedRealRes.status, 429);

    // Mở khóa thủ công ở DB rồi thử login với user inactive -> 403 USER_DEACTIVATED
    await pool.query(
      `UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1`,
      [inactiveUserId]
    );
    await pool.query(`DELETE FROM auth_login_throttles`);

    const inactiveRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: inactiveEmail, password: strongPassword }),
    });
    assert.equal(inactiveRes.status, 403);
    assert.equal((await inactiveRes.json()).error.code, 'USER_DEACTIVATED');
  });

  it('2. Cookie + CSRF + Bearer override, /auth/me, PATCH /auth/password thu hồi toàn bộ phiên cũ, POST /auth/logout', async () => {
    // 2a. Đăng nhập bằng browser Origin -> set Cookie HttpOnly + trả csrf_token
    const loginRes1 = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
      },
      body: JSON.stringify({ email: admin2Email, password: strongPassword }),
    });
    assert.equal(loginRes1.status, 200);
    const cookieHeader1 = loginRes1.headers.get('set-cookie');
    assert.ok(cookieHeader1?.includes('HttpOnly'));
    const cookieToken1 = extractCookieValue(cookieHeader1, 'fb_session');
    const body1 = await loginRes1.json();
    assert.ok(cookieToken1);

    // Tạo phiên thứ 2 cho cùng user để xác minh PATCH /auth/password thu hồi toàn bộ phiên
    const loginRes2 = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin2Email, password: strongPassword }),
    });
    const token2 = (await loginRes2.json()).data.token;

    // 2b. Bearer có mặt thì chỉ dùng Bearer (không fallback Cookie):
    // Bearer sai + Cookie đúng -> bắt buộc 401
    const badBearerGoodCookie = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: {
        Authorization: 'Bearer totally_invalid_token',
        Cookie: `fb_session=${cookieToken1}`,
      },
    });
    assert.equal(badBearerGoodCookie.status, 401);

    // Bearer đúng + Cookie sai -> thành công 200
    const goodBearerBadCookie = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: {
        Authorization: `Bearer ${token2}`,
        Cookie: 'fb_session=bogus_cookie_value',
      },
    });
    assert.equal(goodBearerBadCookie.status, 200);
    const meBody = await goodBearerBadCookie.json();
    assert.equal(meBody.data.user.email, admin2Email);
    assert.equal(meBody.data.user.password_hash, undefined);

    // 2c. Cookie PATCH /auth/password thiếu CSRF -> 403 CSRF_TOKEN_INVALID
    const newPassword = 'EvenStrongerPassword#2026!';
    const noCsrfPatch = await fetch(`${baseUrl}/api/v1/auth/password`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: `fb_session=${cookieToken1}`,
      },
      body: JSON.stringify({ current_password: strongPassword, new_password: newPassword }),
    });
    assert.equal(noCsrfPatch.status, 403);
    assert.equal((await noCsrfPatch.json()).error.code, 'CSRF_TOKEN_INVALID');

    // 2d. PATCH /auth/password qua Cookie -> thu hồi cả cookieToken1 và token2, set cookie mới + trả csrf_token (KHÔNG trả token trong JSON body)
    const okPatch = await fetch(`${baseUrl}/api/v1/auth/password`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Cookie: `fb_session=${cookieToken1}`,
        'X-CSRF-Token': body1.data.csrf_token,
      },
      body: JSON.stringify({ current_password: strongPassword, new_password: newPassword }),
    });
    assert.equal(okPatch.status, 200);
    const patchBody = await okPatch.json();
    assert.equal(patchBody.data.password_changed, true);
    assert.equal(patchBody.data.token, undefined);
    assert.ok(patchBody.data.csrf_token);
    assert.ok(patchBody.data.revoked_sessions_count >= 2);
    const newCookieToken = extractCookieValue(okPatch.headers.get('set-cookie'), 'fb_session');
    assert.ok(newCookieToken && newCookieToken !== cookieToken1);

    // Token cũ (token2 & cookieToken1) đều hết hiệu lực ngay lập tức
    const oldRes1 = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Cookie: `fb_session=${cookieToken1}` },
    });
    assert.equal(oldRes1.status, 401);
    const oldRes2 = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    assert.equal(oldRes2.status, 401);

    // 2e. Bearer PATCH /auth/password -> trả token mới trong JSON body và không set Cookie
    const admin2BearerLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin2Email, password: newPassword }),
    });
    const admin2BearerToken = (await admin2BearerLogin.json()).data.token;
    const bearerPatch = await fetch(`${baseUrl}/api/v1/auth/password`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin2BearerToken}`,
      },
      body: JSON.stringify({ current_password: newPassword, new_password: newPassword }),
    });
    assert.equal(bearerPatch.status, 200);
    assert.equal(bearerPatch.headers.get('set-cookie'), null);
    const bearerPatchBody = await bearerPatch.json();
    assert.ok(bearerPatchBody.data.token && bearerPatchBody.data.token !== admin2BearerToken);
    sharedAdmin2Token = bearerPatchBody.data.token;

    // Token cookie cũ đã bị bearerPatch thu hồi -> login cookie mới rồi logout để kiểm tra logout
    const loginForLogout = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
      },
      body: JSON.stringify({ email: admin2Email, password: newPassword }),
    });
    const cookieToLogout = extractCookieValue(loginForLogout.headers.get('set-cookie'), 'fb_session');
    const csrfToLogout = (await loginForLogout.json()).data.csrf_token;

    const logoutRes = await fetch(`${baseUrl}/api/v1/auth/logout`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        Cookie: `fb_session=${cookieToLogout}`,
        'X-CSRF-Token': csrfToLogout,
      },
    });
    assert.equal(logoutRes.status, 200);

    const afterLogoutMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Cookie: `fb_session=${cookieToLogout}` },
    });
    assert.equal(afterLogoutMe.status, 401);
  });

  it('3. OAuth (URL, state bind user, error branch, callback mã hóa AES-256-GCM + paging.next), Sync thu hồi Page, Worker job, Pages RBAC/Quota/Config', async () => {
    // Đăng nhập Admin 1, Admin 2, Sub User
    const loginToken = async (email) => {
      const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: strongPassword }),
      });
      return (await r.json()).data.token;
    };
    const admin1Token = await loginToken(admin1Email);
    const subToken = await loginToken(subEmail);
    const admin2Token = sharedAdmin2Token;
    assert.ok(admin2Token);

    // 3a. sub_user gọi OAuth URL -> 403 FORBIDDEN
    const subOAuthRes = await fetch(`${baseUrl}/api/v1/oauth/facebook/url`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(subOAuthRes.status, 403);

    // 3b. Admin 1 lấy OAuth URL (kiểm tra config_id và state)
    const urlRes1 = await fetch(`${baseUrl}/api/v1/oauth/facebook/url`, {
      headers: { Authorization: `Bearer ${admin1Token}` },
    });
    assert.equal(urlRes1.status, 200);
    const urlBody1 = await urlRes1.json();
    const parsedDialogUrl1 = new URL(urlBody1.data.url);
    assert.equal(parsedDialogUrl1.searchParams.get('config_id'), 'biz_cfg_111');
    const state1 = parsedDialogUrl1.searchParams.get('state');
    assert.ok(state1);

    // Admin 2 thử cướp state1 trên callback -> bị chặn OAUTH_STATE_INVALID_OR_EXPIRED
    const hijackRes = await fetch(
      `${baseUrl}/api/v1/oauth/facebook/callback?state=${encodeURIComponent(state1)}&code=code_evil`,
      { headers: { Authorization: `Bearer ${admin2Token}` } }
    );
    assert.equal(hijackRes.status, 400);
    assert.equal((await hijackRes.json()).error.code, 'OAUTH_STATE_INVALID_OR_EXPIRED');

    // 3c. Nhánh lỗi Meta (`error=access_denied`) -> consume state + ghi audit + trả 400 OAUTH_AUTHORIZATION_DENIED
    const errCallbackRes = await fetch(
      `${baseUrl}/api/v1/oauth/facebook/callback?state=${encodeURIComponent(state1)}&error=access_denied&error_code=200&error_reason=user_denied`,
      { headers: { Authorization: `Bearer ${admin1Token}` } }
    );
    assert.equal(errCallbackRes.status, 400);
    assert.equal((await errCallbackRes.json()).error.code, 'OAUTH_AUTHORIZATION_DENIED');

    // Replay state1 đã bị consume -> phải fail
    const replayRes = await fetch(
      `${baseUrl}/api/v1/oauth/facebook/callback?state=${encodeURIComponent(state1)}&code=code_replay`,
      { headers: { Authorization: `Bearer ${admin1Token}` } }
    );
    assert.equal(replayRes.status, 400);
    assert.equal((await replayRes.json()).error.code, 'OAUTH_STATE_INVALID_OR_EXPIRED');

    // 3d. Happy path OAuth callback với paging.next 2 trang -> 3 Pages được mã hóa AES-256-GCM
    const urlRes2 = await fetch(`${baseUrl}/api/v1/oauth/facebook/url`, {
      headers: { Authorization: `Bearer ${admin1Token}` },
    });
    const state2 = new URL((await urlRes2.json()).data.url).searchParams.get('state');

    mockGraphMode = 'happy_initial';
    const cbRes = await fetch(
      `${baseUrl}/api/v1/oauth/facebook/callback?state=${encodeURIComponent(state2)}&code=auth_code_ok`,
      { headers: { Authorization: `Bearer ${admin1Token}` } }
    );
    assert.equal(cbRes.status, 200);
    const cbBody = await cbRes.json();
    const accountId = cbBody.data.connected_account.id;
    createdAccountIds.push(accountId);
    assert.equal(cbBody.data.sync_summary.synced_pages_count, 3);

    // Đảm bảo DTO Whitelist không rò rỉ cột encrypted_*
    assert.equal(cbBody.data.connected_account.encrypted_user_token, undefined);
    assert.equal(cbBody.data.connected_account.encryption_iv, undefined);

    // Xác minh trong DB: token được mã hóa AES-256-GCM giải mã khớp plaintext
    const dbAcct = (
      await pool.query(`SELECT * FROM fb_connected_accounts WHERE id = $1`, [accountId])
    ).rows[0];
    assert.equal(
      decryptToken(
        {
          ciphertext: dbAcct.encrypted_user_token,
          keyId: dbAcct.encryption_key_id,
          iv: dbAcct.encryption_iv,
          authTag: dbAcct.encryption_auth_tag,
        },
        config.ENCRYPTION_KEYS_JSON
      ),
      'EAAG_long_lived_user_token_mock_1'
    );

    // 3e. GET /api/v1/connected-accounts
    const listAcctsRes = await fetch(`${baseUrl}/api/v1/connected-accounts`, {
      headers: { Authorization: `Bearer ${admin1Token}` },
    });
    assert.equal(listAcctsRes.status, 200);
    const listAcctsBody = await listAcctsRes.json();
    const myAcct = listAcctsBody.data.items.find((a) => a.id === accountId);
    assert.ok(myAcct);
    assert.equal(myAcct.active_pages_count, 3);
    assert.equal(myAcct.encrypted_user_token, undefined);

    // 3f. Sync lại khi Page 3 bị thu hồi trên Facebook -> chuyển revoked, tắt auto_post & tạo system_alert PAGE_REVOKED
    mockGraphMode = 'drop_page_3';
    const syncRes = await fetch(`${baseUrl}/api/v1/connected-accounts/${accountId}/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin1Token}` },
    });
    assert.equal(syncRes.status, 200);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.data.sync_summary.synced_pages_count, 2);
    assert.equal(syncBody.data.sync_summary.revoked_pages_count, 1);

    const revokedPageRow = (
      await pool.query(`SELECT * FROM fb_pages WHERE fb_page_id = $1`, [`${testPrefix}_fb_page_3`])
    ).rows[0];
    assert.equal(revokedPageRow.status, 'revoked');
    assert.equal(revokedPageRow.is_auto_post_enabled, false);
    const alertRes = await pool.query(
      `SELECT * FROM system_alerts WHERE page_id = $1 AND alert_type = 'PAGE_REVOKED'`,
      [revokedPageRow.id]
    );
    assert.equal(alertRes.rowCount, 1);

    // 3g. RBAC & Quota trên Pages
    const page1Id = (
      await pool.query(`SELECT id FROM fb_pages WHERE fb_page_id = $1`, [`${testPrefix}_fb_page_1`])
    ).rows[0].id;
    const page2Id = (
      await pool.query(`SELECT id FROM fb_pages WHERE fb_page_id = $1`, [`${testPrefix}_fb_page_2`])
    ).rows[0].id;

    // Gán quyền cho sub_user CHỈ xem page1
    await pool.query(
      `INSERT INTO user_page_permissions (user_id, page_id, can_create_post, can_view_insights)
       VALUES ($1, $2, TRUE, TRUE)`,
      [subUserId, page1Id]
    );

    const subPagesRes = await fetch(`${baseUrl}/api/v1/pages`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(subPagesRes.status, 200);
    const subPagesBody = await subPagesRes.json();
    assert.equal(subPagesBody.data.items.length, 1);
    assert.equal(subPagesBody.data.items[0].id, page1Id);
    assert.equal(subPagesBody.data.items[0].encrypted_page_token, undefined);

    // Sub_user truy cập chi tiết page2 -> 403 PAGE_ACCESS_DENIED
    const subDeniedRes = await fetch(`${baseUrl}/api/v1/pages/${page2Id}`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(subDeniedRes.status, 403);
    assert.equal((await subDeniedRes.json()).error.code, 'PAGE_ACCESS_DENIED');

    // Seed post_targets: 3 bài thật (published hôm nay, publishing, scheduled_on_fb hôm nay) + 2 bài dry_run=TRUE
    const postIds = [];
    for (let idx = 0; idx < 3; idx += 1) {
      const pr = await pool.query(
        `INSERT INTO posts (author_id, post_type, base_message)
         VALUES ($1, 'text', $2)
         RETURNING id`,
        [admin1Id, `Quota test post ${testPrefix} #${idx}`]
      );
      postIds.push(pr.rows[0].id);
    }
    const nowEpoch = Math.floor(Date.now() / 1000) + 1800;
    const ch = crypto.createHash('sha256').update('quota_msg').digest('hex');

    await pool.query(
      `INSERT INTO post_targets (
         post_id, page_id, rendered_message, content_hash, status, is_dry_run, idempotency_key, fb_post_id, published_at, fb_scheduled_publish_time
       ) VALUES
         ($1, $4, 'msg', $5, 'published', FALSE, $6 || ':t1', 'fb_p_1', NOW(), NULL),
         ($2, $4, 'msg', $5, 'publishing', FALSE, $6 || ':t2', NULL, NULL, NULL),
         ($3, $4, 'msg', $5, 'scheduled_on_fb', FALSE, $6 || ':t3', 'fb_p_3', NULL, $7),
         ($1, $4, 'msg', $5, 'published', TRUE, $6 || ':d1', NULL, NOW(), NULL),
         ($2, $4, 'msg', $5, 'published', TRUE, $6 || ':d2', NULL, NOW(), NULL)`,
      [postIds[0], postIds[1], postIds[2], page1Id, ch, testPrefix, nowEpoch]
    );

    const pageDetailRes = await fetch(`${baseUrl}/api/v1/pages/${page1Id}`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(pageDetailRes.status, 200);
    const pageDetailBody = await pageDetailRes.json();
    assert.equal(pageDetailBody.data.quota_today.used, 3);
    assert.equal(pageDetailBody.data.quota_today.published_today, 1);
    assert.equal(pageDetailBody.data.quota_today.publishing_now, 1);
    assert.equal(pageDetailBody.data.quota_today.scheduled_on_fb_today, 1);

    // 3h. PATCH /api/v1/pages/:pageId/config: từ chối is_auto_post_enabled=true & schema sai, chấp nhận false + configured_insight_metrics (TEXT[]) + template_variables
    const rejectEnableRes = await fetch(`${baseUrl}/api/v1/pages/${page1Id}/config`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin1Token}`,
      },
      body: JSON.stringify({ is_auto_post_enabled: true }),
    });
    assert.equal(rejectEnableRes.status, 400);

    const badWindowRes = await fetch(`${baseUrl}/api/v1/pages/${page1Id}/config`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin1Token}`,
      },
      body: JSON.stringify({
        allowed_time_windows: [{ start: '08:00', end: '08:00' }],
        template_variables: { 'invalid-key!': 'x' },
        configured_insight_metrics: ['INVALID-METRIC'],
      }),
    });
    assert.equal(badWindowRes.status, 400);

    const okConfigRes = await fetch(`${baseUrl}/api/v1/pages/${page1Id}/config`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin1Token}`,
      },
      body: JSON.stringify({
        is_auto_post_enabled: false,
        max_posts_per_day: 6,
        min_interval_seconds: 1800,
        allowed_time_windows: [{ start: '07:30', end: '21:00' }],
        template_variables: { brand_name: 'FB Automation' },
        configured_insight_metrics: ['page_impressions_unique', 'page_post_engagements'],
      }),
    });
    assert.equal(okConfigRes.status, 200);
    const okConfigBody = await okConfigRes.json();
    assert.equal(okConfigBody.data.page.is_auto_post_enabled, false);
    assert.equal(okConfigBody.data.page.pause_reason, 'MANUAL_ADMIN');
    assert.equal(okConfigBody.data.page.max_posts_per_day, 6);
    assert.deepEqual(okConfigBody.data.page.configured_insight_metrics, [
      'page_impressions_unique',
      'page_post_engagements',
    ]);
    assert.deepEqual(okConfigBody.data.page.template_variables, {
      brand_name: 'FB Automation',
    });

    // 3i. Worker job runPageSyncCheckJob phát hiện token hỏng -> chuyển reauth_required, tắt auto-post Page với TOKEN_EXPIRED_190 + tạo alert REAUTH_REQUIRED
    mockGraphMode = 'reauth_required';
    const jobSummary = await runPageSyncCheckJob({
      dbPool: pool,
      config,
      graphClient: createGraphClient({ config, fetchImpl: mockFetch }),
      jobData: { connectedAccountId: accountId },
    });
    assert.equal(jobSummary.checked_accounts, 1);
    assert.equal(jobSummary.reauth_required_accounts, 1);

    const updatedAcct = (
      await pool.query(`SELECT token_status FROM fb_connected_accounts WHERE id = $1`, [accountId])
    ).rows[0];
    assert.equal(updatedAcct.token_status, 'reauth_required');

    const updatedPage2 = (
      await pool.query(
        `SELECT token_status, is_auto_post_enabled, pause_reason, paused_at FROM fb_pages WHERE id = $1`,
        [page2Id]
      )
    ).rows[0];
    assert.equal(updatedPage2.token_status, 'reauth_required');
    assert.equal(updatedPage2.is_auto_post_enabled, false);
    assert.equal(updatedPage2.pause_reason, 'TOKEN_EXPIRED_190');
    assert.ok(updatedPage2.paused_at);

    // 3j. GET /api/v1/pages/:pageId/facebook-posts: RBAC, Validation, DRY_RUN & LIVE (mock Graph API)
    const fbDeniedRes = await fetch(`${baseUrl}/api/v1/pages/${page2Id}/facebook-posts`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(fbDeniedRes.status, 403);
    assert.equal((await fbDeniedRes.json()).error.code, 'PAGE_ACCESS_DENIED');

    const fbInvalidLimitRes = await fetch(`${baseUrl}/api/v1/pages/${page1Id}/facebook-posts?limit=99`, {
      headers: { Authorization: `Bearer ${admin1Token}` },
    });
    assert.equal(fbInvalidLimitRes.status, 400);
    assert.equal((await fbInvalidLimitRes.json()).error.code, 'VALIDATION_ERROR');

    const fbDryRunRes = await fetch(`${baseUrl}/api/v1/pages/${page1Id}/facebook-posts`, {
      headers: { Authorization: `Bearer ${subToken}` },
    });
    assert.equal(fbDryRunRes.status, 200);
    const fbDryRunBody = await fbDryRunRes.json();
    assert.equal(fbDryRunBody.dry_run, true);
    assert.equal(fbDryRunBody.data.simulated_dry_run, true);
    assert.deepEqual(fbDryRunBody.data.items, []);
    assert.deepEqual(fbDryRunBody.data.pagination, {
      limit: 20,
      has_more: false,
      next_cursor: null,
    });

    // Server LIVE (DRY_RUN=false) với mockFetch offline để test đọc bài cũ từ Graph API & phân trang cursor
    const liveGraphCalls = [];
    const liveApp = createApp({
      config: makeIntegrationConfig({ DRY_RUN: 'false' }),
      dbPool: pool,
      fetchImpl: async (url, init) => {
        const u = new URL(String(url));
        liveGraphCalls.push({ url: String(url), auth: init?.headers?.Authorization });
        if (u.pathname.endsWith(`/${testPrefix}_fb_page_1/published_posts`)) {
          const after = u.searchParams.get('after');
          if (!after) {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: `${testPrefix}_fb_page_1_post_1`,
                    message: 'Bài viết cũ trên Facebook #1',
                    created_time: '2026-10-10T09:00:00+0000',
                    permalink_url: 'https://www.facebook.com/page1/posts/1',
                    full_picture: 'https://scontent.example.com/old1.jpg',
                    attachments: {
                      data: [
                        {
                          media_type: 'photo',
                          media: { image: { src: 'https://scontent.example.com/old1.jpg' } },
                          url: 'https://www.facebook.com/page1/photos/1',
                        },
                      ],
                    },
                    reactions: { summary: { total_count: 15 } },
                    comments: { summary: { total_count: 3 } },
                    shares: { count: 2 },
                  },
                  {
                    id: `${testPrefix}_fb_page_1_post_2`,
                    message: 'Bài viết cũ trên Facebook #2',
                    created_time: '2026-10-09T09:00:00+0000',
                    permalink_url: 'https://www.facebook.com/page1/posts/2',
                    attachments: {
                      data: [
                        {
                          media_type: 'video',
                          media: {
                            image: { src: 'https://scontent.example.com/video-thumb.jpg' },
                            source: 'https://video.example.com/clip.mp4',
                          },
                          url: 'https://www.facebook.com/page1/videos/2',
                        },
                      ],
                    },
                  },
                ],
                paging: {
                  cursors: { after: 'fb_posts_cur_2' },
                  next: 'https://graph.facebook.com/v22.0/next?after=fb_posts_cur_2',
                },
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: `${testPrefix}_fb_page_1_post_3`,
                  message: 'Bài viết cũ trang 2',
                  created_time: '2026-10-01T09:00:00+0000',
                  permalink_url: 'https://www.facebook.com/page1/posts/3',
                },
              ],
              paging: { next: null },
            }),
            { status: 200 }
          );
        }
        if (init?.method === 'DELETE' && u.pathname.endsWith('/999888777_111')) {
          return new Response(
            JSON.stringify({
              error: {
                message: '(#200) The post was not created by the app',
                type: 'OAuthException',
                code: 200,
                fbtrace_id: 'TRACE_NOT_APP_POST',
              },
            }),
            { status: 403 }
          );
        }
        if (init?.method === 'DELETE' && u.pathname.endsWith('/111222333_444555')) {
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { message: 'Unexpected URL' } }), { status: 500 });
      },
    });
    const liveServer = await new Promise((resolve) => {
      const srv = liveApp.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const liveBaseUrl = `http://127.0.0.1:${liveServer.address().port}`;
    try {
      // Page bị revoked -> 409 PAGE_REVOKED
      const revokedFbRes = await fetch(`${liveBaseUrl}/api/v1/pages/${revokedPageRow.id}/facebook-posts`, {
        headers: { Authorization: `Bearer ${admin1Token}` },
      });
      assert.equal(revokedFbRes.status, 409);
      assert.equal((await revokedFbRes.json()).error.code, 'PAGE_REVOKED');

      // Page bị reauth_required -> 409 PAGE_REAUTH_REQUIRED
      const reauthFbRes = await fetch(`${liveBaseUrl}/api/v1/pages/${page2Id}/facebook-posts`, {
        headers: { Authorization: `Bearer ${admin1Token}` },
      });
      assert.equal(reauthFbRes.status, 409);
      assert.equal((await reauthFbRes.json()).error.code, 'PAGE_REAUTH_REQUIRED');

      // Khôi phục page1 về trạng thái active/valid để kiểm tra đọc Graph API thật (qua mockFetch)
      await pool.query(
        `UPDATE fb_pages
         SET status = 'active',
             token_status = 'valid',
             is_auto_post_enabled = TRUE,
             pause_reason = NULL,
             paused_at = NULL
         WHERE id = $1`,
        [page1Id]
      );

      // Page active + sub_user có quyền -> đọc trang 1 thành công
      const livePage1Res = await fetch(
        `${liveBaseUrl}/api/v1/pages/${page1Id}/facebook-posts?limit=2`,
        { headers: { Authorization: `Bearer ${subToken}` } }
      );
      assert.equal(livePage1Res.status, 200);
      const livePage1Body = await livePage1Res.json();
      assert.equal(livePage1Body.dry_run, false);
      assert.equal(livePage1Body.data.simulated_dry_run, false);
      assert.equal(livePage1Body.data.items.length, 2);
      assert.equal(livePage1Body.data.items[0].full_picture, 'https://scontent.example.com/old1.jpg');
      assert.equal(livePage1Body.data.items[0].media_type, 'photo');
      assert.equal(livePage1Body.data.items[0].media_preview_url, 'https://scontent.example.com/old1.jpg');
      assert.equal(livePage1Body.data.items[0].media_source_url, 'https://www.facebook.com/page1/photos/1');
      assert.equal(livePage1Body.data.items[0].likes_count, 15);
      assert.equal(livePage1Body.data.items[0].comments_count, 3);
      assert.equal(livePage1Body.data.items[0].shares_count, 2);
      assert.equal(livePage1Body.data.items[0].views_count, null);
      assert.equal(livePage1Body.data.items[1].full_picture, null);
      assert.equal(livePage1Body.data.items[1].media_type, 'video');
      assert.equal(
        livePage1Body.data.items[1].media_preview_url,
        'https://scontent.example.com/video-thumb.jpg'
      );
      assert.equal(livePage1Body.data.items[1].media_source_url, 'https://video.example.com/clip.mp4');
      assert.equal(livePage1Body.data.items[1].likes_count, 0);
      assert.equal(livePage1Body.data.items[1].comments_count, 0);
      assert.equal(livePage1Body.data.items[1].shares_count, 0);
      assert.equal(livePage1Body.data.items[1].views_count, null);
      assert.deepEqual(livePage1Body.data.pagination, {
        limit: 2,
        has_more: true,
        next_cursor: 'fb_posts_cur_2',
      });
      assert.equal(liveGraphCalls[0].auth, 'Bearer EAAG_page_token_1_v2');

      // Đọc trang 2 theo after cursor
      const livePage2Res = await fetch(
        `${liveBaseUrl}/api/v1/pages/${page1Id}/facebook-posts?limit=2&after=fb_posts_cur_2`,
        { headers: { Authorization: `Bearer ${subToken}` } }
      );
      assert.equal(livePage2Res.status, 200);
      const livePage2Body = await livePage2Res.json();
      assert.equal(livePage2Body.data.items.length, 1);
      assert.equal(livePage2Body.data.items[0].id, `${testPrefix}_fb_page_1_post_3`);
      assert.deepEqual(livePage2Body.data.pagination, {
        limit: 2,
        has_more: false,
        next_cursor: null,
      });
      assert.equal(new URL(liveGraphCalls[1].url).searchParams.get('after'), 'fb_posts_cur_2');

      // 3k. DELETE /api/v1/pages/:pageId/facebook-posts/:fbPostId: RBAC, validation, DRY_RUN & LIVE (mock DELETE)
      const subDelFbRes = await fetch(`${baseUrl}/api/v1/pages/${page1Id}/facebook-posts/123456_789`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${subToken}` },
      });
      assert.equal(subDelFbRes.status, 403);

      const badIdDelFbRes = await fetch(`${baseUrl}/api/v1/pages/${page1Id}/facebook-posts/not-a-fb-id`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${admin1Token}` },
      });
      assert.equal(badIdDelFbRes.status, 400);
      assert.equal((await badIdDelFbRes.json()).error.code, 'VALIDATION_ERROR');

      const dryRunDelFbRes = await fetch(`${baseUrl}/api/v1/pages/${page1Id}/facebook-posts/123456_789`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${admin1Token}` },
      });
      assert.equal(dryRunDelFbRes.status, 200);
      const dryRunDelFbBody = await dryRunDelFbRes.json();
      assert.equal(dryRunDelFbBody.dry_run, true);
      assert.deepEqual(dryRunDelFbBody.data, {
        deleted: true,
        fb_post_id: '123456_789',
        simulated_dry_run: true,
        updated_targets_count: 0,
      });

      // LIVE: bài cũ không phải do App tạo -> Meta từ chối -> 409 FB_POST_DELETE_NOT_ALLOWED
      const rejectedDelRes = await fetch(
        `${liveBaseUrl}/api/v1/pages/${page1Id}/facebook-posts/999888777_111`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${admin1Token}` },
        }
      );
      assert.equal(rejectedDelRes.status, 409);
      const rejectedDelBody = await rejectedDelRes.json();
      assert.equal(rejectedDelBody.error.code, 'FB_POST_DELETE_NOT_ALLOWED');

      // Seed 1 post_targets real khớp fb_post_id='111222333_444555' để kiểm tra đồng bộ & audit log
      const delPostRes = await pool.query(
        `INSERT INTO posts (author_id, post_type, base_message)
         VALUES ($1, 'text', $2)
         RETURNING id`,
        [admin1Id, `Quota test post delete sync ${testPrefix}`]
      );
      const delTargetCh = crypto.createHash('sha256').update(`del_sync_${testPrefix}`).digest('hex');
      const delTargetRes = await pool.query(
        `INSERT INTO post_targets (
           post_id, page_id, rendered_message, content_hash, status, is_dry_run, idempotency_key, fb_post_id, published_at
         ) VALUES ($1, $2, 'msg', $3, 'published', FALSE, $4, '111222333_444555', NOW())
         RETURNING id`,
        [delPostRes.rows[0].id, page1Id, delTargetCh, `${testPrefix}:del_sync_t1`]
      );
      const delTargetId = delTargetRes.rows[0].id;

      // LIVE: xóa thành công -> gọi DELETE /{fbPostId}, cập nhật reconcile_status/note & ghi audit_logs
      const okDelRes = await fetch(
        `${liveBaseUrl}/api/v1/pages/${page1Id}/facebook-posts/111222333_444555`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${admin1Token}` },
        }
      );
      assert.equal(okDelRes.status, 200);
      const okDelBody = await okDelRes.json();
      assert.deepEqual(okDelBody.data, {
        deleted: true,
        fb_post_id: '111222333_444555',
        simulated_dry_run: false,
        updated_targets_count: 1,
      });

      const updatedTargetRow = (
        await pool.query(
          `SELECT reconcile_status, reconcile_note, reconciled_at FROM post_targets WHERE id = $1`,
          [delTargetId]
        )
      ).rows[0];
      assert.equal(updatedTargetRow.reconcile_status, 'drift_detected');
      assert.equal(updatedTargetRow.reconcile_note, 'Đã xóa trên Facebook bởi Admin');
      assert.ok(updatedTargetRow.reconciled_at);

      const delAuditRes = await pool.query(
        `SELECT action, entity_type, entity_id, metadata
         FROM audit_logs
         WHERE page_id = $1 AND action = 'PAGE_FACEBOOK_POST_DELETED' AND entity_id = '111222333_444555'`,
        [page1Id]
      );
      assert.equal(delAuditRes.rowCount, 1);
      assert.equal(delAuditRes.rows[0].metadata.dry_run, false);
    } finally {
      await new Promise((resolve) => liveServer.close(resolve));
    }
  });
});
