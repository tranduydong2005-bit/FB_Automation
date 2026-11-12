/**
 * Hạ tầng Idempotency-Key (`src/common/idempotency.mjs`)
 * - Cưỡng bức danh sách mã HTTP được phép lưu: chỉ 2xx và 400, 403, 404, 409, 422 (khớp CHECK DB).
 * - Các mã khác (401, 413, 429, 5xx) KHÔNG bao giờ lưu: mở khóa ngay để client retry an toàn.
 * - Chiếm khóa nguyên tử bằng `INSERT ... ON CONFLICT ... WHERE expires_at <= NOW() OR (response_body IS NULL AND locked_until <= NOW())`.
 * - Khi replay: kiểm tra lại quyền Page hiện tại + user `is_active`, dựng DTO mới nhất từ DB, trả header `Idempotent-Replayed: true`.
 */

import { z } from 'zod';
import { sha256Hex } from './crypto.mjs';
import { AppError } from './errors.mjs';

export const IdempotencyKeyHeaderSchema = z
  .string({ required_error: 'Bắt buộc có header Idempotency-Key' })
  .trim()
  .min(8, 'Idempotency-Key tối thiểu 8 ký tự')
  .max(128, 'Idempotency-Key tối đa 128 ký tự')
  .regex(/^[A-Za-z0-9_.:-]+$/, 'Idempotency-Key chỉ chứa chữ, số và ký tự _ . : -');

const CACHEABLE_ERROR_STATUSES = new Set([400, 403, 404, 409, 422]);

export function isCacheableIdempotencyStatus(statusCode) {
  return (
    (statusCode >= 200 && statusCode <= 299) ||
    CACHEABLE_ERROR_STATUSES.has(statusCode)
  );
}

/**
 * Chuẩn hóa JSON xác định (deterministic canonical JSON) để tính `request_hash` chính xác bất kể thứ tự key.
 */
export function canonicalJson(value) {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
    .join(',')}}`;
}

export function extractAndValidateIdempotencyKey(req) {
  const raw = req.headers['idempotency-key'];
  const parsed = IdempotencyKeyHeaderSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      parsed.error.issues.map((i) => i.message).join('; ')
    );
  }
  return parsed.data;
}

export function computeTargetIdempotencyKey(userId, keyHash, pageId) {
  return sha256Hex(`${userId}|${keyHash}|${pageId}`);
}

export async function runWithIdempotency({
  dbPool,
  userId,
  endpoint,
  rawKey,
  requestPayload,
  execute,
  onReplay,
}) {
  const keyHash = sha256Hex(rawKey);
  const requestHash = sha256Hex(canonicalJson(requestPayload));

  // 1. Chiếm khóa hoặc thu hồi khóa đã hết hạn / in-flight quá hạn
  const claimRes = await dbPool.query(
    `INSERT INTO idempotency_keys (
       key_hash, user_id, endpoint, request_hash, response_body, status_code, locked_at, locked_until, expires_at
     ) VALUES ($1, $2, $3, $4, NULL, NULL, NOW(), NOW() + INTERVAL '2 minutes', NOW() + INTERVAL '24 hours')
     ON CONFLICT (user_id, endpoint, key_hash) DO UPDATE
     SET request_hash = EXCLUDED.request_hash,
         response_body = NULL,
         status_code = NULL,
         locked_at = NOW(),
         locked_until = NOW() + INTERVAL '2 minutes',
         created_at = NOW(),
         expires_at = EXCLUDED.expires_at
     WHERE idempotency_keys.expires_at <= NOW()
        OR (idempotency_keys.response_body IS NULL AND idempotency_keys.locked_until <= NOW())
     RETURNING key_hash`,
    [keyHash, userId, endpoint, requestHash]
  );

  if (claimRes.rowCount === 0) {
    // Không chiếm được khóa -> đang tồn tại bản ghi còn hạn
    const existingRes = await dbPool.query(
      `SELECT request_hash, response_body, status_code, locked_until, expires_at
       FROM idempotency_keys
       WHERE user_id = $1 AND endpoint = $2 AND key_hash = $3
       LIMIT 1`,
      [userId, endpoint, keyHash]
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Trạng thái Idempotency-Key đang thay đổi, vui lòng thử lại');
    }
    if (existing.request_hash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key đã được sử dụng cho một nội dung request khác'
      );
    }
    if (existing.response_body === null || existing.status_code === null) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Request cùng Idempotency-Key đang được xử lý'
      );
    }

    if (CACHEABLE_ERROR_STATUSES.has(existing.status_code)) {
      if (typeof onReplay === 'function') {
        await onReplay({ existing, isErrorReplay: true });
      }
      const errBody = existing.response_body;
      return {
        replayed: true,
        statusCode: existing.status_code,
        isError: true,
        error: new AppError(
          existing.status_code,
          errBody.error_code || 'IDEMPOTENCY_REPLAYED_ERROR',
          errBody.message || 'Yêu cầu thất bại',
          errBody.details
        ),
      };
    }

    const freshData = await onReplay({ existing, isErrorReplay: false });
    return {
      replayed: true,
      statusCode: existing.status_code,
      isError: false,
      data: freshData,
    };
  }

  // 2. Chúng ta đang giữ khóa in-flight -> thực thi nghiệp vụ
  try {
    const outcome = await execute({
      keyHash,
      requestHash,
      saveResponseInTx: async (client, { statusCode, summaryPayload }) => {
        if (!isCacheableIdempotencyStatus(statusCode)) {
          return;
        }
        await client.query(
          `UPDATE idempotency_keys
           SET status_code = $1,
               response_body = $2::jsonb
           WHERE user_id = $3 AND endpoint = $4 AND key_hash = $5`,
          [statusCode, JSON.stringify(summaryPayload), userId, endpoint, keyHash]
        );
      },
    });

    return {
      replayed: false,
      statusCode: outcome.statusCode || 200,
      isError: false,
      data: outcome.data,
    };
  } catch (err) {
    if (err instanceof AppError && isCacheableIdempotencyStatus(err.statusCode)) {
      const errorSummary = {
        error_code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      };
      await dbPool
        .query(
          `UPDATE idempotency_keys
           SET status_code = $1,
               response_body = $2::jsonb
           WHERE user_id = $3 AND endpoint = $4 AND key_hash = $5`,
          [err.statusCode, JSON.stringify(errorSummary), userId, endpoint, keyHash]
        )
        .catch(() => {});
    } else {
      // Tuyệt đối không lưu 401/413/429/5xx: giải phóng khóa in-flight để client retry an toàn
      await dbPool
        .query(
          `DELETE FROM idempotency_keys
           WHERE user_id = $1 AND endpoint = $2 AND key_hash = $3 AND response_body IS NULL`,
          [userId, endpoint, keyHash]
        )
        .catch(() => {});
    }
    throw err;
  }
}
