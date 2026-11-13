#!/usr/bin/env node
/**
 * E2E UI Test (Playwright Chromium Headless) — Đóng vai người dùng thật kiểm thử toàn bộ giao diện `web/`.
 * Ràng buộc an toàn:
 * - Bắt buộc chạy trên database `*_test` (`fb_automation_test`) với `DRY_RUN=true`.
 * - Tuyệt đối không đọc `.env`, không đụng `fb_automation`, không gọi mạng tới Facebook thật.
 * - Tự dựng Express API + HTTP Static/Proxy tạm thời từ `web/dist` và dọn sạch toàn bộ dữ liệu/process sau khi xong.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { chromium } from '../../web/node_modules/playwright/index.mjs';
import {
  assertTestDatabaseAllowed,
  resolveTargetDatabaseName,
} from '../../scripts/migrate.mjs';
import { createApp } from '../../src/app.mjs';
import { encryptToken } from '../../src/common/crypto.mjs';
import { hashPasswordScrypt } from '../../src/common/password.mjs';
import { loadEnvConfig } from '../../src/config/env.mjs';
import { createApiQueueAdapter, createWorkerQueueAdapter } from '../../src/infra/queue.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const WEB_DIST_DIR = path.join(ROOT_DIR, 'web', 'dist');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

function makeValidPngBytes() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
    'hex'
  );
}

function makeE2eConfig(uiOrigin, mediaDir) {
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
    CORS_ALLOWED_ORIGINS: uiOrigin,
    CSRF_SERVER_SECRET: 'e2e_csrf_secret_0123456789abcdef0123456789abcdef',
    API_IP_RATE_LIMIT_MAX: '2000',
    ENCRYPTION_KEYS_JSON: JSON.stringify({
      currentKeyId: 'k1',
      keys: {
        k1: 'aa'.repeat(32),
      },
    }),
    GRAPH_API_VERSION: 'v22.0',
    FB_APP_ID: '1234567890',
    FB_APP_SECRET: 'app_secret_for_e2e_test',
    FB_LOGIN_MODE: 'business',
    FB_LOGIN_CONFIG_ID: 'biz_cfg_e2e',
    FB_OAUTH_REDIRECT_URI: `${uiOrigin}/api/v1/oauth/facebook/callback`,
    WEBHOOK_VERIFY_TOKEN: 'e2e_verify_token_123456',
    MEDIA_STORAGE_DIR: mediaDir,
  });
}

function createStaticAndProxyServer({ distDir, apiTargetUrl }) {
  const apiUrl = new URL(apiTargetUrl);

  return http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (reqUrl.startsWith('/api')) {
      const proxyReq = http.request(
        {
          hostname: apiUrl.hostname,
          port: apiUrl.port,
          path: reqUrl,
          method: req.method,
          headers: req.headers,
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(res, { end: true });
        }
      );
      proxyReq.on('error', (err) => {
        res.statusCode = 502;
        res.end(`Proxy error: ${err.message}`);
      });
      req.pipe(proxyReq, { end: true });
      return;
    }

    const cleanPath = reqUrl.split('?')[0];
    let filePath = path.join(distDir, cleanPath === '/' ? 'index.html' : cleanPath);
    if (!filePath.startsWith(distDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
}

async function run() {
  if (!fs.existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
    throw new Error('web/dist chưa được build. Hãy chạy `npm --prefix web run build` trước.');
  }

  const dbUrl = `postgresql://127.0.0.1:5432/${process.env.PGDATABASE || 'fb_automation_test'}`;
  assertTestDatabaseAllowed(resolveTargetDatabaseName(dbUrl), 'test');

  const pool = new pg.Pool({
    connectionString: dbUrl,
    max: 5,
    applicationName: 'fb_automation_e2e_playwright',
  });

  const mediaDir = path.join(ROOT_DIR, 'storage', `e2e_media_${Date.now()}`);
  fs.mkdirSync(mediaDir, { recursive: true });

  const testPrefix = `e2e_${Date.now()}`;
  const adminEmail = `${testPrefix}_admin@example.com`;
  const adminPass = 'E2eAdmin#2026Strong!';
  const subEmail = `${testPrefix}_sub@example.com`;
  const subPass = 'E2eSubUser#2026!';

  let workerQueue;
  let apiQueue;
  let apiServer;
  let uiServer;
  let browser;

  let adminId;
  let accountId;
  let page1Id;
  let page2Id;
  let pagePausedId;
  let alertId;

  const consoleErrors = [];
  const pageErrors = [];
  const server5xxResponses = [];
  const unexpected4xxResponses = [];
  let allowNext401 = false;

  try {
    // 1. Đảm bảo pg-boss schema & queues sẵn sàng
    workerQueue = await createWorkerQueueAdapter({ pool });
    apiQueue = await createApiQueueAdapter({ pool });

    // 2. Seed dữ liệu E2E cô lập trên fb_automation_test
    const adminHash = await hashPasswordScrypt(adminPass);
    const adminRes = await pool.query(
      `INSERT INTO users (email, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'admin', TRUE)
       RETURNING id`,
      [adminEmail, 'E2E Test Admin', adminHash]
    );
    adminId = adminRes.rows[0].id;

    const encKeys = { currentKeyId: 'k1', keys: { k1: 'aa'.repeat(32) } };
    const encUserTok = encryptToken('EAAG_e2e_user_mock_token', encKeys);
    const accRes = await pool.query(
      `INSERT INTO fb_connected_accounts (
         fb_user_id, fb_user_name, encrypted_user_token, encryption_key_id,
         encryption_iv, encryption_auth_tag, token_status, connected_by_user_id
       ) VALUES ($1, $2, $3, $4, $5, $6, 'valid', $7)
       RETURNING id`,
      [
        `${testPrefix}_fb_u`,
        'E2E Meta Business Account',
        encUserTok.ciphertext,
        encUserTok.keyId,
        encUserTok.iv,
        encUserTok.authTag,
        adminId,
      ]
    );
    accountId = accRes.rows[0].id;

    const insertPage = async (fbPageId, name, opts = {}) => {
      const encPageTok = encryptToken(`EAAG_page_${fbPageId}`, encKeys);
      const r = await pool.query(
        `INSERT INTO fb_pages (
           connected_account_id, fb_page_id, page_name, category,
           encrypted_page_token, encryption_key_id, encryption_iv, encryption_auth_tag,
           status, token_status, is_auto_post_enabled, max_posts_per_day,
           min_interval_seconds, template_variables
         ) VALUES ($1, $2, $3, 'Shopping', $4, $5, $6, $7, $8, 'valid', $9, 10, 60, $10::jsonb)
         RETURNING id`,
        [
          accountId,
          fbPageId,
          name,
          encPageTok.ciphertext,
          encPageTok.keyId,
          encPageTok.iv,
          encPageTok.authTag,
          opts.status || 'active',
          opts.autoPost ?? true,
          JSON.stringify(opts.vars || { branch_name: 'Hà Nội', hotline: '1900-1001' }),
        ]
      );
      return r.rows[0].id;
    };

    page1Id = await insertPage(`${testPrefix}_p1`, `${testPrefix} Page Một`, {
      vars: { ten_page: `${testPrefix} Page Một`, branch_name: 'Hà Nội', hotline: '0901-111' },
    });
    page2Id = await insertPage(`${testPrefix}_p2`, `${testPrefix} Page Hai`, {
      vars: { ten_page: `${testPrefix} Page Hai`, branch_name: 'Sài Gòn', hotline: '0902-222' },
    });
    pagePausedId = await insertPage(`${testPrefix}_p3`, `${testPrefix} Page Tạm Dừng`, {
      status: 'paused',
      autoPost: false,
    });

    const alertRes = await pool.query(
      `INSERT INTO system_alerts (
         alert_type, severity, connected_account_id, page_id, title, message, action_instructions
       ) VALUES (
         'RATE_LIMIT_BUC_80001', 'warning', $1, $2, $3,
         'Cảnh báo mẫu E2E để kiểm tra thao tác resolve trên UI.',
         'Bấm Xử lý cảnh báo và nhập ghi chú.'
       ) RETURNING id`,
      [accountId, page1Id, `${testPrefix} Cảnh báo BUC mẫu`]
    );
    alertId = alertRes.rows[0].id;

    // 3. Khởi động UI Proxy Server tạm + API Server tạm (offline mock fetch)
    let apiBaseUrl = '';
    uiServer = createStaticAndProxyServer({
      distDir: WEB_DIST_DIR,
      apiTargetUrl: 'http://127.0.0.1:1', // placeholder trước khi lấy port
    });
    await new Promise((resolve) => uiServer.listen(0, '127.0.0.1', resolve));
    const uiPort = uiServer.address().port;
    const uiOrigin = `http://127.0.0.1:${uiPort}`;

    const config = makeE2eConfig(uiOrigin, mediaDir);
    const offlineFetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Offline E2E mock' } }), { status: 500 });

    const app = createApp({
      config,
      dbPool: pool,
      queueAdapter: apiQueue,
      fetchImpl: offlineFetch,
    });
    apiServer = await new Promise((resolve) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;

    // Cập nhật uiServer trỏ sang đúng apiBaseUrl
    await new Promise((resolve) => uiServer.close(resolve));
    uiServer = createStaticAndProxyServer({
      distDir: WEB_DIST_DIR,
      apiTargetUrl: apiBaseUrl,
    });
    await new Promise((resolve) => uiServer.listen(uiPort, '127.0.0.1', resolve));

    console.log(`[E2E] UI server running at ${uiOrigin}, API at ${apiBaseUrl}`);

    // 4. Mở Playwright Chrome Headless
    browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: true,
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    page.on('dialog', async (dialog) => {
      await dialog.accept();
    });

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        const locUrl = msg.location()?.url || '';
        if (text.includes('401') && (allowNext401 || locUrl.includes('/api/v1/auth/me'))) {
          return;
        }
        consoleErrors.push(text);
      }
    });

    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    page.on('response', (res) => {
      const status = res.status();
      const url = res.url();
      if (status >= 500) {
        server5xxResponses.push(`${status} ${res.request().method()} ${url}`);
      } else if (status >= 400 && url.includes('/api/')) {
        if (allowNext401 && status === 401 && url.includes('/api/v1/auth/login')) {
          return;
        }
        // Auth/me 401 khi mới mở trang /login là hành vi mong đợi
        if (status === 401 && url.includes('/api/v1/auth/me')) {
          return;
        }
        unexpected4xxResponses.push(`${status} ${res.request().method()} ${url}`);
      }
    });

    const step = async (name, fn) => {
      console.log(`[E2E STEP] ${name}...`);
      try {
        await fn();
        console.log(`[E2E OK]   ${name}`);
      } catch (err) {
        console.error(`[E2E FAIL] ${name}`);
        console.error('consoleErrors:', consoleErrors);
        console.error('pageErrors:', pageErrors);
        console.error('server5xx:', server5xxResponses);
        console.error('unexpected4xx:', unexpected4xxResponses);
        throw err;
      }
    };

    // === KỊCH BẢN 1: AUTH & BẢO MẬT ===
    await step('1a. Đăng nhập sai mật khẩu hiển thị lỗi rõ', async () => {
      await page.goto(`${uiOrigin}/login`, { waitUntil: 'networkidle' });
      await page.getByPlaceholder('admin@example.com').fill(adminEmail);
      await page.getByPlaceholder('••••••••••••').fill('WrongPassword999!');
      allowNext401 = true;
      await page.getByRole('button', { name: 'Đăng nhập' }).click();
      await page.getByText(/INVALID_CREDENTIALS|Email hoặc mật khẩu/i).waitFor({ timeout: 5000 });
      allowNext401 = false;
    });

    await step('1b. Đăng nhập admin -> /pages + DryRunBanner', async () => {
      await page.getByPlaceholder('••••••••••••').fill(adminPass);
      await page.getByRole('button', { name: 'Đăng nhập' }).click();
      await page.waitForURL('**/pages', { timeout: 10000 });
      await page.getByRole('heading', { name: 'Quản lý Pages' }).waitFor();
      await page.getByText(/DRY_RUN/i).first().waitFor();
    });

    await step('1c. Kiểm tra /account/security (danh sách phiên)', async () => {
      await page.getByRole('link', { name: 'Bảo mật & Phiên' }).click();
      await page.waitForURL('**/account/security');
      await page.getByRole('heading', { name: 'Bảo mật & Quản lý phiên' }).waitFor();
      await page.getByText('Phiên hiện tại').waitFor();
    });

    // === KỊCH BẢN 2: PAGES & CHI TIẾT PAGE ===
    await step('2a. /pages tìm kiếm, mở modal Cấu hình và lưu', async () => {
      await page.getByRole('link', { name: 'Quản lý Pages' }).click();
      await page.waitForURL('**/pages');
      await page.getByPlaceholder('Tìm theo tên Page hoặc Facebook Page ID...').fill(`${testPrefix} Page Một`);
      await page.getByRole('button', { name: 'Lọc' }).click();
      await page.getByText(`${testPrefix} Page Một`).first().waitFor();

      const page1Row = page.locator('tr').filter({ hasText: `${testPrefix} Page Một` }).first();
      await page1Row.getByRole('button', { name: 'Cấu hình' }).click();
      await page.getByRole('button', { name: 'Lưu cấu hình Page' }).waitFor();
      await page.getByRole('button', { name: 'Lưu cấu hình Page' }).click();
      await page.getByText(/Đã cập nhật cấu hình Page/i).waitFor({ timeout: 5000 });
      await page.locator('button').filter({ has: page.locator('svg.lucide-x') }).first().click();
    });

    await step('2b. /pages/:pageId chuyển qua lại đủ 3 tab', async () => {
      const page1Row = page.locator('tr').filter({ hasText: `${testPrefix} Page Một` }).first();
      await page1Row.getByRole('link', { name: 'Chi tiết' }).click();
      await page.waitForURL(`**/pages/${page1Id}`);
      await page.getByRole('heading', { name: `${testPrefix} Page Một` }).waitFor();
      // Tab 1 mặc định: Bài viết đã đăng
      await page.getByText(/Dữ liệu đọc trực tiếp từ Facebook/i).waitFor();
      // Tab 2: Lịch sử tạo & Lên lịch
      await page.getByRole('button', { name: 'Lịch sử tạo & Lên lịch' }).click();
      await page.getByRole('button', { name: 'Tạo bài viết cho Page này' }).waitFor();
      // Tab 3: Thống kê & Cảnh báo của Page
      await page.getByRole('button', { name: 'Thống kê & Cảnh báo của Page' }).click();
      await page.getByRole('heading', { name: 'Thống kê Insights' }).waitFor();
      await page.getByRole('heading', { name: 'Cảnh báo vận hành của Page' }).waitFor();
    });

    // === KỊCH BẢN 3: NHÓM PAGE ===
    await step('3. /page-groups tạo, sửa, xóa nhóm', async () => {
      await page.getByRole('link', { name: 'Nhóm Page' }).click();
      await page.waitForURL('**/page-groups');
      await page.getByRole('heading', { name: 'Nhóm Page' }).waitFor();

      await page.getByRole('button', { name: /Tạo nhóm Page/i }).click();
      await page.getByPlaceholder('Ví dụ: Page bán hàng miền Bắc').fill(`${testPrefix} Nhóm Test`);
      await page.locator('form input[type="checkbox"]').first().check();
      await page.getByRole('button', { name: 'Tạo nhóm', exact: true }).click();
      await page.getByText(`${testPrefix} Nhóm Test`).first().waitFor();

      // Sửa nhóm
      const groupCard = page
        .locator('div.rounded-xl')
        .filter({ hasText: `${testPrefix} Nhóm Test` })
        .first();
      await groupCard.getByRole('button', { name: 'Sửa' }).click();
      await page.getByPlaceholder('Ví dụ: Page bán hàng miền Bắc').fill(`${testPrefix} Nhóm Sửa`);
      await page.getByRole('button', { name: 'Cập nhật nhóm' }).click();
      await page.getByText(`${testPrefix} Nhóm Sửa`).first().waitFor();

      // Xóa nhóm
      const editedCard = page
        .locator('div.rounded-xl')
        .filter({ hasText: `${testPrefix} Nhóm Sửa` })
        .first();
      await editedCard.getByRole('button', { name: 'Xóa' }).click();
      await page.waitForTimeout(400);
    });

    // === KỊCH BẢN 4: KHO MEDIA ===
    await step('4. /media upload PNG hợp lệ, kiểm tra hiển thị và xóa', async () => {
      await page.getByRole('link', { name: 'Thư viện Media' }).click();
      await page.waitForURL('**/media');
      await page.getByRole('heading', { name: 'Thư viện Media' }).waitFor();

      const fileInput = page.locator('input[type="file"]');
      await fileInput.setInputFiles({
        name: `${testPrefix}_sample.png`,
        mimeType: 'image/png',
        buffer: makeValidPngBytes(),
      });
      await page.getByRole('button', { name: 'Tải lên' }).click();
      await page.getByText(`${testPrefix}_sample.png`).first().waitFor({ timeout: 5000 });

      // Xóa ảnh vừa upload
      const row = page.locator('tr').filter({ hasText: `${testPrefix}_sample.png` }).first();
      await row.getByRole('button', { name: 'Xóa' }).click();
      await page.waitForTimeout(500);
    });

    // === KỊCH BẢN 5: BÀI VIẾT, ĐĂNG HÀNG LOẠT, LỊCH ĐỊNH KỲ ===
    await step('5a. /posts tạo nháp, sửa, đăng ngay DRY_RUN, hẹn lịch, hủy lịch, xóa nháp', async () => {
      await page.getByRole('link', { name: 'Bài viết & Lên lịch' }).click();
      await page.waitForURL('**/posts');
      await page.getByRole('heading', { name: 'Bài viết & Lên lịch' }).waitFor();

      // Bật "Bao gồm bài DRY_RUN" để nhìn thấy các bài vừa đăng/hẹn lịch DRY_RUN
      const dryCheckbox = page.locator('label').filter({ hasText: 'Bao gồm bài DRY_RUN' }).locator('input[type="checkbox"]');
      if (await dryCheckbox.isVisible()) {
        await dryCheckbox.check();
      }

      // Tạo bài nháp #1 -> sửa -> đăng ngay DRY_RUN
      await page.getByRole('button', { name: 'Tạo bài viết' }).click();
      await page.locator('form input[type="text"]').first().fill(`${testPrefix} Bài 1`);
      await page.locator('form textarea').first().fill(`${testPrefix} Nội dung nháp 1`);
      // Chọn Page 1 trong modal tạo bài
      await page.locator('form label').filter({ hasText: `${testPrefix} Page Một` }).locator('input[type="checkbox"]').check();
      await page.getByRole('button', { name: 'Lưu bài nháp' }).click();
      await page.getByText(`${testPrefix} Bài 1`).first().waitFor({ timeout: 5000 });

      // Sửa bài 1
      const row1 = page.locator('tr').filter({ hasText: `${testPrefix} Bài 1` }).first();
      await row1.getByRole('button', { name: 'Sửa' }).click();
      await page.locator('form textarea').first().fill(`${testPrefix} Nội dung đã sửa`);
      await page.getByRole('button', { name: 'Lưu cập nhật' }).click();
      await page.waitForTimeout(400);

      // Đăng ngay (DRY_RUN)
      await row1.getByRole('button', { name: 'Đăng ngay' }).click();
      await page.getByRole('button', { name: 'Xác nhận đăng ngay' }).click();
      await page.waitForTimeout(600);

      // Tạo bài nháp #2 -> hẹn lịch -> hủy lịch -> xóa nháp (Wait: cancelled bài xóa được!)
      await page.getByRole('button', { name: 'Tạo bài viết' }).click();
      await page.locator('form input[type="text"]').first().fill(`${testPrefix} Bài Hẹn Lịch`);
      await page.locator('form textarea').first().fill(`${testPrefix} Nội dung hẹn lịch`);
      await page.locator('form label').filter({ hasText: `${testPrefix} Page Hai` }).locator('input[type="checkbox"]').check();
      await page.getByRole('button', { name: 'Lưu bài nháp' }).click();
      await page.getByText(`${testPrefix} Bài Hẹn Lịch`).first().waitFor({ timeout: 5000 });

      const row2 = page.locator('tr').filter({ hasText: `${testPrefix} Bài Hẹn Lịch` }).first();
      await row2.getByRole('button', { name: 'Hẹn lịch' }).click();
      await page.getByRole('button', { name: 'Xác nhận hẹn lịch' }).click();
      await page.waitForTimeout(500);

      // Hủy lịch bài #2
      await row2.getByRole('button', { name: 'Hủy' }).click();
      await page.waitForTimeout(500);

      // Xóa bài #2 (đã cancelled)
      await row2.getByRole('button', { name: 'Xóa' }).click();
      await page.waitForTimeout(500);
    });

    await step('5b. /bulk-posts P0+P1+P2 (mẫu/nháp, quota, ước tính, thanh tóm tắt, Review Modal, bảng kết quả)', async () => {
      await page.getByRole('navigation').getByRole('link', { name: 'Đăng hàng loạt' }).click();
      await page.waitForURL('**/bulk-posts');
      await page.getByRole('heading', { name: 'Đăng hàng loạt (Bulk Posts)' }).waitFor();

      // P0 (3): không mặc định "immediate" & P0 (4): nút bị khóa phải hiện lý do
      const modeSelect = page.locator('#bulk-schedule-mode');
      assert.notEqual(await modeSelect.inputValue(), 'immediate');
      await page.getByText(/Lý do nút đang bị khóa:/i).waitFor();

      await page.getByPlaceholder('VD: Ra mắt bộ sưu tập tháng 11...').fill(`${testPrefix} Bulk Campaign`);
      await page.locator('textarea').first().fill('Xin chào {{page_name}} - {{branch_name}}!');

      // P2 (13): Lưu thành mẫu
      await page.getByRole('button', { name: 'Lưu thành mẫu' }).click();
      await page.getByPlaceholder('Đặt tên mẫu (VD: Khai trương cuối tuần)...').fill(`${testPrefix} Mẫu Chuẩn`);
      await page.getByRole('button', { name: 'Lưu mẫu', exact: true }).click();
      await page.getByText(`Đã lưu mẫu "${testPrefix} Mẫu Chuẩn".`).waitFor();

      // P1 (7) & (8): hiển thị quota "đã dùng/tổng", vô hiệu hóa Page tạm dừng kèm lý do
      await page.getByText(/Quota hôm nay:\s*0\//).first().waitFor();
      const pausedCheckbox = page.locator('label').filter({ hasText: `${testPrefix} Page Tạm Dừng` }).locator('input[type="checkbox"]');
      assert.equal(await pausedCheckbox.isDisabled(), true);
      await page.getByText(/Đang tạm dừng đăng tự động/i).first().waitFor();

      // Chọn 2 Page hợp lệ
      await page.locator('label').filter({ hasText: `${testPrefix} Page Một` }).locator('input[type="checkbox"]').check();
      await page.locator('label').filter({ hasText: `${testPrefix} Page Hai` }).locator('input[type="checkbox"]').check();

      // P1 (6) & (10): ước tính hoàn tất & Live Preview render biến mẫu {{page_name}}
      await page.getByText(/Ước tính thời gian hoàn tất/i).waitFor();
      await page.getByText(`Xin chào ${testPrefix} Page Một - Hà Nội!`).waitFor();
      await page.getByText(/Tất cả 2 Page đã chọn đều hợp lệ/i).waitFor();

      // P2 (11): Thanh tóm tắt cố định
      const summaryBar = page.getByLabel('Thanh tóm tắt chiến dịch');
      await summaryBar.getByText('2/50 Page').waitFor();
      await summaryBar.getByText('Sẵn sàng gửi').waitFor();

      // P0 (2) + (1): kiểm tra nút chính ghi rõ số page + nút Chạy thử (dry run) mở hộp thoại xem lại
      await summaryBar.getByRole('button', { name: 'Chạy mô phỏng (2 Page)' }).waitFor();
      await summaryBar.getByRole('button', { name: 'Chạy thử (dry run)' }).click();
      const reviewDialog = page.getByRole('dialog');
      await reviewDialog.waitFor();
      await reviewDialog.getByText(`Xin chào ${testPrefix} Page Một - Hà Nội!`).waitFor();
      await reviewDialog.getByText(`Xin chào ${testPrefix} Page Hai - Sài Gòn!`).waitFor();
      await reviewDialog.getByRole('button', { name: 'Xác nhận chạy thử (2 Page)' }).click();

      await page.getByText(/Đã khởi tạo thành công chiến dịch/i).waitFor({ timeout: 5000 });
      await page.getByRole('heading', { name: 'Kết quả & Tiến độ chiến dịch Bulk' }).waitFor();
      await page.getByRole('button', { name: /Tất cả \(2\)/i }).waitFor();

      // P2 (12): Bảng kết quả theo từng Page
      const resultTable = page.getByRole('table', { name: 'Bảng kết quả theo từng Page' });
      await resultTable.waitFor();
      await resultTable.getByRole('link', { name: `${testPrefix} Page Một` }).waitFor();
      await resultTable.getByRole('link', { name: `${testPrefix} Page Hai` }).waitFor();
    });

    await step('5c. /schedules tạo lịch định kỳ, bật/tắt is_active, xóa lịch', async () => {
      await page.getByRole('link', { name: 'Lịch định kỳ' }).click();
      await page.waitForURL('**/schedules');
      await page.getByRole('heading', { name: 'Lịch đăng định kỳ (Recurring)' }).waitFor();

      await page.getByRole('button', { name: /Tạo lịch định kỳ/i }).click();
      await page.getByPlaceholder('VD: Tin chào buổi sáng...').fill(`${testPrefix} Lịch Sáng`);
      await page.locator('form textarea').first().fill(`${testPrefix} Chúc ngày mới!`);
      await page.locator('form label').filter({ hasText: `${testPrefix} Page Một` }).locator('input[type="checkbox"]').check();
      await page.getByRole('button', { name: 'Tạo lịch định kỳ' }).last().click();
      await page.getByText(`${testPrefix} Lịch Sáng`).first().waitFor({ timeout: 5000 });

      const sRow = page.locator('tr').filter({ hasText: `${testPrefix} Lịch Sáng` }).first();
      await sRow.getByRole('button', { name: 'Tạm dừng' }).click();
      await sRow.getByRole('button', { name: 'Bật lại' }).waitFor({ timeout: 5000 });
      await sRow.getByRole('button', { name: 'Xóa' }).click();
      await page.waitForTimeout(400);
    });

    // === KỊCH BẢN 6: INSIGHTS, ALERTS, AUDIT LOGS, USERS/RBAC ===
    await step('6a. /insights, /alerts (resolve 1 alert), /audit-logs', async () => {
      await page.getByRole('link', { name: 'Thống kê Insights' }).click();
      await page.waitForURL('**/insights');
      await page.getByRole('heading', { name: 'Thống kê Insights' }).waitFor();

      await page.getByRole('link', { name: 'Cảnh báo' }).click();
      await page.waitForURL('**/alerts');
      await page.getByRole('heading', { name: 'Cảnh báo vận hành' }).waitFor();
      const alertCard = page.locator('div').filter({ hasText: `${testPrefix} Cảnh báo BUC mẫu` }).first();
      await alertCard.getByRole('button', { name: 'Xử lý cảnh báo' }).click();
      await page.getByPlaceholder(/Đã kết nối lại/i).fill('E2E đã xác nhận và xử lý.');
      await page.getByRole('button', { name: /Xác nhận đã xử lý/i }).click();
      await page.getByText(/Đã xử lý cảnh báo/i).waitFor({ timeout: 5000 });

      await page.getByRole('link', { name: 'Audit Logs' }).click();
      await page.waitForURL('**/audit-logs');
      await page.getByRole('heading', { name: 'Nhật ký kiểm toán (Audit Logs)' }).waitFor();
    });

    await step('6b. /users tạo sub_user, cấp quyền & kiểm tra RBAC khi đăng nhập sub_user', async () => {
      await page.getByRole('link', { name: 'Người dùng & Quyền' }).click();
      await page.waitForURL('**/users');
      await page.getByRole('heading', { name: 'Người dùng & Phân quyền Page' }).waitFor();

      await page.getByRole('button', { name: 'Tạo người dùng' }).click();
      const userModal = page.locator('div.fixed form');
      await userModal.getByPlaceholder('operator@example.com').fill(subEmail);
      await userModal.locator('input[type="text"]').first().fill('E2E Sub Operator');
      await userModal.getByPlaceholder('Tối thiểu 10 ký tự, gồm hoa + thường + số').fill(subPass);
      await userModal.getByRole('button', { name: 'Tạo người dùng' }).click();
      await page.getByText(subEmail).first().waitFor({ timeout: 5000 });

      // Cấp quyền trên Page Một cho sub_user
      const uRow = page.locator('tr').filter({ hasText: subEmail }).first();
      await uRow.getByRole('button', { name: 'Quyền Page' }).click();
      await page.getByPlaceholder('Tìm nhanh Page theo tên hoặc Facebook Page ID...').fill(`${testPrefix} Page Một`);
      await page.waitForTimeout(200);
      // Tick checkbox quyền đầu tiên (can_create_post) của hàng Page Một
      const pRow = page.locator('div.fixed tr').filter({ hasText: `${testPrefix} Page Một` }).first();
      await pRow.locator('input[type="checkbox"]').first().check();
      await page.getByRole('button', { name: 'Lưu quyền Page' }).click();
      await page.getByText(/Đã lưu quyền/i).waitFor({ timeout: 5000 });
      const closePermBtn = page.getByRole('button', { name: 'Đóng' });
      if (await closePermBtn.isVisible()) {
        await closePermBtn.click();
      }

      // Đăng xuất admin
      await page.getByRole('button', { name: 'Đăng xuất' }).click();
      await page.waitForURL('**/login', { timeout: 5000 });

      // Đăng nhập sub_user
      await page.getByPlaceholder('admin@example.com').fill(subEmail);
      await page.getByPlaceholder('••••••••••••').fill(subPass);
      await page.getByRole('button', { name: 'Đăng nhập' }).click();
      await page.waitForURL('**/pages', { timeout: 10000 });

      // Xác nhận các mục Admin bị ẩn
      assert.equal(await page.getByRole('link', { name: 'Người dùng & Quyền' }).count(), 0);
      assert.equal(await page.getByRole('link', { name: 'Audit Logs' }).count(), 0);
      assert.equal(await page.getByRole('link', { name: 'Tài khoản Facebook' }).count(), 0);

      // Điều hướng trực tiếp tới route Admin -> phải bị redirect về /pages
      for (const adminPath of ['/users', '/audit-logs', '/accounts']) {
        await page.goto(`${uiOrigin}${adminPath}`, { waitUntil: 'networkidle' });
        await page.waitForURL('**/pages', { timeout: 5000 });
      }
    });

    // Kiểm tra tổng kết lỗi runtime
    if (consoleErrors.length > 0 || pageErrors.length > 0 || server5xxResponses.length > 0 || unexpected4xxResponses.length > 0) {
      console.error('--- E2E ERRORS DETECTED ---');
      console.error('consoleErrors:', consoleErrors);
      console.error('pageErrors:', pageErrors);
      console.error('server5xxResponses:', server5xxResponses);
      console.error('unexpected4xxResponses:', unexpected4xxResponses);
      process.exitCode = 1;
    } else {
      console.log('\n[E2E SUMMARY] 100% PASSED — 0 console.error, 0 pageerror, 0 HTTP 5xx, 0 unexpected 4xx!');
    }
  } finally {
    await browser?.close().catch(() => {});
    if (uiServer) await new Promise((r) => uiServer.close(r)).catch(() => {});
    if (apiServer) await new Promise((r) => apiServer.close(r)).catch(() => {});
    await apiQueue?.stop().catch(() => {});
    await workerQueue?.stop().catch(() => {});

    // Dọn sạch dữ liệu E2E theo đúng thứ tự phụ thuộc ON DELETE RESTRICT
    try {
      const pageIds = [page1Id, page2Id, pagePausedId].filter(Boolean);
      const usersRes = await pool.query(`SELECT id FROM users WHERE email IN ($1, $2)`, [
        adminEmail,
        subEmail,
      ]);
      const userIds = usersRes.rows.map((r) => r.id);

      await pool.query(`DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[]) OR page_id = ANY($2::uuid[])`, [userIds, pageIds]);
      if (alertId) await pool.query(`DELETE FROM system_alerts WHERE id = $1`, [alertId]);
      if (pageIds.length > 0) {
        await pool.query(`DELETE FROM system_alerts WHERE page_id = ANY($1::uuid[])`, [pageIds]);
        await pool.query(`DELETE FROM post_insights_history WHERE page_id = ANY($1::uuid[])`, [pageIds]);
        await pool.query(`DELETE FROM user_page_permissions WHERE page_id = ANY($1::uuid[])`, [pageIds]);
        await pool.query(`DELETE FROM page_group_members WHERE page_id = ANY($1::uuid[])`, [pageIds]);
      }
      if (userIds.length > 0) {
        await pool.query(`DELETE FROM page_groups WHERE created_by = ANY($1::uuid[])`, [userIds]);
        await pool.query(
          `DELETE FROM post_targets WHERE post_id IN (SELECT id FROM posts WHERE author_id = ANY($1::uuid[]))`,
          [userIds]
        );
        await pool.query(
          `DELETE FROM post_media WHERE post_id IN (SELECT id FROM posts WHERE author_id = ANY($1::uuid[]))`,
          [userIds]
        );
        await pool.query(`DELETE FROM posts WHERE author_id = ANY($1::uuid[])`, [userIds]);
        await pool.query(`DELETE FROM recurring_schedules WHERE created_by = ANY($1::uuid[])`, [userIds]);
        await pool.query(`DELETE FROM media_assets WHERE uploaded_by = ANY($1::uuid[])`, [userIds]);
        await pool.query(`DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])`, [userIds]);
        await pool.query(`DELETE FROM sessions WHERE user_id = ANY($1::uuid[])`, [userIds]);
        await pool.query(`DELETE FROM user_page_permissions WHERE user_id = ANY($1::uuid[]) OR granted_by = ANY($1::uuid[])`, [userIds]);
      }
      if (pageIds.length > 0) {
        await pool.query(`DELETE FROM fb_pages WHERE id = ANY($1::uuid[])`, [pageIds]);
      }
      if (accountId) {
        await pool.query(`DELETE FROM fb_connected_accounts WHERE id = $1`, [accountId]);
      }
      if (userIds.length > 0) {
        await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [userIds]);
      }
    } catch (cleanErr) {
      console.error('Cleanup warning:', cleanErr?.message);
    }

    await pool.end().catch(() => {});
    fs.rmSync(mediaDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[E2E FATAL]', err);
  process.exit(1);
});
