/**
 * Service quản lý Bài đăng & Target (`src/modules/posts/service.mjs` — Đợt 2 / Module 2)
 * - Hỗ trợ tạo/sửa/xóa/xem bài đăng (`text`, `link`, kèm validation cho các loại media),
 *   khóa chống trùng `content_hash` bằng `pg_advisory_xact_lock` (CHỈ `is_dry_run = FALSE`),
 *   cờ `dry_run` một chiều (đăng thật sau dry-run sẽ tạo dòng `post_targets` mới),
 *   đẩy job `pg-boss` trong cùng DB transaction (`singletonKey = target.id`),
 *   và retry thủ công có đối soát tự động trước nếu `needs_reconcile = TRUE`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAuditLog, extractClientIp, extractSafeUserAgent } from '../../common/audit.mjs';
import { decryptToken } from '../../common/crypto.mjs';
import { AppError, computeEffectiveDryRun } from '../../common/errors.mjs';
import {
  computeTargetIdempotencyKey,
  runWithIdempotency,
} from '../../common/idempotency.mjs';
import { redactString } from '../../common/logger.mjs';
import { withTransaction } from '../../infra/db.mjs';
import { GraphApiError } from '../../infra/graph-client.mjs';
import { QUEUE_NAMES } from '../../infra/queue.mjs';
import {
  classifyGraphError,
  reconcileTargetsForPage,
  syncMasterPostStatus,
} from './worker.mjs';

const TEMPLATE_PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_]{1,32})\}\}|\{([a-zA-Z0-9_]{1,32})\}/g;

export function buildTemplateVarsForPage(page) {
  return {
    ...(page?.page_name ? { page_name: page.page_name } : {}),
    ...(page?.template_variables && typeof page.template_variables === 'object'
      ? page.template_variables
      : {}),
  };
}

/**
 * Thay thế biến template `{{key}}` hoặc `{key}` bằng `page_name` & `fb_pages.template_variables`.
 */
export function renderTemplateMessage(rawMessage, templateVariables = {}) {
  const source = typeof rawMessage === 'string' ? rawMessage : '';
  const vars = templateVariables && typeof templateVariables === 'object' ? templateVariables : {};
  return source
    .replace(TEMPLATE_PLACEHOLDER_RE, (fullMatch, doubleKey, singleKey) => {
      const key = doubleKey || singleKey;
      if (key && Object.hasOwn(vars, key) && vars[key] !== undefined && vars[key] !== null) {
        return String(vars[key]);
      }
      return fullMatch;
    })
    .trim();
}

/**
 * Tính SHA-256 hex chuẩn hóa cho nội dung bài đã render trên 1 Page.
 */
export function computeContentHash({
  postType,
  renderedMessage,
  linkUrl = null,
  mediaAssetIds = [],
}) {
  const payload = JSON.stringify({
    post_type: postType,
    rendered_message: String(renderedMessage || '').trim(),
    link_url: linkUrl || null,
    media_asset_ids: Array.isArray(mediaAssetIds) ? [...mediaAssetIds].sort() : [],
  });
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function normalizeUrlForCheck(url) {
  return typeof url === 'string' && url.length > 0 ? url : null;
}

/**
 * Kiểm tra tính nhất quán giữa `post_type`, `base_message`, `link_url`, `media_asset_ids` (dùng lại cho PATCH sau khi merge).
 */
export function assertMergedPostContentValid({ postType, baseMessage, linkUrl, mediaAssetIds }) {
  const msg = String(baseMessage || '').trim();
  const link = normalizeUrlForCheck(linkUrl);
  const media = Array.isArray(mediaAssetIds) ? mediaAssetIds : [];
  if (new Set(media).size !== media.length) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Danh sách media_asset_ids không được chứa phần tử trùng lặp');
  }

  if (postType === 'text') {
    if (msg.length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài text bắt buộc có base_message');
    }
    if (link) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài text không được có link_url');
    }
    if (media.length > 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài text không đính kèm media_asset_ids');
    }
  } else if (postType === 'link') {
    if (!link) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài link bắt buộc có link_url');
    }
    if (media.length > 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài link không đính kèm media_asset_ids');
    }
  } else if (postType === 'photo') {
    if (link) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài photo không dùng trường link_url riêng');
    }
    if (media.length !== 1) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài photo đơn bắt buộc có đúng 1 media_asset_id');
    }
  } else if (postType === 'multi_photo') {
    if (link) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài multi_photo không dùng trường link_url riêng');
    }
    if (media.length < 2 || media.length > 10) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài multi_photo cần từ 2 đến 10 media_asset_ids');
    }
  } else if (postType === 'video') {
    if (link) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài video không dùng trường link_url riêng');
    }
    if (media.length !== 1) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Bài video bắt buộc có đúng 1 media_asset_id');
    }
  }
}

export function serializePostTarget(row) {
  if (!row) return null;
  return {
    id: row.id,
    post_id: row.post_id,
    page_id: row.page_id,
    fb_page_id: row.fb_page_id ?? undefined,
    page_name: row.page_name ?? undefined,
    variant_message: row.variant_message ?? null,
    rendered_message: row.rendered_message,
    content_hash: row.content_hash,
    schedule_mode: row.schedule_mode,
    scheduled_for: row.scheduled_for ?? null,
    fb_scheduled_publish_time: row.fb_scheduled_publish_time ?? null,
    status: row.status,
    queue_job_id: row.queue_job_id ?? null,
    fb_post_id: row.fb_post_id ?? null,
    fb_permalink_url: row.fb_permalink_url ?? null,
    fb_unpublished_media_ids: row.fb_unpublished_media_ids ?? null,
    is_dry_run: Boolean(row.is_dry_run),
    dry_run_payload: row.dry_run_payload ?? null,
    attempt_count: Number(row.attempt_count ?? 0),
    max_attempts: Number(row.max_attempts ?? 5),
    publishing_started_at: row.publishing_started_at ?? null,
    publishing_heartbeat_at: row.publishing_heartbeat_at ?? null,
    publishing_lease_expires_at: row.publishing_lease_expires_at ?? null,
    published_at: row.published_at ?? null,
    next_retry_at: row.next_retry_at ?? null,
    needs_reconcile: Boolean(row.needs_reconcile),
    reconciled_at: row.reconciled_at ?? null,
    reconcile_status: row.reconcile_status ?? null,
    reconcile_note: row.reconcile_note ?? null,
    last_error_code: row.last_error_code ?? null,
    last_error_subcode: row.last_error_subcode ?? null,
    last_error_category: row.last_error_category ?? null,
    last_error_message: row.last_error_message ?? null,
    last_fbtrace_id: row.last_fbtrace_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function serializePost(postRow, targets = [], mediaAssetIds = []) {
  if (!postRow) return null;
  const serializedTargets = targets.map(serializePostTarget);
  const summary = {
    total: serializedTargets.length,
    draft: 0,
    scheduled: 0,
    publishing: 0,
    published: 0,
    failed_retryable: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const t of serializedTargets) {
    if (t.status === 'scheduled' || t.status === 'scheduled_on_fb') {
      summary.scheduled += 1;
    } else if (Object.hasOwn(summary, t.status)) {
      summary[t.status] += 1;
    }
  }

  return {
    id: postRow.id,
    author_id: postRow.author_id,
    recurring_schedule_id: postRow.recurring_schedule_id ?? null,
    title: postRow.title ?? null,
    post_type: postRow.post_type,
    base_message: postRow.base_message,
    link_url: postRow.link_url ?? null,
    media_asset_ids: mediaAssetIds,
    status: postRow.status,
    schedule_mode: postRow.schedule_mode,
    scheduled_at: postRow.scheduled_at ?? null,
    timezone: postRow.timezone,
    stagger_delay_sec: Number(postRow.stagger_delay_sec ?? 0),
    jitter_max_sec: Number(postRow.jitter_max_sec ?? 0),
    dedup_window_hours: Number(postRow.dedup_window_hours ?? 24),
    target_summary: summary,
    targets: serializedTargets,
    created_at: postRow.created_at,
    updated_at: postRow.updated_at,
  };
}

export function encodeCursor({ created_at, id }) {
  return Buffer.from(
    JSON.stringify({
      created_at: new Date(created_at).toISOString(),
      id,
    }),
    'utf8'
  ).toString('base64url');
}

export function decodeCursor(token) {
  return JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
}

async function fetchPermittedPageIds(queryable, user) {
  if (user.role === 'admin') return null; // admin thấy toàn bộ
  const res = await queryable.query(
    `SELECT page_id FROM user_page_permissions WHERE user_id = $1`,
    [user.id]
  );
  return new Set(res.rows.map((r) => r.page_id));
}

export async function loadPagesAndVerifyPermission(client, user, pageIds, permissionCol) {
  const uniqueIds = [...new Set(pageIds)];
  if (uniqueIds.length === 0) return new Map();

  const pagesRes = await client.query(
    `SELECT id, fb_page_id, page_name, status, token_status, is_auto_post_enabled,
            pause_reason, tasks, template_variables
     FROM fb_pages
     WHERE id = ANY($1::uuid[])`,
    [uniqueIds]
  );
  const pageMap = new Map(pagesRes.rows.map((r) => [r.id, r]));
  const missingIds = uniqueIds.filter((id) => !pageMap.has(id));
  if (missingIds.length > 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', `Không tìm thấy Page: ${missingIds.join(', ')}`, {
      missing_page_ids: missingIds,
    });
  }

  if (user.role !== 'admin') {
    const permRes = await client.query(
      `SELECT page_id, can_create_post, can_schedule_post, can_publish_now, can_view_insights
       FROM user_page_permissions
       WHERE user_id = $1 AND page_id = ANY($2::uuid[])`,
      [user.id, uniqueIds]
    );
    const permMap = new Map(permRes.rows.map((r) => [r.page_id, r]));
    const deniedIds = uniqueIds.filter((id) => !permMap.get(id)?.[permissionCol]);
    if (deniedIds.length > 0) {
      throw new AppError(
        403,
        'PAGE_ACCESS_DENIED',
        `Tài khoản không có quyền ${permissionCol} trên Page được chọn`,
        { denied_page_ids: deniedIds }
      );
    }
  }

  return pageMap;
}

export async function validateMediaAssetsIfAny(client, user, postType, mediaAssetIds) {
  if (!mediaAssetIds || mediaAssetIds.length === 0) return;

  const expectedMediaType = postType === 'video' ? 'video' : 'image';
  const res = await client.query(
    `SELECT id, uploaded_by, media_type, status
     FROM media_assets
     WHERE id = ANY($1::uuid[])`,
    [mediaAssetIds]
  );
  const byId = new Map(res.rows.map((r) => [r.id, r]));
  for (const id of mediaAssetIds) {
    const item = byId.get(id);
    if (!item) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', `Không tìm thấy media asset ${id}`);
    }
    if (item.status !== 'ready') {
      throw new AppError(409, 'MEDIA_NOT_READY', `Media asset ${id} chưa ở trạng thái ready (${item.status})`);
    }
    if (item.media_type !== expectedMediaType) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `Media asset ${id} có loại ${item.media_type}, không khớp post_type ${postType}`
      );
    }
    if (user.role !== 'admin' && item.uploaded_by !== user.id) {
      throw new AppError(403, 'MEDIA_ACCESS_DENIED', `Bạn không sở hữu media asset ${id}`);
    }
  }
}

/**
 * Khóa advisory theo `(page_id, content_hash)` và từ chối nếu đã đăng/đang xếp hàng thật trong `dedup_window_hours`.
 * Luôn bỏ qua các dòng `is_dry_run = TRUE`.
 */
export async function assertContentNotDuplicateForRealPage(
  client,
  { pageId, contentHash, dedupWindowHours, excludePostId = null }
) {
  if (!dedupWindowHours || dedupWindowHours <= 0) {
    return;
  }

  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${pageId}:${contentHash}`]);

  const dupRes = await client.query(
    `SELECT id, post_id, status
     FROM post_targets
     WHERE page_id = $1
       AND content_hash = $2
       AND is_dry_run = FALSE
       AND status IN ('published', 'publishing', 'scheduled_on_fb', 'scheduled')
       AND ($3::uuid IS NULL OR post_id <> $3)
       AND COALESCE(published_at, publishing_started_at, scheduled_for, created_at) >= NOW() - make_interval(hours => $4::int)
     LIMIT 1`,
    [pageId, contentHash, excludePostId, dedupWindowHours]
  );

  if (dupRes.rowCount > 0) {
    throw new AppError(
      409,
      'CONTENT_DUPLICATE',
      `Nội dung bài đăng bị trùng lặp trên Page ${pageId} trong cửa sổ ${dedupWindowHours} giờ gần đây`,
      {
        page_id: pageId,
        duplicate_target_id: dupRes.rows[0].id,
        duplicate_post_id: dupRes.rows[0].post_id,
      }
    );
  }
}

export async function assertPagesPublishableForReal(client, pageIds) {
  const uniqueIds = [...new Set(pageIds)];
  const res = await client.query(
    `SELECT id, status, token_status, is_auto_post_enabled, pause_reason, tasks, encrypted_page_token
     FROM fb_pages
     WHERE id = ANY($1::uuid[])`,
    [uniqueIds]
  );
  const byId = new Map(res.rows.map((r) => [r.id, r]));
  const problems = [];

  for (const id of uniqueIds) {
    const p = byId.get(id);
    if (!p) {
      problems.push({ page_id: id, reason: 'NOT_FOUND' });
      continue;
    }
    if (p.status !== 'active') {
      problems.push({ page_id: id, reason: `PAGE_STATUS_${p.status.toUpperCase()}` });
    } else if (p.token_status !== 'valid' && p.token_status !== 'expiring_soon') {
      problems.push({ page_id: id, reason: `TOKEN_${p.token_status.toUpperCase()}` });
    } else if (!p.encrypted_page_token) {
      problems.push({ page_id: id, reason: 'MISSING_PAGE_TOKEN' });
    } else if (!p.is_auto_post_enabled) {
      problems.push({ page_id: id, reason: p.pause_reason || 'AUTO_POST_DISABLED' });
    } else if (Array.isArray(p.tasks) && p.tasks.length > 0) {
      const hasTask = p.tasks.includes('CREATE_CONTENT') || p.tasks.includes('MANAGE');
      if (!hasTask) {
        problems.push({ page_id: id, reason: 'MISSING_CREATE_CONTENT_TASK' });
      }
    }
  }

  if (problems.length > 0) {
    throw new AppError(
      409,
      'PAGE_NOT_PUBLISHABLE',
      'Một hoặc nhiều Page đích hiện không đủ điều kiện đăng bài thật',
      { pages: problems }
    );
  }
}

export async function fetchPostWithDetails(queryable, postId, { user, includeDryRun = true }) {
  const postRes = await queryable.query(`SELECT * FROM posts WHERE id = $1`, [postId]);
  if (postRes.rowCount === 0) return null;
  const postRow = postRes.rows[0];

  const mediaRes = await queryable.query(
    `SELECT media_asset_id FROM post_media WHERE post_id = $1 ORDER BY sort_order ASC`,
    [postId]
  );
  const mediaIds = mediaRes.rows.map((r) => r.media_asset_id);

  const permittedSet = await fetchPermittedPageIds(queryable, user);
  const targetsRes = await queryable.query(
    `SELECT pt.*, fp.fb_page_id, fp.page_name
     FROM post_targets pt
     JOIN fb_pages fp ON fp.id = pt.page_id
     WHERE pt.post_id = $1
     ORDER BY pt.created_at ASC, pt.id ASC`,
    [postId]
  );

  const visibleTargets = targetsRes.rows.filter((t) => {
    if (!includeDryRun && t.is_dry_run) return false;
    if (permittedSet && !permittedSet.has(t.page_id)) return false;
    return true;
  });

  if (user.role !== 'admin' && postRow.author_id !== user.id) {
    const hasAnyPermittedTarget = targetsRes.rows.some((t) => permittedSet?.has(t.page_id));
    if (!hasAnyPermittedTarget) {
      throw new AppError(403, 'PAGE_ACCESS_DENIED', 'Bạn không có quyền xem bài đăng này');
    }
  }

  return serializePost(postRow, visibleTargets, mediaIds);
}

/**
 * M2.1: POST /api/v1/posts (bắt buộc Idempotency-Key)
 */
export async function createPost({ dbPool, config, req, body, rawIdempotencyKey }) {
  const effectiveDryRun = computeEffectiveDryRun(config.DRY_RUN, body.dry_run);
  const endpoint = 'POST /api/v1/posts';

  const result = await runWithIdempotency({
    dbPool,
    userId: req.user.id,
    endpoint,
    rawKey: rawIdempotencyKey,
    requestPayload: {
      ...body,
      effective_dry_run: effectiveDryRun,
    },
    onReplay: async ({ existing }) => {
      const userCheck = await dbPool.query(
        `SELECT id, role, is_active FROM users WHERE id = $1`,
        [req.user.id]
      );
      if (userCheck.rowCount === 0 || !userCheck.rows[0].is_active) {
        throw new AppError(403, 'USER_DEACTIVATED', 'Tài khoản đã bị vô hiệu hóa');
      }

      const summary = existing.response_body || {};
      if (!summary.post_id) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Bản ghi idempotency thiếu post_id');
      }

      const pageIdsToVerify = Array.isArray(summary.page_ids) ? summary.page_ids : [];
      if (userCheck.rows[0].role !== 'admin' && pageIdsToVerify.length > 0) {
        await loadPagesAndVerifyPermission(dbPool, req.user, pageIdsToVerify, 'can_create_post');
      }

      const freshPost = await fetchPostWithDetails(dbPool, summary.post_id, {
        user: req.user,
        includeDryRun: true,
      });
      if (!freshPost) {
        throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Bài đăng không còn tồn tại');
      }
      return { post: freshPost };
    },
    execute: async ({ keyHash, saveResponseInTx }) => {
      const postDto = await withTransaction(dbPool, async (client) => {
        const targetPageIds = body.targets.map((t) => t.page_id);
        const pageMap = await loadPagesAndVerifyPermission(
          client,
          req.user,
          targetPageIds,
          'can_create_post'
        );
        await validateMediaAssetsIfAny(client, req.user, body.post_type, body.media_asset_ids);

        const postInsert = await client.query(
          `INSERT INTO posts (
             author_id, title, post_type, base_message, link_url,
             status, schedule_mode, dedup_window_hours
           )
           VALUES ($1, $2, $3, $4, $5, 'draft', 'immediate', $6)
           RETURNING *`,
          [
            req.user.id,
            body.title ?? null,
            body.post_type,
            body.base_message,
            body.link_url ?? null,
            body.dedup_window_hours,
          ]
        );
        const postRow = postInsert.rows[0];

        for (let i = 0; i < body.media_asset_ids.length; i++) {
          await client.query(
            `INSERT INTO post_media (post_id, media_asset_id, sort_order) VALUES ($1, $2, $3)`,
            [postRow.id, body.media_asset_ids[i], i]
          );
        }

        const insertedTargets = [];
        for (const t of body.targets) {
          const page = pageMap.get(t.page_id);
          const rawMessage = t.variant_message ?? body.base_message ?? '';
          const renderedMessage = renderTemplateMessage(rawMessage, buildTemplateVarsForPage(page));
          const contentHash = computeContentHash({
            postType: body.post_type,
            renderedMessage,
            linkUrl: body.link_url ?? null,
            mediaAssetIds: body.media_asset_ids,
          });

          if (!effectiveDryRun) {
            await assertContentNotDuplicateForRealPage(client, {
              pageId: t.page_id,
              contentHash,
              dedupWindowHours: body.dedup_window_hours,
              excludePostId: postRow.id,
            });
          }

          const targetIdemKey = computeTargetIdempotencyKey(req.user.id, keyHash, t.page_id);
          const targetInsert = await client.query(
            `INSERT INTO post_targets (
               post_id, page_id, variant_message, rendered_message, content_hash,
               schedule_mode, status, idempotency_key, is_dry_run
             )
             VALUES ($1, $2, $3, $4, $5, 'immediate', 'draft', $6, $7)
             RETURNING *`,
            [
              postRow.id,
              t.page_id,
              t.variant_message ?? null,
              renderedMessage,
              contentHash,
              targetIdemKey,
              effectiveDryRun,
            ]
          );
          insertedTargets.push({
            ...targetInsert.rows[0],
            fb_page_id: page.fb_page_id,
            page_name: page.page_name,
          });
        }

        await writeAuditLog(client, {
          userId: req.user.id,
          action: 'POST_CREATED',
          entityType: 'post',
          entityId: postRow.id,
          ipAddress: extractClientIp(req),
          userAgent: extractSafeUserAgent(req),
          metadata: {
            post_type: body.post_type,
            target_count: insertedTargets.length,
            is_dry_run: effectiveDryRun,
          },
        });

        await saveResponseInTx(client, {
          statusCode: 201,
          summaryPayload: {
            post_id: postRow.id,
            target_ids: insertedTargets.map((it) => it.id),
            page_ids: targetPageIds,
          },
        });

        return serializePost(postRow, insertedTargets, body.media_asset_ids);
      });

      return {
        statusCode: 201,
        data: { post: postDto },
      };
    },
  });

  if (result.isError) {
    result.error.idempotentReplayed = result.replayed;
    throw result.error;
  }

  return result;
}

/**
 * M2.2: GET /api/v1/posts
 */
export async function listPostsForUser({ dbPool, user, query }) {
  const { limit, cursor, status, page_id: filterPageId } = query;
  const includeDryRun = query.include_dry_run === true || query.include_dry_run === 'true';
  const permittedSet = await fetchPermittedPageIds(dbPool, user);

  if (filterPageId && permittedSet && !permittedSet.has(filterPageId)) {
    throw new AppError(403, 'PAGE_ACCESS_DENIED', 'Bạn không có quyền truy cập Page được lọc');
  }

  const values = [];
  const whereClauses = [];

  if (user.role !== 'admin') {
    values.push(user.id);
    const userParamIdx = values.length;
    whereClauses.push(
      `(p.author_id = $${userParamIdx} OR EXISTS (
         SELECT 1 FROM post_targets pt_perm
         JOIN user_page_permissions upp ON upp.page_id = pt_perm.page_id AND upp.user_id = $${userParamIdx}
         WHERE pt_perm.post_id = p.id
       ))`
    );
  }

  if (status) {
    values.push(status);
    whereClauses.push(`p.status = $${values.length}`);
  }

  if (filterPageId) {
    values.push(filterPageId);
    const pageParamIdx = values.length;
    const dryRunFilter = includeDryRun ? '' : 'AND pt_f.is_dry_run = FALSE';
    whereClauses.push(
      `EXISTS (
         SELECT 1 FROM post_targets pt_f
         WHERE pt_f.post_id = p.id AND pt_f.page_id = $${pageParamIdx} ${dryRunFilter}
       )`
    );
  } else if (!includeDryRun) {
    // Ẩn bài chỉ toàn target dry-run; vẫn giữ bản nháp chưa gắn target nào
    whereClauses.push(
      `(EXISTS (SELECT 1 FROM post_targets pt_real WHERE pt_real.post_id = p.id AND pt_real.is_dry_run = FALSE)
        OR NOT EXISTS (SELECT 1 FROM post_targets pt_any WHERE pt_any.post_id = p.id))`
    );
  }

  if (cursor) {
    const decoded = decodeCursor(cursor);
    values.push(decoded.created_at, decoded.id);
    const tsIdx = values.length - 1;
    const idIdx = values.length;
    whereClauses.push(`(p.created_at, p.id) < ($${tsIdx}::timestamptz, $${idIdx}::uuid)`);
  }

  values.push(limit + 1);
  const limitIdx = values.length;

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const postsRes = await dbPool.query(
    `SELECT p.*
     FROM posts p
     ${whereSql}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT $${limitIdx}`,
    values
  );

  const hasMore = postsRes.rows.length > limit;
  const pagePosts = hasMore ? postsRes.rows.slice(0, limit) : postsRes.rows;
  const postIds = pagePosts.map((r) => r.id);

  const targetsByPost = new Map();
  const mediaByPost = new Map();

  if (postIds.length > 0) {
    const [targetsRes, mediaRes] = await Promise.all([
      dbPool.query(
        `SELECT pt.*, fp.fb_page_id, fp.page_name
         FROM post_targets pt
         JOIN fb_pages fp ON fp.id = pt.page_id
         WHERE pt.post_id = ANY($1::uuid[])
         ORDER BY pt.created_at ASC, pt.id ASC`,
        [postIds]
      ),
      dbPool.query(
        `SELECT post_id, media_asset_id
         FROM post_media
         WHERE post_id = ANY($1::uuid[])
         ORDER BY sort_order ASC`,
        [postIds]
      ),
    ]);

    for (const row of targetsRes.rows) {
      if (!includeDryRun && row.is_dry_run) continue;
      if (permittedSet && !permittedSet.has(row.page_id)) continue;
      if (!targetsByPost.has(row.post_id)) targetsByPost.set(row.post_id, []);
      targetsByPost.get(row.post_id).push(row);
    }

    for (const row of mediaRes.rows) {
      if (!mediaByPost.has(row.post_id)) mediaByPost.set(row.post_id, []);
      mediaByPost.get(row.post_id).push(row.media_asset_id);
    }
  }

  const items = pagePosts.map((p) =>
    serializePost(p, targetsByPost.get(p.id) || [], mediaByPost.get(p.id) || [])
  );

  const nextCursor =
    hasMore && pagePosts.length > 0
      ? encodeCursor(pagePosts[pagePosts.length - 1])
      : null;

  return {
    items,
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

/**
 * M2.3: GET /api/v1/posts/:postId
 */
export async function getPostDetailsForUser({ dbPool, user, postId }) {
  const postDto = await fetchPostWithDetails(dbPool, postId, {
    user,
    includeDryRun: true,
  });
  if (!postDto) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy bài đăng');
  }
  return { post: postDto };
}

/**
 * M2.4: GET /api/v1/post-targets/:targetId
 */
export async function getPostTargetDetailsForUser({ dbPool, user, targetId }) {
  const res = await dbPool.query(
    `SELECT pt.*, fp.fb_page_id, fp.page_name, p.author_id
     FROM post_targets pt
     JOIN fb_pages fp ON fp.id = pt.page_id
     JOIN posts p ON p.id = pt.post_id
     WHERE pt.id = $1`,
    [targetId]
  );
  if (res.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy post target');
  }

  const row = res.rows[0];
  if (user.role !== 'admin') {
    const permRes = await dbPool.query(
      `SELECT 1 FROM user_page_permissions WHERE user_id = $1 AND page_id = $2`,
      [user.id, row.page_id]
    );
    if (permRes.rowCount === 0) {
      throw new AppError(403, 'PAGE_ACCESS_DENIED', 'Bạn không có quyền truy cập Page của target này');
    }
  }

  return {
    post_target: serializePostTarget(row),
  };
}

/**
 * M2.5: PATCH /api/v1/posts/:postId
 */
export async function updatePostForUser({ dbPool, config, req, postId, patch }) {
  const updatedDto = await withTransaction(dbPool, async (client) => {
    const postRes = await client.query(`SELECT * FROM posts WHERE id = $1 FOR UPDATE`, [postId]);
    if (postRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy bài đăng để cập nhật');
    }
    const existingPost = postRes.rows[0];

    if (req.user.role !== 'admin' && existingPost.author_id !== req.user.id) {
      throw new AppError(403, 'POST_ACCESS_DENIED', 'Bạn chỉ được sửa bài đăng do chính mình tạo');
    }

    if (existingPost.status !== 'draft' && existingPost.status !== 'scheduled') {
      throw new AppError(
        409,
        'POST_NOT_EDITABLE',
        `Không thể chỉnh sửa bài đăng đang ở trạng thái ${existingPost.status}`
      );
    }

    const existingMediaRes = await client.query(
      `SELECT media_asset_id FROM post_media WHERE post_id = $1 ORDER BY sort_order ASC`,
      [postId]
    );
    const existingMediaIds = existingMediaRes.rows.map((r) => r.media_asset_id);

    const existingTargetsRes = await client.query(
      `SELECT pt.*, fp.fb_page_id, fp.page_name, fp.template_variables
       FROM post_targets pt
       JOIN fb_pages fp ON fp.id = pt.page_id
       WHERE pt.post_id = $1
       ORDER BY pt.created_at ASC, pt.id ASC`,
      [postId]
    );

    if (req.user.role !== 'admin' && existingTargetsRes.rows.length > 0 && !patch.targets) {
      await loadPagesAndVerifyPermission(
        client,
        req.user,
        existingTargetsRes.rows.map((t) => t.page_id),
        'can_create_post'
      );
    }

    const merged = {
      title: patch.title !== undefined ? patch.title : existingPost.title,
      postType: patch.post_type ?? existingPost.post_type,
      baseMessage: patch.base_message ?? existingPost.base_message,
      linkUrl: patch.link_url !== undefined ? patch.link_url : existingPost.link_url,
      mediaAssetIds: patch.media_asset_ids ?? existingMediaIds,
      dedupWindowHours: patch.dedup_window_hours ?? existingPost.dedup_window_hours,
    };

    assertMergedPostContentValid(merged);
    await validateMediaAssetsIfAny(client, req.user, merged.postType, merged.mediaAssetIds);

    const updatePostRes = await client.query(
      `UPDATE posts
       SET title = $2,
           post_type = $3,
           base_message = $4,
           link_url = $5,
           dedup_window_hours = $6,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        postId,
        merged.title,
        merged.postType,
        merged.baseMessage,
        merged.linkUrl,
        merged.dedupWindowHours,
      ]
    );
    const newPostRow = updatePostRes.rows[0];

    if (patch.media_asset_ids !== undefined) {
      await client.query(`DELETE FROM post_media WHERE post_id = $1`, [postId]);
      for (let i = 0; i < merged.mediaAssetIds.length; i++) {
        await client.query(
          `INSERT INTO post_media (post_id, media_asset_id, sort_order) VALUES ($1, $2, $3)`,
          [postId, merged.mediaAssetIds[i], i]
        );
      }
    }

    if (patch.targets !== undefined) {
      if (existingPost.status !== 'draft') {
        throw new AppError(
          409,
          'POST_TARGETS_NOT_EDITABLE',
          'Chỉ được thay đổi danh sách targets khi bài đăng đang ở trạng thái draft'
        );
      }
      const newPageIds = patch.targets.map((t) => t.page_id);
      const pageMap = await loadPagesAndVerifyPermission(
        client,
        req.user,
        newPageIds,
        'can_create_post'
      );
      const effectiveDryRun = Boolean(config.DRY_RUN);

      await client.query(`DELETE FROM post_targets WHERE post_id = $1 AND status = 'draft'`, [postId]);

      for (const t of patch.targets) {
        const page = pageMap.get(t.page_id);
        const renderedMessage = renderTemplateMessage(
          t.variant_message ?? merged.baseMessage,
          buildTemplateVarsForPage(page)
        );
        const contentHash = computeContentHash({
          postType: merged.postType,
          renderedMessage,
          linkUrl: merged.linkUrl,
          mediaAssetIds: merged.mediaAssetIds,
        });

        if (!effectiveDryRun) {
          await assertContentNotDuplicateForRealPage(client, {
            pageId: t.page_id,
            contentHash,
            dedupWindowHours: merged.dedupWindowHours,
            excludePostId: postId,
          });
        }

        const idemKey = crypto
          .createHash('sha256')
          .update(`patch|${req.user.id}|${postId}|${t.page_id}|${crypto.randomUUID()}`)
          .digest('hex');

        await client.query(
          `INSERT INTO post_targets (
             post_id, page_id, variant_message, rendered_message, content_hash,
             schedule_mode, status, idempotency_key, is_dry_run
           )
           VALUES ($1, $2, $3, $4, $5, 'immediate', 'draft', $6, $7)`,
          [
            postId,
            t.page_id,
            t.variant_message ?? null,
            renderedMessage,
            contentHash,
            idemKey,
            effectiveDryRun,
          ]
        );
      }
    } else {
      for (const existingTarget of existingTargetsRes.rows) {
        if (existingTarget.status !== 'draft' && existingTarget.status !== 'scheduled') continue;
        const renderedMessage = renderTemplateMessage(
          existingTarget.variant_message ?? merged.baseMessage,
          buildTemplateVarsForPage(existingTarget)
        );
        const contentHash = computeContentHash({
          postType: merged.postType,
          renderedMessage,
          linkUrl: merged.linkUrl,
          mediaAssetIds: merged.mediaAssetIds,
        });

        if (!existingTarget.is_dry_run) {
          await assertContentNotDuplicateForRealPage(client, {
            pageId: existingTarget.page_id,
            contentHash,
            dedupWindowHours: merged.dedupWindowHours,
            excludePostId: postId,
          });
        }

        await client.query(
          `UPDATE post_targets
           SET rendered_message = $2,
               content_hash = $3,
               updated_at = NOW()
           WHERE id = $1`,
          [existingTarget.id, renderedMessage, contentHash]
        );
      }
    }

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'POST_UPDATED',
      entityType: 'post',
      entityId: postId,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: { updated_fields: Object.keys(patch) },
    });

    const refreshed = await fetchPostWithDetails(client, postId, {
      user: req.user,
      includeDryRun: true,
    });
    return refreshed ?? serializePost(newPostRow, [], merged.mediaAssetIds);
  });

  return { post: updatedDto };
}

/**
 * M2.6: DELETE /api/v1/posts/:postId
 */
export async function deletePostForUser({ dbPool, req, postId }) {
  await withTransaction(dbPool, async (client) => {
    const postRes = await client.query(`SELECT * FROM posts WHERE id = $1 FOR UPDATE`, [postId]);
    if (postRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy bài đăng để xóa');
    }
    const post = postRes.rows[0];

    if (req.user.role !== 'admin' && post.author_id !== req.user.id) {
      throw new AppError(403, 'POST_ACCESS_DENIED', 'Bạn chỉ được xóa bài đăng do chính mình tạo');
    }

    if (post.status !== 'draft' && post.status !== 'cancelled') {
      throw new AppError(
        409,
        'POST_CANNOT_HARD_DELETE',
        `Chỉ được xóa cứng bài đăng ở trạng thái draft hoặc cancelled (hiện tại: ${post.status})`
      );
    }

    const publishedTargetCheck = await client.query(
      `SELECT 1
       FROM post_targets
       WHERE post_id = $1
         AND (fb_post_id IS NOT NULL OR status IN ('publishing', 'published', 'scheduled_on_fb'))
       LIMIT 1`,
      [postId]
    );
    if (publishedTargetCheck.rowCount > 0) {
      throw new AppError(
        409,
        'POST_CANNOT_HARD_DELETE',
        'Không thể xóa cứng bài đăng đã từng gửi hoặc đăng lên Facebook'
      );
    }

    const insightsCheck = await client.query(
      `SELECT 1
       FROM post_insights_history pih
       JOIN post_targets pt ON pt.id = pih.post_target_id
       WHERE pt.post_id = $1
       LIMIT 1`,
      [postId]
    );
    if (insightsCheck.rowCount > 0) {
      throw new AppError(
        409,
        'POST_CANNOT_HARD_DELETE',
        'Không thể xóa cứng bài đăng đã phát sinh dữ liệu insights'
      );
    }

    await client.query(`DELETE FROM posts WHERE id = $1`, [postId]);

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'POST_DELETED',
      entityType: 'post',
      entityId: postId,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: { previous_status: post.status },
    });
  });

  return { deleted: true, post_id: postId };
}

/**
 * M2.7: POST /api/v1/posts/:postId/publish-now (bắt buộc Idempotency-Key)
 * - Đẩy job vào `pg-boss` trong cùng DB transaction (`enqueueNewPostTarget`).
 * - Thực thi quy tắc `dry_run` một chiều: nếu đã có bản ghi dry-run hoàn thành (`is_dry_run = TRUE`)
 *   và lần này đăng thật (`effectiveDryRun = false`), giữ nguyên bản ghi dry-run cũ và tạo bản ghi
 *   `post_targets` MỚI với `is_dry_run = FALSE`.
 */
export async function publishPostNow({
  dbPool,
  config,
  queueAdapter,
  req,
  postId,
  body,
  rawIdempotencyKey,
}) {
  if (!queueAdapter) {
    throw new AppError(503, 'QUEUE_UNAVAILABLE', 'Hàng đợi pg-boss chưa sẵn sàng để xếp hàng đăng bài');
  }

  const effectiveDryRun = computeEffectiveDryRun(config.DRY_RUN, body.dry_run);
  const endpoint = `POST /api/v1/posts/${postId}/publish-now`;

  const result = await runWithIdempotency({
    dbPool,
    userId: req.user.id,
    endpoint,
    rawKey: rawIdempotencyKey,
    requestPayload: {
      post_id: postId,
      effective_dry_run: effectiveDryRun,
      stagger_delay_sec: body.stagger_delay_sec,
      jitter_max_sec: body.jitter_max_sec,
    },
    onReplay: async ({ existing }) => {
      const userCheck = await dbPool.query(
        `SELECT id, role, is_active FROM users WHERE id = $1`,
        [req.user.id]
      );
      if (userCheck.rowCount === 0 || !userCheck.rows[0].is_active) {
        throw new AppError(403, 'USER_DEACTIVATED', 'Tài khoản đã bị vô hiệu hóa');
      }

      const summary = existing.response_body || {};
      const pageIdsToVerify = Array.isArray(summary.page_ids) ? summary.page_ids : [];
      if (userCheck.rows[0].role !== 'admin' && pageIdsToVerify.length > 0) {
        await loadPagesAndVerifyPermission(dbPool, req.user, pageIdsToVerify, 'can_publish_now');
      }

      const freshPost = await fetchPostWithDetails(dbPool, postId, {
        user: req.user,
        includeDryRun: true,
      });
      if (!freshPost) {
        throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Bài đăng không còn tồn tại');
      }
      return {
        post: freshPost,
        queued_target_ids: summary.target_ids || [],
      };
    },
    execute: async ({ keyHash, saveResponseInTx }) => {
      const outcomeData = await withTransaction(dbPool, async (client, txDb) => {
        const postRes = await client.query(`SELECT * FROM posts WHERE id = $1 FOR UPDATE`, [postId]);
        if (postRes.rowCount === 0) {
          throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy bài đăng để xuất bản');
        }
        const post = postRes.rows[0];

        if (req.user.role !== 'admin' && post.author_id !== req.user.id) {
          throw new AppError(403, 'POST_ACCESS_DENIED', 'Bạn chỉ được xuất bản bài đăng do chính mình tạo');
        }

        const mediaRes = await client.query(
          `SELECT media_asset_id FROM post_media WHERE post_id = $1 ORDER BY sort_order ASC`,
          [postId]
        );
        const mediaIds = mediaRes.rows.map((r) => r.media_asset_id);
        await validateMediaAssetsIfAny(client, req.user, post.post_type, mediaIds);

        const targetsRes = await client.query(
          `SELECT pt.*, fp.fb_page_id, fp.page_name, fp.template_variables
           FROM post_targets pt
           JOIN fb_pages fp ON fp.id = pt.page_id
           WHERE pt.post_id = $1
           ORDER BY pt.created_at ASC, pt.id ASC
           FOR UPDATE OF pt`,
          [postId]
        );
        if (targetsRes.rowCount === 0) {
          throw new AppError(400, 'POST_HAS_NO_TARGETS', 'Bài đăng chưa có Page đích nào để xuất bản');
        }

        const allPageIds = [...new Set(targetsRes.rows.map((t) => t.page_id))];
        await loadPagesAndVerifyPermission(client, req.user, allPageIds, 'can_publish_now');

        if (!effectiveDryRun) {
          await assertPagesPublishableForReal(client, allPageIds);
        }

        // Nhóm targets theo page_id để áp dụng quy tắc dry_run một chiều
        const targetsByPage = new Map();
        for (const t of targetsRes.rows) {
          if (!targetsByPage.has(t.page_id)) targetsByPage.set(t.page_id, []);
          targetsByPage.get(t.page_id).push(t);
        }

        const nowMs = Date.now();
        const queuedTargetIds = [];
        let index = 0;

        for (const [pageId, pageTargets] of targetsByPage.entries()) {
          const jitterMs =
            body.jitter_max_sec > 0
              ? crypto.randomInt(0, body.jitter_max_sec * 1000 + 1)
              : 0;
          const scheduledFor = new Date(
            nowMs + index * body.stagger_delay_sec * 1000 + jitterMs
          );
          index += 1;

          const realRow = pageTargets.find((t) => t.is_dry_run === false);
          const dryRow = pageTargets.find((t) => t.is_dry_run === true);
          let targetToQueue = null;

          if (!effectiveDryRun) {
            if (realRow) {
              if (realRow.status === 'published' || realRow.status === 'publishing' || realRow.status === 'scheduled_on_fb') {
                throw new AppError(
                  409,
                  'TARGET_ALREADY_PUBLISHED',
                  `Page ${pageId} của bài đăng này đã xuất bản hoặc đang xử lý`
                );
              }
              await assertContentNotDuplicateForRealPage(client, {
                pageId,
                contentHash: realRow.content_hash,
                dedupWindowHours: post.dedup_window_hours,
                excludePostId: postId,
              });
              const updRes = await client.query(
                `UPDATE post_targets
                 SET status = 'scheduled',
                     schedule_mode = 'immediate',
                     scheduled_for = $2,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING *`,
                [realRow.id, scheduledFor]
              );
              targetToQueue = updRes.rows[0];
            } else if (dryRow && dryRow.status === 'draft') {
              // Bản nháp dry_run chưa từng chạy -> có thể chuyển trực tiếp sang thật vì chưa từng có is_dry_run=FALSE
              await assertContentNotDuplicateForRealPage(client, {
                pageId,
                contentHash: dryRow.content_hash,
                dedupWindowHours: post.dedup_window_hours,
                excludePostId: postId,
              });
              const updRes = await client.query(
                `UPDATE post_targets
                 SET is_dry_run = FALSE,
                     status = 'scheduled',
                     schedule_mode = 'immediate',
                     scheduled_for = $2,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING *`,
                [dryRow.id, scheduledFor]
              );
              targetToQueue = updRes.rows[0];
            } else if (dryRow) {
              // QUY TẮC MỘT CHIỀU: dry-run đã chạy -> giữ nguyên bản ghi dry-run cũ, TẠO BẢN GHI MỚI is_dry_run = FALSE
              const renderedMessage = renderTemplateMessage(
                dryRow.variant_message ?? post.base_message ?? '',
                buildTemplateVarsForPage(dryRow)
              );
              const contentHash = computeContentHash({
                postType: post.post_type,
                renderedMessage,
                linkUrl: post.link_url ?? null,
                mediaAssetIds: mediaIds,
              });
              await assertContentNotDuplicateForRealPage(client, {
                pageId,
                contentHash,
                dedupWindowHours: post.dedup_window_hours,
                excludePostId: postId,
              });

              const targetIdemKey = computeTargetIdempotencyKey(req.user.id, keyHash, pageId);
              const insRes = await client.query(
                `INSERT INTO post_targets (
                   post_id, page_id, variant_message, rendered_message, content_hash,
                   schedule_mode, scheduled_for, status, idempotency_key, is_dry_run
                 )
                 VALUES ($1, $2, $3, $4, $5, 'immediate', $6, 'scheduled', $7, FALSE)
                 RETURNING *`,
                [
                  postId,
                  pageId,
                  dryRow.variant_message ?? null,
                  renderedMessage,
                  contentHash,
                  scheduledFor,
                  targetIdemKey,
                ]
              );
              targetToQueue = insRes.rows[0];
            }
          } else {
            // effectiveDryRun === true
            if (dryRow) {
              if (dryRow.status === 'published' || dryRow.status === 'publishing') {
                throw new AppError(
                  409,
                  'TARGET_ALREADY_PUBLISHED',
                  `Bản ghi dry-run cho Page ${pageId} đã hoàn thành hoặc đang chạy`
                );
              }
              const updRes = await client.query(
                `UPDATE post_targets
                 SET status = 'scheduled',
                     schedule_mode = 'immediate',
                     scheduled_for = $2,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING *`,
                [dryRow.id, scheduledFor]
              );
              targetToQueue = updRes.rows[0];
            } else {
              // Chỉ có bản ghi real trước đó (hoặc draft real) -> tạo bản ghi dry-run mới (is_dry_run = TRUE)
              const baseRef = realRow;
              const renderedMessage = renderTemplateMessage(
                baseRef.variant_message ?? post.base_message ?? '',
                buildTemplateVarsForPage(baseRef)
              );
              const contentHash = computeContentHash({
                postType: post.post_type,
                renderedMessage,
                linkUrl: post.link_url ?? null,
                mediaAssetIds: mediaIds,
              });
              const targetIdemKey = computeTargetIdempotencyKey(req.user.id, keyHash, pageId);
              const insRes = await client.query(
                `INSERT INTO post_targets (
                   post_id, page_id, variant_message, rendered_message, content_hash,
                   schedule_mode, scheduled_for, status, idempotency_key, is_dry_run
                 )
                 VALUES ($1, $2, $3, $4, $5, 'immediate', $6, 'scheduled', $7, TRUE)
                 RETURNING *`,
                [
                  postId,
                  pageId,
                  baseRef.variant_message ?? null,
                  renderedMessage,
                  contentHash,
                  scheduledFor,
                  targetIdemKey,
                ]
              );
              targetToQueue = insRes.rows[0];
            }
          }

          const jobId = await queueAdapter.enqueueNewPostTarget(
            targetToQueue.id,
            {
              dryRun: Boolean(targetToQueue.is_dry_run),
            },
            {
              scheduledFor,
              txDb,
            }
          );

          await client.query(
            `UPDATE post_targets SET queue_job_id = $2, updated_at = NOW() WHERE id = $1`,
            [targetToQueue.id, String(jobId)]
          );
          queuedTargetIds.push(targetToQueue.id);
        }

        await client.query(
          `UPDATE posts
           SET status = 'processing',
               schedule_mode = 'immediate',
               updated_at = NOW()
           WHERE id = $1`,
          [postId]
        );

        await writeAuditLog(client, {
          userId: req.user.id,
          action: 'POST_PUBLISH_NOW_QUEUED',
          entityType: 'post',
          entityId: postId,
          ipAddress: extractClientIp(req),
          userAgent: extractSafeUserAgent(req),
          metadata: {
            queued_target_ids: queuedTargetIds,
            is_dry_run: effectiveDryRun,
          },
        });

        await saveResponseInTx(client, {
          statusCode: 202,
          summaryPayload: {
            post_id: postId,
            target_ids: queuedTargetIds,
            page_ids: allPageIds,
          },
        });

        const freshPost = await fetchPostWithDetails(client, postId, {
          user: req.user,
          includeDryRun: true,
        });
        return {
          post: freshPost,
          queued_target_ids: queuedTargetIds,
        };
      });

      return {
        statusCode: 202,
        data: outcomeData,
      };
    },
  });

  if (result.isError) {
    result.error.idempotentReplayed = result.replayed;
    throw result.error;
  }

  return result;
}

/**
 * M2.8: POST /api/v1/post-targets/:targetId/retry
 * - Kiểm tra `can_publish_now = TRUE` và ownership (`sub_user` chỉ retry bài của mình).
 * - Nếu `needs_reconcile = TRUE`, đối soát trước qua `reconcileTargetsForPage`; nếu bài thực ra đã lên Facebook
 *   thì cập nhật trạng thái và KHÔNG đẩy job đăng lại.
 */
export async function retryPostTarget({
  dbPool,
  config,
  graphClient,
  queueAdapter,
  req,
  targetId,
}) {
  if (!queueAdapter) {
    throw new AppError(503, 'QUEUE_UNAVAILABLE', 'Hàng đợi pg-boss chưa sẵn sàng');
  }

  // Bước 1: Kiểm tra tồn tại & quyền trước khi đối soát
  const preRes = await dbPool.query(
    `SELECT pt.*, p.author_id, p.post_type, p.dedup_window_hours
     FROM post_targets pt
     JOIN posts p ON p.id = pt.post_id
     WHERE pt.id = $1`,
    [targetId]
  );
  if (preRes.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy post target để thử lại');
  }
  const preTarget = preRes.rows[0];

  if (req.user.role !== 'admin' && preTarget.author_id !== req.user.id) {
    throw new AppError(403, 'POST_ACCESS_DENIED', 'Bạn chỉ được retry bài đăng do chính mình tạo');
  }
  await loadPagesAndVerifyPermission(dbPool, req.user, [preTarget.page_id], 'can_publish_now');

  let reconciledBeforeRetry = false;
  if (preTarget.needs_reconcile) {
    reconciledBeforeRetry = true;
    await reconcileTargetsForPage({
      dbPool,
      config,
      graphClient,
      boss: queueAdapter.boss ?? null,
      pageId: preTarget.page_id,
      targetIds: [targetId],
      limit: 1,
      requeueIfRetryable: false,
      actorUserId: req.user.id,
    });
  }

  const outcome = await withTransaction(dbPool, async (client, txDb) => {
    const lockRes = await client.query(
      `SELECT pt.*, p.author_id, p.post_type, p.dedup_window_hours
       FROM post_targets pt
       JOIN posts p ON p.id = pt.post_id
       WHERE pt.id = $1
       FOR UPDATE OF pt`,
      [targetId]
    );
    const target = lockRes.rows[0];

    if (target.status === 'published' || target.status === 'scheduled_on_fb') {
      return {
        reconciled_before_retry: reconciledBeforeRetry,
        already_published: true,
        queued: false,
        post_target: serializePostTarget(target),
      };
    }

    if (target.status !== 'failed' && target.status !== 'failed_retryable') {
      throw new AppError(
        409,
        'TARGET_NOT_RETRYABLE',
        `Không thể retry target đang ở trạng thái ${target.status}`
      );
    }

    if (!target.is_dry_run) {
      await assertPagesPublishableForReal(client, [target.page_id]);
      await assertContentNotDuplicateForRealPage(client, {
        pageId: target.page_id,
        contentHash: target.content_hash,
        dedupWindowHours: target.dedup_window_hours,
        excludePostId: target.post_id,
      });
    }

    const scheduledFor = new Date();
    const updRes = await client.query(
      `UPDATE post_targets
       SET status = 'scheduled',
           scheduled_for = $2,
           attempt_count = 0,
           next_retry_at = NULL,
           needs_reconcile = FALSE,
           last_error_code = NULL,
           last_error_subcode = NULL,
           last_error_category = NULL,
           last_error_message = NULL,
           last_fbtrace_id = NULL,
           publishing_started_at = NULL,
           publishing_heartbeat_at = NULL,
           publishing_lease_expires_at = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [targetId, scheduledFor]
    );

    const jobId = await queueAdapter.enqueueNewPostTarget(
      targetId,
      {
        dryRun: Boolean(target.is_dry_run),
        manualRetry: true,
      },
      {
        scheduledFor,
        txDb,
      }
    );

    const finalRes = await client.query(
      `UPDATE post_targets
       SET queue_job_id = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [targetId, String(jobId)]
    );

    await client.query(
      `UPDATE posts SET status = 'processing', updated_at = NOW() WHERE id = $1`,
      [target.post_id]
    );

    await writeAuditLog(client, {
      userId: req.user.id,
      pageId: target.page_id,
      action: 'POST_TARGET_RETRIED',
      entityType: 'post_target',
      entityId: targetId,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: {
        reconciled_before_retry: reconciledBeforeRetry,
        previous_status: target.status,
        queue_job_id: String(jobId),
      },
    });

    return {
      reconciled_before_retry: reconciledBeforeRetry,
      already_published: false,
      queued: true,
      post_target: serializePostTarget(finalRes.rows[0] || updRes.rows[0]),
    };
  });

  return outcome;
}

/**
 * Mở rộng `target_page_ids` + `target_group_ids`, kiểm tra giới hạn `maxTargetPages`
 * và (với `sub_user`) bảo đảm có quyền trên 100% thành viên của từng nhóm.
 */
export async function expandTargetPagesWithGroups(
  client,
  user,
  targetPageIds = [],
  targetGroupIds = [],
  maxTargetPages = 50
) {
  const uniqueGroups = [...new Set(targetGroupIds)];
  const groupMemberPageIds = [];

  if (uniqueGroups.length > 0) {
    const groupsRes = await client.query(
      `SELECT id, name FROM page_groups WHERE id = ANY($1::uuid[])`,
      [uniqueGroups]
    );
    const foundGroups = new Set(groupsRes.rows.map((g) => g.id));
    const missingGroups = uniqueGroups.filter((id) => !foundGroups.has(id));
    if (missingGroups.length > 0) {
      throw new AppError(
        404,
        'RESOURCE_NOT_FOUND',
        `Không tìm thấy nhóm Page: ${missingGroups.join(', ')}`,
        { missing_group_ids: missingGroups }
      );
    }

    const memRes = await client.query(
      `SELECT group_id, page_id
       FROM page_group_members
       WHERE group_id = ANY($1::uuid[])
       ORDER BY group_id ASC, page_id ASC`,
      [uniqueGroups]
    );
    const membersByGroup = new Map();
    for (const row of memRes.rows) {
      if (!membersByGroup.has(row.group_id)) membersByGroup.set(row.group_id, []);
      membersByGroup.get(row.group_id).push(row.page_id);
      groupMemberPageIds.push(row.page_id);
    }

    if (user.role !== 'admin') {
      const allMemberIds = [...new Set(groupMemberPageIds)];
      const permSet = new Set();
      if (allMemberIds.length > 0) {
        const pRes = await client.query(
          `SELECT page_id FROM user_page_permissions
           WHERE user_id = $1 AND page_id = ANY($2::uuid[])`,
          [user.id, allMemberIds]
        );
        for (const r of pRes.rows) permSet.add(r.page_id);
      }

      for (const gid of uniqueGroups) {
        const members = membersByGroup.get(gid) || [];
        if (members.length === 0 || members.some((pid) => !permSet.has(pid))) {
          throw new AppError(
            403,
            'PAGE_ACCESS_DENIED',
            `Tài khoản không có đủ quyền trên toàn bộ Page thuộc nhóm ${gid}`,
            { denied_group_id: gid }
          );
        }
      }
    }
  }

  const mergedPageIds = [...new Set([...targetPageIds, ...groupMemberPageIds])];
  if (mergedPageIds.length === 0) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Danh sách Page đích sau khi mở rộng nhóm đang rỗng'
    );
  }
  if (mergedPageIds.length > maxTargetPages) {
    throw new AppError(
      400,
      'BULK_PAGE_LIMIT_EXCEEDED',
      `Tổng số Page đích (${mergedPageIds.length}) vượt quá giới hạn tối đa ${maxTargetPages} Page/request`,
      { page_count: mergedPageIds.length, limit: maxTargetPages }
    );
  }

  return mergedPageIds;
}

/**
 * Kiểm tra quota ngày (`Asia/Ho_Chi_Minh`) của Page cho ngày đích khi đặt lịch `fb_native` thật.
 */
export async function assertPageQuotaForScheduledDate(client, page, scheduledFor) {
  const quotaRes = await client.query(
    `SELECT COUNT(*)::int AS used_count
     FROM post_targets
     WHERE page_id = $1
       AND is_dry_run = FALSE
       AND (
         (status = 'published' AND (published_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = ($2::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
         OR (status = 'publishing' AND ($2::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
         OR (status = 'scheduled_on_fb' AND fb_scheduled_publish_time IS NOT NULL AND (to_timestamp(fb_scheduled_publish_time) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = ($2::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
       )`,
    [page.id, scheduledFor]
  );
  const used = Number(quotaRes.rows[0]?.used_count || 0);
  if (used >= Number(page.max_posts_per_day || 0)) {
    throw new AppError(
      409,
      'PAGE_DAILY_QUOTA_EXCEEDED',
      `Page "${page.page_name}" đã đạt giới hạn ${page.max_posts_per_day} bài/ngày tại ngày hẹn giờ`,
      { page_id: page.id, used_on_date: used, max_posts_per_day: page.max_posts_per_day }
    );
  }
}

/**
 * Chuẩn bị input media an toàn trên đĩa/URL cho việc gọi Meta Graph API (`fb_native`).
 */
function resolvePostMediaForGraph(config, asset) {
  if (asset.storage_path) {
    const baseDir = path.resolve(config.MEDIA_STORAGE_DIR);
    const absPath = path.resolve(baseDir, asset.storage_path);
    if (!absPath.startsWith(`${baseDir}${path.sep}`)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'storage_path không hợp lệ');
    }
    if (fs.existsSync(absPath)) {
      return {
        localPath: absPath,
        filename: path.basename(absPath),
        mimeType: asset.mime_type,
        fileSize: fs.statSync(absPath).size,
        remoteUrl: asset.remote_url || null,
      };
    }
  }
  if (asset.remote_url) {
    return {
      localPath: null,
      filename: 'remote-media',
      mimeType: asset.mime_type,
      fileSize: asset.file_size_bytes ? Number(asset.file_size_bytes) : null,
      remoteUrl: asset.remote_url,
    };
  }
  throw new AppError(400, 'MEDIA_FILE_MISSING', `Không tìm thấy file cho media asset ${asset.id}`);
}

/**
 * Gọi Meta Graph API hẹn giờ native (`published=false, scheduled_publish_time`).
 * Cần đối chiếu tài liệu Meta về `scheduled_publish_time` đối với từng loại bài `photo`/`multi_photo`/`video`.
 */
export async function publishFbNativeToGraph({
  graphClient,
  config,
  page,
  post,
  mediaAssets = [],
  renderedMessage,
  unixSec,
}) {
  const pageAccessToken = decryptToken(
    {
      ciphertext: page.encrypted_page_token,
      keyId: page.encryption_key_id,
      iv: page.encryption_iv,
      authTag: page.encryption_auth_tag,
    },
    config.ENCRYPTION_KEYS_JSON
  );

  if (post.post_type === 'text' || post.post_type === 'link') {
    const res = await graphClient.publishFeedPost({
      fbPageId: page.fb_page_id,
      pageAccessToken,
      message: renderedMessage,
      link: post.post_type === 'link' ? post.link_url : undefined,
      published: false,
      scheduledPublishTime: unixSec,
    });
    return { fbPostId: res?.id ? String(res.id) : null, raw: res };
  }

  if (post.post_type === 'photo') {
    const mediaInput = resolvePostMediaForGraph(config, mediaAssets[0]);
    const res = await graphClient.publishPhotoPost({
      fbPageId: page.fb_page_id,
      pageAccessToken,
      caption: renderedMessage || undefined,
      imagePath: mediaInput.localPath || undefined,
      imageUrl: mediaInput.localPath ? undefined : mediaInput.remoteUrl,
      filename: mediaInput.filename,
      mimeType: mediaInput.mimeType,
      published: false,
      scheduledPublishTime: unixSec,
    });
    return {
      fbPostId: res?.post_id ? String(res.post_id) : res?.id ? String(res.id) : null,
      raw: res,
    };
  }

  if (post.post_type === 'multi_photo') {
    const uploadedIds = [];
    for (const asset of mediaAssets) {
      const mediaInput = resolvePostMediaForGraph(config, asset);
      const up = await graphClient.uploadUnpublishedPhoto({
        fbPageId: page.fb_page_id,
        pageAccessToken,
        imagePath: mediaInput.localPath || undefined,
        imageUrl: mediaInput.localPath ? undefined : mediaInput.remoteUrl,
        filename: mediaInput.filename,
        mimeType: mediaInput.mimeType,
      });
      if (!up?.id) {
        throw new GraphApiError({
          statusCode: 502,
          code: 'GRAPH_API_INVALID_RESPONSE',
          message: 'Meta Graph API không trả về id ảnh tạm khi hẹn giờ multi_photo',
        });
      }
      uploadedIds.push(String(up.id));
    }
    const res = await graphClient.publishFeedPost({
      fbPageId: page.fb_page_id,
      pageAccessToken,
      message: renderedMessage || undefined,
      attachedMediaIds: uploadedIds,
      published: false,
      scheduledPublishTime: unixSec,
    });
    return { fbPostId: res?.id ? String(res.id) : null, raw: res, uploadedIds };
  }

  if (post.post_type === 'video') {
    const mediaInput = resolvePostMediaForGraph(config, mediaAssets[0]);
    const res = await graphClient.publishVideoResumable({
      fbPageId: page.fb_page_id,
      pageAccessToken,
      videoPath: mediaInput.localPath || undefined,
      videoUrl: mediaInput.localPath ? undefined : mediaInput.remoteUrl,
      fileSize: mediaInput.fileSize ?? undefined,
      title: post.title || undefined,
      description: renderedMessage || undefined,
      filename: mediaInput.filename,
      mimeType: mediaInput.mimeType,
      published: false,
      scheduledPublishTime: unixSec,
    });
    return { fbPostId: res?.id ? String(res.id) : null, raw: res };
  }

  throw new AppError(400, 'VALIDATION_ERROR', `post_type không được hỗ trợ: ${post.post_type}`);
}

/**
 * Áp dụng quy tắc `is_dry_run` một chiều cho một Page thuộc bài đăng khi chuẩn bị schedule / publish.
 */
async function resolveOrInsertScheduleTargetRow(
  client,
  {
    post,
    pageId,
    pageTargets,
    effectiveDryRun,
    scheduleMode,
    scheduledFor,
    unixSec,
    targetStatus,
    dryRunPayload,
    mediaIds,
    userId,
    keyHash,
  }
) {
  const realRow = pageTargets.find((t) => t.is_dry_run === false);
  const dryRow = pageTargets.find((t) => t.is_dry_run === true);

  if (!effectiveDryRun) {
    if (realRow) {
      if (['published', 'publishing', 'scheduled_on_fb'].includes(realRow.status)) {
        throw new AppError(
          409,
          'TARGET_ALREADY_PUBLISHED',
          `Page ${pageId} của bài đăng này đã xuất bản hoặc đang hẹn lịch`
        );
      }
      await assertContentNotDuplicateForRealPage(client, {
        pageId,
        contentHash: realRow.content_hash,
        dedupWindowHours: post.dedup_window_hours,
        excludePostId: post.id,
      });
      const updRes = await client.query(
        `UPDATE post_targets
         SET status = $2,
             schedule_mode = $3,
             scheduled_for = $4,
             fb_scheduled_publish_time = $5,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [realRow.id, targetStatus, scheduleMode, scheduledFor, unixSec]
      );
      return updRes.rows[0];
    }

    if (dryRow && dryRow.status === 'draft') {
      await assertContentNotDuplicateForRealPage(client, {
        pageId,
        contentHash: dryRow.content_hash,
        dedupWindowHours: post.dedup_window_hours,
        excludePostId: post.id,
      });
      const updRes = await client.query(
        `UPDATE post_targets
         SET is_dry_run = FALSE,
             status = $2,
             schedule_mode = $3,
             scheduled_for = $4,
             fb_scheduled_publish_time = $5,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [dryRow.id, targetStatus, scheduleMode, scheduledFor, unixSec]
      );
      return updRes.rows[0];
    }

    const renderedMessage = renderTemplateMessage(
      dryRow.variant_message ?? post.base_message ?? '',
      buildTemplateVarsForPage(dryRow)
    );
    const contentHash = computeContentHash({
      postType: post.post_type,
      renderedMessage,
      linkUrl: post.link_url ?? null,
      mediaAssetIds: mediaIds,
    });
    await assertContentNotDuplicateForRealPage(client, {
      pageId,
      contentHash,
      dedupWindowHours: post.dedup_window_hours,
      excludePostId: post.id,
    });
    const targetIdemKey = computeTargetIdempotencyKey(userId, keyHash, pageId);
    const insRes = await client.query(
      `INSERT INTO post_targets (
         post_id, page_id, variant_message, rendered_message, content_hash,
         schedule_mode, scheduled_for, fb_scheduled_publish_time, status, idempotency_key, is_dry_run
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE)
       RETURNING *`,
      [
        post.id,
        pageId,
        dryRow.variant_message ?? null,
        renderedMessage,
        contentHash,
        scheduleMode,
        scheduledFor,
        unixSec,
        targetStatus,
        targetIdemKey,
      ]
    );
    return insRes.rows[0];
  }

  // effectiveDryRun === true
  if (dryRow) {
    if (dryRow.status === 'published' || dryRow.status === 'publishing') {
      throw new AppError(
        409,
        'TARGET_ALREADY_PUBLISHED',
        `Bản ghi dry-run cho Page ${pageId} đã hoàn thành hoặc đang chạy`
      );
    }
    const updRes = await client.query(
      `UPDATE post_targets
       SET status = $2,
           schedule_mode = $3,
           scheduled_for = $4,
           fb_scheduled_publish_time = $5,
           dry_run_payload = COALESCE($6::jsonb, dry_run_payload),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        dryRow.id,
        targetStatus,
        scheduleMode,
        scheduledFor,
        unixSec,
        dryRunPayload ? JSON.stringify(dryRunPayload) : null,
      ]
    );
    return updRes.rows[0];
  }

  const baseRef = realRow;
  const renderedMessage = renderTemplateMessage(
    baseRef.variant_message ?? post.base_message ?? '',
    buildTemplateVarsForPage(baseRef)
  );
  const contentHash = computeContentHash({
    postType: post.post_type,
    renderedMessage,
    linkUrl: post.link_url ?? null,
    mediaAssetIds: mediaIds,
  });
  const targetIdemKey = computeTargetIdempotencyKey(userId, keyHash, pageId);
  const insRes = await client.query(
    `INSERT INTO post_targets (
       post_id, page_id, variant_message, rendered_message, content_hash,
       schedule_mode, scheduled_for, fb_scheduled_publish_time, status, idempotency_key,
       is_dry_run, dry_run_payload
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE, $11::jsonb)
     RETURNING *`,
    [
      post.id,
      pageId,
      baseRef.variant_message ?? null,
      renderedMessage,
      contentHash,
      scheduleMode,
      scheduledFor,
      unixSec,
      targetStatus,
      targetIdemKey,
      dryRunPayload ? JSON.stringify(dryRunPayload) : null,
    ]
  );
  return insRes.rows[0];
}

/**
 * M4.1: POST /api/v1/posts/:postId/schedule (`internal` hoặc `fb_native`).
 */
export async function schedulePost({
  dbPool,
  config,
  queueAdapter,
  graphClient,
  req,
  postId,
  body,
  rawIdempotencyKey,
}) {
  if (body.schedule_mode === 'internal' && !queueAdapter) {
    throw new AppError(503, 'QUEUE_UNAVAILABLE', 'Hàng đợi pg-boss chưa sẵn sàng để hẹn giờ bài đăng');
  }

  const effectiveDryRun = computeEffectiveDryRun(config.DRY_RUN, body.dry_run);
  if (body.schedule_mode === 'fb_native' && !effectiveDryRun && !graphClient) {
    throw new AppError(503, 'GRAPH_CLIENT_UNAVAILABLE', 'Graph API client chưa sẵn sàng để hẹn lịch fb_native');
  }

  const endpoint = `POST /api/v1/posts/${postId}/schedule`;
  const result = await runWithIdempotency({
    dbPool,
    userId: req.user.id,
    endpoint,
    rawKey: rawIdempotencyKey,
    requestPayload: {
      post_id: postId,
      schedule_mode: body.schedule_mode,
      scheduled_at: body.scheduled_at,
      timezone: body.timezone,
      stagger_delay_sec: body.stagger_delay_sec,
      jitter_max_sec: body.jitter_max_sec,
      effective_dry_run: effectiveDryRun,
    },
    onReplay: async ({ existing }) => {
      const userCheck = await dbPool.query(
        `SELECT id, role, is_active FROM users WHERE id = $1`,
        [req.user.id]
      );
      if (userCheck.rowCount === 0 || !userCheck.rows[0].is_active) {
        throw new AppError(403, 'USER_DEACTIVATED', 'Tài khoản đã bị vô hiệu hóa');
      }
      const summary = existing.response_body || {};
      const pageIdsToVerify = Array.isArray(summary.page_ids) ? summary.page_ids : [];
      if (userCheck.rows[0].role !== 'admin' && pageIdsToVerify.length > 0) {
        await loadPagesAndVerifyPermission(dbPool, req.user, pageIdsToVerify, 'can_schedule_post');
      }
      const freshPost = await fetchPostWithDetails(dbPool, postId, {
        user: req.user,
        includeDryRun: true,
      });
      if (!freshPost) {
        throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Bài đăng không còn tồn tại');
      }
      return {
        post: freshPost,
        scheduled_target_ids: summary.target_ids || [],
      };
    },
    execute: async ({ keyHash, saveResponseInTx }) => {
      const preparedState = await withTransaction(dbPool, async (client, txDb) => {
        const postRes = await client.query(`SELECT * FROM posts WHERE id = $1 FOR UPDATE`, [postId]);
        if (postRes.rowCount === 0) {
          throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy bài đăng để hẹn giờ');
        }
        const post = postRes.rows[0];
        if (req.user.role !== 'admin' && post.author_id !== req.user.id) {
          throw new AppError(403, 'POST_ACCESS_DENIED', 'Bạn chỉ được hẹn giờ bài đăng do chính mình tạo');
        }

        const targetsRes = await client.query(
          `SELECT pt.*, fp.fb_page_id, fp.page_name, fp.template_variables
           FROM post_targets pt
           JOIN fb_pages fp ON fp.id = pt.page_id
           WHERE pt.post_id = $1
           ORDER BY pt.created_at ASC, pt.id ASC
           FOR UPDATE OF pt`,
          [postId]
        );
        if (targetsRes.rowCount === 0) {
          throw new AppError(400, 'POST_HAS_NO_TARGETS', 'Bài đăng chưa có Page đích nào để hẹn giờ');
        }

        const mediaRes = await client.query(
          `SELECT pm.media_asset_id, ma.source_type, ma.media_type, ma.mime_type,
                  ma.file_size_bytes, ma.storage_path, ma.remote_url
           FROM post_media pm
           INNER JOIN media_assets ma ON ma.id = pm.media_asset_id
           WHERE pm.post_id = $1
           ORDER BY pm.sort_order ASC`,
          [postId]
        );
        const mediaAssets = mediaRes.rows;
        const mediaIds = mediaAssets.map((m) => m.media_asset_id);
        await validateMediaAssetsIfAny(client, req.user, post.post_type, mediaIds);

        const allPageIds = [...new Set(targetsRes.rows.map((t) => t.page_id))];
        await loadPagesAndVerifyPermission(client, req.user, allPageIds, 'can_schedule_post');

        if (!effectiveDryRun) {
          await assertPagesPublishableForReal(client, allPageIds);
        }

        const lockedPagesRes = await client.query(
          `SELECT * FROM fb_pages WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
          [allPageIds]
        );
        const fullPageMap = new Map(lockedPagesRes.rows.map((p) => [p.id, p]));

        const targetsByPage = new Map();
        for (const t of targetsRes.rows) {
          if (!targetsByPage.has(t.page_id)) targetsByPage.set(t.page_id, []);
          targetsByPage.get(t.page_id).push(t);
        }

        const baseMs = Date.parse(body.scheduled_at);
        const nowMs = Date.now();
        const fbMinMs = nowMs + 10 * 60 * 1000;
        const fbMaxMs = nowMs + 30 * 24 * 60 * 60 * 1000;

        const preparedItems = [];
        let index = 0;

        for (const [pageId, pageTargets] of targetsByPage.entries()) {
          const jitterMs =
            body.jitter_max_sec > 0
              ? crypto.randomInt(0, body.jitter_max_sec * 1000 + 1)
              : 0;
          const scheduledFor = new Date(
            baseMs + index * body.stagger_delay_sec * 1000 + jitterMs
          );
          index += 1;

          if (body.schedule_mode === 'fb_native') {
            if (scheduledFor.getTime() < fbMinMs || scheduledFor.getTime() > fbMaxMs) {
              throw new AppError(
                400,
                'VALIDATION_ERROR',
                'Với schedule_mode=fb_native, mọi mốc thời gian (gồm giãn cách + jitter) phải nằm trong khoảng 10 phút đến 30 ngày'
              );
            }
          }

          const page = fullPageMap.get(pageId);
          const unixSec =
            body.schedule_mode === 'fb_native'
              ? Math.floor(scheduledFor.getTime() / 1000)
              : null;

          if (body.schedule_mode === 'fb_native' && !effectiveDryRun) {
            await assertPageQuotaForScheduledDate(client, page, scheduledFor);
          }

          const targetStatus =
            body.schedule_mode === 'fb_native' && effectiveDryRun
              ? 'scheduled_on_fb'
              : 'scheduled';

          const baseRef = pageTargets[0];
          const previewRendered = renderTemplateMessage(
            baseRef.variant_message ?? post.base_message ?? '',
            buildTemplateVarsForPage(page)
          );
          const dryRunPayload =
            body.schedule_mode === 'fb_native' && effectiveDryRun
              ? {
                  simulated: true,
                  schedule_mode: 'fb_native',
                  fb_page_id: page.fb_page_id,
                  page_name: page.page_name,
                  post_type: post.post_type,
                  message: previewRendered,
                  link: post.link_url || null,
                  fb_scheduled_publish_time: unixSec,
                  evaluated_at: new Date().toISOString(),
                }
              : null;

          const targetRow = await resolveOrInsertScheduleTargetRow(client, {
            post,
            pageId,
            pageTargets,
            effectiveDryRun,
            scheduleMode: body.schedule_mode,
            scheduledFor,
            unixSec,
            targetStatus,
            dryRunPayload,
            mediaIds,
            userId: req.user.id,
            keyHash,
          });

          if (body.schedule_mode === 'internal') {
            const jobId = await queueAdapter.enqueueNewPostTarget(
              targetRow.id,
              { dryRun: Boolean(targetRow.is_dry_run) },
              { scheduledFor, txDb }
            );
            await client.query(
              `UPDATE post_targets SET queue_job_id = $2, updated_at = NOW() WHERE id = $1`,
              [targetRow.id, String(jobId)]
            );
          }

          preparedItems.push({ target: targetRow, page, scheduledFor, unixSec });
        }

        if (body.schedule_mode === 'internal' || effectiveDryRun) {
          const targetIds = preparedItems.map((i) => i.target.id);
          await client.query(
            `UPDATE posts
             SET status = 'scheduled',
                 schedule_mode = $2,
                 scheduled_at = $3,
                 stagger_delay_sec = $4,
                 jitter_max_sec = $5,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              postId,
              body.schedule_mode,
              new Date(body.scheduled_at),
              body.stagger_delay_sec,
              body.jitter_max_sec,
            ]
          );

          await writeAuditLog(client, {
            userId: req.user.id,
            action: 'POST_SCHEDULED',
            entityType: 'post',
            entityId: postId,
            ipAddress: extractClientIp(req),
            userAgent: extractSafeUserAgent(req),
            metadata: {
              schedule_mode: body.schedule_mode,
              scheduled_at: body.scheduled_at,
              target_ids: targetIds,
              is_dry_run: effectiveDryRun,
            },
          });

          await saveResponseInTx(client, {
            statusCode: 200,
            summaryPayload: {
              post_id: postId,
              target_ids: targetIds,
              page_ids: allPageIds,
            },
          });

          const freshPost = await fetchPostWithDetails(client, postId, {
            user: req.user,
            includeDryRun: true,
          });
          return {
            done: true,
            statusCode: 200,
            data: {
              post: freshPost,
              scheduled_target_ids: targetIds,
            },
          };
        }

        return {
          done: false,
          post,
          mediaAssets,
          allPageIds,
          preparedItems,
        };
      });

      if (preparedState.done) {
        return {
          statusCode: preparedState.statusCode,
          data: preparedState.data,
        };
      }

      // Nhánh `fb_native` thật (effectiveDryRun = false): gọi Meta Graph API ngoài transaction DB
      const { post, mediaAssets, allPageIds, preparedItems } = preparedState;
      const succeededIds = [];
      let firstGraphErr = null;

      for (const item of preparedItems) {
        try {
          const graphRes = await publishFbNativeToGraph({
            graphClient,
            config,
            page: item.page,
            post,
            mediaAssets,
            renderedMessage: item.target.rendered_message,
            unixSec: item.unixSec,
          });

          const fbPostId = graphRes.fbPostId;
          if (!fbPostId) {
            throw new GraphApiError({
              statusCode: 502,
              code: 'GRAPH_API_INVALID_RESPONSE',
              message: 'Meta Graph API không trả về id bài hẹn lịch fb_native',
            });
          }

          await dbPool.query(
            `UPDATE post_targets
             SET status = 'scheduled_on_fb',
                 fb_post_id = $2,
                 fb_scheduled_publish_time = $3,
                 fb_unpublished_media_ids = COALESCE($4::jsonb, fb_unpublished_media_ids),
                 last_error_code = NULL,
                 last_error_subcode = NULL,
                 last_error_category = NULL,
                 last_error_message = NULL,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              item.target.id,
              fbPostId,
              item.unixSec,
              Array.isArray(graphRes.uploadedIds) ? JSON.stringify(graphRes.uploadedIds) : null,
            ]
          );
          succeededIds.push(item.target.id);
        } catch (err) {
          if (!firstGraphErr) firstGraphErr = err;
          const classified = classifyGraphError(err, 1);
          const safeErrMsg = redactString(String(err?.message || 'Graph API Error'), [
            config.FB_APP_SECRET,
          ]).slice(0, 1000);
          await dbPool.query(
            `UPDATE post_targets
             SET status = 'failed',
                 last_error_code = $2,
                 last_error_subcode = $3,
                 last_error_category = $4,
                 last_error_message = $5,
                 last_fbtrace_id = $6,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              item.target.id,
              classified.fbCode,
              classified.fbSubcode,
              classified.category,
              safeErrMsg,
              classified.fbtraceId,
            ]
          );
        }
      }

      const finalData = await withTransaction(dbPool, async (client) => {
        await syncMasterPostStatus(client, postId);
        await client.query(
          `UPDATE posts
           SET schedule_mode = 'fb_native',
               scheduled_at = $2,
               stagger_delay_sec = $3,
               jitter_max_sec = $4,
               updated_at = NOW()
           WHERE id = $1`,
          [postId, new Date(body.scheduled_at), body.stagger_delay_sec, body.jitter_max_sec]
        );

        await writeAuditLog(client, {
          userId: req.user.id,
          action: 'POST_SCHEDULED',
          entityType: 'post',
          entityId: postId,
          ipAddress: extractClientIp(req),
          userAgent: extractSafeUserAgent(req),
          metadata: {
            schedule_mode: 'fb_native',
            scheduled_at: body.scheduled_at,
            target_ids: succeededIds,
            is_dry_run: false,
          },
        });

        if (succeededIds.length > 0) {
          await saveResponseInTx(client, {
            statusCode: 200,
            summaryPayload: {
              post_id: postId,
              target_ids: succeededIds,
              page_ids: allPageIds,
            },
          });
        }

        const freshPost = await fetchPostWithDetails(client, postId, {
          user: req.user,
          includeDryRun: true,
        });
        return {
          post: freshPost,
          scheduled_target_ids: succeededIds,
        };
      });

      if (succeededIds.length === 0 && firstGraphErr) {
        throw firstGraphErr;
      }

      return {
        statusCode: 200,
        data: finalData,
      };
    },
  });

  if (result.isError) {
    result.error.idempotentReplayed = result.replayed;
    throw result.error;
  }

  return result;
}

const CANCELLABLE_TARGET_STATUSES = new Set([
  'draft',
  'scheduled',
  'failed_retryable',
  'scheduled_on_fb',
]);

async function executeCancelTargets({
  dbPool,
  config,
  queueAdapter,
  graphClient,
  req,
  postId,
  targetIdsFilter = null,
}) {
  // Thu thập thông tin các target cần hủy và xóa node trên Meta trước nếu `scheduled_on_fb` thật
  const preCheck = await withTransaction(dbPool, async (client) => {
    const postRes = await client.query(`SELECT * FROM posts WHERE id = $1 FOR UPDATE`, [postId]);
    if (postRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy bài đăng');
    }
    const post = postRes.rows[0];
    if (req.user.role !== 'admin' && post.author_id !== req.user.id) {
      throw new AppError(403, 'POST_ACCESS_DENIED', 'Bạn chỉ được hủy bài đăng do chính mình tạo');
    }

    const targetsRes = await client.query(
      `SELECT pt.*, fp.fb_page_id, fp.encrypted_page_token, fp.encryption_key_id,
              fp.encryption_iv, fp.encryption_auth_tag
       FROM post_targets pt
       INNER JOIN fb_pages fp ON fp.id = pt.page_id
       WHERE pt.post_id = $1
         AND ($2::uuid[] IS NULL OR pt.id = ANY($2::uuid[]))
       FOR UPDATE OF pt`,
      [postId, targetIdsFilter]
    );
    if (targetsRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page đích thuộc bài đăng');
    }

    const pageIds = [...new Set(targetsRes.rows.map((t) => t.page_id))];
    await loadPagesAndVerifyPermission(client, req.user, pageIds, 'can_schedule_post');

    const cancellable = [];
    for (const t of targetsRes.rows) {
      if (t.status === 'publishing') {
        if (targetIdsFilter) {
          throw new AppError(409, 'TARGET_PUBLISHING_IN_PROGRESS', 'Target đang trong quá trình đăng, không thể hủy');
        }
        continue;
      }
      if (CANCELLABLE_TARGET_STATUSES.has(t.status)) {
        cancellable.push(t);
      } else if (targetIdsFilter && t.status === 'published') {
        throw new AppError(409, 'TARGET_ALREADY_PUBLISHED', 'Bài đã đăng lên Facebook, không thể hủy qua cancel');
      }
    }

    if (cancellable.length === 0 && !targetsRes.rows.every((t) => t.status === 'cancelled')) {
      throw new AppError(409, 'NO_CANCELLABLE_TARGETS', 'Không có Page đích nào ở trạng thái có thể hủy');
    }

    return { cancellable };
  });

  // Gọi DELETE /{fb_post_id} cho các target `scheduled_on_fb` có đăng thật
  for (const t of preCheck.cancellable) {
    if (t.status === 'scheduled_on_fb' && t.is_dry_run === false && t.fb_post_id) {
      if (!graphClient) {
        throw new AppError(503, 'GRAPH_CLIENT_UNAVAILABLE', 'Graph API client chưa sẵn sàng để hủy bài trên Facebook');
      }
      const pageAccessToken = decryptToken(
        {
          ciphertext: t.encrypted_page_token,
          keyId: t.encryption_key_id,
          iv: t.encryption_iv,
          authTag: t.encryption_auth_tag,
        },
        config.ENCRYPTION_KEYS_JSON
      );
      await graphClient.deleteNode({ nodeId: t.fb_post_id, pageAccessToken });
    }
  }

  return withTransaction(dbPool, async (client, txDb) => {
    const cancelledIds = [];
    for (const t of preCheck.cancellable) {
      if (t.queue_job_id && queueAdapter?.boss) {
        try {
          await queueAdapter.boss.cancel(QUEUE_NAMES.POST_PUBLISH_PAGE, t.queue_job_id, { db: txDb });
        } catch {
          // Bỏ qua nếu job đã hoàn tất hoặc không còn trên hàng đợi
        }
      }

      const updRes = await client.query(
        `UPDATE post_targets
         SET status = 'cancelled',
             updated_at = NOW()
         WHERE id = $1
           AND status IN ('draft', 'scheduled', 'failed_retryable', 'scheduled_on_fb')
         RETURNING id`,
        [t.id]
      );
      if (updRes.rowCount > 0) {
        cancelledIds.push(t.id);
      }
    }

    await syncMasterPostStatus(client, postId);

    await writeAuditLog(client, {
      userId: req.user.id,
      action: targetIdsFilter ? 'POST_TARGET_CANCELLED' : 'POST_CANCELLED',
      entityType: targetIdsFilter ? 'post_target' : 'post',
      entityId: targetIdsFilter ? targetIdsFilter[0] : postId,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: {
        post_id: postId,
        cancelled_target_ids: cancelledIds,
      },
    });

    const freshPost = await fetchPostWithDetails(client, postId, {
      user: req.user,
      includeDryRun: true,
    });
    return {
      post: freshPost,
      cancelled_target_ids: cancelledIds,
    };
  });
}

/**
 * M4.2: POST /api/v1/posts/:postId/cancel
 */
export async function cancelPostTargets({
  dbPool,
  config,
  queueAdapter,
  graphClient,
  req,
  postId,
}) {
  return executeCancelTargets({
    dbPool,
    config,
    queueAdapter,
    graphClient,
    req,
    postId,
    targetIdsFilter: null,
  });
}

/**
 * Hủy riêng 1 target (`POST /api/v1/post-targets/:targetId/cancel`).
 */
export async function cancelSinglePostTarget({
  dbPool,
  config,
  queueAdapter,
  graphClient,
  req,
  targetId,
}) {
  const findRes = await dbPool.query(
    `SELECT post_id FROM post_targets WHERE id = $1 LIMIT 1`,
    [targetId]
  );
  if (findRes.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy post_target');
  }
  const result = await executeCancelTargets({
    dbPool,
    config,
    queueAdapter,
    graphClient,
    req,
    postId: findRes.rows[0].post_id,
    targetIdsFilter: [targetId],
  });
  const cancelledTarget = result.post?.targets?.find((t) => t.id === targetId) || null;
  return {
    post_target: cancelledTarget,
    cancelled_target_ids: result.cancelled_target_ids,
    post_status: result.post?.status || null,
  };
}
