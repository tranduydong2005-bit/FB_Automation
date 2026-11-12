/**
 * Service Thu thập & Truy vấn Thống kê Bài đăng / Page (`src/modules/insights/service.mjs` — Bước g.4)
 * - Tách riêng truy vấn Post node (`reactions`, `comments`, `shares`) khỏi `/{fb_post_id}/insights`
 *   (danh sách metric khả dụng sau 15/06/2026 cần đối chiếu tài liệu Meta).
 * - Nếu Meta báo lỗi metric deprecated/invalid -> cô lập metric lỗi vào `deprecated_metrics`
 *   và tạo alert `INSIGHT_METRIC_DEPRECATED` trong `system_alerts`.
 * - Mặc định chỉ thống kê bài thật (`is_dry_run = FALSE`) trừ khi `include_dry_run = true`.
 */

import { extractClientIp, extractSafeUserAgent, writeAuditLog } from '../../common/audit.mjs';
import { decryptToken } from '../../common/crypto.mjs';
import { AppError } from '../../common/errors.mjs';
import { logger, redactString } from '../../common/logger.mjs';
import { withTransaction } from '../../infra/db.mjs';
import { GraphApiError } from '../../infra/graph-client.mjs';
import { QUEUE_NAMES } from '../../infra/queue.mjs';

const PREFERRED_REACH_METRICS = Object.freeze([
  'post_total_media_view_unique',
  'post_media_view',
  'post_impressions_unique',
  'post_impressions',
]);

function encodeInsightsCursor({ fetched_at, id }) {
  const iso = fetched_at instanceof Date ? fetched_at.toISOString() : String(fetched_at);
  return Buffer.from(JSON.stringify({ fetched_at: iso, id: String(id) }), 'utf8').toString('base64url');
}

function decodeInsightsCursor(token) {
  try {
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      typeof decoded.fetched_at !== 'string' ||
      Number.isNaN(Date.parse(decoded.fetched_at)) ||
      typeof decoded.id !== 'string' ||
      !/^\d+$/.test(decoded.id)
    ) {
      throw new Error('invalid_cursor_shape');
    }
    return {
      fetchedAt: new Date(decoded.fetched_at).toISOString(),
      id: decoded.id,
    };
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'Cursor phân trang không hợp lệ');
  }
}

export function serializeInsightSnapshot(row) {
  return {
    id: String(row.id),
    post_target_id: row.post_target_id,
    page_id: row.page_id,
    fb_post_id: row.fb_post_id,
    fetched_at: row.fetched_at,
    reactions_count: Number(row.reactions_count ?? 0),
    comments_count: Number(row.comments_count ?? 0),
    shares_count: Number(row.shares_count ?? 0),
    reach_count: row.reach_count !== null && row.reach_count !== undefined ? Number(row.reach_count) : null,
    reach_metric_name: row.reach_metric_name ?? null,
    raw_insights_payload: row.raw_insights_payload ?? {},
    deprecated_metrics: Array.isArray(row.deprecated_metrics) ? row.deprecated_metrics : [],
    is_dry_run: Boolean(row.is_dry_run),
  };
}

async function assertCanViewPageInsights(queryable, user, pageId) {
  if (user.role === 'admin') {
    return true;
  }
  const permRes = await queryable.query(
    `SELECT can_view_insights
     FROM user_page_permissions
     WHERE user_id = $1 AND page_id = $2
     LIMIT 1`,
    [user.id, pageId]
  );
  if (permRes.rowCount === 0 || permRes.rows[0].can_view_insights !== true) {
    throw new AppError(
      403,
      'PAGE_ACCESS_DENIED',
      'Bạn không có quyền xem thống kê (can_view_insights) của Page này'
    );
  }
  return true;
}

function isMetricDeprecatedOrInvalidError(err) {
  if (!(err instanceof GraphApiError)) {
    return false;
  }
  if (err.fbCode === 100 || err.fbCode === 12) {
    return true;
  }
  if (err.httpStatus === 400 && /metric|insight|deprecated|invalid/i.test(err.message || '')) {
    return true;
  }
  return false;
}

function extractReachFromInsights(byName) {
  if (!byName || typeof byName !== 'object') {
    return { reachCount: null, reachMetricName: null };
  }
  for (const candidate of PREFERRED_REACH_METRICS) {
    if (byName[candidate] && typeof byName[candidate].value === 'number') {
      return {
        reachCount: Math.trunc(byName[candidate].value),
        reachMetricName: candidate,
      };
    }
  }
  for (const [metricName, entry] of Object.entries(byName)) {
    if (
      /reach|unique|media_view|impressions/i.test(metricName) &&
      typeof entry?.value === 'number'
    ) {
      return {
        reachCount: Math.trunc(entry.value),
        reachMetricName: metricName,
      };
    }
  }
  return { reachCount: null, reachMetricName: null };
}

async function createInsightMetricDeprecatedAlert(client, { page, targetId, deprecatedMetrics }) {
  if (!Array.isArray(deprecatedMetrics) || deprecatedMetrics.length === 0) {
    return;
  }
  const existing = await client.query(
    `SELECT id FROM system_alerts
     WHERE page_id = $1
       AND alert_type = 'INSIGHT_METRIC_DEPRECATED'
       AND is_resolved = FALSE
     LIMIT 1`,
    [page.id]
  );
  if (existing.rowCount > 0) {
    return;
  }
  const metricList = deprecatedMetrics.join(', ');
  await client.query(
    `INSERT INTO system_alerts (
       alert_type, severity, connected_account_id, page_id, post_target_id,
       title, message, action_instructions
     ) VALUES (
       'INSIGHT_METRIC_DEPRECATED', 'warning', $1, $2, $3, $4, $5, $6
     )`,
    [
      page.connected_account_id,
      page.id,
      targetId,
      `Metric Insights không còn hợp lệ trên Page "${page.page_name}"`,
      `Meta Graph API từ chối metric: ${metricList}. Hệ thống đã ghi nhận fallback an toàn cho các chỉ số Post node (cần đối chiếu tài liệu Meta cho danh sách metric khả dụng sau 15/06/2026).`,
      'Cập nhật danh sách configured_insight_metrics tại PATCH /api/v1/pages/:pageId/config sau khi đối chiếu tài liệu Meta mới nhất.',
    ]
  );
}

/**
 * Thu thập thống kê 1 `post_target` đã đăng và lưu snapshot vào `post_insights_history`.
 */
export async function collectInsightsForTarget({
  dbPool,
  config,
  graphClient,
  targetId,
  signal = undefined,
}) {
  const targetRes = await dbPool.query(
    `SELECT
       pt.id AS target_id,
       pt.post_id,
       pt.page_id,
       pt.fb_post_id,
       pt.status,
       pt.is_dry_run,
       fp.connected_account_id,
       fp.fb_page_id,
       fp.page_name,
       fp.status AS page_status,
       fp.token_status,
       fp.encrypted_page_token,
       fp.encryption_key_id,
       fp.encryption_iv,
       fp.encryption_auth_tag,
       fp.configured_insight_metrics
     FROM post_targets pt
     INNER JOIN fb_pages fp ON fp.id = pt.page_id
     WHERE pt.id = $1
     LIMIT 1`,
    [targetId]
  );

  if (targetRes.rowCount === 0) {
    return { collected: false, reason: 'target_not_found' };
  }

  const row = targetRes.rows[0];
  if (row.status !== 'published') {
    return { collected: false, reason: 'target_not_published', status: row.status };
  }

  const effectiveDryRun = Boolean(config.DRY_RUN === true || row.is_dry_run === true);
  if (effectiveDryRun) {
    const snapshot = await withTransaction(dbPool, async (client) => {
      const insertRes = await client.query(
        `INSERT INTO post_insights_history (
           post_target_id, page_id, fb_post_id,
           reactions_count, comments_count, shares_count,
           reach_count, reach_metric_name, raw_insights_payload, deprecated_metrics, is_dry_run
         ) VALUES ($1, $2, $3, 0, 0, 0, NULL, NULL, $4::jsonb, $5::text[], TRUE)
         RETURNING *`,
        [
          row.target_id,
          row.page_id,
          row.fb_post_id || `dry_run_${row.target_id}`,
          JSON.stringify({ simulated_dry_run: true }),
          [],
        ]
      );
      return insertRes.rows[0];
    });
    return { collected: true, dryRun: true, snapshot: serializeInsightSnapshot(snapshot) };
  }

  if (!row.fb_post_id) {
    return { collected: false, reason: 'missing_fb_post_id' };
  }
  if (row.page_status === 'revoked' || row.token_status === 'revoked' || !row.encrypted_page_token) {
    return { collected: false, reason: 'page_token_unavailable' };
  }

  const pageAccessToken = decryptToken(
    {
      ciphertext: row.encrypted_page_token,
      keyId: row.encryption_key_id,
      iv: row.encryption_iv,
      authTag: row.encryption_auth_tag,
    },
    config.ENCRYPTION_KEYS_JSON
  );

  // 1. Truy vấn Post node tách riêng (reactions, comments, shares)
  const postEngagement = await graphClient.getPostEngagementSummary({
    fbPostId: row.fb_post_id,
    pageAccessToken,
    signal,
  });

  // 2. Truy vấn /{fb_post_id}/insights theo `configured_insight_metrics` với fallback cô lập metric deprecated
  const configuredMetrics = Array.isArray(row.configured_insight_metrics)
    ? row.configured_insight_metrics.map((m) => String(m || '').trim()).filter(Boolean)
    : [];

  let collectedByName = {};
  let rawInsightsPayload = {};
  const deprecatedMetrics = [];

  if (configuredMetrics.length > 0) {
    try {
      const insightsRes = await graphClient.getPostInsightsMetrics({
        fbPostId: row.fb_post_id,
        pageAccessToken,
        metrics: configuredMetrics,
        signal,
      });
      collectedByName = insightsRes.byName;
      rawInsightsPayload = { data: insightsRes.data };
    } catch (err) {
      if (!isMetricDeprecatedOrInvalidError(err)) {
        throw err;
      }

      // Thử từng metric một để giữ lại metric còn hợp lệ và cô lập metric deprecated
      const validItems = [];
      for (const metric of configuredMetrics) {
        try {
          const singleRes = await graphClient.getPostInsightsMetrics({
            fbPostId: row.fb_post_id,
            pageAccessToken,
            metrics: [metric],
            signal,
          });
          Object.assign(collectedByName, singleRes.byName);
          validItems.push(...singleRes.data);
        } catch (singleErr) {
          if (isMetricDeprecatedOrInvalidError(singleErr)) {
            deprecatedMetrics.push(metric);
          } else {
            throw singleErr;
          }
        }
      }
      rawInsightsPayload = {
        data: validItems,
        fallback_isolated: true,
        error_note: redactString(err.message || 'Insight metric rejected by Meta'),
      };
    }
  }

  const { reachCount, reachMetricName } = extractReachFromInsights(collectedByName);

  const snapshot = await withTransaction(dbPool, async (client) => {
    const insertRes = await client.query(
      `INSERT INTO post_insights_history (
         post_target_id, page_id, fb_post_id,
         reactions_count, comments_count, shares_count,
         reach_count, reach_metric_name, raw_insights_payload, deprecated_metrics, is_dry_run
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::text[], FALSE)
       RETURNING *`,
      [
        row.target_id,
        row.page_id,
        row.fb_post_id,
        postEngagement.reactionsCount,
        postEngagement.commentsCount,
        postEngagement.sharesCount,
        reachCount,
        reachMetricName,
        JSON.stringify(rawInsightsPayload),
        deprecatedMetrics,
      ]
    );

    if (deprecatedMetrics.length > 0) {
      await createInsightMetricDeprecatedAlert(client, {
        page: {
          id: row.page_id,
          connected_account_id: row.connected_account_id,
          page_name: row.page_name,
        },
        targetId: row.target_id,
        deprecatedMetrics,
      });
    }

    return insertRes.rows[0];
  });

  return {
    collected: true,
    dryRun: false,
    snapshot: serializeInsightSnapshot(snapshot),
  };
}

/**
 * Worker handler cho queue `page-insights-collect` (`policy: 'exclusive'`, `singletonKey: page_id`).
 */
export async function processPageInsightsCollectJob({
  dbPool,
  config,
  graphClient,
  job = null,
}) {
  const data = job?.data || {};
  const signal = job?.signal;

  if (data.postTargetId) {
    return collectInsightsForTarget({
      dbPool,
      config,
      graphClient,
      targetId: data.postTargetId,
      signal,
    });
  }

  // Thu thập theo Page (hoặc tất cả Page active nếu cron kích hoạt không kèm pageId)
  const onlyRealFilter = config?.DRY_RUN === true ? '' : 'AND pt.is_dry_run = FALSE';
  const targetQuery = data.pageId
    ? `SELECT id FROM post_targets
       WHERE page_id = $1 AND status = 'published'
       ORDER BY published_at DESC NULLS LAST
       LIMIT 50`
    : `SELECT pt.id
       FROM post_targets pt
       INNER JOIN fb_pages fp ON fp.id = pt.page_id
       WHERE fp.status = 'active' AND pt.status = 'published' ${onlyRealFilter}
       ORDER BY pt.published_at DESC NULLS LAST
       LIMIT 50`;

  const targetsRes = data.pageId
    ? await dbPool.query(targetQuery, [data.pageId])
    : await dbPool.query(targetQuery);

  const results = [];
  for (const row of targetsRes.rows) {
    if (signal?.aborted) break;
    try {
      const outcome = await collectInsightsForTarget({
        dbPool,
        config,
        graphClient,
        targetId: row.id,
        signal,
      });
      results.push({ post_target_id: row.id, ...outcome });
    } catch (err) {
      logger.warn('Failed to collect insights for target', {
        post_target_id: row.id,
        error: redactString(err?.message || 'unknown'),
      });
      results.push({ post_target_id: row.id, collected: false, error: redactString(err?.message || 'error') });
    }
  }

  return { processed_count: results.length, results };
}

export async function registerInsightsWorkers({
  boss,
  dbPool,
  config,
  graphClient,
  pollingIntervalSeconds = 1,
}) {
  await boss.work(
    QUEUE_NAMES.PAGE_INSIGHTS_COLLECT,
    { pollingIntervalSeconds, batchSize: 1 },
    async ([job]) => {
      return processPageInsightsCollectJob({ dbPool, config, graphClient, job });
    }
  );
}

/**
 * M6.1: GET /api/v1/post-targets/:targetId/insights
 */
export async function getPostTargetInsights({ dbPool, user, targetId, query }) {
  const targetRes = await dbPool.query(
    `SELECT pt.id, pt.post_id, pt.page_id, pt.fb_post_id, pt.status, pt.is_dry_run,
            fp.page_name, fp.fb_page_id
     FROM post_targets pt
     INNER JOIN fb_pages fp ON fp.id = pt.page_id
     WHERE pt.id = $1
     LIMIT 1`,
    [targetId]
  );
  if (targetRes.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy post_target');
  }
  const target = targetRes.rows[0];
  await assertCanViewPageInsights(dbPool, user, target.page_id);

  const conditions = ['post_target_id = $1'];
  const params = [targetId];

  if (!query.include_dry_run) {
    conditions.push('is_dry_run = FALSE');
  }
  if (query.from) {
    params.push(query.from);
    conditions.push(`fetched_at >= $${params.length}::timestamptz`);
  }
  if (query.to) {
    params.push(query.to);
    conditions.push(`fetched_at <= $${params.length}::timestamptz`);
  }
  if (query.cursor) {
    const c = decodeInsightsCursor(query.cursor);
    params.push(c.fetchedAt, c.id);
    conditions.push(`(fetched_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`);
  }

  const limit = Number(query.limit || 20);
  params.push(limit + 1);

  const listRes = await dbPool.query(
    `SELECT id, post_target_id, page_id, fb_post_id, fetched_at,
            reactions_count, comments_count, shares_count,
            reach_count, reach_metric_name, raw_insights_payload, deprecated_metrics, is_dry_run
     FROM post_insights_history
     WHERE ${conditions.join(' AND ')}
     ORDER BY fetched_at DESC, id DESC
     LIMIT $${params.length}`,
    params
  );

  const hasMore = listRes.rows.length > limit;
  const rows = hasMore ? listRes.rows.slice(0, limit) : listRes.rows;
  const lastRow = rows[rows.length - 1];

  return {
    target: {
      id: target.id,
      post_id: target.post_id,
      page_id: target.page_id,
      page_name: target.page_name,
      fb_page_id: target.fb_page_id,
      fb_post_id: target.fb_post_id,
      status: target.status,
      is_dry_run: Boolean(target.is_dry_run),
    },
    items: rows.map(serializeInsightSnapshot),
    next_cursor: hasMore && lastRow ? encodeInsightsCursor(lastRow) : null,
    has_more: hasMore,
  };
}

/**
 * M6.2: POST /api/v1/post-targets/:targetId/insights/sync
 * Đẩy job thu thập thống kê mới nhất vào queue `page-insights-collect` (`singletonKey: page_id`).
 */
export async function syncPostTargetInsights({
  dbPool,
  queueAdapter = null,
  req,
  targetId,
}) {
  const targetRes = await dbPool.query(
    `SELECT pt.id, pt.post_id, pt.page_id, pt.fb_post_id, pt.status, pt.is_dry_run
     FROM post_targets pt
     WHERE pt.id = $1
     LIMIT 1`,
    [targetId]
  );
  if (targetRes.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy post_target để đồng bộ insights');
  }
  const target = targetRes.rows[0];
  await assertCanViewPageInsights(dbPool, req.user, target.page_id);

  if (target.status !== 'published') {
    throw new AppError(
      409,
      'TARGET_NOT_PUBLISHED',
      `Chỉ có thể đồng bộ thống kê cho bài ở trạng thái published (hiện tại: ${target.status})`
    );
  }

  if (!queueAdapter?.boss) {
    throw new AppError(503, 'QUEUE_UNAVAILABLE', 'Hàng đợi pg-boss chưa sẵn sàng để đẩy job insights');
  }

  const jobId = await queueAdapter.boss.send(
    QUEUE_NAMES.PAGE_INSIGHTS_COLLECT,
    {
      pageId: target.page_id,
      postTargetId: target.id,
      requestedByUserId: req.user.id,
    },
    { singletonKey: String(target.page_id) }
  );

  await writeAuditLog(dbPool, {
    userId: req.user.id,
    pageId: target.page_id,
    action: 'POST_TARGET_INSIGHTS_SYNC_QUEUED',
    entityType: 'post_target',
    entityId: target.id,
    ipAddress: extractClientIp(req),
    userAgent: extractSafeUserAgent(req),
    metadata: {
      job_id: jobId ?? null,
      already_queued: !jobId,
    },
  });

  return {
    queued: Boolean(jobId),
    already_queued: !jobId,
    job_id: jobId ? String(jobId) : null,
    page_id: target.page_id,
    post_target_id: target.id,
  };
}

/**
 * M6.3: GET /api/v1/pages/:pageId/insights/summary
 * Chỉ thống kê bài thật (`is_dry_run = FALSE`) trừ khi `include_dry_run = true`.
 */
export async function getPageInsightsSummary({ dbPool, user, pageId, query }) {
  const pageRes = await dbPool.query(
    `SELECT id, fb_page_id, page_name, configured_insight_metrics
     FROM fb_pages
     WHERE id = $1
     LIMIT 1`,
    [pageId]
  );
  if (pageRes.rowCount === 0) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy Page');
  }
  const page = pageRes.rows[0];
  await assertCanViewPageInsights(dbPool, user, page.id);

  const conditions = ['pih.page_id = $1'];
  const params = [pageId];
  if (!query.include_dry_run) {
    conditions.push('pih.is_dry_run = FALSE');
  }
  if (query.from) {
    params.push(query.from);
    conditions.push(`pih.fetched_at >= $${params.length}::timestamptz`);
  }
  if (query.to) {
    params.push(query.to);
    conditions.push(`pih.fetched_at <= $${params.length}::timestamptz`);
  }

  const whereSql = conditions.join(' AND ');

  const summaryRes = await dbPool.query(
    `WITH filtered AS (
       SELECT pih.id, pih.post_target_id, pih.fb_post_id, pih.fetched_at,
              pih.reactions_count, pih.comments_count, pih.shares_count,
              pih.reach_count, pih.reach_metric_name, pih.deprecated_metrics, pih.is_dry_run
       FROM post_insights_history pih
       WHERE ${whereSql}
     ),
     latest_per_target AS (
       SELECT DISTINCT ON (post_target_id)
              post_target_id, fb_post_id, fetched_at,
              reactions_count, comments_count, shares_count,
              reach_count, reach_metric_name, deprecated_metrics, is_dry_run
       FROM filtered
       ORDER BY post_target_id, fetched_at DESC, id DESC
     )
     SELECT
       (SELECT COUNT(*)::int FROM filtered) AS total_snapshots,
       COUNT(*)::int AS total_posts_tracked,
       COALESCE(SUM(reactions_count), 0)::bigint AS total_reactions,
       COALESCE(SUM(comments_count), 0)::bigint AS total_comments,
       COALESCE(SUM(shares_count), 0)::bigint AS total_shares,
       COALESCE(SUM(reach_count), 0)::bigint AS total_reach,
       MAX(fetched_at) AS latest_fetched_at
     FROM latest_per_target`,
    params
  );

  const latestRowsRes = await dbPool.query(
    `SELECT DISTINCT ON (pih.post_target_id)
            pih.id, pih.post_target_id, pih.page_id, pih.fb_post_id, pih.fetched_at,
            pih.reactions_count, pih.comments_count, pih.shares_count,
            pih.reach_count, pih.reach_metric_name, pih.raw_insights_payload,
            pih.deprecated_metrics, pih.is_dry_run
     FROM post_insights_history pih
     WHERE ${whereSql}
     ORDER BY pih.post_target_id, pih.fetched_at DESC, pih.id DESC
     LIMIT $${params.length + 1}`,
    [...params, Number(query.limit || 20)]
  );

  const agg = summaryRes.rows[0] || {};
  const deprecatedSet = new Set();
  for (const row of latestRowsRes.rows) {
    for (const metric of row.deprecated_metrics || []) {
      deprecatedSet.add(metric);
    }
  }

  return {
    page: {
      id: page.id,
      fb_page_id: page.fb_page_id,
      page_name: page.page_name,
      configured_insight_metrics: page.configured_insight_metrics || [],
    },
    include_dry_run: Boolean(query.include_dry_run),
    summary: {
      total_snapshots: Number(agg.total_snapshots ?? 0),
      total_posts_tracked: Number(agg.total_posts_tracked ?? 0),
      total_reactions: Number(agg.total_reactions ?? 0),
      total_comments: Number(agg.total_comments ?? 0),
      total_shares: Number(agg.total_shares ?? 0),
      total_reach: Number(agg.total_reach ?? 0),
      latest_fetched_at: agg.latest_fetched_at ?? null,
      deprecated_metrics: [...deprecatedSet],
    },
    items: latestRowsRes.rows.map(serializeInsightSnapshot),
  };
}
