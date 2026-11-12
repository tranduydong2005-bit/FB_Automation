#!/usr/bin/env node
/**
 * Công cụ Migration SQL có bảng theo dõi phiên bản (`schema_migrations`)
 * - Tự động bọc mỗi file migration trong một database transaction (`BEGIN ... COMMIT`).
 * - Sử dụng `pg_advisory_xact_lock` để tránh race condition khi nhiều tiến trình chạy cùng lúc.
 * - Lưu SHA-256 checksum của file `.sql` để phát hiện nếu migration đã chạy bị sửa đổi ngoài ý muốn.
 * - Tương thích linh hoạt: ưu tiên dùng driver `pg` (nếu đã cài trong `node_modules`),
 *   và fallback sang `psql` CLI (với `ON_ERROR_STOP=1`) khi chưa cài `node_modules`.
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

const ENSURE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(128) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  checksum VARCHAR(64) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  execution_time_ms INTEGER NOT NULL DEFAULT 0
);
`;

function computeChecksum(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Tạo adapter kết nối DB: ưu tiên `pg` nếu đã cài, fallback sang `psql` CLI.
 */
async function createDbAdapter(databaseName = process.env.PGDATABASE || 'fb_automation') {
  try {
    const pgModule = await import('pg');
    const Client = pgModule.default?.Client || pgModule.Client;
    const client = new Client({
      connectionString: process.env.DATABASE_URL,
      database: process.env.DATABASE_URL ? undefined : databaseName,
    });
    await client.connect();
    return {
      mode: 'pg-driver',
      async execSql(sql) {
        await client.query(sql);
      },
      async queryRows(sql) {
        const res = await client.query(sql);
        return res.rows;
      },
      async close() {
        await client.end();
      },
    };
  } catch {
    const baseArgs = process.env.DATABASE_URL
      ? [process.env.DATABASE_URL, '-X', '-q', '-v', 'ON_ERROR_STOP=1']
      : ['-d', databaseName, '-X', '-q', '-v', 'ON_ERROR_STOP=1'];

    return {
      mode: 'psql-cli',
      async execSql(sql) {
        execFileSync('psql', baseArgs, {
          input: sql,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      },
      async queryRows(sql) {
        const wrapped = `SELECT COALESCE(json_agg(t), '[]'::json) FROM (${sql.replace(/;\s*$/, '')}) t;`;
        const out = execFileSync('psql', [...baseArgs, '-t', '-A', '-c', wrapped], {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        }).trim();
        return out ? JSON.parse(out) : [];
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
  const db = await createDbAdapter(options.database);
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
      console.error(`[migrate:${action}] LỖI:`, err.message);
      process.exit(1);
    });
}
