#!/usr/bin/env node
/**
 * Script tạo hoặc đặt lại tài khoản Admin đầu tiên (`scripts/seed-admin.mjs`)
 * - TUYỆT ĐỐI KHÔNG nhận mật khẩu qua `process.argv` (chống lộ mật khẩu trên `ps aux` / shell history).
 * - Nhận mật khẩu qua prompt ẩn (masked interactive TTY prompt) hoặc stdin pipe khi không phải TTY.
 * - Bảo vệ chống ghi đè ngoài ý muốn: nếu email Admin đã tồn tại, bắt buộc truyền cờ `--reset`
 *   hoặc xác nhận rõ ràng (`RESET`) qua prompt trước khi cập nhật mật khẩu.
 * - Khi tạo hoặc đặt lại mật khẩu, tự động mở khóa user, thu hồi mọi phiên đang hoạt động và ghi `audit_logs`.
 * - Sử dụng `scrypt` (N=32768) từ `src/common/password.mjs`. Không bao giờ in hay ghi log mật khẩu hoặc `DATABASE_URL`.
 */

import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { hashPasswordScrypt } from '../src/common/password.mjs';
import { sanitizeDbError } from './migrate.mjs';

const { Client } = pg;

const FORBIDDEN_PASSWORD_FLAG_REGEX = /^--?(?:password|pass|pwd)(?:=|$)/i;

export function assertNoPasswordInArgv(argv = process.argv.slice(2)) {
  for (const arg of argv) {
    if (FORBIDDEN_PASSWORD_FLAG_REGEX.test(String(arg))) {
      throw new Error(
        'Bảo mật: Không được phép truyền mật khẩu qua tham số dòng lệnh (argv). Hãy nhập qua prompt ẩn.'
      );
    }
  }
}

export function validateAdminPassword(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) {
    throw new Error('Mật khẩu Admin phải có độ dài từ 10 đến 128 ký tự.');
  }
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
    throw new Error('Mật khẩu Admin phải chứa ít nhất 1 chữ hoa, 1 chữ thường và 1 chữ số.');
  }
}

export function promptLine(questionText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(questionText, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export function promptHiddenPassword(questionText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        data += chunk;
      });
      process.stdin.on('end', () => {
        resolve(data.split(/\r?\n/)[0].trim());
      });
      process.stdin.on('error', reject);
      return;
    }

    process.stdout.write(questionText);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let password = '';
    const onData = (char) => {
      const code = char.charCodeAt(0);
      if (char === '\r' || char === '\n' || char === '\u0004') {
        stdin.setRawMode(Boolean(wasRaw));
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(password);
      } else if (code === 3) {
        stdin.setRawMode(Boolean(wasRaw));
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        reject(new Error('Đã hủy nhập mật khẩu (Ctrl+C).'));
      } else if (code === 127 || code === 8) {
        if (password.length > 0) {
          password = password.slice(0, -1);
        }
      } else {
        password += char;
      }
    };

    stdin.on('data', onData);
  });
}

/**
 * Thực thi seed/reset tài khoản Admin trong một transaction kèm ghi `audit_logs`.
 */
export async function seedAdminUser({
  client,
  email,
  fullName,
  password,
  reset = false,
  confirmReset = null,
}) {
  const normalizedEmail = String(email || '')
    .trim()
    .toLowerCase();
  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw new Error('Email Admin không hợp lệ.');
  }
  validateAdminPassword(password);

  const passwordHash = hashPasswordScrypt(password);

  await client.query('BEGIN');
  try {
    const existingRes = await client.query(
      `SELECT id, email, role, is_active FROM users WHERE email = $1 FOR UPDATE`,
      [normalizedEmail]
    );

    if (existingRes.rowCount > 0) {
      const existing = existingRes.rows[0];
      let confirmed = Boolean(reset);
      if (!confirmed && typeof confirmReset === 'function') {
        confirmed = Boolean(await confirmReset(existing));
      }
      if (!confirmed) {
        throw new Error(
          `Tài khoản "${normalizedEmail}" đã tồn tại. Dùng cờ --reset (hoặc xác nhận thủ công) để đặt lại mật khẩu Admin.`
        );
      }

      const updateRes = await client.query(
        `UPDATE users
         SET password_hash = $2,
             full_name = $3,
             role = 'admin',
             is_active = TRUE,
             failed_login_attempts = 0,
             last_failed_login_at = NULL,
             locked_until = NULL,
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, email, role`,
        [existing.id, passwordHash, fullName]
      );

      const revokeRes = await client.query(
        `UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
        [existing.id]
      );

      await client.query(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, metadata)
         VALUES ($1, 'ADMIN_SEED_PASSWORD_RESET', 'user', $2, $3::jsonb)`,
        [
          existing.id,
          existing.id,
          JSON.stringify({
            via: 'seed-admin.mjs',
            previous_role: existing.role,
            sessions_revoked: revokeRes.rowCount,
          }),
        ]
      );

      await client.query('COMMIT');
      return {
        action: 'reset',
        user: updateRes.rows[0],
        sessionsRevoked: revokeRes.rowCount,
      };
    }

    const insertRes = await client.query(
      `INSERT INTO users (email, password_hash, full_name, role, is_active)
       VALUES ($1, $2, $3, 'admin', TRUE)
       RETURNING id, email, role`,
      [normalizedEmail, passwordHash, fullName]
    );
    const createdUser = insertRes.rows[0];

    await client.query(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'ADMIN_SEED_CREATED', 'user', $2, $3::jsonb)`,
      [
        createdUser.id,
        createdUser.id,
        JSON.stringify({
          via: 'seed-admin.mjs',
          role: 'admin',
        }),
      ]
    );

    await client.query('COMMIT');
    return {
      action: 'created',
      user: createdUser,
      sessionsRevoked: 0,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

async function main() {
  try {
    const argv = process.argv.slice(2);
    assertNoPasswordInArgv(argv);
    const resetFlag = argv.includes('--reset');

    const rawEmail =
      process.env.ADMIN_EMAIL || (await promptLine('Nhập email Admin: '));
    const fullName =
      (process.env.ADMIN_FULL_NAME || (await promptLine('Nhập họ tên Admin: '))).trim() ||
      'System Administrator';
    const password = await promptHiddenPassword('Nhập mật khẩu Admin (ẩn): ');

    const client = new Client({
      connectionString: process.env.DATABASE_URL,
      database: process.env.PGDATABASE,
    });

    await client.connect();
    try {
      const outcome = await seedAdminUser({
        client,
        email: rawEmail,
        fullName,
        password,
        reset: resetFlag,
        confirmReset: async (existing) => {
          if (!process.stdin.isTTY) {
            return false;
          }
          const answer = await promptLine(
            `CẢNH BÁO: Tài khoản ${existing.email} (role=${existing.role}) đã tồn tại. Gõ "RESET" để xác nhận đặt lại mật khẩu và thu hồi toàn bộ phiên: `
          );
          return answer === 'RESET';
        },
      });
      console.log(
        `[seed-admin] ${outcome.action === 'reset' ? 'Đặt lại mật khẩu Admin' : 'Tạo tài khoản Admin mới'} thành công (id=${outcome.user.id}, email=${outcome.user.email}).`
      );
    } finally {
      await client.end().catch(() => {});
    }
  } catch (err) {
    console.error(`[seed-admin] Lỗi: ${sanitizeDbError(err?.message || err)}`);
    process.exit(1);
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  main();
}
