import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import {
  assertTestDatabaseAllowed,
  resolveTargetDatabaseName,
} from '../../scripts/migrate.mjs';
import { seedAdminUser } from '../../scripts/seed-admin.mjs';
import { verifyPasswordScrypt } from '../../src/common/password.mjs';

describe('DB Test: scripts/seed-admin.mjs bảo vệ chống ghi đè ngoài ý muốn & ghi audit_logs', () => {
  let pool;
  let createdUserId;
  const email = `seed_admin_${crypto.randomUUID().slice(0, 8)}@example.com`;

  before(async () => {
    const dbName = resolveTargetDatabaseName({
      database: process.env.PGDATABASE || 'fb_automation_test',
    });
    assertTestDatabaseAllowed(dbName);
    pool = new pg.Pool({ database: dbName, max: 3 });
  });

  after(async () => {
    if (pool && createdUserId) {
      await pool.query(`DELETE FROM audit_logs WHERE user_id = $1`, [createdUserId]);
      await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [createdUserId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [createdUserId]);
    }
    if (pool) {
      await pool.end();
    }
  });

  it('1. Tạo Admin mới, băm scrypt N=32768 và ghi ADMIN_SEED_CREATED vào audit_logs', async () => {
    const client = await pool.connect();
    try {
      const outcome = await seedAdminUser({
        client,
        email,
        fullName: 'Seeded Admin',
        password: 'InitialAdminPass123!',
      });
      createdUserId = outcome.user.id;
      assert.equal(outcome.action, 'created');
      assert.equal(outcome.user.email, email.toLowerCase());

      const userRow = await pool.query(`SELECT password_hash FROM users WHERE id = $1`, [createdUserId]);
      assert.ok(userRow.rows[0].password_hash.startsWith('scrypt$32768$'));
      assert.equal(verifyPasswordScrypt('InitialAdminPass123!', userRow.rows[0].password_hash), true);

      const auditRow = await pool.query(
        `SELECT action, metadata FROM audit_logs WHERE user_id = $1 ORDER BY id DESC LIMIT 1`,
        [createdUserId]
      );
      assert.equal(auditRow.rows[0].action, 'ADMIN_SEED_CREATED');
      assert.equal(auditRow.rows[0].metadata.via, 'seed-admin.mjs');
    } finally {
      client.release();
    }
  });

  it('2. Từ chối ghi đè âm thầm nếu email đã tồn tại mà không có --reset hoặc xác nhận', async () => {
    const client = await pool.connect();
    try {
      await assert.rejects(
        async () => {
          await seedAdminUser({
            client,
            email,
            fullName: 'Seeded Admin',
            password: 'AnotherAdminPass456!',
            reset: false,
            confirmReset: async () => false,
          });
        },
        /đã tồn tại/
      );

      // Mật khẩu cũ phải vẫn giữ nguyên
      const userRow = await pool.query(`SELECT password_hash FROM users WHERE id = $1`, [createdUserId]);
      assert.equal(verifyPasswordScrypt('InitialAdminPass123!', userRow.rows[0].password_hash), true);
    } finally {
      client.release();
    }
  });

  it('3. Với reset=true: cập nhật mật khẩu, mở khóa user, thu hồi toàn bộ sessions và ghi ADMIN_SEED_PASSWORD_RESET vào audit_logs', async () => {
    const sessionTokenHash = crypto.randomBytes(32).toString('hex');
    await pool.query(
      `INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '1 hour')`,
      [createdUserId, sessionTokenHash]
    );
    await pool.query(
      `UPDATE users SET failed_login_attempts = 5, locked_until = NOW() + INTERVAL '10 minutes' WHERE id = $1`,
      [createdUserId]
    );

    const client = await pool.connect();
    try {
      const outcome = await seedAdminUser({
        client,
        email,
        fullName: 'Seeded Admin Reset',
        password: 'RotatedAdminPass789!',
        reset: true,
      });
      assert.equal(outcome.action, 'reset');
      assert.equal(outcome.sessionsRevoked, 1);

      const userRow = await pool.query(
        `SELECT password_hash, failed_login_attempts, locked_until FROM users WHERE id = $1`,
        [createdUserId]
      );
      assert.equal(userRow.rows[0].failed_login_attempts, 0);
      assert.equal(userRow.rows[0].locked_until, null);
      assert.equal(verifyPasswordScrypt('RotatedAdminPass789!', userRow.rows[0].password_hash), true);

      const sessionRow = await pool.query(
        `SELECT revoked_at FROM sessions WHERE user_id = $1 AND token_hash = $2`,
        [createdUserId, sessionTokenHash]
      );
      assert.ok(sessionRow.rows[0].revoked_at !== null);

      const auditRow = await pool.query(
        `SELECT action, metadata FROM audit_logs WHERE user_id = $1 ORDER BY id DESC LIMIT 1`,
        [createdUserId]
      );
      assert.equal(auditRow.rows[0].action, 'ADMIN_SEED_PASSWORD_RESET');
      assert.equal(auditRow.rows[0].metadata.sessions_revoked, 1);
    } finally {
      client.release();
    }
  });
});
