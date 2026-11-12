import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  runMigrations,
  assertTestDatabaseAllowed,
  sanitizeDbError,
  PINNED_PG_VERSION,
} from '../../scripts/migrate.mjs';

const DB_NAME = process.env.PGDATABASE_TEST || 'fb_automation_test';

// Chốt chặn bắt buộc: Bộ test chỉ được chạy trên DB kết thúc bằng `_test` và không phải NODE_ENV=production
assertTestDatabaseAllowed(DB_NAME, process.env.NODE_ENV);

/**
 * Helper chạy SQL trên PostgreSQL test DB với ON_ERROR_STOP=1 và trả về JSON rows.
 */
function queryJson(sql) {
  const wrapped = `SELECT COALESCE(json_agg(t), '[]'::json) FROM (${sql.replace(/;\s*$/, '')}) t;`;
  const out = execFileSync(
    'psql',
    ['-d', DB_NAME, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', wrapped],
    { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
  ).trim();
  return out ? JSON.parse(out) : [];
}

/**
 * Helper chạy khối lệnh SQL trong một transaction thử nghiệm.
 */
function execSqlBlock(sql) {
  return execFileSync(
    'psql',
    ['-d', DB_NAME, '-X', '-q', '-v', 'ON_ERROR_STOP=1'],
    { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
  );
}

test('Bảo vệ an toàn: Từ chối chạy down/test nếu tên DB không kết thúc bằng _test hoặc NODE_ENV=production, và che mật khẩu/DATABASE_URL', async () => {
  assert.equal(PINNED_PG_VERSION, '8.23.1');

  await assert.rejects(
    () => runMigrations('down', { database: 'fb_automation' }),
    /chỉ được phép chạy trên database có tên kết thúc bằng "_test"/
  );

  await assert.rejects(
    () => runMigrations('down', { database: 'fb_automation_test', nodeEnv: 'production' }),
    /Không được phép chạy rollback \(down\) hoặc chạy test khi NODE_ENV=production/
  );

  const sanitized = sanitizeDbError(
    'Connection failed to postgresql://admin:my_super_secret_pw@127.0.0.1:5432/fb_automation with password=my_super_secret_pw'
  );
  assert.equal(sanitized.includes('my_super_secret_pw'), false, 'Không được lộ mật khẩu trong lỗi');
  assert.match(sanitized, /\[REDACTED_DATABASE_URL\]/);
  assert.match(sanitized, /password=\[REDACTED\]/);
});

test('Migration runner: chạy up -> down (002 & 001) -> up trên fb_automation_test cập nhật đúng bảng schema_migrations và không dùng pgcrypto', async () => {
  await runMigrations('up', { database: DB_NAME });

  // Rollback 002 rồi 001
  const down002 = await runMigrations('down', { database: DB_NAME });
  assert.equal(down002[0].version, '002');
  const down001 = await runMigrations('down', { database: DB_NAME });
  assert.equal(down001[0].version, '001');

  const afterAllDown = await runMigrations('status', { database: DB_NAME });
  assert.equal(afterAllDown.length, 2);
  assert.equal(afterAllDown[0].status, 'pending');
  assert.equal(afterAllDown[1].status, 'pending');

  // Chạy lại up cho cả 001 và 002
  await runMigrations('up', { database: DB_NAME });
  const afterUp = await runMigrations('status', { database: DB_NAME });
  assert.equal(afterUp.length, 2);
  assert.equal(afterUp[0].version, '001');
  assert.equal(afterUp[0].status, 'applied');
  assert.equal(afterUp[0].checksum_match, true);
  assert.equal(afterUp[1].version, '002');
  assert.equal(afterUp[1].status, 'applied');
  assert.equal(afterUp[1].checksum_match, true);

  const extRows = queryJson(`SELECT extname FROM pg_extension WHERE extname = 'pgcrypto'`);
  assert.equal(extRows.length, 0, 'Không được cài đặt extension pgcrypto không cần thiết');
});

test('Mục 1 & 4: Partial indexes loại trừ dòng dry-run (is_dry_run = FALSE) và configured_insight_metrics mặc định mảng rỗng', () => {
  const indexRows = queryJson(`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname IN ('idx_post_targets_page_content_hash', 'idx_post_targets_page_published_at')
    ORDER BY indexname ASC
  `);

  assert.equal(indexRows.length, 2);
  for (const row of indexRows) {
    assert.match(
      row.indexdef,
      /is_dry_run\s*=\s*false/i,
      `Index ${row.indexname} phải có điều kiện is_dry_run = false trong WHERE`
    );
  }

  const out = execFileSync(
    'psql',
    ['-d', DB_NAME, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'],
    {
      encoding: 'utf8',
      input: `
BEGIN;
INSERT INTO users (id, email, password_hash, full_name, role)
VALUES ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin');

INSERT INTO fb_connected_accounts (
  id, fb_user_id, connected_by_user_id, encrypted_user_token, encryption_key_id, encryption_iv, encryption_auth_tag
) VALUES (
  '00000000-0000-0000-0000-000000000010', 'fb_u_1', '00000000-0000-0000-0000-000000000001', 'enc', 'k1', 'iv', 'tag'
);

INSERT INTO fb_pages (
  id, connected_account_id, fb_page_id, page_name, encrypted_page_token, encryption_key_id, encryption_iv, encryption_auth_tag
) VALUES (
  '00000000-0000-0000-0000-000000000020', '00000000-0000-0000-0000-000000000010', 'page_100', 'Test Page', 'enc', 'k1', 'iv', 'tag'
);

INSERT INTO posts (id, author_id, post_type, base_message, status)
VALUES
  ('00000000-0000-0000-0000-000000000101', '00000000-0000-0000-0000-000000000001', 'text', 'Bai test 1', 'completed'),
  ('00000000-0000-0000-0000-000000000102', '00000000-0000-0000-0000-000000000001', 'text', 'Bai test 2', 'completed');

INSERT INTO post_targets (
  post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id, published_at
) VALUES (
  '00000000-0000-0000-0000-000000000101',
  '00000000-0000-0000-0000-000000000020',
  'Bai test 1',
  'same_hash_123',
  'published',
  'idem_dry_1',
  TRUE,
  NULL,
  NOW()
);

INSERT INTO post_targets (
  post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id, published_at
) VALUES (
  '00000000-0000-0000-0000-000000000102',
  '00000000-0000-0000-0000-000000000020',
  'Bai test 2',
  'real_hash_456',
  'published',
  'idem_real_2',
  FALSE,
  'page_100_post_2',
  NOW()
);

SET LOCAL enable_seqscan = off;

SELECT json_build_object(
  'default_metrics_count', (SELECT cardinality(configured_insight_metrics) FROM fb_pages WHERE id = '00000000-0000-0000-0000-000000000020'),
  'dup_check_for_dry_hash', (
    SELECT count(*) FROM post_targets
    WHERE page_id = '00000000-0000-0000-0000-000000000020'
      AND content_hash = 'same_hash_123'
      AND is_dry_run = FALSE
      AND status NOT IN ('cancelled', 'failed', 'draft')
  ),
  'real_published_count_today', (
    SELECT count(*) FROM post_targets
    WHERE page_id = '00000000-0000-0000-0000-000000000020'
      AND status = 'published'
      AND is_dry_run = FALSE
  )
);

ROLLBACK;
`,
    }
  ).trim();

  const jsonLine = out.split('\n').find((line) => line.startsWith('{'));
  const parsed = JSON.parse(jsonLine);
  assert.equal(parsed.default_metrics_count, 0, 'configured_insight_metrics phải mặc định là mảng rỗng');
  assert.equal(parsed.dup_check_for_dry_hash, 0, 'Bản ghi dry-run không được làm trùng content_hash của bài đăng thật');
  assert.equal(parsed.real_published_count_today, 1, 'Chỉ đếm bài đăng thật (is_dry_run = FALSE) vào hạn mức ngày');
});

test('Mục 2: Ràng buộc ON DELETE RESTRICT bảo vệ chuỗi fb_connected_accounts -> fb_pages -> post_targets -> post_insights_history', () => {
  const fkRules = queryJson(`
    SELECT tc.table_name, kcu.column_name, rc.delete_rule
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
    JOIN information_schema.referential_constraints rc
      ON tc.constraint_name = rc.constraint_name AND tc.table_schema = rc.constraint_schema
    WHERE tc.table_schema = 'public'
      AND tc.constraint_type = 'FOREIGN KEY'
      AND (
        (tc.table_name = 'fb_pages' AND kcu.column_name = 'connected_account_id') OR
        (tc.table_name = 'post_targets' AND kcu.column_name = 'page_id') OR
        (tc.table_name = 'post_insights_history' AND kcu.column_name IN ('post_target_id', 'page_id'))
      )
    ORDER BY tc.table_name, kcu.column_name
  `);

  assert.equal(fkRules.length, 4);
  for (const fk of fkRules) {
    assert.equal(
      fk.delete_rule,
      'RESTRICT',
      `Khóa ngoại ${fk.table_name}.${fk.column_name} phải là ON DELETE RESTRICT`
    );
  }

  const seedChainSql = `
INSERT INTO users (id, email, password_hash, full_name, role)
VALUES ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin');

INSERT INTO fb_connected_accounts (
  id, fb_user_id, connected_by_user_id, encrypted_user_token, encryption_key_id, encryption_iv, encryption_auth_tag
) VALUES (
  '00000000-0000-0000-0000-000000000010', 'fb_u_1', '00000000-0000-0000-0000-000000000001', 'enc', 'k1', 'iv', 'tag'
);

INSERT INTO fb_pages (
  id, connected_account_id, fb_page_id, page_name, encrypted_page_token, encryption_key_id, encryption_iv, encryption_auth_tag
) VALUES (
  '00000000-0000-0000-0000-000000000020', '00000000-0000-0000-0000-000000000010', 'page_100', 'Test Page', 'enc', 'k1', 'iv', 'tag'
);

INSERT INTO posts (id, author_id, post_type, base_message, status)
VALUES ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000001', 'text', 'Hello', 'completed');

INSERT INTO post_targets (
  id, post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id
) VALUES (
  '00000000-0000-0000-0000-000000000200',
  '00000000-0000-0000-0000-000000000100',
  '00000000-0000-0000-0000-000000000020',
  'Hello',
  'hash_1',
  'published',
  'idem_1',
  FALSE,
  'page_100_post_1'
);

INSERT INTO post_insights_history (post_target_id, page_id, fb_post_id, reactions_count, is_dry_run)
VALUES (
  '00000000-0000-0000-0000-000000000200',
  '00000000-0000-0000-0000-000000000020',
  'page_100_post_1',
  15,
  FALSE
);
`;

  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
${seedChainSql}
DELETE FROM fb_connected_accounts WHERE id = '00000000-0000-0000-0000-000000000010';
COMMIT;
`),
    /violates foreign key constraint "fb_pages_connected_account_id_fkey"/
  );

  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
${seedChainSql}
DELETE FROM fb_pages WHERE id = '00000000-0000-0000-0000-000000000020';
COMMIT;
`),
    /violates foreign key constraint "post_targets_page_id_fkey"/
  );

  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
${seedChainSql}
DELETE FROM post_targets WHERE id = '00000000-0000-0000-0000-000000000200';
COMMIT;
`),
    /violates foreign key constraint "post_insights_history_post_target_id_fkey"/
  );

  assert.doesNotThrow(() =>
    execSqlBlock(`
BEGIN;
${seedChainSql}
UPDATE fb_connected_accounts SET token_status = 'revoked' WHERE id = '00000000-0000-0000-0000-000000000010';
UPDATE fb_pages SET status = 'revoked', token_status = 'revoked', is_auto_post_enabled = FALSE
WHERE id = '00000000-0000-0000-0000-000000000020';
ROLLBACK;
`)
  );
});

test('Mục 3: CHECK chk_post_targets_fb_post_id_dry_run bắt buộc bài published thật phải có fb_post_id và bài dry-run không được có fb_post_id', () => {
  const baseSetupSql = `
INSERT INTO users (id, email, password_hash, full_name, role)
VALUES ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin');

INSERT INTO fb_connected_accounts (
  id, fb_user_id, connected_by_user_id, encrypted_user_token, encryption_key_id, encryption_iv, encryption_auth_tag
) VALUES (
  '00000000-0000-0000-0000-000000000010', 'fb_u_1', '00000000-0000-0000-0000-000000000001', 'enc', 'k1', 'iv', 'tag'
);

INSERT INTO fb_pages (
  id, connected_account_id, fb_page_id, page_name, encrypted_page_token, encryption_key_id, encryption_iv, encryption_auth_tag
) VALUES (
  '00000000-0000-0000-0000-000000000020', '00000000-0000-0000-0000-000000000010', 'page_100', 'Test Page', 'enc', 'k1', 'iv', 'tag'
);

INSERT INTO posts (id, author_id, post_type, base_message, status)
VALUES ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000001', 'text', 'Hello', 'processing');
`;

  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
${baseSetupSql}
INSERT INTO post_targets (
  post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id
) VALUES (
  '00000000-0000-0000-0000-000000000100',
  '00000000-0000-0000-0000-000000000020',
  'Hello',
  'hash_1',
  'published',
  'idem_fail_null_fb_id',
  FALSE,
  NULL
);
COMMIT;
`),
    /violates check constraint "chk_post_targets_fb_post_id_dry_run"/
  );

  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
${baseSetupSql}
INSERT INTO post_targets (
  post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id
) VALUES (
  '00000000-0000-0000-0000-000000000100',
  '00000000-0000-0000-0000-000000000020',
  'Hello',
  'hash_1',
  'published',
  'idem_fail_blank_fb_id',
  FALSE,
  '   '
);
COMMIT;
`),
    /violates check constraint "chk_post_targets_fb_post_id_dry_run"/
  );

  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
${baseSetupSql}
INSERT INTO post_targets (
  post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id
) VALUES (
  '00000000-0000-0000-0000-000000000100',
  '00000000-0000-0000-0000-000000000020',
  'Hello',
  'hash_1',
  'published',
  'idem_fail_dry_with_fb_id',
  TRUE,
  'page_100_fake_post_99'
);
COMMIT;
`),
    /violates check constraint "chk_post_targets_fb_post_id_dry_run"/
  );

  assert.doesNotThrow(() =>
    execSqlBlock(`
BEGIN;
${baseSetupSql}
INSERT INTO post_targets (
  id, post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id
) VALUES (
  '00000000-0000-0000-0000-000000000301',
  '00000000-0000-0000-0000-000000000100',
  '00000000-0000-0000-0000-000000000020',
  'Hello',
  'hash_1',
  'scheduled',
  'idem_valid_1',
  FALSE,
  NULL
);

UPDATE post_targets
SET status = 'published', fb_post_id = 'page_100_real_post_1', published_at = NOW()
WHERE id = '00000000-0000-0000-0000-000000000301';

ROLLBACK;
`)
  );
});

test('Migration 002: Bảng sessions (token_hash 32-byte), khóa tạm users, và bảng idempotency_keys hoạt động đúng ràng buộc', () => {
  // Kiểm tra insert hợp lệ vào sessions và idempotency_keys
  assert.doesNotThrow(() =>
    execSqlBlock(`
BEGIN;
INSERT INTO users (id, email, password_hash, full_name, role, failed_login_attempts, locked_until)
VALUES ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin', 5, NOW() + INTERVAL '15 minutes');

INSERT INTO sessions (user_id, token_hash, csrf_token_hash, expires_at, ip, user_agent)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
  NOW() + INTERVAL '8 hours',
  '127.0.0.1',
  'NodeTest/1.0'
);

INSERT INTO idempotency_keys (key_hash, user_id, endpoint, request_hash, response_body, status_code, expires_at)
VALUES (
  'k_hash_001',
  '00000000-0000-0000-0000-000000000001',
  'POST /api/v1/posts',
  'req_hash_001',
  '{"ok":true,"dry_run":true}'::jsonb,
  201,
  NOW() + INTERVAL '24 hours'
);
ROLLBACK;
`)
  );

  // Kiểm tra trùng khóa (user_id, endpoint, key_hash) bị chặn bởi PRIMARY KEY
  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
INSERT INTO users (id, email, password_hash, full_name, role)
VALUES ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin');

INSERT INTO idempotency_keys (key_hash, user_id, endpoint, request_hash, status_code, expires_at)
VALUES ('k_dup', '00000000-0000-0000-0000-000000000001', 'POST /api/v1/posts', 'req_1', 201, NOW() + INTERVAL '1 hour');

INSERT INTO idempotency_keys (key_hash, user_id, endpoint, request_hash, status_code, expires_at)
VALUES ('k_dup', '00000000-0000-0000-0000-000000000001', 'POST /api/v1/posts', 'req_2_different', 201, NOW() + INTERVAL '1 hour');
COMMIT;
`),
    /duplicate key value violates unique constraint "idempotency_keys_pkey"/
  );

  // Kiểm tra CHECK expires_at > created_at trên bảng sessions
  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
INSERT INTO users (id, email, password_hash, full_name, role)
VALUES ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin');

INSERT INTO sessions (user_id, token_hash, csrf_token_hash, created_at, expires_at)
VALUES ('00000000-0000-0000-0000-000000000001', 'hash_a', 'csrf_a', NOW(), NOW() - INTERVAL '1 minute');
COMMIT;
`),
    /violates check constraint "chk_sessions_expires_after_created"/
  );
});
