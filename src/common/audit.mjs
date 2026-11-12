/**
 * Helper ghi nhật ký thao tác (`audit_logs`) & chuẩn hóa User-Agent / IP.
 * Mọi metadata đều đi qua `redactSensitiveData` trước khi lưu DB.
 */

import { redactSensitiveData } from './logger.mjs';

export function extractClientIp(req) {
  if (!req) return '0.0.0.0';
  return String(req.ip || req.socket?.remoteAddress || '0.0.0.0').slice(0, 64);
}

export function extractSafeUserAgent(req) {
  const ua = req?.headers?.['user-agent'];
  if (typeof ua !== 'string' || !ua.trim()) {
    return null;
  }
  return ua.trim().slice(0, 512);
}

export async function writeAuditLog(
  queryable,
  {
    userId = null,
    pageId = null,
    action,
    entityType = null,
    entityId = null,
    ipAddress = null,
    userAgent = null,
    metadata = {},
  }
) {
  const safeMetadata = redactSensitiveData(metadata || {});
  const safeUa =
    typeof userAgent === 'string' && userAgent.trim()
      ? userAgent.trim().slice(0, 512)
      : null;

  await queryable.query(
    `INSERT INTO audit_logs (
       user_id, page_id, action, entity_type, entity_id, ip_address, user_agent, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      userId,
      pageId,
      action,
      entityType,
      entityId ? String(entityId) : null,
      ipAddress,
      safeUa,
      JSON.stringify(safeMetadata),
    ]
  );
}
