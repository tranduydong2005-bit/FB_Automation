import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertNoPasswordInArgv,
  validateAdminPassword,
} from '../../scripts/seed-admin.mjs';
import {
  REDACTED_PLACEHOLDER,
  createLogger,
  redactSensitiveData,
  redactString,
} from '../../src/common/logger.mjs';
import { loadEnvConfig } from '../../src/config/env.mjs';

function makeValidBaseEnv(overrides = {}) {
  return {
    NODE_ENV: 'development',
    PORT: '3000',
    HOST: '127.0.0.1',
    TRUST_PROXY: 'false',
    DRY_RUN: 'true',
    DATABASE_URL: 'postgresql://postgres:secret_db_pwd@127.0.0.1:5432/fb_automation_test',
    DB_POOL_MAX_API: '10',
    DB_POOL_MAX_WORKER: '10',
    COOKIE_SECURE: 'false',
    CORS_ALLOWED_ORIGINS: 'http://localhost:3000,http://127.0.0.1:3000',
    CSRF_SERVER_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
    ENCRYPTION_KEYS_JSON: JSON.stringify({
      currentKeyId: 'k1',
      keys: {
        k1: 'a'.repeat(64),
      },
    }),
    GRAPH_API_VERSION: 'v22.0',
    FB_APP_ID: '123456789012345',
    FB_APP_SECRET: 'fb_app_secret_placeholder_123456',
    FB_LOGIN_MODE: 'business',
    FB_LOGIN_CONFIG_ID: '987654321098765',
    WEBHOOK_VERIFY_TOKEN: 'webhook_verify_token_123456',
    MEDIA_STORAGE_DIR: './storage/media',
    MAX_IMAGE_SIZE_BYTES: '10485760',
    MAX_VIDEO_SIZE_BYTES: '209715200',
    MAX_BULK_TARGET_PAGES: '50',
    ...overrides,
  };
}

describe('Unit Test: Cấu hình Zod Fail-Fast, Bộ che Log & Bảo vệ seed-admin argv', () => {
  it('1. Cấu hình Zod: mặc định DRY_RUN=true, chỉ nhận "true" hoặc "false", không dùng z.coerce.boolean()', () => {
    const envDefaultDryRun = makeValidBaseEnv();
    delete envDefaultDryRun.DRY_RUN;
    const cfg1 = loadEnvConfig(envDefaultDryRun);
    assert.equal(cfg1.DRY_RUN, true);
    assert.equal(cfg1.SESSION_COOKIE_NAME, 'fb_session');

    const cfgFalse = loadEnvConfig(makeValidBaseEnv({ DRY_RUN: 'false' }));
    assert.equal(cfgFalse.DRY_RUN, false);

    assert.throws(
      () => loadEnvConfig(makeValidBaseEnv({ DRY_RUN: '0' })),
      /DRY_RUN/
    );
    assert.throws(
      () => loadEnvConfig(makeValidBaseEnv({ DRY_RUN: 'yes' })),
      /DRY_RUN/
    );
  });

  it('2. Cấu hình Zod: NODE_ENV=production bắt buộc COOKIE_SECURE=true (dùng __Host-fb_session)', () => {
    assert.throws(
      () =>
        loadEnvConfig(
          makeValidBaseEnv({
            NODE_ENV: 'production',
            COOKIE_SECURE: 'false',
          })
        ),
      /Khi NODE_ENV=production, bắt buộc COOKIE_SECURE=true/
    );

    const prodCfg = loadEnvConfig(
      makeValidBaseEnv({
        NODE_ENV: 'production',
        COOKIE_SECURE: 'true',
      })
    );
    assert.equal(prodCfg.COOKIE_SECURE, true);
    assert.equal(prodCfg.SESSION_COOKIE_NAME, '__Host-fb_session');
  });

  it('3. Bộ che log (Redacting Logger): che sạch access_token, client_secret, fb_exchange_token, authorization, appsecret_proof, mật khẩu và DATABASE_URL', () => {
    const loggedEntries = [];
    const customLogger = createLogger({
      sink: (_raw, obj) => loggedEntries.push(obj),
    });

    const sensitivePayload = {
      access_token: 'EAABsbCS1iHgBO1234567890abcdef',
      client_secret: 'my_meta_client_secret',
      fb_exchange_token: 'EAAExchangeToken9876543210abcdef',
      authorization: 'Bearer session_raw_token_value_123456',
      appsecret_proof: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      password: 'MySuperSecretPassword123',
      DATABASE_URL: 'postgresql://admin:top_secret_pw@db.internal:5432/fb_automation',
      nested: {
        url: 'https://graph.facebook.com/v22.0/oauth/access_token?client_id=1&client_secret=sec123&fb_exchange_token=exch456&access_token=tok789&appsecret_proof=proof000',
        conn: 'postgres://user:pass123@localhost:5432/fb_automation_test',
      },
    };

    customLogger.info(
      'Calling URL https://graph.facebook.com/me?access_token=EAASecretToken999999999999 with password= inline_pw_123 and postgresql://u:p@127.0.0.1:5432/db',
      sensitivePayload
    );

    assert.equal(loggedEntries.length, 1);
    const entry = loggedEntries[0];
    const serialized = JSON.stringify(entry);

    assert.equal(entry.access_token, REDACTED_PLACEHOLDER);
    assert.equal(entry.client_secret, REDACTED_PLACEHOLDER);
    assert.equal(entry.fb_exchange_token, REDACTED_PLACEHOLDER);
    assert.equal(entry.authorization, REDACTED_PLACEHOLDER);
    assert.equal(entry.appsecret_proof, REDACTED_PLACEHOLDER);
    assert.equal(entry.password, REDACTED_PLACEHOLDER);
    assert.equal(entry.DATABASE_URL, REDACTED_PLACEHOLDER);

    assert.ok(!serialized.includes('EAABsbCS1iHgBO1234567890abcdef'));
    assert.ok(!serialized.includes('my_meta_client_secret'));
    assert.ok(!serialized.includes('EAAExchangeToken9876543210abcdef'));
    assert.ok(!serialized.includes('session_raw_token_value_123456'));
    assert.ok(!serialized.includes('9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'));
    assert.ok(!serialized.includes('MySuperSecretPassword123'));
    assert.ok(!serialized.includes('top_secret_pw'));
    assert.ok(!serialized.includes('sec123'));
    assert.ok(!serialized.includes('exch456'));
    assert.ok(!serialized.includes('tok789'));
    assert.ok(!serialized.includes('proof000'));
    assert.ok(!serialized.includes('pass123'));
    assert.ok(!serialized.includes('EAASecretToken999999999999'));
    assert.ok(!serialized.includes('inline_pw_123'));

    // Kiểm tra redactString & redactSensitiveData trực tiếp
    assert.ok(!redactString('Bearer abcdefghijklmnop').includes('abcdefghijklmnop'));
    assert.equal(redactSensitiveData({ password_hash: 'hash123' }).password_hash, REDACTED_PLACEHOLDER);
  });

  it('4. Script seed-admin từ chối nhận mật khẩu qua argv', () => {
    assert.throws(
      () => assertNoPasswordInArgv(['--password=Secret12345']),
      /Không được phép truyền mật khẩu qua tham số dòng lệnh/
    );
    assert.throws(
      () => assertNoPasswordInArgv(['-p', '--pwd', 'Secret12345']),
      /Không được phép truyền mật khẩu qua tham số dòng lệnh/
    );
    assert.doesNotThrow(() => assertNoPasswordInArgv([]));
    assert.doesNotThrow(() => validateAdminPassword('ValidAdminPass123'));
  });
});
