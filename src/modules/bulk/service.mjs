/**
 * Service quản lý Nhóm Page (`page-groups` M5.2–M5.6) & Đăng hàng loạt (`POST /api/v1/bulk-posts` M5.1)
 * - Mở rộng & khử trùng lặp `target_page_ids` + `target_group_ids`, kiểm tra giới hạn `MAX_BULK_TARGET_PAGES` (50).
 * - Tiếp nhận All-or-Nothing: toàn bộ kiểm tra quyền, `active`/token/`tasks`, media ownership,
 *   trùng lặp `content_hash` (`is_dry_run = FALSE`) và đẩy job `pg-boss` đều nằm trong 1 DB transaction.
 * - `sub_user` chỉ thấy các nhóm không rỗng mà mình có quyền trên 100% Page thành viên.
 */

import crypto from 'node:crypto';
import { writeAuditLog, extractClientIp, extractSafeUserAgent } from '../../common/audit.mjs';
import { AppError, computeEffectiveDryRun } from '../../common/errors.mjs';
import {
  computeTargetIdempotencyKey,
  runWithIdempotency,
} from '../../common/idempotency.mjs';
import { redactString } from '../../common/logger.mjs';
import { withTransaction } from '../../infra/db.mjs';
import { GraphApiError } from '../../infra/graph-client.mjs';
import {
  assertContentNotDuplicateForRealPage,
  assertPageQuotaForScheduledDate,
  assertPagesPublishableForReal,
  buildTemplateVarsForPage,
  computeContentHash,
  decodeCursor,
  encodeCursor,
  expandTargetPagesWithGroups,
  fetchPostWithDetails,
  loadPagesAndVerifyPermission,
  publishFbNativeToGraph,
  renderTemplateMessage,
  validateMediaAssetsIfAny,
} from '../posts/service.mjs';
import { classifyGraphError, syncMasterPostStatus } from '../posts/worker.mjs';

function serializePageGroup(row, pageIds = [], pages = undefined) {
  const dto = {
    id: row.id,
    name: row.name,
    description: row.description || null,
    created_by: row.created_by || null,
    page_ids: pageIds,
    page_count: pageIds.length,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (pages !== undefined) {
    dto.pages = pages;
  }
  return dto;
}

/**
 * M5.2: GET /api/v1/page-groups
 */
export async function listPageGroupsForUser({ dbPool, user, query }) {
  const params = [];
  const whereClauses = [];

  if (query.q) {
    params.push(`%${query.q}%`);
    whereClauses.push(`g.name ILIKE $${params.length}`);
  }
  if (query.cursor) {
    const c = decodeCursor(query.cursor);
    params.push(c.created_at);
    const tsIdx = params.length;
    params.push(c.id);
    const idIdx = params.length;
    whereClauses.push(`(g.created_at, g.id) < ($${tsIdx}::timestamptz, $${idIdx}::uuid)`);
  }

  let joinPermSql = '';
  let havingSql = '';
  if (user.role !== 'admin') {
    params.push(user.id);
    const userIdx = params.length;
    joinPermSql = `LEFT JOIN user_page_permissions upp ON upp.page_id = m.page_id AND upp.user_id = $${userIdx}`;
    havingSql = `HAVING COUNT(m.page_id) > 0 AND COUNT(m.page_id) = COUNT(upp.page_id)`;
  }

  params.push(query.limit + 1);
  const limitIdx = params.length;
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const res = await dbPool.query(
    `SELECT g.*,
            COALESCE(ARRAY_AGG(m.page_id ORDER BY m.page_id ASC) FILTER (WHERE m.page_id IS NOT NULL), '{}'::uuid[]) AS member_page_ids
     FROM page_groups g
     LEFT JOIN page_group_members m ON m.group_id = g.id
     ${joinPermSql}
     ${whereSql}
     GROUP BY g.id
     ${havingSql}
     ORDER BY g.created_at DESC, g.id DESC
     LIMIT $${limitIdx}`,
    params
  );

  const hasMore = res.rows.length > query.limit;
  const pageRows = hasMore ? res.rows.slice(0, query.limit) : res.rows;
  const nextCursor =
    hasMore && pageRows.length > 0 ? encodeCursor(pageRows[pageRows.length - 1]) : null;

  return {
    items: pageRows.map((row) =>
      serializePageGroup(row, Array.isArray(row.member_page_ids) ? row.member_page_ids : [])
    ),
    next_cursor: nextCursor,
  };
}

/**
 * M5.3: GET /api/v1/page-groups/:groupId
 */
export async function getPageGroupDetailsForUser({ dbPool, user, groupId }) {
  const groupRes = await dbPool.query(`SELECT * FROM page_groups WHERE id = $1 LIMIT 1`, [groupId]);
  const group = groupRes.rows[0];
  if (!group) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy nhóm Page');
  }

  const membersRes = await dbPool.query(
    `SELECT fp.id, fp.fb_page_id, fp.page_name, fp.status, fp.token_status, fp.is_auto_post_enabled
     FROM page_group_members m
     INNER JOIN fb_pages fp ON fp.id = m.page_id
     WHERE m.group_id = $1
     ORDER BY m.page_id ASC`,
    [groupId]
  );
  const pageIds = membersRes.rows.map((p) => p.id);

  if (user.role !== 'admin') {
    if (pageIds.length === 0) {
      throw new AppError(403, 'PAGE_ACCESS_DENIED', 'Bạn không có quyền xem nhóm Page rỗng');
    }
    const permRes = await dbPool.query(
      `SELECT page_id FROM user_page_permissions WHERE user_id = $1 AND page_id = ANY($2::uuid[])`,
      [user.id, pageIds]
    );
    if (permRes.rowCount < pageIds.length) {
      throw new AppError(
        403,
        'PAGE_ACCESS_DENIED',
        'Bạn cần có quyền trên 100% Page thành viên để xem nhóm Page này'
      );
    }
  }

  return {
    page_group: serializePageGroup(group, pageIds, membersRes.rows),
  };
}

/**
 * M5.4: POST /api/v1/page-groups (`admin` only)
 */
export async function createPageGroup({ dbPool, req, body }) {
  if (req.user.role !== 'admin') {
    throw new AppError(403, 'FORBIDDEN', 'Chỉ admin mới được tạo nhóm Page');
  }

  return withTransaction(dbPool, async (client) => {
    const pagesRes = await client.query(
      `SELECT id FROM fb_pages WHERE id = ANY($1::uuid[])`,
      [body.page_ids]
    );
    const foundSet = new Set(pagesRes.rows.map((r) => r.id));
    const missing = body.page_ids.filter((id) => !foundSet.has(id));
    if (missing.length > 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', `Không tìm thấy Page: ${missing.join(', ')}`, {
        missing_page_ids: missing,
      });
    }

    let groupRow;
    try {
      const insRes = await client.query(
        `INSERT INTO page_groups (name, description, created_by)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [body.name, body.description ?? null, req.user.id]
      );
      groupRow = insRes.rows[0];
    } catch (err) {
      if (err?.code === '23505') {
        throw new AppError(409, 'PAGE_GROUP_NAME_EXISTS', 'Tên nhóm Page đã tồn tại');
      }
      throw err;
    }

    for (const pid of body.page_ids) {
      await client.query(
        `INSERT INTO page_group_members (group_id, page_id) VALUES ($1, $2)`,
        [groupRow.id, pid]
      );
    }

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'PAGE_GROUP_CREATED',
      entityType: 'page_group',
      entityId: groupRow.id,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: {
        name: groupRow.name,
        page_count: body.page_ids.length,
      },
    });

    return {
      page_group: serializePageGroup(groupRow, [...body.page_ids]),
    };
  });
}

/**
 * M5.5: PUT /api/v1/page-groups/:groupId (`admin` only)
 */
export async function updatePageGroup({ dbPool, req, groupId, body }) {
  if (req.user.role !== 'admin') {
    throw new AppError(403, 'FORBIDDEN', 'Chỉ admin mới được cập nhật nhóm Page');
  }

  return withTransaction(dbPool, async (client) => {
    const curRes = await client.query(
      `SELECT * FROM page_groups WHERE id = $1 FOR UPDATE`,
      [groupId]
    );
    if (curRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy nhóm Page');
    }

    const pagesRes = await client.query(
      `SELECT id FROM fb_pages WHERE id = ANY($1::uuid[])`,
      [body.page_ids]
    );
    const foundSet = new Set(pagesRes.rows.map((r) => r.id));
    const missing = body.page_ids.filter((id) => !foundSet.has(id));
    if (missing.length > 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', `Không tìm thấy Page: ${missing.join(', ')}`, {
        missing_page_ids: missing,
      });
    }

    let updatedRow;
    try {
      const updRes = await client.query(
        `UPDATE page_groups
         SET name = $2,
             description = $3,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [groupId, body.name, body.description ?? null]
      );
      updatedRow = updRes.rows[0];
    } catch (err) {
      if (err?.code === '23505') {
        throw new AppError(409, 'PAGE_GROUP_NAME_EXISTS', 'Tên nhóm Page đã tồn tại');
      }
      throw err;
    }

    await client.query(`DELETE FROM page_group_members WHERE group_id = $1`, [groupId]);
    for (const pid of body.page_ids) {
      await client.query(
        `INSERT INTO page_group_members (group_id, page_id) VALUES ($1, $2)`,
        [groupId, pid]
      );
    }

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'PAGE_GROUP_UPDATED',
      entityType: 'page_group',
      entityId: groupId,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: {
        name: updatedRow.name,
        page_count: body.page_ids.length,
      },
    });

    return {
      page_group: serializePageGroup(updatedRow, [...body.page_ids]),
    };
  });
}

/**
 * M5.6: DELETE /api/v1/page-groups/:groupId (`admin` only)
 */
export async function deletePageGroup({ dbPool, req, groupId }) {
  if (req.user.role !== 'admin') {
    throw new AppError(403, 'FORBIDDEN', 'Chỉ admin mới được xóa nhóm Page');
  }

  return withTransaction(dbPool, async (client) => {
    const delRes = await client.query(
      `DELETE FROM page_groups WHERE id = $1 RETURNING *`,
      [groupId]
    );
    if (delRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy nhóm Page');
    }
    const deleted = delRes.rows[0];

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'PAGE_GROUP_DELETED',
      entityType: 'page_group',
      entityId: groupId,
      ipAddress: extractClientIp(req),
      userAgent: extractSafeUserAgent(req),
      metadata: {
        name: deleted.name,
      },
    });

    return { deleted_group_id: groupId };
  });
}

/**
 * M5.1: POST /api/v1/bulk-posts
 * Đăng hoặc hẹn giờ hàng loạt tối đa `MAX_BULK_TARGET_PAGES` (50) Page trong 1 DB transaction (All-or-Nothing).
 */
export async function createBulkPost({
  dbPool,
  config,
  queueAdapter,
  graphClient,
  req,
  body,
  rawIdempotencyKey,
}) {
  if (body.schedule_mode !== 'fb_native' && !queueAdapter) {
    throw new AppError(503, 'QUEUE_UNAVAILABLE', 'Hàng đợi pg-boss chưa sẵn sàng để xếp hàng đăng bài');
  }

  const effectiveDryRun = computeEffectiveDryRun(config.DRY_RUN, body.dry_run);
  if (body.schedule_mode === 'fb_native' && !effectiveDryRun && !graphClient) {
    throw new AppError(503, 'GRAPH_CLIENT_UNAVAILABLE', 'Graph API client chưa sẵn sàng để hẹn lịch fb_native');
  }

  const modePermCol = body.schedule_mode === 'immediate' ? 'can_publish_now' : 'can_schedule_post';
  const endpoint = 'POST /api/v1/bulk-posts';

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
      const pageIdsToVerify = Array.isArray(summary.page_ids) ? summary.page_ids : [];
      if (userCheck.rows[0].role !== 'admin' && pageIdsToVerify.length > 0) {
        await loadPagesAndVerifyPermission(dbPool, req.user, pageIdsToVerify, 'can_create_post');
        await loadPagesAndVerifyPermission(dbPool, req.user, pageIdsToVerify, modePermCol);
      }

      const freshPost = await fetchPostWithDetails(dbPool, summary.post_id, {
        user: req.user,
        includeDryRun: true,
      });
      if (!freshPost) {
        throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Bài đăng không còn tồn tại');
      }
      return {
        post: freshPost,
        queued_target_ids: summary.target_ids || [],
        resolved_page_ids: pageIdsToVerify,
      };
    },
    execute: async ({ keyHash, saveResponseInTx }) => {
      const preparedState = await withTransaction(dbPool, async (client, txDb) => {
        const resolvedPageIds = await expandTargetPagesWithGroups(
          client,
          req.user,
          body.target_page_ids,
          body.target_group_ids,
          config.MAX_BULK_TARGET_PAGES
        );

        const resolvedSet = new Set(resolvedPageIds);
        for (const variantPageId of Object.keys(body.page_variants || {})) {
          if (!resolvedSet.has(variantPageId)) {
            throw new AppError(
              400,
              'VALIDATION_ERROR',
              `page_id ${variantPageId} trong page_variants không thuộc tập Page đích sau khi mở rộng nhóm`
            );
          }
        }

        await loadPagesAndVerifyPermission(client, req.user, resolvedPageIds, 'can_create_post');
        await loadPagesAndVerifyPermission(client, req.user, resolvedPageIds, modePermCol);
        await validateMediaAssetsIfAny(client, req.user, body.post_type, body.media_asset_ids);

        if (!effectiveDryRun) {
          await assertPagesPublishableForReal(client, resolvedPageIds);
        }

        const lockedPagesRes = await client.query(
          `SELECT * FROM fb_pages WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
          [resolvedPageIds]
        );
        const pageMap = new Map(lockedPagesRes.rows.map((p) => [p.id, p]));

        let mediaAssets = [];
        if (body.media_asset_ids.length > 0) {
          const mRes = await client.query(
            `SELECT id, id AS media_asset_id, source_type, media_type, mime_type,
                    file_size_bytes, storage_path, remote_url
             FROM media_assets
             WHERE id = ANY($1::uuid[])`,
            [body.media_asset_ids]
          );
          const byId = new Map(mRes.rows.map((m) => [m.id, m]));
          mediaAssets = body.media_asset_ids.map((id) => byId.get(id));
        }

        const nowMs = Date.now();
        const anchorMs =
          body.schedule_mode === 'immediate' ? nowMs : Date.parse(body.scheduled_at);
        const fbMinMs = nowMs + 10 * 60 * 1000;
        const fbMaxMs = nowMs + 30 * 24 * 60 * 60 * 1000;

        // Preflight All-or-Nothing cho mọi Page đích trước khi INSERT
        const plannedTargets = [];
        for (let idx = 0; idx < resolvedPageIds.length; idx += 1) {
          const pageId = resolvedPageIds[idx];
          const page = pageMap.get(pageId);
          const variantMsg = body.page_variants?.[pageId] ?? null;
          const rawMessage = variantMsg ?? body.base_message ?? '';
          const renderedMessage = renderTemplateMessage(
            rawMessage,
            buildTemplateVarsForPage(page)
          );
          const contentHash = computeContentHash({
            postType: body.post_type,
            renderedMessage,
            linkUrl: body.link_url ?? null,
            mediaAssetIds: body.media_asset_ids,
          });

          const jitterMs =
            body.jitter_max_sec > 0
              ? crypto.randomInt(0, body.jitter_max_sec * 1000 + 1)
              : 0;
          const scheduledFor = new Date(
            anchorMs + idx * body.stagger_delay_sec * 1000 + jitterMs
          );

          if (body.schedule_mode === 'fb_native') {
            if (scheduledFor.getTime() < fbMinMs || scheduledFor.getTime() > fbMaxMs) {
              throw new AppError(
                400,
                'VALIDATION_ERROR',
                'Với fb_native, mọi mốc hẹn (gồm giãn cách + jitter sau khi mở rộng nhóm) phải nằm trong 10 phút đến 30 ngày'
              );
            }
          }

          if (!effectiveDryRun) {
            await assertContentNotDuplicateForRealPage(client, {
              pageId,
              contentHash,
              dedupWindowHours: body.dedup_window_hours,
            });
            if (body.schedule_mode === 'fb_native') {
              await assertPageQuotaForScheduledDate(client, page, scheduledFor);
            }
          }

          plannedTargets.push({
            pageId,
            page,
            variantMsg,
            renderedMessage,
            contentHash,
            scheduledFor,
            unixSec:
              body.schedule_mode === 'fb_native'
                ? Math.floor(scheduledFor.getTime() / 1000)
                : null,
          });
        }

        const initialPostStatus =
          body.schedule_mode === 'immediate' ? 'processing' : 'scheduled';
        const postIns = await client.query(
          `INSERT INTO posts (
             author_id, title, post_type, base_message, link_url,
             status, schedule_mode, scheduled_at, timezone,
             stagger_delay_sec, jitter_max_sec, dedup_window_hours
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING *`,
          [
            req.user.id,
            body.title ?? null,
            body.post_type,
            body.base_message,
            body.link_url ?? null,
            initialPostStatus,
            body.schedule_mode,
            body.scheduled_at ? new Date(body.scheduled_at) : null,
            body.timezone,
            body.stagger_delay_sec,
            body.jitter_max_sec,
            body.dedup_window_hours,
          ]
        );
        const post = postIns.rows[0];

        for (let i = 0; i < body.media_asset_ids.length; i += 1) {
          await client.query(
            `INSERT INTO post_media (post_id, media_asset_id, sort_order) VALUES ($1, $2, $3)`,
            [post.id, body.media_asset_ids[i], i]
          );
        }

        const createdItems = [];
        for (const plan of plannedTargets) {
          const targetIdemKey = computeTargetIdempotencyKey(req.user.id, keyHash, plan.pageId);
          const isDryNative = body.schedule_mode === 'fb_native' && effectiveDryRun;
          const targetStatus = isDryNative ? 'scheduled_on_fb' : 'scheduled';
          const dryRunPayload = isDryNative
            ? {
                simulated: true,
                schedule_mode: 'fb_native',
                fb_page_id: plan.page.fb_page_id,
                page_name: plan.page.page_name,
                post_type: post.post_type,
                message: plan.renderedMessage,
                link: post.link_url || null,
                fb_scheduled_publish_time: plan.unixSec,
                evaluated_at: new Date().toISOString(),
              }
            : null;

          const tIns = await client.query(
            `INSERT INTO post_targets (
               post_id, page_id, variant_message, rendered_message, content_hash,
               schedule_mode, scheduled_for, fb_scheduled_publish_time,
               status, idempotency_key, is_dry_run, dry_run_payload
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
             RETURNING *`,
            [
              post.id,
              plan.pageId,
              plan.variantMsg,
              plan.renderedMessage,
              plan.contentHash,
              body.schedule_mode,
              plan.scheduledFor,
              plan.unixSec,
              targetStatus,
              targetIdemKey,
              effectiveDryRun,
              dryRunPayload ? JSON.stringify(dryRunPayload) : null,
            ]
          );
          const targetRow = tIns.rows[0];

          if (body.schedule_mode !== 'fb_native') {
            const jobId = await queueAdapter.enqueueNewPostTarget(
              targetRow.id,
              { dryRun: effectiveDryRun, bulkPost: true },
              { scheduledFor: plan.scheduledFor, txDb }
            );
            await client.query(
              `UPDATE post_targets SET queue_job_id = $2, updated_at = NOW() WHERE id = $1`,
              [targetRow.id, String(jobId)]
            );
          }

          createdItems.push({ target: targetRow, page: plan.page, unixSec: plan.unixSec });
        }

        if (body.schedule_mode !== 'fb_native' || effectiveDryRun) {
          const targetIds = createdItems.map((i) => i.target.id);
          await writeAuditLog(client, {
            userId: req.user.id,
            action: 'BULK_POST_CREATED',
            entityType: 'post',
            entityId: post.id,
            ipAddress: extractClientIp(req),
            userAgent: extractSafeUserAgent(req),
            metadata: {
              schedule_mode: body.schedule_mode,
              page_count: resolvedPageIds.length,
              target_ids: targetIds,
              is_dry_run: effectiveDryRun,
            },
          });

          await saveResponseInTx(client, {
            statusCode: 202,
            summaryPayload: {
              post_id: post.id,
              target_ids: targetIds,
              page_ids: resolvedPageIds,
            },
          });

          const freshPost = await fetchPostWithDetails(client, post.id, {
            user: req.user,
            includeDryRun: true,
          });
          return {
            done: true,
            statusCode: 202,
            data: {
              post: freshPost,
              queued_target_ids: targetIds,
              resolved_page_ids: resolvedPageIds,
            },
          };
        }

        return {
          done: false,
          post,
          mediaAssets,
          resolvedPageIds,
          createdItems,
        };
      });

      if (preparedState.done) {
        return {
          statusCode: preparedState.statusCode,
          data: preparedState.data,
        };
      }

      // Nhánh `fb_native` thật (effectiveDryRun = false): thực thi theo từng Page (Partial Completion)
      const { post, mediaAssets, resolvedPageIds, createdItems } = preparedState;
      const succeededIds = [];
      let firstGraphErr = null;

      for (const item of createdItems) {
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
        await syncMasterPostStatus(client, post.id);
        await writeAuditLog(client, {
          userId: req.user.id,
          action: 'BULK_POST_CREATED',
          entityType: 'post',
          entityId: post.id,
          ipAddress: extractClientIp(req),
          userAgent: extractSafeUserAgent(req),
          metadata: {
            schedule_mode: 'fb_native',
            page_count: resolvedPageIds.length,
            target_ids: succeededIds,
            is_dry_run: false,
          },
        });

        if (succeededIds.length > 0) {
          await saveResponseInTx(client, {
            statusCode: 202,
            summaryPayload: {
              post_id: post.id,
              target_ids: succeededIds,
              page_ids: resolvedPageIds,
            },
          });
        }

        const freshPost = await fetchPostWithDetails(client, post.id, {
          user: req.user,
          includeDryRun: true,
        });
        return {
          post: freshPost,
          queued_target_ids: succeededIds,
          resolved_page_ids: resolvedPageIds,
        };
      });

      if (succeededIds.length === 0 && firstGraphErr) {
        throw firstGraphErr;
      }

      return {
        statusCode: 202,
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
