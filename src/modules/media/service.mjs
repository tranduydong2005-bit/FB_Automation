/**
 * Service quản lý Media (`src/modules/media/service.mjs` — Bước g.1)
 * - Lưu file upload vào `MEDIA_STORAGE_DIR/YYYY/MM/<uuid>.<ext>` và lưu `storage_path` TƯƠNG ĐỐI trong DB.
 * - Hỗ trợ tải từ URL ngoài (`from-url`) với anti-SSRF nghiêm ngặt (https:// cổng 443, chặn mọi IP nội bộ/metadata/link-local IPv4 & IPv6, cấm redirect, kiểm tra magic bytes + giới hạn dung lượng theo loại).
 * - Phân quyền: `admin` thấy/quản lý toàn bộ, `sub_user` chỉ quản lý media do chính mình upload.
 * - `DELETE`: từ chối `409 MEDIA_IN_USE` nếu đang được tham chiếu trong `post_media`; ngược lại soft delete (`status = 'deleted'`) và xóa file vật lý.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { writeAuditLog, extractClientIp, extractSafeUserAgent } from '../../common/audit.mjs';
import { AppError } from '../../common/errors.mjs';
import { withTransaction } from '../../infra/db.mjs';
import { detectMediaTypeFromMagicBytes } from '../../middleware/security.mjs';

function encodeCursor({ created_at, id }) {
  const iso = created_at instanceof Date ? created_at.toISOString() : String(created_at);
  return Buffer.from(JSON.stringify({ created_at: iso, id }), 'utf8').toString('base64url');
}

const UUID_CURSOR_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function decodeCursor(token) {
  try {
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      typeof decoded.created_at !== 'string' ||
      Number.isNaN(Date.parse(decoded.created_at)) ||
      typeof decoded.id !== 'string' ||
      !UUID_CURSOR_RE.test(decoded.id)
    ) {
      throw new Error('invalid_cursor_shape');
    }
    return { createdAt: new Date(decoded.created_at).toISOString(), id: decoded.id };
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'Cursor phân trang không hợp lệ');
  }
}

export function serializeMediaAsset(row) {
  return {
    id: row.id,
    uploaded_by: row.uploaded_by,
    source_type: row.source_type,
    media_type: row.media_type,
    original_filename: row.original_filename || null,
    mime_type: row.mime_type,
    file_size_bytes: row.file_size_bytes !== null && row.file_size_bytes !== undefined
      ? Number(row.file_size_bytes)
      : null,
    storage_path: row.storage_path || null,
    remote_url: row.remote_url || null,
    sha256_checksum: row.sha256_checksum,
    status: row.status,
    created_at: row.created_at,
  };
}

function buildRelativeStoragePath(mediaId, ext, now = new Date()) {
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const filename = `${mediaId}.${ext}`;
  return {
    yyyy,
    mm,
    relPosixPath: `${yyyy}/${mm}/${filename}`,
  };
}

async function moveFileReliably(srcPath, destPath) {
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  try {
    await fs.promises.rename(srcPath, destPath);
  } catch (err) {
    if (err?.code === 'EXDEV') {
      await fs.promises.copyFile(srcPath, destPath);
      await fs.promises.unlink(srcPath).catch(() => {});
    } else {
      throw err;
    }
  }
}

async function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function sanitizeOriginalFilename(rawName) {
  if (!rawName || typeof rawName !== 'string') return null;
  const base = path.basename(rawName).replace(/[\x00-\x1f]/g, '').trim();
  if (!base) return null;
  return base.slice(0, 255);
}

function parseIpv4Octets(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return parts;
}

function isBlockedIpv4Octets(octets) {
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast & reserved 224.0.0.0/4+
  return false;
}

function parseIpv6ToWords(rawIp) {
  const withoutZone = String(rawIp).split('%')[0].toLowerCase();
  const doubleColonParts = withoutZone.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (seg) => {
    if (!seg) return [];
    const tokens = seg.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(tok);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const words = parseSegment(doubleColonParts[0]);
    return words && words.length === 8 ? words : null;
  }

  const head = parseSegment(doubleColonParts[0]);
  const tail = parseSegment(doubleColonParts[1]);
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array(missing).fill(0), ...tail];
}

export function isBlockedIpAddress(ip) {
  const cleaned = String(ip || '').trim().split('%')[0];
  const version = net.isIP(cleaned);
  if (version === 4) {
    return isBlockedIpv4Octets(parseIpv4Octets(cleaned));
  }
  if (version === 6) {
    const words = parseIpv6ToWords(cleaned);
    if (!words) return true;

    const allZeroExceptLast = words.slice(0, 7).every((w) => w === 0);
    if (allZeroExceptLast && (words[7] === 0 || words[7] === 1)) {
      return true; // :: and ::1
    }

    // ::ffff:0:0/96 (IPv4-mapped) hoặc ::/96 (IPv4-compatible)
    if (
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      (words[5] === 0xffff || words[5] === 0)
    ) {
      const v4 = [
        (words[6] >> 8) & 0xff,
        words[6] & 0xff,
        (words[7] >> 8) & 0xff,
        words[7] & 0xff,
      ];
      return isBlockedIpv4Octets(v4);
    }

    // 64:ff9b::/96 NAT64
    if (
      words[0] === 0x0064 &&
      words[1] === 0xff9b &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0
    ) {
      const v4 = [
        (words[6] >> 8) & 0xff,
        words[6] & 0xff,
        (words[7] >> 8) & 0xff,
        words[7] & 0xff,
      ];
      return isBlockedIpv4Octets(v4);
    }

    if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
    if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
    if ((words[0] & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    if (words[0] === 0x2001 && words[1] === 0x0db8) return true; // 2001:db8::/32 Documentation
    if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true; // 100::/64
    return false;
  }
  return true;
}

export async function assertSafeRemoteMediaUrl(rawUrl, dnsLookup = dns.promises.lookup) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', 'URL media không hợp lệ');
  }

  if (parsed.protocol !== 'https:') {
    throw new AppError(400, 'SSRF_BLOCKED', 'URL media chỉ chấp nhận giao thức https://');
  }
  if (parsed.username || parsed.password) {
    throw new AppError(400, 'SSRF_BLOCKED', 'URL media không được chứa thông tin đăng nhập (userinfo)');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new AppError(400, 'SSRF_BLOCKED', 'URL media chỉ được phép truy cập cổng 443');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new AppError(400, 'SSRF_BLOCKED', 'Hostname nằm trong danh sách cấm truy cập nội bộ');
  }

  if (net.isIP(host) !== 0) {
    if (isBlockedIpAddress(host)) {
      throw new AppError(400, 'SSRF_BLOCKED', 'Không được phép tải media từ địa chỉ IP nội bộ hoặc link-local');
    }
    return parsed;
  }

  let resolved;
  try {
    resolved = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    throw new AppError(400, 'SSRF_BLOCKED', 'Không thể phân giải DNS cho hostname media');
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new AppError(400, 'SSRF_BLOCKED', 'Hostname media không trả về địa chỉ IP hợp lệ');
  }

  for (const entry of resolved) {
    if (!entry?.address || isBlockedIpAddress(entry.address)) {
      throw new AppError(
        400,
        'SSRF_BLOCKED',
        'Hostname phân giải ra địa chỉ IP nội bộ, loopback hoặc metadata bị chặn'
      );
    }
  }

  return parsed;
}

/**
 * M3.1: Lưu file upload local từ `req.validatedMedia` (đã qua multer diskStorage + magic bytes + limit).
 */
export async function createMediaFromUpload({ dbPool, config, req }) {
  const validated = req.validatedMedia;
  if (!validated?.tempPath) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Thiếu file media hợp lệ trong request');
  }

  const mediaId = crypto.randomUUID();
  const { relPosixPath } = buildRelativeStoragePath(mediaId, validated.ext);
  const absDestPath = path.resolve(config.MEDIA_STORAGE_DIR, relPosixPath);
  const sha256Checksum = await computeFileSha256(validated.tempPath);
  const originalFilename = sanitizeOriginalFilename(
    req.body?.original_filename || req.file?.originalname
  );

  await moveFileReliably(validated.tempPath, absDestPath);
  req.mediaFilePersisted = true;

  try {
    const createdRow = await withTransaction(dbPool, async (client) => {
      const insertRes = await client.query(
        `INSERT INTO media_assets (
           id, uploaded_by, source_type, media_type, original_filename, mime_type,
           file_size_bytes, storage_path, sha256_checksum, status
         )
         VALUES ($1, $2, 'local_file', $3, $4, $5, $6, $7, $8, 'ready')
         RETURNING *`,
        [
          mediaId,
          req.user.id,
          validated.mediaType,
          originalFilename,
          validated.mimeType,
          validated.sizeBytes,
          relPosixPath,
          sha256Checksum,
        ]
      );
      const row = insertRes.rows[0];
      await writeAuditLog(client, {
        userId: req.user.id,
        action: 'MEDIA_UPLOADED',
        entityType: 'media_asset',
        entityId: row.id,
        ipAddress: extractClientIp(req),
        userAgent: extractSafeUserAgent(req),
        metadata: {
          media_type: row.media_type,
          file_size_bytes: Number(row.file_size_bytes),
          storage_path: row.storage_path,
        },
      });
      return row;
    });

    return { media: serializeMediaAsset(createdRow) };
  } catch (err) {
    await fs.promises.unlink(absDestPath).catch(() => {});
    throw err;
  }
}

/**
 * M3.2: Tải media từ HTTPS URL bên ngoài sau khi kiểm tra anti-SSRF, redirect block, magic bytes và dung lượng theo loại.
 */
export async function createMediaFromUrl({
  dbPool,
  config,
  req,
  body,
  fetchImpl = globalThis.fetch,
  dnsLookup = dns.promises.lookup,
}) {
  const parsedUrl = await assertSafeRemoteMediaUrl(body.remote_url, dnsLookup);
  const maxAnyBytes = Math.max(config.MAX_IMAGE_SIZE_BYTES, config.MAX_VIDEO_SIZE_BYTES);
  const tempDir = path.resolve(config.MEDIA_STORAGE_DIR, 'tmp');
  await fs.promises.mkdir(tempDir, { recursive: true });
  const tempPath = path.join(tempDir, `${crypto.randomUUID()}.remote`);

  let response;
  try {
    response = await fetchImpl(parsedUrl.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new AppError(
      400,
      'REMOTE_MEDIA_FETCH_FAILED',
      `Không thể tải media từ URL (hoặc bị chặn redirect): ${err?.message || 'Fetch failed'}`
    );
  }

  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    throw new AppError(400, 'SSRF_BLOCKED', 'Không cho phép HTTP redirect khi tải media từ URL');
  }
  if (!response.ok) {
    throw new AppError(
      400,
      'REMOTE_MEDIA_FETCH_FAILED',
      `Server nguồn trả về HTTP ${response.status} khi tải media`
    );
  }

  let sizeBytes = 0;
  const shaHash = crypto.createHash('sha256');
  const writeStream = fs.createWriteStream(tempPath);

  const finalizeWriteStream = () =>
    new Promise((resolve, reject) => {
      writeStream.once('error', reject);
      writeStream.once('finish', resolve);
      writeStream.end();
    });

  let absDestPath = null;
  try {
    const iterable = response.body
      ? typeof response.body.getReader === 'function'
        ? Readable.fromWeb(response.body)
        : response.body
      : null;

    if (iterable) {
      for await (const chunk of iterable) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        sizeBytes += buf.length;
        if (sizeBytes > maxAnyBytes) {
          throw new AppError(
            413,
            'MEDIA_FILE_TOO_LARGE',
            `Dung lượng media từ URL vượt quá giới hạn tối đa ${maxAnyBytes} bytes`
          );
        }
        shaHash.update(buf);
        if (!writeStream.write(buf)) {
          await new Promise((resolve) => writeStream.once('drain', resolve));
        }
      }
      await finalizeWriteStream();
    } else {
      const ab = await response.arrayBuffer();
      const buf = Buffer.from(ab);
      sizeBytes = buf.length;
      if (sizeBytes > maxAnyBytes) {
        throw new AppError(
          413,
          'MEDIA_FILE_TOO_LARGE',
          `Dung lượng media từ URL vượt quá giới hạn tối đa ${maxAnyBytes} bytes`
        );
      }
      shaHash.update(buf);
      writeStream.write(buf);
      await finalizeWriteStream();
    }

    if (sizeBytes < 12) {
      throw new AppError(400, 'UNSUPPORTED_MEDIA_TYPE', 'Dữ liệu media tải về quá ngắn hoặc rỗng');
    }

    const headBuf = Buffer.alloc(16);
    const fd = await fs.promises.open(tempPath, 'r');
    try {
      await fd.read(headBuf, 0, 16, 0);
    } finally {
      await fd.close();
    }

    const detected = detectMediaTypeFromMagicBytes(headBuf);
    if (!detected) {
      throw new AppError(
        400,
        'UNSUPPORTED_MEDIA_TYPE',
        'Định dạng media từ URL không khớp JPEG, PNG, GIF, WEBP, MP4, MOV, AVI hoặc WEBM'
      );
    }
    if (body.media_type && detected.mediaType !== body.media_type) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `Loại media thực tế (${detected.mediaType}) không khớp media_type (${body.media_type})`
      );
    }
    if (body.mime_type && detected.mimeType !== body.mime_type) {
      throw new AppError(
        400,
        'UNSUPPORTED_MEDIA_TYPE',
        `MIME thực tế từ magic bytes (${detected.mimeType}) không khớp mime_type khai báo (${body.mime_type})`
      );
    }
    if (detected.mediaType === 'image' && sizeBytes > config.MAX_IMAGE_SIZE_BYTES) {
      throw new AppError(
        413,
        'MEDIA_FILE_TOO_LARGE',
        `Dung lượng ảnh (${sizeBytes} bytes) vượt quá ${config.MAX_IMAGE_SIZE_BYTES} bytes`
      );
    }
    if (detected.mediaType === 'video' && sizeBytes > config.MAX_VIDEO_SIZE_BYTES) {
      throw new AppError(
        413,
        'MEDIA_FILE_TOO_LARGE',
        `Dung lượng video (${sizeBytes} bytes) vượt quá ${config.MAX_VIDEO_SIZE_BYTES} bytes`
      );
    }

    const mediaId = crypto.randomUUID();
    const { relPosixPath } = buildRelativeStoragePath(mediaId, detected.ext);
    absDestPath = path.resolve(config.MEDIA_STORAGE_DIR, relPosixPath);
    const sha256Checksum = shaHash.digest('hex');
    const urlBasename = sanitizeOriginalFilename(path.posix.basename(parsedUrl.pathname || ''));

    await moveFileReliably(tempPath, absDestPath);

    const createdRow = await withTransaction(dbPool, async (client) => {
      const insertRes = await client.query(
        `INSERT INTO media_assets (
           id, uploaded_by, source_type, media_type, original_filename, mime_type,
           file_size_bytes, storage_path, remote_url, sha256_checksum, status
         )
         VALUES ($1, $2, 'remote_url', $3, $4, $5, $6, $7, $8, $9, 'ready')
         RETURNING *`,
        [
          mediaId,
          req.user.id,
          detected.mediaType,
          urlBasename,
          detected.mimeType,
          sizeBytes,
          relPosixPath,
          parsedUrl.toString(),
          sha256Checksum,
        ]
      );
      const row = insertRes.rows[0];
      await writeAuditLog(client, {
        userId: req.user.id,
        action: 'MEDIA_FROM_URL_IMPORTED',
        entityType: 'media_asset',
        entityId: row.id,
        ipAddress: extractClientIp(req),
        userAgent: extractSafeUserAgent(req),
        metadata: {
          media_type: row.media_type,
          file_size_bytes: Number(row.file_size_bytes),
          remote_url: row.remote_url,
          storage_path: row.storage_path,
        },
      });
      return row;
    });

    return { media: serializeMediaAsset(createdRow) };
  } catch (err) {
    writeStream.destroy();
    await fs.promises.unlink(tempPath).catch(() => {});
    if (absDestPath) {
      await fs.promises.unlink(absDestPath).catch(() => {});
    }
    throw err;
  }
}

/**
 * M3.3: Danh sách media assets (`admin` xem toàn bộ; `sub_user` chỉ xem media của mình).
 */
export async function listMediaForUser({ dbPool, user, query }) {
  const conditions = [];
  const params = [];

  if (user.role !== 'admin') {
    params.push(user.id);
    conditions.push(`uploaded_by = $${params.length}`);
  }
  if (query.media_type) {
    params.push(query.media_type);
    conditions.push(`media_type = $${params.length}`);
  }
  if (query.status) {
    params.push(query.status);
    conditions.push(`status = $${params.length}`);
  } else {
    conditions.push(`status <> 'deleted'`);
  }
  if (query.cursor) {
    const c = decodeCursor(query.cursor);
    params.push(c.createdAt);
    const tsIdx = params.length;
    params.push(c.id);
    const idIdx = params.length;
    conditions.push(`(created_at, id) < ($${tsIdx}::timestamptz, $${idIdx}::uuid)`);
  }

  params.push(query.limit + 1);
  const limitIdx = params.length;
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const res = await dbPool.query(
    `SELECT * FROM media_assets ${whereSql} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}`,
    params
  );

  const hasMore = res.rows.length > query.limit;
  const pageRows = hasMore ? res.rows.slice(0, query.limit) : res.rows;
  const nextCursor =
    hasMore && pageRows.length > 0
      ? encodeCursor({
          created_at: pageRows[pageRows.length - 1].created_at,
          id: pageRows[pageRows.length - 1].id,
        })
      : null;

  return {
    items: pageRows.map(serializeMediaAsset),
    next_cursor: nextCursor,
  };
}

/**
 * M3.4: Chi tiết 1 media asset (`admin` hoặc chủ sở hữu).
 */
export async function getMediaDetailsForUser({ dbPool, user, mediaId }) {
  const res = await dbPool.query(`SELECT * FROM media_assets WHERE id = $1 LIMIT 1`, [mediaId]);
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy media asset');
  }
  if (user.role !== 'admin' && row.uploaded_by !== user.id) {
    throw new AppError(403, 'MEDIA_ACCESS_DENIED', 'Bạn không có quyền truy cập media asset này');
  }
  return { media: serializeMediaAsset(row) };
}

/**
 * M3.5: Xóa media asset (`409` nếu đang tham chiếu trong `post_media`; ngược lại soft-delete và xóa file vật lý).
 */
export async function deleteMediaForUser({ dbPool, config, req, mediaId }) {
  const { deletedRow } = await withTransaction(dbPool, async (client) => {
    const res = await client.query(
      `SELECT * FROM media_assets WHERE id = $1 FOR UPDATE`,
      [mediaId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy media asset');
    }
    if (req.user.role !== 'admin' && row.uploaded_by !== req.user.id) {
      throw new AppError(403, 'MEDIA_ACCESS_DENIED', 'Bạn không có quyền xóa media asset này');
    }

    const refRes = await client.query(
      `SELECT post_id FROM post_media WHERE media_asset_id = $1 LIMIT 1`,
      [mediaId]
    );
    if (refRes.rowCount > 0) {
      throw new AppError(
        409,
        'MEDIA_IN_USE',
        'Không thể xóa media vì đang được tham chiếu bởi bài đăng trong post_media',
        { post_id: refRes.rows[0].post_id }
      );
    }

    const upd = await client.query(
      `UPDATE media_assets
       SET status = 'deleted'
       WHERE id = $1
       RETURNING *`,
      [mediaId]
    );
    const updatedRow = upd.rows[0];

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'MEDIA_DELETED',
      entityType: 'media_asset',
      entityId: mediaId,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: {
        previous_status: row.status,
        storage_path: row.storage_path,
      },
    });

    return { deletedRow: updatedRow };
  });

  if (deletedRow.storage_path) {
    const baseDir = path.resolve(config.MEDIA_STORAGE_DIR);
    const absPath = path.resolve(baseDir, deletedRow.storage_path);
    if (absPath.startsWith(`${baseDir}${path.sep}`)) {
      await fs.promises.unlink(absPath).catch(() => {});
    }
  }

  return { media: serializeMediaAsset(deletedRow) };
}
