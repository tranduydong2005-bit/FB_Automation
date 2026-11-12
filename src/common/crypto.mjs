/**
 * Tiện ích mật mã dùng chung:
 * - Mã hóa / giải mã token Meta bằng AES-256-GCM (IV 12 bytes, AuthTag 16 bytes) + hỗ trợ Key Rotation qua `ENCRYPTION_KEYS_JSON`.
 * - SHA-256 hex (token phiên, oauth state, ip_email bucket) và HMAC-SHA256 hex (`appsecret_proof`).
 */

import crypto from 'node:crypto';

const GCM_ALGORITHM = 'aes-256-gcm';
const GCM_IV_BYTES = 12;
const GCM_AUTH_TAG_BYTES = 16;

function resolveKeyBuffer(encryptionKeysConfig, keyId) {
  if (!encryptionKeysConfig || !encryptionKeysConfig.keys || !keyId) {
    throw new Error('Cấu hình khóa mã hóa ENCRYPTION_KEYS_JSON không hợp lệ');
  }
  const hexKey = encryptionKeysConfig.keys[keyId];
  if (typeof hexKey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hexKey)) {
    throw new Error(`Không tìm thấy khóa mã hóa hợp lệ cho key_id="${keyId}"`);
  }
  return Buffer.from(hexKey, 'hex');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function hmacSha256Hex(secret, value) {
  return crypto
    .createHmac('sha256', String(secret))
    .update(String(value), 'utf8')
    .digest('hex');
}

export function generateOpaqueToken(numBytes = 32) {
  return crypto.randomBytes(numBytes).toString('base64url');
}

function toByteBuffer(value) {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (typeof value === 'string') {
    return Buffer.from(value, 'base64');
  }
  return Buffer.from(value);
}

/**
 * Mã hóa chuỗi token thô bằng AES-256-GCM với `currentKeyId` trong `ENCRYPTION_KEYS_JSON`.
 * Trả về chuỗi base64 chuẩn `TEXT` / `VARCHAR(64)` cho PostgreSQL: `{ ciphertext, keyId, iv, authTag }`.
 */
export function encryptToken(plaintext, encryptionKeysConfig) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('Token cần mã hóa phải là chuỗi không rỗng');
  }
  const keyId = encryptionKeysConfig?.currentKeyId;
  const keyBuf = resolveKeyBuffer(encryptionKeysConfig, keyId);
  const iv = crypto.randomBytes(GCM_IV_BYTES);

  const cipher = crypto.createCipheriv(GCM_ALGORITHM, keyBuf, iv, {
    authTagLength: GCM_AUTH_TAG_BYTES,
  });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: ciphertext.toString('base64'),
    keyId,
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
  };
}

/**
 * Giải mã token đã lưu theo đúng `keyId` (`encryption_key_id`) trong `ENCRYPTION_KEYS_JSON`
 * để hỗ trợ xoay khóa an toàn mà không làm hỏng dữ liệu cũ.
 */
export function decryptToken(
  { ciphertext, keyId, iv, authTag },
  encryptionKeysConfig
) {
  const keyBuf = resolveKeyBuffer(encryptionKeysConfig, keyId);
  const ciphertextBuf = toByteBuffer(ciphertext);
  const ivBuf = toByteBuffer(iv);
  const authTagBuf = toByteBuffer(authTag);

  if (ivBuf.length !== GCM_IV_BYTES) {
    throw new Error('Độ dài IV AES-256-GCM không hợp lệ (bắt buộc 12 bytes)');
  }
  if (authTagBuf.length !== GCM_AUTH_TAG_BYTES) {
    throw new Error('Độ dài AuthTag AES-256-GCM không hợp lệ (bắt buộc 16 bytes)');
  }

  const decipher = crypto.createDecipheriv(GCM_ALGORITHM, keyBuf, ivBuf, {
    authTagLength: GCM_AUTH_TAG_BYTES,
  });
  decipher.setAuthTag(authTagBuf);

  const plainBuf = Buffer.concat([decipher.update(ciphertextBuf), decipher.final()]);
  return plainBuf.toString('utf8');
}
