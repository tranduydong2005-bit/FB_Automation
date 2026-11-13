/**
 * Service quản lý Facebook Pages (`src/modules/pages/service.mjs`)
 * - Strict DTO Whitelist (`serializePage`): tuyệt đối không trả `encrypted_page_token`, `encryption_iv`, `encryption_auth_tag`, `encryption_key_id`.
 * - Phân quyền xem Page: `admin` thấy tất cả; `sub_user` chỉ thấy Page có trong `user_page_permissions`.
 * - Tính `quota_today` theo múi giờ `Asia/Ho_Chi_Minh` CHỈ đếm `is_dry_run = FALSE` (gồm `published` hôm nay + `publishing` + `scheduled_on_fb` hẹn hôm nay).
 */

import { writeAuditLog, extractClientIp, extractSafeUserAgent } from '../../common/audit.mjs';
import { decryptToken } from '../../common/crypto.mjs';
import { AppError } from '../../common/errors.mjs';
import { withTransaction } from '../../infra/db.mjs';
import { GraphApiError } from '../../infra/graph-client.mjs';
import { reconcileTargetsForPage } from '../posts/worker.mjs';

/**
 * DTO Whitelist cho `fb_pages`.
 */
export function serializePage(row, myPermissions = undefined) {
  if (!row) return null;
  const dto = {
    id: row.id,
    connected_account_id: row.connected_account_id,
    fb_page_id: row.fb_page_id,
    page_name: row.page_name,
    category: row.category ?? null,
    category_list: row.category_list ?? [],
    tasks: Array.isArray(row.tasks) ? row.tasks : [],
    status: row.status,
    token_status: row.token_status,
    reauth_reason: row.reauth_reason ?? null,
    is_auto_post_enabled: Boolean(row.is_auto_post_enabled),
    pause_reason: row.pause_reason ?? null,
    paused_at: row.paused_at ?? null,
    max_posts_per_day: Number(row.max_posts_per_day),
    min_interval_seconds: Number(row.min_interval_seconds),
    allowed_time_windows: row.allowed_time_windows ?? [],
    template_variables: row.template_variables ?? {},
    configured_insight_metrics: row.configured_insight_metrics ?? [],
    buc_cooldown_until: row.buc_cooldown_until ?? null,
    last_buc_usage_json: row.last_buc_usage_json ?? null,
    webhook_subscribed: Boolean(row.webhook_subscribed),
    last_synced_at: row.last_synced_at ?? null,
    last_token_checked_at: row.last_token_checked_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };

  if (myPermissions !== undefined) {
    dto.my_permissions = myPermissions
      ? {
          can_create_post: Boolean(myPermissions.can_create_post),
          can_schedule_post: Boolean(myPermissions.can_schedule_post),
          can_publish_now: Boolean(myPermissions.can_publish_now),
          can_view_insights: Boolean(myPermissions.can_view_insights),
        }
      : null;
  }

  return dto;
}

function decodeCursor(cursorStr) {
  if (!cursorStr) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursorStr, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.created_at !== 'string' || typeof parsed.id !== 'string') {
      throw new Error('Invalid cursor shape');
    }
    const dt = new Date(parsed.created_at);
    if (Number.isNaN(dt.getTime())) {
      throw new Error('Invalid cursor timestamp');
    }
    return { created_at: dt.toISOString(), id: parsed.id };
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'Tham số cursor phân trang không hợp lệ');
  }
}

function encodeCursor(row) {
  return Buffer.from(
    JSON.stringify({
      created_at: new Date(row.created_at).toISOString(),
      id: row.id,
    }),
    'utf8'
  ).toString('base64url');
}

/**
 * M1.9: Danh sách Page theo quyền & bộ lọc (cursor pagination).
 */
export async function listPagesForUser({ dbPool, user, filters }) {
  const { limit, cursor, status, token_status, search, is_auto_post_enabled } = filters;
  const decodedCursor = decodeCursor(cursor);

  const values = [];
  const whereClauses = [];
  let joinSql = '';
  let permSelectSql = '';

  if (user.role === 'sub_user') {
    values.push(user.id);
    const uIdx = values.length;
    joinSql = `INNER JOIN user_page_permissions upp ON upp.page_id = p.id AND upp.user_id = $${uIdx}`;
    permSelectSql = `,
      upp.can_create_post AS upp_can_create_post,
      upp.can_schedule_post AS upp_can_schedule_post,
      upp.can_publish_now AS upp_can_publish_now,
      upp.can_view_insights AS upp_can_view_insights`;
  }

  if (status) {
    values.push(status);
    whereClauses.push(`p.status = $${values.length}`);
  }
  if (token_status) {
    values.push(token_status);
    whereClauses.push(`p.token_status = $${values.length}`);
  }
  if (typeof is_auto_post_enabled === 'boolean') {
    values.push(is_auto_post_enabled);
    whereClauses.push(`p.is_auto_post_enabled = $${values.length}`);
  }
  if (search) {
    values.push(`%${search}%`);
    const sIdx = values.length;
    whereClauses.push(`(p.page_name ILIKE $${sIdx} OR p.fb_page_id ILIKE $${sIdx})`);
  }
  if (decodedCursor) {
    values.push(decodedCursor.created_at, decodedCursor.id);
    const tsIdx = values.length - 1;
    const idIdx = values.length;
    whereClauses.push(`(p.created_at, p.id) < ($${tsIdx}::timestamptz, $${idIdx}::uuid)`);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  values.push(limit + 1);
  const limitIdx = values.length;

  const queryRes = await dbPool.query(
    `SELECT
       p.id,
       p.connected_account_id,
       p.fb_page_id,
       p.page_name,
       p.category,
       p.category_list,
       p.tasks,
       p.status,
       p.token_status,
       p.reauth_reason,
       p.is_auto_post_enabled,
       p.pause_reason,
       p.paused_at,
       p.max_posts_per_day,
       p.min_interval_seconds,
       p.allowed_time_windows,
       p.template_variables,
       p.configured_insight_metrics,
       p.buc_cooldown_until,
       p.last_buc_usage_json,
       p.webhook_subscribed,
       p.last_synced_at,
       p.last_token_checked_at,
       p.created_at,
       p.updated_at
       ${permSelectSql}
     FROM fb_pages p
     ${joinSql}
     ${whereSql}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT $${limitIdx}`,
    values
  );

  const hasMore = queryRes.rows.length > limit;
  const pageRows = hasMore ? queryRes.rows.slice(0, limit) : queryRes.rows;
  const nextCursor = hasMore ? encodeCursor(pageRows[pageRows.length - 1]) : null;

  const items = pageRows.map((row) =>
    user.role === 'sub_user'
      ? serializePage(row, {
          can_create_post: row.upp_can_create_post,
          can_schedule_post: row.upp_can_schedule_post,
          can_publish_now: row.upp_can_publish_now,
          can_view_insights: row.upp_can_view_insights,
        })
      : serializePage(row)
  );

  return {
    items,
    pagination: {
      limit,
      has_more: hasMore,
      next_cursor: nextCursor,
    },
  };
}

/**
 * M1.10: Xem chi tiết cấu hình 1 Page & quota đã dùng trong ngày (theo Asia/Ho_Chi_Minh, CHỈ tính `is_dry_run = FALSE`).
 */
export async function getPageDetailsForUser({ dbPool, user, pageId }) {
  const pageRes = await dbPool.query(
    `SELECT
       id,
       connected_account_id,
       fb_page_id,
       page_name,
       category,
       category_list,
       tasks,
       status,
       token_status,
       reauth_reason,
       is_auto_post_enabled,
       pause_reason,
       paused_at,
       max_posts_per_day,
       min_interval_seconds,
       allowed_time_windows,
       template_variables,
       configured_insight_metrics,
       buc_cooldown_until,
       last_buc_usage_json,
       webhook_subscribed,
       last_synced_at,
       last_token_checked_at,
       created_at,
       updated_at
     FROM fb_pages
     WHERE id = $1
     LIMIT 1`,
    [pageId]
  );

  const page = pageRes.rows[0];
  if (!page) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page yêu cầu');
  }

  let myPermissions;
  if (user.role === 'sub_user') {
    const permRes = await dbPool.query(
      `SELECT can_create_post, can_schedule_post, can_publish_now, can_view_insights
       FROM user_page_permissions
       WHERE user_id = $1 AND page_id = $2
       LIMIT 1`,
      [user.id, pageId]
    );
    if (permRes.rowCount === 0) {
      throw new AppError(403, 'PAGE_ACCESS_DENIED', 'Bạn không có quyền truy cập Page này');
    }
    myPermissions = permRes.rows[0];
  }

  // Đếm quota đã dùng trong ngày hiện tại theo Asia/Ho_Chi_Minh (chỉ tính bài đăng thật is_dry_run = FALSE)
  const quotaRes = await dbPool.query(
    `SELECT
       COUNT(*) FILTER (
         WHERE status = 'published'
           AND (published_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
       ) AS published_today,
       COUNT(*) FILTER (
         WHERE status = 'publishing'
       ) AS publishing_now,
       COUNT(*) FILTER (
         WHERE status = 'scheduled_on_fb'
           AND fb_scheduled_publish_time IS NOT NULL
           AND (to_timestamp(fb_scheduled_publish_time) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
       ) AS scheduled_on_fb_today
     FROM post_targets
     WHERE page_id = $1
       AND is_dry_run = FALSE
       AND status IN ('published', 'publishing', 'scheduled_on_fb')`,
    [pageId]
  );

  const qRow = quotaRes.rows[0] || {};
  const publishedToday = Number(qRow.published_today || 0);
  const publishingNow = Number(qRow.publishing_now || 0);
  const scheduledOnFbToday = Number(qRow.scheduled_on_fb_today || 0);
  const usedToday = publishedToday + publishingNow + scheduledOnFbToday;

  return {
    page: serializePage(page, myPermissions),
    quota_today: {
      timezone: 'Asia/Ho_Chi_Minh',
      used: usedToday,
      published_today: publishedToday,
      publishing_now: publishingNow,
      scheduled_on_fb_today: scheduledOnFbToday,
      max_posts_per_day: Number(page.max_posts_per_day),
      remaining: Math.max(0, Number(page.max_posts_per_day) - usedToday),
    },
  };
}

/**
 * M1.11: Cập nhật cấu hình Page (`admin` only).
 * Quy tắc 2.3.6: `is_auto_post_enabled` ở endpoint này CHỈ cho phép đặt `false` (đặt `pause_reason = 'MANUAL_ADMIN'`).
 * Để bật lại phải gọi `POST /api/v1/pages/:pageId/resume`.
 */
export async function updatePageConfig({ dbPool, req, pageId, patch }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const setClauses = [];
  const values = [pageId];

  if (patch.is_auto_post_enabled === false) {
    values.push('MANUAL_ADMIN');
    const reasonIdx = values.length;
    setClauses.push(
      `is_auto_post_enabled = FALSE`,
      `pause_reason = $${reasonIdx}`,
      `paused_at = NOW()`
    );
  }
  if (patch.max_posts_per_day !== undefined) {
    values.push(patch.max_posts_per_day);
    setClauses.push(`max_posts_per_day = $${values.length}`);
  }
  if (patch.min_interval_seconds !== undefined) {
    values.push(patch.min_interval_seconds);
    setClauses.push(`min_interval_seconds = $${values.length}`);
  }
  if (patch.allowed_time_windows !== undefined) {
    values.push(JSON.stringify(patch.allowed_time_windows));
    setClauses.push(`allowed_time_windows = $${values.length}::jsonb`);
  }
  if (patch.template_variables !== undefined) {
    values.push(JSON.stringify(patch.template_variables));
    setClauses.push(`template_variables = $${values.length}::jsonb`);
  }
  if (patch.configured_insight_metrics !== undefined) {
    values.push(patch.configured_insight_metrics);
    setClauses.push(`configured_insight_metrics = $${values.length}::text[]`);
  }

  setClauses.push(`updated_at = NOW()`);

  const updatedPage = await withTransaction(dbPool, async (client) => {
    const updateRes = await client.query(
      `UPDATE fb_pages
       SET ${setClauses.join(', ')}
       WHERE id = $1
       RETURNING
         id, connected_account_id, fb_page_id, page_name, category, category_list, tasks,
         status, token_status, reauth_reason, is_auto_post_enabled, pause_reason, paused_at,
         max_posts_per_day, min_interval_seconds, allowed_time_windows, template_variables,
         configured_insight_metrics, buc_cooldown_until, last_buc_usage_json, webhook_subscribed,
         last_synced_at, last_token_checked_at, created_at, updated_at`,
      values
    );

    if (updateRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page để cập nhật cấu hình');
    }

    await writeAuditLog(client, {
      userId: req.user.id,
      pageId,
      action: 'PAGE_CONFIG_UPDATED',
      entityType: 'fb_page',
      entityId: pageId,
      ipAddress: ip,
      userAgent,
      metadata: {
        updated_fields: Object.keys(patch),
        ...(patch.is_auto_post_enabled === false ? { pause_reason: 'MANUAL_ADMIN' } : {}),
      },
    });

    return updateRes.rows[0];
  });

  return {
    page: serializePage(updatedPage),
  };
}

/**
 * M2.10: POST /api/v1/pages/:pageId/resume (chỉ admin)
 * - Mở khóa lại `is_auto_post_enabled = TRUE` khi Page có `status IN ('active', 'paused')`
 *   và `token_status IN ('valid', 'expiring_soon')` (từ chối nếu `revoked` hoặc `reauth_required`).
 */
export async function resumePageAutoPost({ dbPool, req, pageId, note }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const updatedPage = await withTransaction(dbPool, async (client) => {
    const pageRes = await client.query(
      `SELECT id, status, token_status, is_auto_post_enabled, pause_reason, paused_at,
              encrypted_page_token
       FROM fb_pages
       WHERE id = $1
       FOR UPDATE`,
      [pageId]
    );

    if (pageRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page để mở khóa');
    }

    const page = pageRes.rows[0];
    if (page.status === 'revoked' || page.token_status === 'revoked') {
      throw new AppError(
        409,
        'PAGE_REVOKED',
        'Page đã bị thu hồi quyền trên Facebook; hãy cấp quyền lại qua OAuth trước khi resume'
      );
    }

    if (
      page.status === 'reauth_required' ||
      page.token_status === 'reauth_required' ||
      !page.encrypted_page_token
    ) {
      throw new AppError(
        409,
        'PAGE_REAUTH_REQUIRED',
        'Page đang yêu cầu xác thực lại token OAuth trước khi bật lại auto-post'
      );
    }

    if (page.status !== 'active' && page.status !== 'paused') {
      throw new AppError(
        409,
        'PAGE_STATUS_INVALID',
        `Không thể resume Page ở trạng thái ${page.status}`
      );
    }

    if (page.token_status !== 'valid' && page.token_status !== 'expiring_soon') {
      throw new AppError(
        409,
        'PAGE_TOKEN_NOT_VALID',
        `Token của Page không hợp lệ (${page.token_status}), cần xác thực lại trước khi resume`
      );
    }

    const updateRes = await client.query(
      `UPDATE fb_pages
       SET status = 'active',
           is_auto_post_enabled = TRUE,
           pause_reason = NULL,
           paused_at = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING
         id, connected_account_id, fb_page_id, page_name, category, category_list, tasks,
         status, token_status, reauth_reason, is_auto_post_enabled, pause_reason, paused_at,
         max_posts_per_day, min_interval_seconds, allowed_time_windows, template_variables,
         configured_insight_metrics, buc_cooldown_until, last_buc_usage_json, webhook_subscribed,
         last_synced_at, last_token_checked_at, created_at, updated_at`,
      [pageId]
    );

    await writeAuditLog(client, {
      userId: req.user.id,
      pageId,
      action: 'PAGE_RESUMED',
      entityType: 'fb_page',
      entityId: pageId,
      ipAddress: ip,
      userAgent,
      metadata: {
        previous_status: page.status,
        previous_pause_reason: page.pause_reason,
        note: note ?? null,
      },
    });

    return updateRes.rows[0];
  });

  return {
    page: serializePage(updatedPage),
  };
}

/**
 * M2.11: POST /api/v1/pages/:pageId/reconcile-posts (chỉ admin)
 * - Đối soát thủ công các target đang kẹt `publishing`, `needs_reconcile = TRUE` hoặc `scheduled_on_fb`
 *   với `/published_posts` & `/scheduled_posts` trên Graph API.
 */
export async function reconcilePagePosts({
  dbPool,
  config,
  graphClient,
  queueAdapter = null,
  req,
  pageId,
  limit = 10,
}) {
  const existsRes = await dbPool.query(`SELECT id FROM fb_pages WHERE id = $1`, [pageId]);
  if (existsRes.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page để đối soát bài đăng');
  }

  const summary = await reconcileTargetsForPage({
    dbPool,
    config,
    graphClient,
    boss: queueAdapter?.boss ?? null,
    pageId,
    limit,
    requeueIfRetryable: false,
    actorUserId: req.user.id,
  });

  const items = Array.isArray(summary?.items) ? summary.items : [];

  await writeAuditLog(dbPool, {
    userId: req.user.id,
    pageId,
    action: 'PAGE_POSTS_RECONCILED',
    entityType: 'fb_page',
    entityId: pageId,
    ipAddress: extractClientIp(req),
    userAgent: extractSafeUserAgent(req),
    metadata: {
      limit,
      checked_count: summary?.checked ?? items.length,
      outcomes: items.map((r) => ({ target_id: r.target_id, outcome: r.outcome })),
    },
  });

  return {
    page_id: pageId,
    checked_count: summary?.checked ?? items.length,
    summary,
    results: items,
  };
}

/**
 * M7.3: POST /api/v1/pages/:pageId/webhook-subscribe (chỉ admin)
 * Gọi `POST /{fb_page_id}/subscribed_apps` với `Authorization: Bearer <PAGE_TOKEN>` + `appsecret_proof`
 * (danh sách `subscribed_fields` cần đối chiếu tài liệu Meta).
 */
export async function subscribePageWebhookForAdmin({
  dbPool,
  config,
  graphClient,
  req,
  pageId,
  subscribedFields = ['feed'],
}) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const pageRes = await dbPool.query(
    `SELECT id, fb_page_id, page_name, status, token_status,
            encrypted_page_token, encryption_key_id, encryption_iv, encryption_auth_tag
     FROM fb_pages
     WHERE id = $1
     LIMIT 1`,
    [pageId]
  );
  if (pageRes.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page để đăng ký webhook');
  }

  const page = pageRes.rows[0];
  if (page.status === 'revoked' || page.token_status === 'revoked') {
    throw new AppError(409, 'PAGE_REVOKED', 'Page đã bị thu hồi quyền trên Facebook');
  }
  if (
    page.status === 'reauth_required' ||
    page.token_status === 'reauth_required' ||
    !page.encrypted_page_token
  ) {
    throw new AppError(409, 'PAGE_REAUTH_REQUIRED', 'Page cần xác thực lại token OAuth');
  }

  const pageAccessToken = decryptToken(
    {
      ciphertext: page.encrypted_page_token,
      keyId: page.encryption_key_id,
      iv: page.encryption_iv,
      authTag: page.encryption_auth_tag,
    },
    config.ENCRYPTION_KEYS_JSON
  );

  let graphResult = { success: true, simulated_dry_run: Boolean(config.DRY_RUN) };
  if (!config.DRY_RUN) {
    graphResult = await graphClient.subscribePageWebhook({
      fbPageId: page.fb_page_id,
      pageAccessToken,
      subscribedFields,
    });
  }

  const updatedPage = await withTransaction(dbPool, async (client) => {
    const updateRes = await client.query(
      `UPDATE fb_pages
       SET webhook_subscribed = TRUE,
           updated_at = NOW()
       WHERE id = $1
       RETURNING
         id, connected_account_id, fb_page_id, page_name, category, category_list, tasks,
         status, token_status, reauth_reason, is_auto_post_enabled, pause_reason, paused_at,
         max_posts_per_day, min_interval_seconds, allowed_time_windows, template_variables,
         configured_insight_metrics, buc_cooldown_until, last_buc_usage_json, webhook_subscribed,
         last_synced_at, last_token_checked_at, created_at, updated_at`,
      [pageId]
    );

    await writeAuditLog(client, {
      userId: req.user.id,
      pageId,
      action: 'PAGE_WEBHOOK_SUBSCRIBED',
      entityType: 'fb_page',
      entityId: pageId,
      ipAddress: ip,
      userAgent,
      metadata: {
        fb_page_id: page.fb_page_id,
        subscribed_fields: subscribedFields,
        dry_run: Boolean(config.DRY_RUN),
      },
    });

    return updateRes.rows[0];
  });

  return {
    page: serializePage(updatedPage),
    subscribed_fields: subscribedFields,
    graph_response: graphResult,
  };
}

/**
 * M7.4: DELETE /api/v1/pages/:pageId/webhook-subscribe (chỉ admin)
 * Gọi `DELETE /{fb_page_id}/subscribed_apps` với `Authorization: Bearer <PAGE_TOKEN>` + `appsecret_proof`.
 */
export async function unsubscribePageWebhookForAdmin({
  dbPool,
  config,
  graphClient,
  req,
  pageId,
}) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const pageRes = await dbPool.query(
    `SELECT id, fb_page_id, page_name, status, token_status,
            encrypted_page_token, encryption_key_id, encryption_iv, encryption_auth_tag
     FROM fb_pages
     WHERE id = $1
     LIMIT 1`,
    [pageId]
  );
  if (pageRes.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page để hủy đăng ký webhook');
  }

  const page = pageRes.rows[0];
  if (page.status === 'revoked' || page.token_status === 'revoked') {
    throw new AppError(409, 'PAGE_REVOKED', 'Page đã bị thu hồi quyền trên Facebook');
  }
  if (
    page.status === 'reauth_required' ||
    page.token_status === 'reauth_required' ||
    !page.encrypted_page_token
  ) {
    throw new AppError(409, 'PAGE_REAUTH_REQUIRED', 'Page cần xác thực lại token OAuth');
  }

  const pageAccessToken = decryptToken(
    {
      ciphertext: page.encrypted_page_token,
      keyId: page.encryption_key_id,
      iv: page.encryption_iv,
      authTag: page.encryption_auth_tag,
    },
    config.ENCRYPTION_KEYS_JSON
  );

  let graphResult = { success: true, simulated_dry_run: Boolean(config.DRY_RUN) };
  if (!config.DRY_RUN) {
    graphResult = await graphClient.unsubscribePageWebhook({
      fbPageId: page.fb_page_id,
      pageAccessToken,
    });
  }

  const updatedPage = await withTransaction(dbPool, async (client) => {
    const updateRes = await client.query(
      `UPDATE fb_pages
       SET webhook_subscribed = FALSE,
           updated_at = NOW()
       WHERE id = $1
       RETURNING
         id, connected_account_id, fb_page_id, page_name, category, category_list, tasks,
         status, token_status, reauth_reason, is_auto_post_enabled, pause_reason, paused_at,
         max_posts_per_day, min_interval_seconds, allowed_time_windows, template_variables,
         configured_insight_metrics, buc_cooldown_until, last_buc_usage_json, webhook_subscribed,
         last_synced_at, last_token_checked_at, created_at, updated_at`,
      [pageId]
    );

    await writeAuditLog(client, {
      userId: req.user.id,
      pageId,
      action: 'PAGE_WEBHOOK_UNSUBSCRIBED',
      entityType: 'fb_page',
      entityId: pageId,
      ipAddress: ip,
      userAgent,
      metadata: {
        fb_page_id: page.fb_page_id,
        dry_run: Boolean(config.DRY_RUN),
      },
    });

    return updateRes.rows[0];
  });

  return {
    page: serializePage(updatedPage),
    graph_response: graphResult,
  };
}

/**
 * Đọc trực tiếp các bài viết đã đăng trên Facebook của 1 Page (`GET /api/v1/pages/:pageId/facebook-posts`).
 * - Kiểm tra quyền truy cập Page cho `sub_user` qua `user_page_permissions`.
 * - Khi `config.DRY_RUN === true`: không gọi mạng ra Facebook, trả về mảng rỗng với `simulated_dry_run: true`.
 * - Khi `config.DRY_RUN === false`: kiểm tra Page không `revoked`/`reauth_required`, giải mã token và gọi `graphClient.listPublishedPosts`.
 */
export async function listPageFacebookPostsForUser({
  dbPool,
  config,
  graphClient,
  user,
  pageId,
  limit = 20,
  after = undefined,
}) {
  const pageRes = await dbPool.query(
    `SELECT
       id,
       fb_page_id,
       page_name,
       status,
       token_status,
       encrypted_page_token,
       encryption_key_id,
       encryption_iv,
       encryption_auth_tag
     FROM fb_pages
     WHERE id = $1
     LIMIT 1`,
    [pageId]
  );

  const page = pageRes.rows[0];
  if (!page) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page yêu cầu');
  }

  if (user.role === 'sub_user') {
    const permRes = await dbPool.query(
      `SELECT 1
       FROM user_page_permissions
       WHERE user_id = $1 AND page_id = $2
       LIMIT 1`,
      [user.id, pageId]
    );
    if (permRes.rowCount === 0) {
      throw new AppError(403, 'PAGE_ACCESS_DENIED', 'Bạn không có quyền truy cập Page này');
    }
  }

  if (config.DRY_RUN) {
    return {
      items: [],
      pagination: {
        limit,
        has_more: false,
        next_cursor: null,
      },
      simulated_dry_run: true,
    };
  }

  if (page.status === 'revoked' || page.token_status === 'revoked') {
    throw new AppError(409, 'PAGE_REVOKED', 'Page đã bị thu hồi quyền trên Facebook');
  }
  if (
    page.status === 'reauth_required' ||
    page.token_status === 'reauth_required' ||
    !page.encrypted_page_token
  ) {
    throw new AppError(409, 'PAGE_REAUTH_REQUIRED', 'Page cần xác thực lại token OAuth');
  }

  const pageAccessToken = decryptToken(
    {
      ciphertext: page.encrypted_page_token,
      keyId: page.encryption_key_id,
      iv: page.encryption_iv,
      authTag: page.encryption_auth_tag,
    },
    config.ENCRYPTION_KEYS_JSON
  );

  const graphRes = await graphClient.listPublishedPosts({
    fbPageId: page.fb_page_id,
    pageAccessToken,
    limit,
    after,
  });

  const rawItems = Array.isArray(graphRes)
    ? graphRes
    : Array.isArray(graphRes?.items)
      ? graphRes.items
      : [];

  const fbPostIds = rawItems
    .map((post) => post?.id)
    .filter((id) => typeof id === 'string' && id.length > 0);

  const viewsByFbPostId = new Map();
  if (fbPostIds.length > 0) {
    const insightsRes = await dbPool.query(
      `SELECT DISTINCT ON (fb_post_id)
         fb_post_id,
         reach_count
       FROM post_insights_history
       WHERE page_id = $1
         AND fb_post_id = ANY($2::text[])
         AND is_dry_run = FALSE
       ORDER BY fb_post_id, fetched_at DESC`,
      [pageId, fbPostIds]
    );
    for (const row of insightsRes.rows) {
      viewsByFbPostId.set(
        row.fb_post_id,
        row.reach_count === null || row.reach_count === undefined ? null : Number(row.reach_count)
      );
    }
  }

  const items = rawItems.map((post) => {
    const firstAttachment =
      Array.isArray(post?.attachments?.data) && post.attachments.data.length > 0
        ? post.attachments.data[0]
        : null;

    const rawMediaType =
      typeof firstAttachment?.media_type === 'string' && firstAttachment.media_type.trim()
        ? firstAttachment.media_type.trim()
        : post.full_picture
          ? 'photo'
          : 'text';

    const mediaPreviewUrl =
      (typeof post.full_picture === 'string' && post.full_picture) ||
      (typeof firstAttachment?.media?.image?.src === 'string' && firstAttachment.media.image.src) ||
      null;

    const mediaSourceUrl =
      (typeof firstAttachment?.media?.source === 'string' && firstAttachment.media.source) ||
      (typeof firstAttachment?.url === 'string' && firstAttachment.url) ||
      null;

    const likesCount = Number(post?.reactions?.summary?.total_count ?? 0) || 0;
    const commentsCount = Number(post?.comments?.summary?.total_count ?? 0) || 0;
    const sharesCount = Number(post?.shares?.count ?? 0) || 0;
    const viewsCount = viewsByFbPostId.has(post.id) ? viewsByFbPostId.get(post.id) : null;

    return {
      id: post.id,
      message: typeof post.message === 'string' ? post.message : null,
      created_time: post.created_time ?? null,
      permalink_url: post.permalink_url ?? null,
      full_picture: post.full_picture ?? null,
      media_type: rawMediaType,
      media_preview_url: mediaPreviewUrl,
      media_source_url: mediaSourceUrl,
      likes_count: likesCount,
      comments_count: commentsCount,
      shares_count: sharesCount,
      views_count: viewsCount,
    };
  });

  const paging = graphRes?.paging || {};
  return {
    items,
    pagination: {
      limit,
      has_more: Boolean(paging.has_more),
      next_cursor: paging.next_cursor ?? null,
    },
    simulated_dry_run: false,
  };
}

/**
 * Xóa 1 bài viết trên Facebook (`DELETE /api/v1/pages/:pageId/facebook-posts/:fbPostId`, chỉ admin).
 * - Khi `config.DRY_RUN === true`: không gọi mạng ra Facebook, ghi audit log mô phỏng và trả về `simulated_dry_run: true`.
 * - Khi `config.DRY_RUN === false`: gọi `graphClient.deleteNode`, bắt `GraphApiError` (ví dụ bài cũ không phải do App tạo)
 *   để trả lỗi rõ ràng; khi xóa thành công thì đồng bộ `post_targets` khớp `(page_id, fb_post_id)` (`reconcile_status = 'drift_detected'`)
 *   và ghi `audit_logs` (`PAGE_FACEBOOK_POST_DELETED`).
 */
export async function deletePageFacebookPostForAdmin({
  dbPool,
  config,
  graphClient,
  req,
  pageId,
  fbPostId,
}) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const pageRes = await dbPool.query(
    `SELECT
       id,
       fb_page_id,
       page_name,
       status,
       token_status,
       encrypted_page_token,
       encryption_key_id,
       encryption_iv,
       encryption_auth_tag
     FROM fb_pages
     WHERE id = $1
     LIMIT 1`,
    [pageId]
  );

  const page = pageRes.rows[0];
  if (!page) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page yêu cầu');
  }

  if (config.DRY_RUN) {
    await writeAuditLog(dbPool, {
      userId: req.user.id,
      pageId,
      action: 'PAGE_FACEBOOK_POST_DELETED',
      entityType: 'fb_post',
      entityId: fbPostId,
      ipAddress: ip,
      userAgent,
      metadata: {
        fb_page_id: page.fb_page_id,
        fb_post_id: fbPostId,
        updated_target_ids: [],
        dry_run: true,
      },
    });

    return {
      deleted: true,
      fb_post_id: fbPostId,
      simulated_dry_run: true,
      updated_targets_count: 0,
    };
  }

  if (page.status === 'revoked' || page.token_status === 'revoked') {
    throw new AppError(409, 'PAGE_REVOKED', 'Page đã bị thu hồi quyền trên Facebook');
  }
  if (
    page.status === 'reauth_required' ||
    page.token_status === 'reauth_required' ||
    !page.encrypted_page_token
  ) {
    throw new AppError(409, 'PAGE_REAUTH_REQUIRED', 'Page cần xác thực lại token OAuth');
  }

  const pageAccessToken = decryptToken(
    {
      ciphertext: page.encrypted_page_token,
      keyId: page.encryption_key_id,
      iv: page.encryption_iv,
      authTag: page.encryption_auth_tag,
    },
    config.ENCRYPTION_KEYS_JSON
  );

  try {
    await graphClient.deleteNode({
      nodeId: fbPostId,
      pageAccessToken,
    });
  } catch (err) {
    if (err instanceof GraphApiError) {
      const fbCode =
        err.fbCode !== null && err.fbCode !== undefined ? Number(err.fbCode) : null;
      const isPermissionOrNotOwned =
        fbCode === 200 ||
        fbCode === 10 ||
        err.httpStatus === 403 ||
        /app|permission|owner|created/i.test(String(err.message || ''));

      if (isPermissionOrNotOwned) {
        throw new AppError(
          409,
          'FB_POST_DELETE_NOT_ALLOWED',
          `Meta từ chối xóa bài viết ${fbPostId} (thường do bài viết không phải do ứng dụng này tạo hoặc thiếu quyền xóa trên Facebook). Vui lòng mở trực tiếp bài viết trên Facebook để xóa thủ công. (${err.errorUserMsg || err.message})`,
          {
            fb_post_id: fbPostId,
            fb_code: err.fbCode,
            fb_subcode: err.fbSubcode,
            fbtrace_id: err.fbtraceId,
          }
        );
      }

      throw new AppError(
        err.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500 ? 400 : 502,
        'FB_POST_DELETE_FAILED',
        `Không xóa được bài viết ${fbPostId} trên Facebook: ${err.errorUserMsg || err.message}`,
        {
          fb_post_id: fbPostId,
          fb_code: err.fbCode,
          fb_subcode: err.fbSubcode,
          fbtrace_id: err.fbtraceId,
        }
      );
    }
    throw err;
  }

  const updatedTargetIds = await withTransaction(dbPool, async (client) => {
    const updRes = await client.query(
      `UPDATE post_targets
       SET reconcile_status = 'drift_detected',
           reconcile_note = 'Đã xóa trên Facebook bởi Admin',
           reconciled_at = NOW(),
           needs_reconcile = FALSE,
           updated_at = NOW()
       WHERE page_id = $1
         AND fb_post_id = $2
         AND is_dry_run = FALSE
       RETURNING id`,
      [pageId, fbPostId]
    );

    const targetIds = updRes.rows.map((r) => r.id);

    await writeAuditLog(client, {
      userId: req.user.id,
      pageId,
      action: 'PAGE_FACEBOOK_POST_DELETED',
      entityType: 'fb_post',
      entityId: fbPostId,
      ipAddress: ip,
      userAgent,
      metadata: {
        fb_page_id: page.fb_page_id,
        fb_post_id: fbPostId,
        updated_target_ids: targetIds,
        dry_run: false,
      },
    });

    return targetIds;
  });

  return {
    deleted: true,
    fb_post_id: fbPostId,
    simulated_dry_run: false,
    updated_targets_count: updatedTargetIds.length,
  };
}
