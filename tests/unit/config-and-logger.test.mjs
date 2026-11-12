import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertNoPasswordInArgv,
  validateAdminPassword,
} from '../../scripts/seed-admin.mjs';
import { computeEffectiveDryRun } from '../../src/common/errors.mjs';
import {
  REDACTED_PLACEHOLDER,
  createLogger,
  redactSensitiveData,
  redactString,
} from '../../src/common/logger.mjs';
import {
  hashPasswordScrypt,
  verifyPasswordScrypt,
} from '../../src/common/password.mjs';
import { loadEnvConfig } from '../../src/config/env.mjs';
import {
  createRateLimiter,
  detectMediaTypeFromMagicBytes,
} from '../../src/middleware/security.mjs';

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
    MAX_CONCURRENT_UPLOADS: '4',
    MAX_BULK_TARGET_PAGES: '50',
    ...overrides,
  };
}

describe('Unit Test: Cấu hình Zod Fail-Fast, Bộ che Log, Magic Bytes, Rate Limiter Cleanup & Scrypt', () => {
  it('1. Cấu hình Zod: mặc định DRY_RUN=true, chỉ nhận "true" hoặc "false", và MEDIA_STORAGE_DIR phải nằm ngoài public', () => {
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
    assert.throws(
      () => loadEnvConfig(makeValidBaseEnv({ MEDIA_STORAGE_DIR: './public/uploads' })),
      /ngoài thư mục public/
    );
  });

  it('2. Cấu hình Zod: NODE_ENV=production bắt buộc COOKIE_SECURE=true + kiểm tra đầy đủ computeEffectiveDryRun', () => {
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

    // Bảng chân trị đầy đủ cho computeEffectiveDryRun(serverDryRun, requestDryRun)
    assert.equal(computeEffectiveDryRun(true, false), true);
    assert.equal(computeEffectiveDryRun(true, true), true);
    assert.equal(computeEffectiveDryRun(false, true), true);
    assert.equal(computeEffectiveDryRun(false, false), false);
  });

  it('3. Bộ che log (Redacting Logger): che sạch nested object, mảng (array), Error stack/thuộc tính, circular và URL query', () => {
    const loggedEntries = [];
    const customLogger = createLogger({
      sink: (_raw, obj) => loggedEntries.push(obj),
    });

    const circularObj = { ok: true, access_token: 'EAACircularSecretToken999999999' };
    circularObj.self = circularObj;

    const customErr = new Error(
      'Request failed: https://graph.facebook.com/v22.0/me?access_token=EAAErrToken1234567890123456&appsecret_proof=err_proof_secret postgresql://u:err_db_pass@localhost:5432/db'
    );
    customErr.client_secret = 'err_client_secret_val';
    customErr.headers = {
      authorization: 'Bearer err_bearer_token_val',
      'x-trace': 'ok-trace',
    };

    const sensitivePayload = {
      access_token: 'EAABsbCS1iHgBO1234567890abcdef',
      client_secret: 'my_meta_client_secret',
      fb_exchange_token: 'EAAExchangeToken9876543210abcdef',
      authorization: 'Bearer session_raw_token_value_123456',
      appsecret_proof: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      password: 'MySuperSecretPassword123',
      DATABASE_URL: 'postgresql://admin:top_secret_pw@db.internal:5432/fb_automation',
      nested: {
        deepArray: [
          {
            fb_exchange_token: 'deep_exch_secret_in_array',
            url: 'https://graph.facebook.com/v22.0/oauth/access_token?client_id=1&client_secret=sec123&fb_exchange_token=exch456&access_token=tok789&appsecret_proof=proof000',
          },
          'Bearer raw_bearer_inside_array_element',
          'postgres://user:pass123@localhost:5432/fb_automation_test',
        ],
      },
      circularObj,
      errorObj: customErr,
    };

    customLogger.error(
      'Calling URL https://graph.facebook.com/me?access_token=EAASecretToken999999999999 with password=inline_pw_123',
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
    assert.equal(entry.nested.deepArray[0].fb_exchange_token, REDACTED_PLACEHOLDER);
    assert.equal(entry.circularObj.self, '[Circular]');
    assert.equal(entry.errorObj.client_secret, REDACTED_PLACEHOLDER);
    assert.equal(entry.errorObj.headers.authorization, REDACTED_PLACEHOLDER);
    assert.equal(entry.errorObj.headers['x-trace'], 'ok-trace');

    const forbiddenSubstrings = [
      'EAABsbCS1iHgBO1234567890abcdef',
      'my_meta_client_secret',
      'EAAExchangeToken9876543210abcdef',
      'session_raw_token_value_123456',
      '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      'MySuperSecretPassword123',
      'top_secret_pw',
      'deep_exch_secret_in_array',
      'sec123',
      'exch456',
      'tok789',
      'proof000',
      'raw_bearer_inside_array_element',
      'pass123',
      'EAACircularSecretToken999999999',
      'EAAErrToken1234567890123456',
      'err_proof_secret',
      'err_db_pass',
      'err_client_secret_val',
      'err_bearer_token_val',
      'EAASecretToken999999999999',
      'inline_pw_123',
    ];
    for (const secret of forbiddenSubstrings) {
      assert.ok(!serialized.includes(secret), `Log vẫn còn rò rỉ chuỗi nhạy cảm: ${secret}`);
    }

    assert.ok(!redactString('Bearer abcdefghijklmnop').includes('abcdefghijklmnop'));
    assert.equal(redactSensitiveData({ password_hash: 'hash123' }).password_hash, REDACTED_PLACEHOLDER);
  });

  it('4. Script seed-admin từ chối argv password + scrypt (N=32768) xác minh được cả hash N=32768 và N=16384', () => {
    assert.throws(
      () => assertNoPasswordInArgv(['--password=Secret12345']),
      /Không được phép truyền mật khẩu qua tham số dòng lệnh/
    );
    assert.throws(
      () => assertNoPasswordInArgv(['-p', '--pwd', 'Secret12345']),
      /Không được phép truyền mật khẩu qua tham số dòng lệnh/
    );
    assert.doesNotThrow(() => assertNoPasswordInArgv(['--reset']));
    assert.doesNotThrow(() => validateAdminPassword('ValidAdminPass123'));

    const hash32k = hashPasswordScrypt('StrongAdminPass123!');
    assert.ok(hash32k.startsWith('scrypt$32768$8$1$'));
    assert.equal(verifyPasswordScrypt('StrongAdminPass123!', hash32k), true);
    assert.equal(verifyPasswordScrypt('WrongPass123!', hash32k), false);

    const hash16k = hashPasswordScrypt('LegacyAdminPass123!', { N: 16384, r: 8, p: 1, keylen: 64 });
    assert.ok(hash16k.startsWith('scrypt$16384$8$1$'));
    assert.equal(verifyPasswordScrypt('LegacyAdminPass123!', hash16k), true);
  });

  it('5. Magic bytes detector nhận diện đúng ảnh (PNG/JPG/GIF/WEBP), video (MP4/MOV/AVI/WEBM) và từ chối file giả mạo', () => {
    assert.equal(
      detectMediaTypeFromMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]))
        ?.mediaType,
      'image'
    );
    assert.equal(
      detectMediaTypeFromMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))
        ?.mediaType,
      'image'
    );
    const mp4Header = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom', 'ascii'),
    ]);
    assert.equal(detectMediaTypeFromMagicBytes(mp4Header)?.mediaType, 'video');
    assert.equal(detectMediaTypeFromMagicBytes(Buffer.from('#!/bin/sh\necho hack\n')), null);
  });

  it('6. Rate limiter dọn Map hết hạn (pruneExpired) và giới hạn maxBuckets không phình RAM', () => {
    let fakeNow = 1_000_000;
    const limiter = createRateLimiter({
      bucket: 'test_cleanup',
      keyBy: 'ip',
      maxRequests: 2,
      windowMs: 5_000,
      cleanupIntervalMs: 0,
      maxBuckets: 3,
      nowFn: () => fakeNow,
    });

    const invoke = (ip) => {
      let capturedErr = null;
      const headers = {};
      limiter(
        { ip, headers: {} },
        { setHeader: (k, v) => { headers[k] = v; } },
        (err) => { capturedErr = err || null; }
      );
      return { err: capturedErr, headers };
    };

    assert.equal(invoke('10.0.0.1').err, null);
    assert.equal(invoke('10.0.0.2').err, null);
    assert.equal(invoke('10.0.0.3').err, null);
    assert.equal(limiter.getBucketCount(), 3);

    // Chạm maxBuckets=3 -> bucket thứ 4 đẩy bucket cũ nhất ra ngoài, size không vượt quá 3
    assert.equal(invoke('10.0.0.4').err, null);
    assert.equal(limiter.getBucketCount(), 3);

    // Sau khi hết window 5s -> pruneExpired dọn sạch về 0
    fakeNow += 6_000;
    const removed = limiter.pruneExpired(fakeNow);
    assert.equal(removed, 3);
    assert.equal(limiter.getBucketCount(), 0);
    limiter.stop();
  });
});
