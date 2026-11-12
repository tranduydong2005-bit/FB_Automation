/**
 * Tiện ích băm và xác minh mật khẩu bằng `crypto.scrypt`
 * - Mặc định N=32768, r=8, p=1, keylen=64, maxmem=64 MiB (vượt ngưỡng 32 MiB mặc định của OpenSSL).
 * - Lưu tham số `scrypt$N$r$p$salt$hash` ngay trong chuỗi để khi xác minh luôn đọc đúng N, r, p đã lưu.
 */

import crypto from 'node:crypto';

export const SCRYPT_DEFAULTS = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
  keylen: 64,
});

export function hashPasswordScrypt(password, params = SCRYPT_DEFAULTS) {
  const N = Number(params.N ?? SCRYPT_DEFAULTS.N);
  const r = Number(params.r ?? SCRYPT_DEFAULTS.r);
  const p = Number(params.p ?? SCRYPT_DEFAULTS.p);
  const keylen = Number(params.keylen ?? SCRYPT_DEFAULTS.keylen);
  const maxmem = Math.max(64 * 1024 * 1024, 256 * N * r);

  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, keylen, {
    N,
    r,
    p,
    maxmem,
  });
  return `scrypt$${N}$${r}$${p}$${salt}$${derivedKey.toString('hex')}`;
}

export function verifyPasswordScrypt(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }

  const N = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  const salt = parts[4];
  const expectedHex = parts[5];

  if (
    !Number.isInteger(N) ||
    N < 1024 ||
    !Number.isInteger(r) ||
    r < 1 ||
    !Number.isInteger(p) ||
    p < 1 ||
    !salt ||
    !/^[0-9a-f]+$/i.test(expectedHex)
  ) {
    return false;
  }

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const maxmem = Math.max(64 * 1024 * 1024, 256 * N * r);
  const derivedBuf = crypto.scryptSync(password, salt, expectedBuf.length, {
    N,
    r,
    p,
    maxmem,
  });

  if (derivedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(derivedBuf, expectedBuf);
}
