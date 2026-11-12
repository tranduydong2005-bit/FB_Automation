/**
 * Định dạng lỗi & phản hồi thống nhất trên toàn bộ REST API
 * - Mọi phản hồi JSON đều bắt buộc có: ok, dry_run, request_id.
 * - Khi lỗi: { ok: false, dry_run, request_id, error: { code, message, details? } }
 * - Không bao giờ lộ stack trace hay chuỗi nhạy cảm ra phản hồi HTTP.
 */

import { redactSensitiveData, redactString } from './logger.mjs';

export class AppError extends Error {
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function computeEffectiveDryRun(serverDryRun, requestDryRun = false) {
  return Boolean(serverDryRun === true || requestDryRun === true);
}

export function buildSuccessBody({ dryRun, requestId, data, meta }) {
  const payload = {
    ok: true,
    dry_run: Boolean(dryRun),
    request_id: requestId,
    data,
  };
  if (meta !== undefined) {
    payload.meta = meta;
  }
  return payload;
}

export function buildErrorBody({ dryRun, requestId, code, message, details }) {
  const errObj = {
    code: String(code || 'INTERNAL_SERVER_ERROR'),
    message: redactString(String(message || 'Đã xảy ra lỗi không xác định')),
  };
  if (details !== undefined) {
    errObj.details = redactSensitiveData(details);
  }
  return {
    ok: false,
    dry_run: Boolean(dryRun),
    request_id: requestId,
    error: errObj,
  };
}
