#!/usr/bin/env node
/**
 * Script tạo hoặc cập nhật tài khoản Admin đầu tiên (`scripts/seed-admin.mjs`)
 * - TUYỆT ĐỐI KHÔNG nhận mật khẩu qua `process.argv` (chống lộ mật khẩu trên `ps aux` / shell history).
 * - Nhận mật khẩu qua prompt ẩn (masked interactive TTY prompt) hoặc stdin pipe khi không phải TTY.
 * - Băm mật khẩu bằng `crypto.scrypt` (Node.js built-in), chuẩn hóa `email = lower(btrim(email))`.
 * - Không bao giờ in hay ghi log mật khẩu hoặc `DATABASE_URL`.
 */

import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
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

export function hashPasswordScrypt(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return `scrypt$16384$8$1$${salt}$${derivedKey.toString('hex')}`;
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

async function main() {
  try {
    assertNoPasswordInArgv(process.argv.slice(2));

    const rawEmail =
      process.env.ADMIN_EMAIL || (await promptLine('Nhập email Admin: '));
    const email = String(rawEmail || '')
      .trim()
      .toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('Email Admin không hợp lệ.');
    }

    const fullName =
      (process.env.ADMIN_FULL_NAME || (await promptLine('Nhập họ tên Admin: '))).trim() ||
      'System Administrator';

    const password = await promptHiddenPassword('Nhập mật khẩu Admin (ẩn): ');
    validateAdminPassword(password);

    const passwordHash = hashPasswordScrypt(password);

    const client = new Client({
      connectionString: process.env.DATABASE_URL,
      database: process.env.PGDATABASE,
    });

    await client.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role, is_active)
         VALUES ($1, $2, $3, 'admin', TRUE)
         ON CONFLICT (email) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             full_name = EXCLUDED.full_name,
             role = 'admin',
             is_active = TRUE,
             failed_login_attempts = 0,
             locked_until = NULL,
             updated_at = NOW()
         RETURNING id, email, role`,
        [email, passwordHash, fullName]
      );
      await client.query(
        `UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
        [res.rows[0].id]
      );
      await client.query('COMMIT');
      console.log(
        `[seed-admin] Đã khởi tạo/cập nhật tài khoản Admin thành công (id=${res.rows[0].id}, email=${res.rows[0].email}).`
      );
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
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
