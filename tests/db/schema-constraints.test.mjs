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

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);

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

test('Migration runner: chạy up -> down (005, 004, 003, 002, 001) -> up trên fb_automation_test cập nhật đúng bảng schema_migrations và không dùng pgcrypto', async () => {
  await runMigrations('up', { database: DB_NAME });

  // Rollback lần lượt 005 -> 004 -> 003 -> 002 -> 001
  const down005 = await runMigrations('down', { database: DB_NAME });
  assert.equal(down005[0].version, '005');
  const down004 = await runMigrations('down', { database: DB_NAME });
  assert.equal(down004[0].version, '004');
  const down003 = await runMigrations('down', { database: DB_NAME });
  assert.equal(down003[0].version, '003');
  const down002 = await runMigrations('down', { database: DB_NAME });
  assert.equal(down002[0].version, '002');
  const down001 = await runMigrations('down', { database: DB_NAME });
  assert.equal(down001[0].version, '001');

  const afterAllDown = await runMigrations('status', { database: DB_NAME });
  assert.equal(afterAllDown.length, 5);
  for (const m of afterAllDown) {
    assert.equal(m.status, 'pending');
  }

  // Chạy lại up cho cả 001, 002, 003, 004 và 005
  await runMigrations('up', { database: DB_NAME });
  const afterUp = await runMigrations('status', { database: DB_NAME });
  assert.equal(afterUp.length, 5);
  for (const [idx, expectedVer] of ['001', '002', '003', '004', '005'].entries()) {
    assert.equal(afterUp[idx].version, expectedVer);
    assert.equal(afterUp[idx].status, 'applied');
    assert.equal(afterUp[idx].checksum_match, true);
  }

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
  '${HASH_A}',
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
  '${HASH_B}',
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
      AND content_hash = '${HASH_A}'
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
  '${HASH_A}',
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
  '${HASH_A}',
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
  '${HASH_A}',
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
  '${HASH_A}',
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
  '${HASH_A}',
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

test('Migration 002 & 003: Bảng sessions, auth_login_throttles, idempotency_keys, UNIQUE(post_id,page_id,is_dry_run), default false permissions & CHECKs hoạt động đúng', () => {
  // 1. Kiểm tra index sessions: đã bỏ idx_sessions_active_token, có idx_sessions_expires_at và idx_sessions_active_user
  const sessionIdx = queryJson(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'sessions'
    ORDER BY indexname ASC
  `).map((r) => r.indexname);

  assert.equal(sessionIdx.includes('idx_sessions_active_token'), false);
  assert.equal(sessionIdx.includes('idx_sessions_expires_at'), true);
  assert.equal(sessionIdx.includes('idx_sessions_active_user'), true);

  // 2. Kiểm tra email chữ hoa bị chặn bởi chk_users_email_lowercase
  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
INSERT INTO users (email, password_hash, full_name, role)
VALUES ('AdminUpper@Test.Local', 'hash', 'Admin', 'admin');
COMMIT;
`),
    /violates check constraint "chk_users_email_lowercase"/
  );

  // 3. Kiểm tra idempotency_keys: chặn status_code = 500 hoặc cặp (status_code, response_body) lệch NULL
  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
INSERT INTO users (id, email, password_hash, full_name, role)
VALUES ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin');

INSERT INTO idempotency_keys (key_hash, user_id, endpoint, request_hash, response_body, status_code, expires_at)
VALUES ('${HASH_A}', '00000000-0000-0000-0000-000000000001', 'POST /api/v1/posts', '${HASH_B}', '{"error":"500"}'::jsonb, 500, NOW() + INTERVAL '1 hour');
COMMIT;
`),
    /violates check constraint "chk_idempotency_response_status_pair"/
  );

  // 4. Kiểm tra:
  // - user_page_permissions mặc định cả 4 cờ là FALSE
  // - recurring_schedules.is_dry_run mặc định TRUE
  // - post_targets cho phép 1 dòng dry-run (TRUE) và 1 dòng đăng thật (FALSE) cho cùng (post_id, page_id)
  const out = execFileSync(
    'psql',
    ['-d', DB_NAME, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'],
    {
      encoding: 'utf8',
      input: `
BEGIN;
INSERT INTO users (id, email, password_hash, full_name, role)
VALUES
  ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin'),
  ('00000000-0000-0000-0000-000000000002', 'sub@test.local', 'hash', 'Sub', 'sub_user');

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

INSERT INTO user_page_permissions (user_id, page_id)
VALUES ('00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000020');

INSERT INTO recurring_schedules (id, created_by, title, post_type, base_message, frequency, time_of_day)
VALUES ('00000000-0000-0000-0000-000000000050', '00000000-0000-0000-0000-000000000001', 'Daily Morning', 'text', 'Chao buoi sang', 'daily', '08:00:00');

INSERT INTO posts (id, author_id, post_type, base_message, status)
VALUES ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000001', 'text', 'Hello', 'completed');

-- Cùng (post_id, page_id) nhưng 1 dòng is_dry_run = TRUE và 1 dòng is_dry_run = FALSE -> không đụng UNIQUE
INSERT INTO post_targets (
  post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id
) VALUES
  ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000020', 'Hello', '${HASH_C}', 'published', 'idem_dry_same_post', TRUE, NULL),
  ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000020', 'Hello', '${HASH_D}', 'published', 'idem_real_same_post', FALSE, 'page_100_post_real');

-- Kiểm tra sessions không cần lưu csrf_token_hash thô và auth_login_throttles
INSERT INTO sessions (user_id, token_hash, csrf_token_hash, expires_at, ip, user_agent)
VALUES ('00000000-0000-0000-0000-000000000001', '${HASH_A}', NULL, NOW() + INTERVAL '8 hours', '127.0.0.1', 'Mozilla/5.0');

INSERT INTO auth_login_throttles (bucket_key, attempt_count, window_expires_at)
VALUES ('ip_email:127.0.0.1:${HASH_B}', 1, NOW() + INTERVAL '15 minutes');

SELECT json_build_object(
  'perm', (
    SELECT json_build_object(
      'c', can_create_post,
      's', can_schedule_post,
      'p', can_publish_now,
      'i', can_view_insights
    )
    FROM user_page_permissions
    WHERE user_id = '00000000-0000-0000-0000-000000000002'
  ),
  'recurring_dry_run', (
    SELECT is_dry_run FROM recurring_schedules WHERE id = '00000000-0000-0000-0000-000000000050'
  ),
  'targets_count', (
    SELECT count(*) FROM post_targets WHERE post_id = '00000000-0000-0000-0000-000000000100'
  )
);

ROLLBACK;
`,
    }
  ).trim();

  const jsonLine = out.split('\n').find((line) => line.startsWith('{'));
  const parsed = JSON.parse(jsonLine);
  assert.deepEqual(parsed.perm, { c: false, s: false, p: false, i: false });
  assert.equal(parsed.recurring_dry_run, true);
  assert.equal(parsed.targets_count, 2);
});

test('Migration 004: bucket_key VARCHAR(160), index lưu giữ sessions đã revoked & webhook_events failed, chặn lưu 500/429 ở idempotency_keys và bắt lỗi 23505 khi đổi is_dry_run TRUE->FALSE trùng', () => {
  // 1. Kiểm tra độ dài cột auth_login_throttles.bucket_key = 160
  const colRows = queryJson(`
    SELECT character_maximum_length
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'auth_login_throttles'
      AND column_name = 'bucket_key'
  `);
  assert.equal(colRows.length, 1);
  assert.equal(colRows[0].character_maximum_length, 160);

  // 2. Kiểm tra chỉ mục lưu giữ idx_sessions_revoked_at và idx_webhook_events_cleanup_expires (bao gồm 'failed')
  const retentionIdx = queryJson(`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname IN ('idx_sessions_revoked_at', 'idx_webhook_events_cleanup_expires')
    ORDER BY indexname ASC
  `);
  assert.equal(retentionIdx.length, 2);
  assert.equal(retentionIdx[0].indexname, 'idx_sessions_revoked_at');
  assert.match(retentionIdx[0].indexdef, /WHERE\s*\(revoked_at\s+IS\s+NOT\s+NULL\)/i);
  assert.equal(retentionIdx[1].indexname, 'idx_webhook_events_cleanup_expires');
  assert.match(retentionIdx[1].indexdef, /'failed'/i);

  // 3. Kiểm tra idempotency_keys từ chối lưu status_code = 500 và 429, nhưng cho phép 201 và 409
  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
INSERT INTO users (id, email, password_hash, full_name, role)
VALUES ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin');

INSERT INTO idempotency_keys (key_hash, user_id, endpoint, request_hash, response_body, status_code, expires_at)
VALUES ('${HASH_A}', '00000000-0000-0000-0000-000000000001', 'POST /api/v1/posts', '${HASH_B}', '{"ok":false,"error":{"code":"INTERNAL_ERROR"}}'::jsonb, 500, NOW() + INTERVAL '1 hour');
COMMIT;
`),
    /violates check constraint "chk_idempotency_response_status_pair"/
  );

  assert.throws(
    () =>
      execSqlBlock(`
BEGIN;
INSERT INTO users (id, email, password_hash, full_name, role)
VALUES ('00000000-0000-0000-0000-000000000001', 'admin@test.local', 'hash', 'Admin', 'admin');

INSERT INTO idempotency_keys (key_hash, user_id, endpoint, request_hash, response_body, status_code, expires_at)
VALUES ('${HASH_A}', '00000000-0000-0000-0000-000000000001', 'POST /api/v1/posts', '${HASH_B}', '{"ok":false,"error":{"code":"RATE_LIMITED"}}'::jsonb, 429, NOW() + INTERVAL '1 hour');
COMMIT;
`),
    /violates check constraint "chk_idempotency_response_status_pair"/
  );

  // 4. Kiểm tra lỗi 23505 (uq_post_targets_post_page_dry_run) khi Worker đổi is_dry_run TRUE -> FALSE trùng với dòng FALSE đã có
  assert.throws(
    () =>
      execSqlBlock(`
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
VALUES ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000001', 'text', 'Hello', 'scheduled');

INSERT INTO post_targets (
  id, post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id
) VALUES
  ('00000000-0000-0000-0000-000000000401', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000020', 'Hello', '${HASH_A}', 'published', 'idem_real_existing', FALSE, 'page_100_real_1'),
  ('00000000-0000-0000-0000-000000000402', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000020', 'Hello', '${HASH_B}', 'scheduled', 'idem_scheduled_dry', TRUE, NULL);

-- Khi Worker cố chuyển dòng 402 từ is_dry_run TRUE -> FALSE sẽ đụng UNIQUE (23505)
UPDATE post_targets
SET status = 'publishing', is_dry_run = FALSE
WHERE id = '00000000-0000-0000-0000-000000000402';
COMMIT;
`),
    /duplicate key value violates unique constraint "uq_post_targets_post_page_dry_run"/
  );

  // 5. Kiểm tra đường xử lý lỗi 23505 đầy đủ (Migration 005):
  // Khi dòng dry-run (402) cố đổi sang is_dry_run = FALSE và gặp lỗi 23505,
  // sau khi khôi phục khỏi câu lệnh lỗi (qua EXCEPTION block / SAVEPOINT hoặc ngoài transaction lỗi),
  // câu UPDATE riêng hủy đúng dòng dry-run (402) với last_error_code = NULL (INTEGER),
  // last_error_category = 'DUPLICATE_REAL_TARGET', giữ nguyên dòng đăng thật (401).
  const recoveryOut = execFileSync(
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
VALUES ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000001', 'text', 'Hello', 'scheduled');

INSERT INTO post_targets (
  id, post_id, page_id, rendered_message, content_hash, status, idempotency_key, is_dry_run, fb_post_id
) VALUES
  ('00000000-0000-0000-0000-000000000401', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000020', 'Hello', '${HASH_A}', 'published', 'idem_real_existing', FALSE, 'page_100_real_1'),
  ('00000000-0000-0000-0000-000000000402', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000020', 'Hello', '${HASH_B}', 'scheduled', 'idem_scheduled_dry', TRUE, NULL);

-- Mô phỏng subtransaction / SAVEPOINT của Worker khi bắt lỗi 23505 (unique_violation)
DO $$
BEGIN
  BEGIN
    UPDATE post_targets
    SET status = 'publishing', is_dry_run = FALSE
    WHERE id = '00000000-0000-0000-0000-000000000402';
  EXCEPTION WHEN unique_violation THEN
    -- Chạy câu UPDATE riêng sau khi rollback subtransaction để hủy đúng dòng dry-run (402)
    UPDATE post_targets
    SET status = 'cancelled',
        last_error_code = NULL,
        last_error_subcode = NULL,
        last_error_category = 'DUPLICATE_REAL_TARGET',
        last_error_message = 'Dòng dry-run cố chuyển sang is_dry_run=FALSE nhưng bản ghi đăng thật đã tồn tại (23505)',
        updated_at = NOW()
    WHERE id = '00000000-0000-0000-0000-000000000402'
      AND is_dry_run = TRUE;
  END;
END $$;

SELECT json_build_object(
  'real_row', (
    SELECT json_build_object('status', status, 'is_dry_run', is_dry_run, 'fb_post_id', fb_post_id)
    FROM post_targets WHERE id = '00000000-0000-0000-0000-000000000401'
  ),
  'cancelled_dry_row', (
    SELECT json_build_object(
      'status', status,
      'is_dry_run', is_dry_run,
      'last_error_code', last_error_code,
      'last_error_category', last_error_category
    )
    FROM post_targets WHERE id = '00000000-0000-0000-0000-000000000402'
  )
);

ROLLBACK;
`,
    }
  ).trim();

  const recoveryJsonLine = recoveryOut.split('\n').find((line) => line.startsWith('{'));
  const recoveryParsed = JSON.parse(recoveryJsonLine);
  assert.deepEqual(recoveryParsed.real_row, {
    status: 'published',
    is_dry_run: false,
    fb_post_id: 'page_100_real_1',
  });
  assert.deepEqual(recoveryParsed.cancelled_dry_row, {
    status: 'cancelled',
    is_dry_run: true,
    last_error_code: null,
    last_error_category: 'DUPLICATE_REAL_TARGET',
  });
});
