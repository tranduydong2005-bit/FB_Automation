/**
 * Quản lý kết nối PostgreSQL (`pg@8.23.1`)
 * - Dùng chung 1 pg.Pool cho mỗi tiến trình (API Server: DB_POOL_MAX_API, Worker: DB_POOL_MAX_WORKER).
 * - Cung cấp adapter `createPgBossDbAdapter(pool)` cho pg-boss@12.38.2 (hỗ trợ cả executeSql và beginTransaction).
 * - Không bao giờ in hay ghi log DATABASE_URL hoặc mật khẩu.
 */

import pg from 'pg';
import { logger, redactString } from '../common/logger.mjs';

const { Pool } = pg;

export function createDbPool({
  connectionString,
  max = 10,
  idleTimeoutMillis = 30000,
  connectionTimeoutMillis = 5000,
  applicationName = 'fb_automation',
}) {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    application_name: applicationName,
  });

  pool.on('error', (err) => {
    logger.error('PostgreSQL pool idle client error', {
      error: redactString(err?.message || 'Unknown pool error'),
      code: err?.code,
    });
  });

  return pool;
}

/**
 * Thực thi hàm callback bên trong một DB transaction (`BEGIN ... COMMIT / ROLLBACK`),
 * đồng thời truyền vào `txDb = { executeSql }` để dùng chung với `pg-boss` (`boss.send(..., { db: txDb })`).
 */
export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const txDb = {
      executeSql: (text, values) => client.query(text, values),
    };
    const result = await fn(client, txDb);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Bỏ qua lỗi rollback phụ để giữ nguyên lỗi gốc
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Tạo adapter chuẩn `IDatabase` cho `pg-boss@12.38.2` từ một `pg.Pool`.
 */
export function createPgBossDbAdapter(pool) {
  return {
    executeSql: (text, values) => pool.query(text, values),
  };
}
