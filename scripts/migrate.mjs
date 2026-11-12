#!/usr/bin/env node
/**
 * Công cụ Migration SQL có bảng theo dõi phiên bản (`schema_migrations`)
 * - Tự động bọc mỗi file migration trong một database transaction (`BEGIN ... COMMIT`).
 * - Sử dụng `pg_advisory_xact_lock` để tránh race condition khi nhiều tiến trình chạy cùng lúc.
 * - Lưu SHA-256 checksum của file `.sql` để phát hiện nếu migration đã chạy bị sửa đổi ngoài ý muốn.
 * - Chốt bảo vệ an toàn: Lệnh `down` (rollback) và bộ test chỉ được phép chạy trên database
 *   có tên kết thúc bằng `_test` (ví dụ `fb_automation_test`) và bị từ chối tuyệt đối khi `NODE_ENV=production`.
 * - Bảo mật log: Tuyệt đối không in hoặc ghi log `DATABASE_URL`, mật khẩu hay chuỗi kết nối nhạy cảm.
 * - Driver PostgreSQL ghim phiên bản chính xác: `pg@8.23.1` (sẽ khai báo cứng trong package.json ở bước d;
 *   hỗ trợ fallback qua `psql` CLI khi chưa cài `node_modules`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');
const ADVISORY_LOCK_KEY = 72839401;
export const PINNED_PG_VERSION = '8.23.1';

const ENSURE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(128) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  checksum VARCHAR(64) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  execution_time_ms INTEGER NOT NULL DEFAULT 0
);
`;

/**
 * Che toàn bộ DATABASE_URL, URI kết nối và mật khẩu khỏi thông báo lỗi trước khi in/log.
 */
export function sanitizeDbError(rawMessage) {
  let msg = String(rawMessage || 'Unknown database error');
  if (process.env.DATABASE_URL) {
    msg = msg.split(process.env.DATABASE_URL).join('[REDACTED_DATABASE_URL]');
  }
  if (process.env.PGPASSWORD) {
    msg = msg.split(process.env.PGPASSWORD).join('[REDACTED_PGPASSWORD]');
  }
  msg = msg.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED_DATABASE_URL]');
  msg = msg.replace(/(password|passwd|pwd|secret|token)\s*=\s*[^\s&'";]+/gi, '$1=[REDACTED]');
  return msg;
}

/**
 * Trích xuất tên database đích từ tham số truyền vào, biến môi trường PGDATABASE hoặc DATABASE_URL
 * (không bao giờ in hay trả về toàn bộ DATABASE_URL).
 */
export function resolveTargetDatabaseName(options = {}) {
  if (options.database) {
    return String(options.database).trim();
  }
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (connectionString) {
    try {
      const parsed = new URL(connectionString);
      const dbFromPath = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')).trim();
      if (dbFromPath) {
        return dbFromPath;
      }
    } catch {
      return 'invalid_connection_url';
    }
  }
  return (process.env.PGDATABASE || 'fb_automation').trim();
}

/**
 * Ràng buộc bảo vệ: Chỉ cho phép chạy lệnh phá hủy (`down`) hoặc chạy test trên DB kết thúc bằng `_test`
 * và không phải môi trường `NODE_ENV=production`.
 */
export function assertTestDatabaseAllowed(dbName, nodeEnv = process.env.NODE_ENV) {
  if (String(nodeEnv || '').toLowerCase() === 'production') {
    throw new Error(
      'Từ chối thực thi: Không được phép chạy rollback (down) hoặc chạy test khi NODE_ENV=production.'
    );
  }
  if (!dbName || !dbName.endsWith('_test')) {
    throw new Error(
      `Từ chối thực thi: Lệnh rollback (down) và bộ test chỉ được phép chạy trên database có tên kết thúc bằng "_test" (hiện tại: "${dbName || 'unknown'}"). ` +
        `Hướng dẫn tạo DB test: createdb fb_automation_test`
    );
  }
}

function computeChecksum(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Tạo adapter kết nối DB: ưu tiên `pg@8.23.1` nếu đã cài, fallback sang `psql` CLI.
 */
async function createDbAdapter(options = {}) {
  const databaseName = resolveTargetDatabaseName(options);
  const connectionString = options.database ? undefined : process.env.DATABASE_URL;

  try {
    const pgModule = await import('pg');
    const Client = pgModule.default?.Client || pgModule.Client;
    const client = new Client({
      connectionString,
      database: connectionString ? undefined : databaseName,
    });
    await client.connect();
    return {
      mode: 'pg-driver',
      databaseName,
      async execSql(sql) {
        try {
          await client.query(sql);
        } catch (err) {
          throw new Error(sanitizeDbError(err.message));
        }
      },
      async queryRows(sql) {
        try {
          const res = await client.query(sql);
          return res.rows;
        } catch (err) {
          throw new Error(sanitizeDbError(err.message));
        }
      },
      async close() {
        await client.end();
      },
    };
  } catch {
    const baseArgs = connectionString
      ? [connectionString, '-X', '-q', '-v', 'ON_ERROR_STOP=1']
      : ['-d', databaseName, '-X', '-q', '-v', 'ON_ERROR_STOP=1'];

    return {
      mode: 'psql-cli',
      databaseName,
      async execSql(sql) {
        try {
          execFileSync('psql', baseArgs, {
            input: sql,
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch (err) {
          const stderr = err.stderr ? String(err.stderr) : err.message;
          throw new Error(sanitizeDbError(stderr));
        }
      },
      async queryRows(sql) {
        try {
          const wrapped = `SELECT COALESCE(json_agg(t), '[]'::json) FROM (${sql.replace(/;\s*$/, '')}) t;`;
          const out = execFileSync('psql', [...baseArgs, '-t', '-A', '-c', wrapped], {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
          }).trim();
          return out ? JSON.parse(out) : [];
        } catch (err) {
          const stderr = err.stderr ? String(err.stderr) : err.message;
          throw new Error(sanitizeDbError(stderr));
        }
      },
      async close() {},
    };
  }
}

function loadMigrationFiles() {
  const entries = fs.readdirSync(MIGRATIONS_DIR).sort();
  const upFiles = entries.filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'));

  return upFiles.map((filename) => {
    const match = filename.match(/^(\d+)_(.+)\.sql$/);
    if (!match) {
      throw new Error(`Tên file migration không hợp lệ: ${filename}. Cần theo mẫu <version>_<name>.sql`);
    }
    const [, version, name] = match;
    const upPath = path.join(MIGRATIONS_DIR, filename);
    const downFilename = `${version}_${name}.down.sql`;
    const downPath = path.join(MIGRATIONS_DIR, downFilename);
    const upContent = fs.readFileSync(upPath, 'utf8');

    if (/^\s*(BEGIN|COMMIT)\s*;/im.test(upContent)) {
      throw new Error(
        `File ${filename} không được chứa BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.`
      );
    }

    return {
      version,
      name,
      filename,
      upPath,
      upContent,
      checksum: computeChecksum(upContent),
      downFilename,
      downPath: fs.existsSync(downPath) ? downPath : null,
    };
  });
}

export async function runMigrations(action = 'up', options = {}) {
  const targetDbName = resolveTargetDatabaseName(options);
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;

  if (action === 'down') {
    assertTestDatabaseAllowed(targetDbName, nodeEnv);
  }

  const db = await createDbAdapter(options);
  try {
    await db.execSql(ENSURE_TABLE_SQL);
    const migrations = loadMigrationFiles();
    const appliedRows = await db.queryRows(
      `SELECT version, name, checksum, applied_at, execution_time_ms
       FROM schema_migrations
       ORDER BY version ASC`
    );
    const appliedMap = new Map(appliedRows.map((row) => [row.version, row]));

    if (action === 'status') {
      return migrations.map((m) => {
        const applied = appliedMap.get(m.version);
        return {
          version: m.version,
          name: m.name,
          status: applied ? 'applied' : 'pending',
          checksum_match: applied ? applied.checksum === m.checksum : null,
          applied_at: applied?.applied_at ?? null,
          execution_time_ms: applied?.execution_time_ms ?? null,
        };
      });
    }

    if (action === 'up') {
      const results = [];
      for (const m of migrations) {
        const existing = appliedMap.get(m.version);
        if (existing) {
          if (existing.checksum !== m.checksum) {
            throw new Error(
              `Checksum lệch ở migration đã chạy ${m.filename}: DB=${existing.checksum}, File=${m.checksum}`
            );
          }
          continue;
        }

        const txSql = `
BEGIN;
SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_KEY});
${m.upContent}
INSERT INTO schema_migrations (version, name, checksum, execution_time_ms)
VALUES (
  ${sqlLiteral(m.version)},
  ${sqlLiteral(m.name)},
  ${sqlLiteral(m.checksum)},
  GREATEST(0, ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - transaction_timestamp())) * 1000)::INTEGER)
);
COMMIT;
`;
        await db.execSql(txSql);
        results.push({ version: m.version, name: m.name, status: 'applied' });
      }
      return results;
    }

    if (action === 'down') {
      if (appliedRows.length === 0) {
        return [];
      }
      const latest = appliedRows[appliedRows.length - 1];
      const target = migrations.find((m) => m.version === latest.version);
      if (!target || !target.downPath) {
        throw new Error(`Không tìm thấy file rollback cho phiên bản ${latest.version}`);
      }
      const downContent = fs.readFileSync(target.downPath, 'utf8');
      if (/^\s*(BEGIN|COMMIT)\s*;/im.test(downContent)) {
        throw new Error(
          `File ${target.downFilename} không được chứa BEGIN/COMMIT thủ công vì công cụ migration tự bọc transaction.`
        );
      }

      const txSql = `
BEGIN;
SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_KEY});
${downContent}
DELETE FROM schema_migrations WHERE version = ${sqlLiteral(target.version)};
COMMIT;
`;
      await db.execSql(txSql);
      return [{ version: target.version, name: target.name, status: 'rolled_back' }];
    }

    throw new Error(`Hành động không hợp lệ: ${action}. Chỉ hỗ trợ: up | down | status`);
  } finally {
    await db.close();
  }
}

if (process.argv[1] === __filename) {
  const action = process.argv[2] || 'status';
  runMigrations(action)
    .then((res) => {
      console.log(JSON.stringify({ action, result: res }, null, 2));
    })
    .catch((err) => {
      console.error(`[migrate:${action}] LỖI:`, sanitizeDbError(err.message));
      process.exit(1);
    });
}
