/**
 * Lịch đăng lặp lại (`recurring_schedules` CRUD M4.3–M4.7 & Worker Cron `recurring-schedule-tick`)
 * - Múi giờ chuẩn `Asia/Ho_Chi_Minh` (UTC+7 cố định quanh năm).
 * - Khi misfire (worker tắt một khoảng thời gian), nhảy thẳng tới mốc tương lai kế tiếp > NOW()
 *   chứ không bắn bù hàng loạt các ngày đã qua.
 * - Mỗi tick khóa dòng bằng `FOR UPDATE OF rs SKIP LOCKED` và cập nhật `last_run_at` + `next_run_at`
 *   cùng transaction với tạo `posts`, `post_targets` và đẩy job `pg-boss`.
 */

import crypto from 'node:crypto';
import { writeAuditLog, extractClientIp, extractSafeUserAgent } from '../../common/audit.mjs';
import { AppError, computeEffectiveDryRun } from '../../common/errors.mjs';
import { runWithIdempotency } from '../../common/idempotency.mjs';
import { withTransaction } from '../../infra/db.mjs';
import { sendPostPublishTargetJob } from '../../infra/queue.mjs';
import {
  assertMergedPostContentValid,
  buildTemplateVarsForPage,
  computeContentHash,
  decodeCursor,
  encodeCursor,
  expandTargetPagesWithGroups,
  loadPagesAndVerifyPermission,
  renderTemplateMessage,
  validateMediaAssetsIfAny,
} from './service.mjs';

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

function toVnYmd(date) {
  const vn = new Date(date.getTime() + VN_OFFSET_MS);
  const y = vn.getUTCFullYear();
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysToYmd(ymd, deltaDays) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function getIsoWeekdayFromYmd(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow; // 1=Mon .. 7=Sun
}

function parseTimeOfDay(timeStr) {
  const parts = String(timeStr || '00:00:00').split(':').map(Number);
  return {
    hh: parts[0] || 0,
    mm: parts[1] || 0,
    ss: parts[2] || 0,
  };
}

/**
 * Tính mốc UTC (`Date`) kế tiếp > `afterDate` cho cấu hình lịch lặp theo giờ `Asia/Ho_Chi_Minh`.
 * Trả về `null` nếu đã quá `endDate` hoặc cấu hình không thể chạy.
 */
export function computeNextRunAt({
  frequency,
  daysOfWeek = [],
  timeOfDay,
  startDate,
  endDate = null,
  afterDate = new Date(),
}) {
  if (!startDate || !timeOfDay) {
    return null;
  }

  const afterVnYmd = toVnYmd(afterDate);
  const searchStartYmd = startDate > afterVnYmd ? startDate : afterVnYmd;
  if (endDate && searchStartYmd > endDate) {
    return null;
  }

  const { hh, mm, ss } = parseTimeOfDay(timeOfDay);
  const allowedDays = Array.isArray(daysOfWeek) ? daysOfWeek.map(Number) : [];
  const afterMs = afterDate.getTime();

  for (let offset = 0; offset <= 14; offset += 1) {
    const candidateYmd = addDaysToYmd(searchStartYmd, offset);
    if (endDate && candidateYmd > endDate) {
      return null;
    }
    if (candidateYmd < startDate) {
      continue;
    }

    if (frequency === 'weekly') {
      const isoDay = getIsoWeekdayFromYmd(candidateYmd);
      if (!allowedDays.includes(isoDay)) {
        continue;
      }
    }

    const [y, m, d] = candidateYmd.split('-').map(Number);
    const candidateUtcMs = Date.UTC(y, m - 1, d, hh, mm, ss) - VN_OFFSET_MS;
    if (candidateUtcMs > afterMs) {
      return new Date(candidateUtcMs);
    }
  }

  return null;
}

export function serializeRecurringSchedule(row) {
  return {
    id: row.id,
    created_by: row.created_by,
    title: row.title,
    post_type: row.post_type,
    base_message: row.base_message,
    link_url: row.link_url || null,
    media_asset_ids: Array.isArray(row.media_asset_ids) ? row.media_asset_ids : [],
    frequency: row.frequency,
    days_of_week: Array.isArray(row.days_of_week) ? row.days_of_week.map(Number) : [],
    time_of_day: String(row.time_of_day).slice(0, 8),
    timezone: row.timezone,
    stagger_delay_sec: Number(row.stagger_delay_sec),
    jitter_max_sec: Number(row.jitter_max_sec),
    target_page_ids: Array.isArray(row.target_page_ids) ? row.target_page_ids : [],
    target_group_ids: Array.isArray(row.target_group_ids) ? row.target_group_ids : [],
    page_variants: row.page_variants && typeof row.page_variants === 'object' ? row.page_variants : {},
    is_dry_run: Boolean(row.is_dry_run),
    is_active: Boolean(row.is_active),
    start_date: row.start_date_str || row.start_date,
    end_date: row.end_date_str ?? row.end_date ?? null,
    last_run_at: row.last_run_at || null,
    next_run_at: row.next_run_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function validatePageVariantsSubset(pageVariants, resolvedPageIds) {
  const allowed = new Set(resolvedPageIds);
  for (const variantPageId of Object.keys(pageVariants || {})) {
    if (!allowed.has(variantPageId)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `page_id ${variantPageId} trong page_variants không thuộc danh sách Page đích sau khi mở rộng nhóm`
      );
    }
  }
}

/**
 * M4.5: POST /api/v1/recurring-schedules
 */
export async function createRecurringSchedule({
  dbPool,
  config,
  req,
  body,
  rawIdempotencyKey,
}) {
  const effectiveDryRun = computeEffectiveDryRun(config.DRY_RUN, body.dry_run);
  const endpoint = 'POST /api/v1/recurring-schedules';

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
      const scheduleId = existing.response_body?.recurring_schedule_id;
      const fresh = await getRecurringScheduleDetailsForUser({
        dbPool,
        user: req.user,
        scheduleId,
      });
      return fresh;
    },
    execute: async ({ saveResponseInTx }) => {
      const created = await withTransaction(dbPool, async (client) => {
        const resolvedPageIds = await expandTargetPagesWithGroups(
          client,
          req.user,
          body.target_page_ids,
          body.target_group_ids,
          config.MAX_BULK_TARGET_PAGES
        );

        validatePageVariantsSubset(body.page_variants, resolvedPageIds);
        await loadPagesAndVerifyPermission(client, req.user, resolvedPageIds, 'can_create_post');
        await loadPagesAndVerifyPermission(client, req.user, resolvedPageIds, 'can_schedule_post');
        await validateMediaAssetsIfAny(client, req.user, body.post_type, body.media_asset_ids);

        const nextRunAt = computeNextRunAt({
          frequency: body.frequency,
          daysOfWeek: body.days_of_week,
          timeOfDay: body.time_of_day,
          startDate: body.start_date,
          endDate: body.end_date ?? null,
          afterDate: new Date(),
        });

        const insRes = await client.query(
          `INSERT INTO recurring_schedules (
             created_by, title, post_type, base_message, link_url, media_asset_ids,
             frequency, days_of_week, time_of_day, timezone,
             stagger_delay_sec, jitter_max_sec,
             target_page_ids, target_group_ids, page_variants,
             is_dry_run, is_active, start_date, end_date, next_run_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6::uuid[],
             $7, $8::smallint[], $9::time, $10,
             $11, $12,
             $13::uuid[], $14::uuid[], $15::jsonb,
             $16, TRUE, $17::date, $18::date, $19
           )
           RETURNING *, start_date::text AS start_date_str, end_date::text AS end_date_str`,
          [
            req.user.id,
            body.title,
            body.post_type,
            body.base_message,
            body.link_url ?? null,
            body.media_asset_ids,
            body.frequency,
            body.days_of_week,
            body.time_of_day,
            body.timezone,
            body.stagger_delay_sec,
            body.jitter_max_sec,
            body.target_page_ids,
            body.target_group_ids,
            JSON.stringify(body.page_variants || {}),
            effectiveDryRun,
            body.start_date,
            body.end_date ?? null,
            nextRunAt,
          ]
        );
        const row = insRes.rows[0];

        await writeAuditLog(client, {
          userId: req.user.id,
          action: 'RECURRING_SCHEDULE_CREATED',
          entityType: 'recurring_schedule',
          entityId: row.id,
          ipAddress: extractClientIp(req),
          userAgent: extractSafeUserAgent(req),
          metadata: {
            frequency: row.frequency,
            time_of_day: String(row.time_of_day),
            resolved_page_count: resolvedPageIds.length,
            is_dry_run: Boolean(row.is_dry_run),
            next_run_at: row.next_run_at,
          },
        });

        await saveResponseInTx(client, {
          statusCode: 201,
          summaryPayload: {
            recurring_schedule_id: row.id,
            page_ids: resolvedPageIds,
          },
        });

        return { recurring_schedule: serializeRecurringSchedule(row) };
      });

      return {
        statusCode: 201,
        data: created,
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
 * M4.3: GET /api/v1/recurring-schedules
 */
export async function listRecurringSchedulesForUser({ dbPool, user, query }) {
  const conditions = [];
  const params = [];

  if (user.role !== 'admin') {
    params.push(user.id);
    conditions.push(`created_by = $${params.length}`);
  }
  if (typeof query.is_active === 'boolean') {
    params.push(query.is_active);
    conditions.push(`is_active = $${params.length}`);
  }
  if (query.cursor) {
    const c = decodeCursor(query.cursor);
    params.push(c.created_at);
    const tsIdx = params.length;
    params.push(c.id);
    const idIdx = params.length;
    conditions.push(`(created_at, id) < ($${tsIdx}::timestamptz, $${idIdx}::uuid)`);
  }

  params.push(query.limit + 1);
  const limitIdx = params.length;
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const res = await dbPool.query(
    `SELECT *, start_date::text AS start_date_str, end_date::text AS end_date_str
     FROM recurring_schedules
     ${whereSql}
     ORDER BY created_at DESC, id DESC
     LIMIT $${limitIdx}`,
    params
  );

  let rows = res.rows;
  if (user.role !== 'admin' && rows.length > 0) {
    const permRes = await dbPool.query(
      `SELECT page_id FROM user_page_permissions WHERE user_id = $1`,
      [user.id]
    );
    const permSet = new Set(permRes.rows.map((r) => r.page_id));

    const allGroupIds = [
      ...new Set(rows.flatMap((r) => (Array.isArray(r.target_group_ids) ? r.target_group_ids : []))),
    ];
    const groupMembersMap = new Map();
    if (allGroupIds.length > 0) {
      const memRes = await dbPool.query(
        `SELECT group_id, page_id FROM page_group_members WHERE group_id = ANY($1::uuid[])`,
        [allGroupIds]
      );
      for (const m of memRes.rows) {
        if (!groupMembersMap.has(m.group_id)) groupMembersMap.set(m.group_id, []);
        groupMembersMap.get(m.group_id).push(m.page_id);
      }
    }

    rows = rows.filter((r) => {
      const directPages = Array.isArray(r.target_page_ids) ? r.target_page_ids : [];
      const groupPages = (Array.isArray(r.target_group_ids) ? r.target_group_ids : []).flatMap(
        (gid) => groupMembersMap.get(gid) || []
      );
      const allPages = [...new Set([...directPages, ...groupPages])];
      return allPages.length > 0 && allPages.every((pid) => permSet.has(pid));
    });
  }

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor =
    hasMore && pageRows.length > 0
      ? encodeCursor(pageRows[pageRows.length - 1])
      : null;

  return {
    items: pageRows.map(serializeRecurringSchedule),
    next_cursor: nextCursor,
  };
}

/**
 * M4.4: GET /api/v1/recurring-schedules/:scheduleId
 */
export async function getRecurringScheduleDetailsForUser({ dbPool, user, scheduleId }) {
  const res = await dbPool.query(
    `SELECT *, start_date::text AS start_date_str, end_date::text AS end_date_str
     FROM recurring_schedules
     WHERE id = $1
     LIMIT 1`,
    [scheduleId]
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy cấu hình lịch lặp');
  }
  if (user.role !== 'admin' && row.created_by !== user.id) {
    throw new AppError(403, 'RECURRING_ACCESS_DENIED', 'Bạn không có quyền truy cập lịch lặp này');
  }

  if (user.role !== 'admin') {
    const resolvedPages = await expandTargetPagesWithGroups(
      dbPool,
      user,
      row.target_page_ids || [],
      row.target_group_ids || [],
      100
    );
    await loadPagesAndVerifyPermission(dbPool, user, resolvedPages, 'can_schedule_post');
  }

  return { recurring_schedule: serializeRecurringSchedule(row) };
}

/**
 * M4.6: PATCH /api/v1/recurring-schedules/:scheduleId
 */
export async function updateRecurringScheduleForUser({
  dbPool,
  config,
  req,
  scheduleId,
  patch,
}) {
  return withTransaction(dbPool, async (client) => {
    const curRes = await client.query(
      `SELECT *, start_date::text AS start_date_str, end_date::text AS end_date_str
       FROM recurring_schedules
       WHERE id = $1
       FOR UPDATE`,
      [scheduleId]
    );
    const cur = curRes.rows[0];
    if (!cur) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy cấu hình lịch lặp');
    }
    if (req.user.role !== 'admin' && cur.created_by !== req.user.id) {
      throw new AppError(403, 'RECURRING_ACCESS_DENIED', 'Bạn không có quyền sửa lịch lặp này');
    }

    const merged = {
      title: patch.title ?? cur.title,
      postType: cur.post_type,
      baseMessage: patch.base_message ?? cur.base_message,
      linkUrl: patch.link_url === undefined ? cur.link_url : patch.link_url,
      mediaAssetIds: patch.media_asset_ids ?? cur.media_asset_ids ?? [],
      frequency: patch.frequency ?? cur.frequency,
      daysOfWeek:
        patch.days_of_week !== undefined
          ? patch.days_of_week
          : (cur.days_of_week || []).map(Number),
      timeOfDay: patch.time_of_day ?? String(cur.time_of_day).slice(0, 8),
      startDate: patch.start_date ?? cur.start_date_str,
      endDate: patch.end_date === undefined ? cur.end_date_str : patch.end_date,
      staggerDelaySec: patch.stagger_delay_sec ?? Number(cur.stagger_delay_sec),
      jitterMaxSec: patch.jitter_max_sec ?? Number(cur.jitter_max_sec),
      targetPageIds: patch.target_page_ids ?? cur.target_page_ids ?? [],
      targetGroupIds: patch.target_group_ids ?? cur.target_group_ids ?? [],
      pageVariants: patch.page_variants ?? cur.page_variants ?? {},
      isActive: patch.is_active ?? Boolean(cur.is_active),
    };

    assertMergedPostContentValid({
      postType: merged.postType,
      baseMessage: merged.baseMessage,
      linkUrl: merged.linkUrl,
      mediaAssetIds: merged.mediaAssetIds,
    });

    if (merged.frequency === 'daily' && merged.daysOfWeek.length > 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Khi frequency=daily, mảng days_of_week bắt buộc phải để rỗng ([])'
      );
    }
    if (merged.frequency === 'weekly' && merged.daysOfWeek.length === 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Khi frequency=weekly, bắt buộc chọn ít nhất 1 ngày trong days_of_week (1..7)'
      );
    }
    if (merged.endDate && merged.endDate < merged.startDate) {
      throw new AppError(400, 'VALIDATION_ERROR', 'end_date phải lớn hơn hoặc bằng start_date');
    }

    const resolvedPageIds = await expandTargetPagesWithGroups(
      client,
      req.user,
      merged.targetPageIds,
      merged.targetGroupIds,
      config.MAX_BULK_TARGET_PAGES
    );

    validatePageVariantsSubset(merged.pageVariants, resolvedPageIds);
    await loadPagesAndVerifyPermission(client, req.user, resolvedPageIds, 'can_create_post');
    await loadPagesAndVerifyPermission(client, req.user, resolvedPageIds, 'can_schedule_post');
    await validateMediaAssetsIfAny(client, req.user, merged.postType, merged.mediaAssetIds);

    const nextRunAt = merged.isActive
      ? computeNextRunAt({
          frequency: merged.frequency,
          daysOfWeek: merged.daysOfWeek,
          timeOfDay: merged.timeOfDay,
          startDate: merged.startDate,
          endDate: merged.endDate,
          afterDate: new Date(),
        })
      : null;

    const updRes = await client.query(
      `UPDATE recurring_schedules
       SET title = $2,
           base_message = $3,
           link_url = $4,
           media_asset_ids = $5::uuid[],
           frequency = $6,
           days_of_week = $7::smallint[],
           time_of_day = $8::time,
           start_date = $9::date,
           end_date = $10::date,
           stagger_delay_sec = $11,
           jitter_max_sec = $12,
           target_page_ids = $13::uuid[],
           target_group_ids = $14::uuid[],
           page_variants = $15::jsonb,
           is_active = $16,
           next_run_at = $17,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *, start_date::text AS start_date_str, end_date::text AS end_date_str`,
      [
        scheduleId,
        merged.title,
        merged.baseMessage,
        merged.linkUrl ?? null,
        merged.mediaAssetIds,
        merged.frequency,
        merged.daysOfWeek,
        merged.timeOfDay,
        merged.startDate,
        merged.endDate ?? null,
        merged.staggerDelaySec,
        merged.jitterMaxSec,
        merged.targetPageIds,
        merged.targetGroupIds,
        JSON.stringify(merged.pageVariants),
        merged.isActive,
        nextRunAt,
      ]
    );
    const updatedRow = updRes.rows[0];

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'RECURRING_SCHEDULE_UPDATED',
      entityType: 'recurring_schedule',
      entityId: scheduleId,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: {
        is_active: Boolean(updatedRow.is_active),
        next_run_at: updatedRow.next_run_at,
      },
    });

    return { recurring_schedule: serializeRecurringSchedule(updatedRow) };
  });
}

/**
 * M4.7: DELETE /api/v1/recurring-schedules/:scheduleId
 * Ngừng vĩnh viễn lịch lặp (soft deactivate `is_active = FALSE, next_run_at = NULL`), giữ nguyên `posts` đã sinh.
 */
export async function deleteRecurringScheduleForUser({ dbPool, req, scheduleId }) {
  return withTransaction(dbPool, async (client) => {
    const curRes = await client.query(
      `SELECT *, start_date::text AS start_date_str, end_date::text AS end_date_str
       FROM recurring_schedules
       WHERE id = $1
       FOR UPDATE`,
      [scheduleId]
    );
    const cur = curRes.rows[0];
    if (!cur) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy cấu hình lịch lặp');
    }
    if (req.user.role !== 'admin' && cur.created_by !== req.user.id) {
      throw new AppError(403, 'RECURRING_ACCESS_DENIED', 'Bạn không có quyền xóa lịch lặp này');
    }

    if (req.user.role !== 'admin') {
      const resolvedPages = await expandTargetPagesWithGroups(
        client,
        req.user,
        cur.target_page_ids || [],
        cur.target_group_ids || [],
        100
      );
      await loadPagesAndVerifyPermission(client, req.user, resolvedPages, 'can_schedule_post');
    }

    const updRes = await client.query(
      `UPDATE recurring_schedules
       SET is_active = FALSE,
           next_run_at = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *, start_date::text AS start_date_str, end_date::text AS end_date_str`,
      [scheduleId]
    );

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'RECURRING_SCHEDULE_DELETED',
      entityType: 'recurring_schedule',
      entityId: scheduleId,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: {
        previous_is_active: Boolean(cur.is_active),
      },
    });

    return { recurring_schedule: serializeRecurringSchedule(updRes.rows[0]) };
  });
}

/**
 * Worker Cron `recurring-schedule-tick` (`* * * * *`, `tz: 'Asia/Ho_Chi_Minh'`).
 * - Mỗi lượt khóa 1 lịch đến hạn bằng `FOR UPDATE OF rs SKIP LOCKED`.
 * - Cập nhật `last_run_at` và `next_run_at` (bỏ qua misfire nếu quá hạn) trong cùng transaction với tạo post + targets + enqueue.
 */
export async function runRecurringScheduleTickJob({
  dbPool,
  config,
  boss,
  nowFn = () => new Date(),
  maxBatch = 10,
}) {
  const results = [];

  for (let step = 0; step < maxBatch; step += 1) {
    const now = nowFn();
    const itemOutcome = await withTransaction(dbPool, async (client, txDb) => {
      const dueRes = await client.query(
        `SELECT rs.*,
                rs.start_date::text AS start_date_str,
                rs.end_date::text AS end_date_str,
                u.role AS creator_role,
                u.is_active AS creator_is_active
         FROM recurring_schedules rs
         INNER JOIN users u ON u.id = rs.created_by
         WHERE rs.is_active = TRUE
           AND rs.next_run_at IS NOT NULL
           AND rs.next_run_at <= $1
         ORDER BY rs.next_run_at ASC
         LIMIT 1
         FOR UPDATE OF rs SKIP LOCKED`,
        [now]
      );

      if (dueRes.rowCount === 0) {
        return { done: true };
      }

      const rs = dueRes.rows[0];
      const nextRunAt = computeNextRunAt({
        frequency: rs.frequency,
        daysOfWeek: (rs.days_of_week || []).map(Number),
        timeOfDay: String(rs.time_of_day).slice(0, 8),
        startDate: rs.start_date_str,
        endDate: rs.end_date_str,
        afterDate: now,
      });

      const vnTodayYmd = toVnYmd(now);
      const expiredByEndDate = Boolean(rs.end_date_str && vnTodayYmd > rs.end_date_str);

      await client.query(
        `UPDATE recurring_schedules
         SET last_run_at = $2,
             next_run_at = $3,
             is_active = CASE WHEN $4 THEN FALSE ELSE is_active END,
             updated_at = NOW()
         WHERE id = $1`,
        [rs.id, now, expiredByEndDate ? null : nextRunAt, expiredByEndDate]
      );

      if (expiredByEndDate) {
        return {
          done: false,
          schedule_id: rs.id,
          outcome: 'skipped_end_date_passed',
        };
      }

      if (!rs.creator_is_active) {
        await writeAuditLog(client, {
          userId: rs.created_by,
          action: 'RECURRING_TICK_SKIPPED',
          entityType: 'recurring_schedule',
          entityId: rs.id,
          metadata: { reason: 'CREATOR_DEACTIVATED' },
        });
        return {
          done: false,
          schedule_id: rs.id,
          outcome: 'skipped_creator_deactivated',
        };
      }

      const directPageIds = Array.isArray(rs.target_page_ids) ? rs.target_page_ids : [];
      const groupIds = Array.isArray(rs.target_group_ids) ? rs.target_group_ids : [];
      let groupMemberIds = [];
      if (groupIds.length > 0) {
        const gmRes = await client.query(
          `SELECT page_id FROM page_group_members WHERE group_id = ANY($1::uuid[]) ORDER BY group_id ASC, page_id ASC`,
          [groupIds]
        );
        groupMemberIds = gmRes.rows.map((r) => r.page_id);
      }

      let candidatePageIds = [...new Set([...directPageIds, ...groupMemberIds])];
      if (candidatePageIds.length === 0) {
        return { done: false, schedule_id: rs.id, outcome: 'skipped_no_target_pages' };
      }

      // Kiểm tra lại quyền hiện tại của người tạo lịch lặp tại thời điểm tick chạy
      if (rs.creator_role !== 'admin') {
        const permRes = await client.query(
          `SELECT page_id
           FROM user_page_permissions
           WHERE user_id = $1
             AND page_id = ANY($2::uuid[])
             AND can_create_post = TRUE
             AND can_schedule_post = TRUE`,
          [rs.created_by, candidatePageIds]
        );
        const permittedSet = new Set(permRes.rows.map((r) => r.page_id));
        candidatePageIds = candidatePageIds.filter((pid) => permittedSet.has(pid));
      }

      const pagesRes = await client.query(
        `SELECT * FROM fb_pages WHERE id = ANY($1::uuid[])`,
        [candidatePageIds]
      );
      const effectiveDryRun = Boolean(config.DRY_RUN === true || rs.is_dry_run === true);
      const validPages = pagesRes.rows.filter((p) => {
        if (effectiveDryRun) return true;
        const hasTask =
          !Array.isArray(p.tasks) ||
          p.tasks.length === 0 ||
          p.tasks.includes('CREATE_CONTENT') ||
          p.tasks.includes('MANAGE');
        return (
          p.status === 'active' &&
          ['valid', 'expiring_soon'].includes(p.token_status) &&
          Boolean(p.encrypted_page_token) &&
          p.is_auto_post_enabled === true &&
          hasTask
        );
      });

      if (validPages.length === 0) {
        await writeAuditLog(client, {
          userId: rs.created_by,
          action: 'RECURRING_TICK_SKIPPED',
          entityType: 'recurring_schedule',
          entityId: rs.id,
          metadata: { reason: 'NO_VALID_PERMITTED_OR_ACTIVE_PAGES' },
        });
        return {
          done: false,
          schedule_id: rs.id,
          outcome: 'skipped_no_valid_pages',
        };
      }

      const mediaAssetIds = Array.isArray(rs.media_asset_ids) ? rs.media_asset_ids : [];
      if (mediaAssetIds.length > 0) {
        const expectedType = rs.post_type === 'video' ? 'video' : 'image';
        const mRes = await client.query(
          `SELECT id, uploaded_by, media_type, status
           FROM media_assets
           WHERE id = ANY($1::uuid[])`,
          [mediaAssetIds]
        );
        const byId = new Map(mRes.rows.map((m) => [m.id, m]));
        const allMediaOk = mediaAssetIds.every((mid) => {
          const item = byId.get(mid);
          return (
            item &&
            item.status === 'ready' &&
            item.media_type === expectedType &&
            (rs.creator_role === 'admin' || item.uploaded_by === rs.created_by)
          );
        });
        if (!allMediaOk) {
          await writeAuditLog(client, {
            userId: rs.created_by,
            action: 'RECURRING_TICK_SKIPPED',
            entityType: 'recurring_schedule',
            entityId: rs.id,
            metadata: { reason: 'MEDIA_NOT_READY_OR_UNAUTHORIZED' },
          });
          return {
            done: false,
            schedule_id: rs.id,
            outcome: 'skipped_invalid_media',
          };
        }
      }

      const postIns = await client.query(
        `INSERT INTO posts (
           author_id, recurring_schedule_id, title, post_type, base_message, link_url,
           status, schedule_mode, scheduled_at, timezone,
           stagger_delay_sec, jitter_max_sec, dedup_window_hours
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'scheduled', 'internal', $7, $8, $9, $10, 0)
         RETURNING *`,
        [
          rs.created_by,
          rs.id,
          rs.title,
          rs.post_type,
          rs.base_message,
          rs.link_url ?? null,
          now,
          rs.timezone || 'Asia/Ho_Chi_Minh',
          Number(rs.stagger_delay_sec || 0),
          Number(rs.jitter_max_sec || 0),
        ]
      );
      const post = postIns.rows[0];

      for (let i = 0; i < mediaAssetIds.length; i += 1) {
        await client.query(
          `INSERT INTO post_media (post_id, media_asset_id, sort_order) VALUES ($1, $2, $3)`,
          [post.id, mediaAssetIds[i], i]
        );
      }

      const queuedTargetIds = [];
      const pageVariants = rs.page_variants && typeof rs.page_variants === 'object' ? rs.page_variants : {};

      for (let idx = 0; idx < validPages.length; idx += 1) {
        const page = validPages[idx];
        const rawMsg = pageVariants[page.id] ?? rs.base_message ?? '';
        const renderedMessage = renderTemplateMessage(rawMsg, buildTemplateVarsForPage(page));
        const contentHash = computeContentHash({
          postType: rs.post_type,
          renderedMessage,
          linkUrl: rs.link_url ?? null,
          mediaAssetIds,
        });

        const jitterMax = Number(rs.jitter_max_sec || 0);
        const jitterMs = jitterMax > 0 ? crypto.randomInt(0, jitterMax * 1000 + 1) : 0;
        const scheduledFor = new Date(
          now.getTime() + idx * Number(rs.stagger_delay_sec || 0) * 1000 + jitterMs
        );

        const targetIdemKey = crypto
          .createHash('sha256')
          .update(`recurring|${rs.id}|${now.toISOString()}|${page.id}|${crypto.randomUUID()}`)
          .digest('hex');

        const tIns = await client.query(
          `INSERT INTO post_targets (
             post_id, page_id, variant_message, rendered_message, content_hash,
             schedule_mode, scheduled_for, status, idempotency_key, is_dry_run
           )
           VALUES ($1, $2, $3, $4, $5, 'internal', $6, 'scheduled', $7, $8)
           RETURNING *`,
          [
            post.id,
            page.id,
            pageVariants[page.id] ?? null,
            renderedMessage,
            contentHash,
            scheduledFor,
            targetIdemKey,
            effectiveDryRun,
          ]
        );
        const target = tIns.rows[0];

        if (boss) {
          const jobId = await sendPostPublishTargetJob(
            boss,
            target.id,
            { dryRun: effectiveDryRun, recurringScheduleId: rs.id },
            { scheduledFor, txDb }
          );
          await client.query(
            `UPDATE post_targets SET queue_job_id = $2, updated_at = NOW() WHERE id = $1`,
            [target.id, String(jobId)]
          );
        }
        queuedTargetIds.push(target.id);
      }

      await writeAuditLog(client, {
        userId: rs.created_by,
        action: 'RECURRING_SCHEDULE_FIRED',
        entityType: 'recurring_schedule',
        entityId: rs.id,
        metadata: {
          post_id: post.id,
          target_ids: queuedTargetIds,
          is_dry_run: effectiveDryRun,
          next_run_at: nextRunAt ? nextRunAt.toISOString() : null,
        },
      });

      return {
        done: false,
        schedule_id: rs.id,
        post_id: post.id,
        target_ids: queuedTargetIds,
        outcome: 'enqueued',
      };
    });

    if (itemOutcome.done) {
      break;
    }
    results.push(itemOutcome);
  }

  return {
    processed_count: results.length,
    items: results,
  };
}
