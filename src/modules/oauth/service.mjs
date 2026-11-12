/**
 * Service OAuth Facebook, Mã hóa Token & Đồng bộ Page (`src/modules/oauth/service.mjs`)
 * - Strict DTO Whitelist (`serializeConnectedAccount`): không bao giờ trả `encrypted_*`, `encryption_iv`, `encryption_auth_tag`, `encryption_key_id`.
 * - Atomic state consume gắn `user_id` từ phiên Admin (`oauth_states`).
 * - Hỗ trợ đồng bộ thủ công (`POST /connected-accounts/:accountId/sync`) và Worker job (`runPageSyncCheckJob`).
 */

import { writeAuditLog, extractClientIp, extractSafeUserAgent } from '../../common/audit.mjs';
import {
  decryptToken,
  encryptToken,
  generateOpaqueToken,
  sha256Hex,
} from '../../common/crypto.mjs';
import { AppError } from '../../common/errors.mjs';
import { logger, redactString } from '../../common/logger.mjs';
import { withTransaction } from '../../infra/db.mjs';
import {
  buildFacebookOAuthDialogUrl,
  GraphApiError,
} from '../../infra/graph-client.mjs';

const OAUTH_STATE_TTL_SECONDS = 600;
const EXPIRING_SOON_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * DTO Whitelist cho `fb_connected_accounts` — tuyệt đối loại bỏ mọi cột mã hóa token.
 */
export function serializeConnectedAccount(row) {
  if (!row) return null;
  const dto = {
    id: row.id,
    fb_user_id: row.fb_user_id,
    fb_user_name: row.fb_user_name,
    connected_by_user_id: row.connected_by_user_id,
    login_mode: row.login_mode,
    login_config_id: row.login_config_id ?? null,
    granted_scopes: Array.isArray(row.granted_scopes) ? row.granted_scopes : [],
    declined_scopes: Array.isArray(row.declined_scopes) ? row.declined_scopes : [],
    token_status: row.token_status,
    token_expires_at: row.token_expires_at ?? null,
    data_access_expires_at: row.data_access_expires_at ?? null,
    reauth_reason: row.reauth_reason ?? null,
    reauth_instructions: row.reauth_instructions ?? null,
    last_debugged_at: row.last_debugged_at ?? null,
    last_synced_at: row.last_synced_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (row.active_pages_count !== undefined) {
    dto.active_pages_count = Number(row.active_pages_count);
  }
  if (row.total_pages_count !== undefined) {
    dto.total_pages_count = Number(row.total_pages_count);
  }
  return dto;
}

function resolveOAuthRedirectUri(config, req) {
  if (config.FB_OAUTH_REDIRECT_URI) {
    return config.FB_OAUTH_REDIRECT_URI;
  }
  const host = req?.get?.('host') || `127.0.0.1:${config.PORT || 3000}`;
  const protocol = req?.protocol || 'http';
  return `${protocol}://${host}/api/v1/oauth/facebook/callback`;
}

function classifyTokenExpiryStatus({ tokenExpiresAt, dataAccessExpiresAt }) {
  const now = Date.now();
  const candidates = [tokenExpiresAt, dataAccessExpiresAt]
    .filter(Boolean)
    .map((d) => new Date(d).getTime())
    .filter((ts) => Number.isFinite(ts) && ts > 0);

  for (const ts of candidates) {
    if (ts <= now) {
      return 'reauth_required';
    }
    if (ts - now <= EXPIRING_SOON_THRESHOLD_MS) {
      return 'expiring_soon';
    }
  }
  return 'valid';
}

function parseDebugTokenTimestamps(debugInfo, fallbackExpiresInSec = null) {
  let tokenExpiresAt = null;
  if (typeof debugInfo?.expires_at === 'number' && debugInfo.expires_at > 0) {
    tokenExpiresAt = new Date(debugInfo.expires_at * 1000);
  } else if (typeof fallbackExpiresInSec === 'number' && fallbackExpiresInSec > 0) {
    tokenExpiresAt = new Date(Date.now() + fallbackExpiresInSec * 1000);
  }

  let dataAccessExpiresAt = null;
  if (
    typeof debugInfo?.data_access_expires_at === 'number' &&
    debugInfo.data_access_expires_at > 0
  ) {
    dataAccessExpiresAt = new Date(debugInfo.data_access_expires_at * 1000);
  }

  return { tokenExpiresAt, dataAccessExpiresAt };
}

/**
 * M1.5: Sinh OAuth URL cho Admin + lưu `oauth_states` gắn chặt `user_id` hiện tại.
 */
export async function createOAuthAuthorizationUrl({ dbPool, config, req }) {
  const rawState = generateOpaqueToken(32);
  const stateHash = sha256Hex(rawState);
  const redirectUri = resolveOAuthRedirectUri(config, req);

  await dbPool.query(
    `INSERT INTO oauth_states (
       state_hash, user_id, login_mode, redirect_uri, expires_at
     ) VALUES ($1, $2, $3, $4, NOW() + ($5 * INTERVAL '1 second'))`,
    [stateHash, req.user.id, config.FB_LOGIN_MODE, redirectUri, OAUTH_STATE_TTL_SECONDS]
  );

  await writeAuditLog(dbPool, {
    userId: req.user.id,
    action: 'OAUTH_URL_GENERATED',
    entityType: 'oauth_state',
    entityId: stateHash,
    ipAddress: extractClientIp(req),
    userAgent: extractSafeUserAgent(req),
    metadata: {
      login_mode: config.FB_LOGIN_MODE,
    },
  });

  const url = buildFacebookOAuthDialogUrl({
    config,
    state: rawState,
    redirectUri,
  });

  return {
    url,
    login_mode: config.FB_LOGIN_MODE,
    expires_in_seconds: OAUTH_STATE_TTL_SECONDS,
  };
}

/**
 * Đồng bộ danh sách Page từ `/me/accounts` vào `fb_pages` bên trong transaction:
 * - Mã hóa từng `page_access_token` bằng AES-256-GCM + `currentKeyId`.
 * - Page bị gỡ khỏi `/me/accounts` -> `status = 'revoked'`, `is_auto_post_enabled = FALSE`, tạo alert `PAGE_REVOKED`.
 */
export async function syncAccountPagesInTx(
  client,
  {
    config,
    connectedAccountId,
    rawPages,
    actorUserId = null,
    ipAddress = null,
    userAgent = null,
  }
) {
  const seenFbPageIds = [];
  let upsertedCount = 0;

  for (const rawPage of rawPages) {
    if (!rawPage || !rawPage.id) {
      continue;
    }
    const fbPageId = String(rawPage.id);
    seenFbPageIds.push(fbPageId);

    if (!rawPage.access_token || typeof rawPage.access_token !== 'string') {
      await client.query(
        `UPDATE fb_pages
         SET token_status = 'reauth_required',
             is_auto_post_enabled = FALSE,
             pause_reason = 'TOKEN_EXPIRED_190',
             paused_at = COALESCE(paused_at, NOW()),
             reauth_reason = 'Meta không trả về Page Access Token khi đồng bộ /me/accounts',
             last_synced_at = NOW(),
             last_token_checked_at = NOW(),
             updated_at = NOW()
         WHERE fb_page_id = $1 AND connected_account_id = $2`,
        [fbPageId, connectedAccountId]
      );
      continue;
    }

    const encryptedPageToken = encryptToken(
      rawPage.access_token,
      config.ENCRYPTION_KEYS_JSON
    );
    const pageName = String(rawPage.name || `Page ${fbPageId}`).slice(0, 255);
    const category = rawPage.category ? String(rawPage.category).slice(0, 120) : null;
    const categoryList = Array.isArray(rawPage.category_list) ? rawPage.category_list : [];
    const tasks = Array.isArray(rawPage.tasks) ? rawPage.tasks.map(String) : [];

    await client.query(
      `INSERT INTO fb_pages (
         connected_account_id,
         fb_page_id,
         page_name,
         category,
         category_list,
         tasks,
         encrypted_page_token,
         encryption_key_id,
         encryption_iv,
         encryption_auth_tag,
         status,
         token_status,
         reauth_reason,
         last_synced_at,
         last_token_checked_at
       ) VALUES (
         $1, $2, $3, $4, $5::jsonb, $6::text[], $7, $8, $9, $10,
         'active', 'valid', NULL, NOW(), NOW()
       )
       ON CONFLICT (fb_page_id) DO UPDATE SET
         connected_account_id = EXCLUDED.connected_account_id,
         page_name = EXCLUDED.page_name,
         category = EXCLUDED.category,
         category_list = EXCLUDED.category_list,
         tasks = EXCLUDED.tasks,
         encrypted_page_token = EXCLUDED.encrypted_page_token,
         encryption_key_id = EXCLUDED.encryption_key_id,
         encryption_iv = EXCLUDED.encryption_iv,
         encryption_auth_tag = EXCLUDED.encryption_auth_tag,
         status = CASE
           WHEN fb_pages.status IN ('revoked', 'reauth_required') THEN 'active'
           ELSE fb_pages.status
         END,
         token_status = 'valid',
         reauth_reason = NULL,
         last_synced_at = NOW(),
         last_token_checked_at = NOW(),
         updated_at = NOW()`,
      [
        connectedAccountId,
        fbPageId,
        pageName,
        category,
        JSON.stringify(categoryList),
        tasks,
        encryptedPageToken.ciphertext,
        encryptedPageToken.keyId,
        encryptedPageToken.iv,
        encryptedPageToken.authTag,
      ]
    );
    upsertedCount += 1;
  }

  // Đánh dấu revoked cho những Page không còn trả về từ `/me/accounts`
  const revokedRes = await client.query(
    `UPDATE fb_pages
     SET status = 'revoked',
         token_status = 'revoked',
         is_auto_post_enabled = FALSE,
         pause_reason = 'PAGE_REVOKED_ON_FACEBOOK',
         paused_at = COALESCE(paused_at, NOW()),
         reauth_reason = 'Page không còn xuất hiện trong danh sách /me/accounts khi đồng bộ',
         last_synced_at = NOW(),
         last_token_checked_at = NOW(),
         updated_at = NOW()
     WHERE connected_account_id = $1
       AND status != 'revoked'
       AND NOT (fb_page_id = ANY($2::text[]))
     RETURNING id, fb_page_id, page_name`,
    [connectedAccountId, seenFbPageIds]
  );

  for (const revokedPage of revokedRes.rows) {
    const existingAlert = await client.query(
      `SELECT id FROM system_alerts
       WHERE page_id = $1 AND alert_type = 'PAGE_REVOKED' AND is_resolved = FALSE
       LIMIT 1`,
      [revokedPage.id]
    );

    if (existingAlert.rowCount === 0) {
      await client.query(
        `INSERT INTO system_alerts (
           alert_type, severity, connected_account_id, page_id, title, message, action_instructions
         ) VALUES (
           'PAGE_REVOKED',
           'warning',
           $1,
           $2,
           $3,
           $4,
           $5
         )`,
        [
          connectedAccountId,
          revokedPage.id,
          `Page "${revokedPage.page_name}" đã bị gỡ quyền hoặc thu hồi`,
          `Page ${revokedPage.page_name} (${revokedPage.fb_page_id}) không còn trả về từ Meta /me/accounts. Auto-post đã bị tắt an toàn.`,
          'Kiểm tra lại quyền quản trị Page trên Business Manager và kết nối/đồng bộ lại tài khoản Facebook.',
        ]
      );
    }

    await writeAuditLog(client, {
      userId: actorUserId,
      pageId: revokedPage.id,
      action: 'PAGE_REVOKED_DURING_SYNC',
      entityType: 'fb_page',
      entityId: revokedPage.id,
      ipAddress,
      userAgent,
      metadata: {
        fb_page_id: revokedPage.fb_page_id,
        connected_account_id: connectedAccountId,
      },
    });
  }

  return {
    total_fetched_from_fb: rawPages.length,
    synced_pages_count: upsertedCount,
    revoked_pages_count: revokedRes.rowCount ?? 0,
    revoked_page_ids: revokedRes.rows.map((r) => r.id),
  };
}

/**
 * M1.6: Xử lý OAuth callback:
 * - Consume `state` nguyên tử gắn `user_id` của phiên Admin.
 * - Xử lý nhánh `error` từ Meta (consume state, audit log, không đổi token).
 * - Đổi code -> short-lived -> long-lived token qua POST form, debug_token, mã hóa AES-256-GCM, đồng bộ Page.
 */
export async function handleOAuthCallback({ dbPool, config, graphClient, req, query }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);
  const stateHash = sha256Hex(query.state);

  // 1. Consume state nguyên tử gắn user_id hiện tại
  const consumeRes = await dbPool.query(
    `UPDATE oauth_states
     SET consumed_at = NOW()
     WHERE state_hash = $1
       AND user_id = $2
       AND consumed_at IS NULL
       AND expires_at > NOW()
     RETURNING id, login_mode, redirect_uri`,
    [stateHash, req.user.id]
  );

  const consumedState = consumeRes.rows[0];
  if (!consumedState) {
    await writeAuditLog(dbPool, {
      userId: req.user.id,
      action: 'OAUTH_STATE_INVALID_OR_EXPIRED',
      entityType: 'oauth_state',
      entityId: stateHash,
      ipAddress: ip,
      userAgent,
      metadata: {},
    });
    throw new AppError(
      400,
      'OAUTH_STATE_INVALID_OR_EXPIRED',
      'Tham số OAuth state không hợp lệ, đã sử dụng hoặc đã hết hạn'
    );
  }

  // 2. Xử lý nhánh từ chối/lỗi từ Meta (`error` / `error_code`)
  if (query.error || query.error_code) {
    const safeError = redactString(String(query.error || 'access_denied'), [
      config.FB_APP_SECRET,
    ]).slice(0, 200);
    const safeReason = query.error_reason
      ? redactString(String(query.error_reason), [config.FB_APP_SECRET]).slice(0, 200)
      : null;
    const safeDesc = query.error_description
      ? redactString(String(query.error_description), [config.FB_APP_SECRET]).slice(0, 500)
      : null;

    await writeAuditLog(dbPool, {
      userId: req.user.id,
      action: 'OAUTH_CALLBACK_ERROR',
      entityType: 'oauth_state',
      entityId: consumedState.id,
      ipAddress: ip,
      userAgent,
      metadata: {
        error: safeError,
        error_code: query.error_code ?? null,
        error_reason: safeReason,
        error_description: safeDesc,
      },
    });

    throw new AppError(
      400,
      'OAUTH_AUTHORIZATION_DENIED',
      'Người dùng đã từ chối cấp quyền hoặc Meta trả về lỗi ủy quyền OAuth',
      {
        error: safeError,
        error_code: query.error_code ?? null,
        error_reason: safeReason,
      }
    );
  }

  if (!query.code) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Thiếu tham số authorization code trong OAuth callback'
    );
  }

  // 3. Đổi code -> short-lived token -> long-lived User token qua POST form body
  const shortRes = await graphClient.exchangeCodeForShortLivedToken({
    code: query.code,
    redirectUri: consumedState.redirect_uri,
  });
  if (!shortRes?.access_token) {
    throw new AppError(
      502,
      'GRAPH_API_ERROR',
      'Meta không trả về short-lived access_token hợp lệ'
    );
  }

  const longRes = await graphClient.exchangeForLongLivedUserToken({
    shortLivedToken: shortRes.access_token,
  });
  const longLivedToken = longRes?.access_token || shortRes.access_token;

  // 4. Kiểm tra /debug_token & lấy profile /me + danh sách /me/accounts
  const debugInfo = await graphClient.debugToken({ inputToken: longLivedToken });
  if (debugInfo?.is_valid === false) {
    throw new AppError(
      400,
      'OAUTH_TOKEN_INVALID',
      'Token nhận từ Meta không vượt qua kiểm tra /debug_token'
    );
  }

  const me = await graphClient.getMe({ userAccessToken: longLivedToken });
  const fbUserId = String(me?.id || debugInfo?.user_id || '');
  if (!fbUserId) {
    throw new AppError(
      502,
      'GRAPH_API_ERROR',
      'Không xác định được fb_user_id từ Meta Graph API'
    );
  }
  const fbUserName = String(me?.name || `FB User ${fbUserId}`).slice(0, 255);

  const rawPages = await graphClient.listAllManagedPages({
    userAccessToken: longLivedToken,
  });

  const { tokenExpiresAt, dataAccessExpiresAt } = parseDebugTokenTimestamps(
    debugInfo,
    longRes?.expires_in ?? shortRes?.expires_in ?? null
  );
  const tokenStatus = classifyTokenExpiryStatus({ tokenExpiresAt, dataAccessExpiresAt });
  const grantedScopes = Array.isArray(debugInfo?.scopes)
    ? debugInfo.scopes.map(String)
    : [];
  const declinedScopes = [];

  const encryptedUserToken = encryptToken(longLivedToken, config.ENCRYPTION_KEYS_JSON);

  // 5. Lưu `fb_connected_accounts` & đồng bộ `fb_pages` trong cùng 1 transaction
  const saved = await withTransaction(dbPool, async (client) => {
    const accountRes = await client.query(
      `INSERT INTO fb_connected_accounts (
         fb_user_id,
         fb_user_name,
         connected_by_user_id,
         login_mode,
         login_config_id,
         encrypted_user_token,
         encryption_key_id,
         encryption_iv,
         encryption_auth_tag,
         granted_scopes,
         declined_scopes,
         token_status,
         token_expires_at,
         data_access_expires_at,
         reauth_reason,
         reauth_instructions,
         last_debugged_at,
         last_synced_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9,
         $10::text[], $11::text[], $12, $13, $14,
         NULL, NULL, NOW(), NOW()
       )
       ON CONFLICT (fb_user_id) DO UPDATE SET
         fb_user_name = EXCLUDED.fb_user_name,
         connected_by_user_id = EXCLUDED.connected_by_user_id,
         login_mode = EXCLUDED.login_mode,
         login_config_id = EXCLUDED.login_config_id,
         encrypted_user_token = EXCLUDED.encrypted_user_token,
         encryption_key_id = EXCLUDED.encryption_key_id,
         encryption_iv = EXCLUDED.encryption_iv,
         encryption_auth_tag = EXCLUDED.encryption_auth_tag,
         granted_scopes = EXCLUDED.granted_scopes,
         declined_scopes = EXCLUDED.declined_scopes,
         token_status = EXCLUDED.token_status,
         token_expires_at = EXCLUDED.token_expires_at,
         data_access_expires_at = EXCLUDED.data_access_expires_at,
         reauth_reason = NULL,
         reauth_instructions = NULL,
         last_debugged_at = NOW(),
         last_synced_at = NOW(),
         updated_at = NOW()
       RETURNING *`,
      [
        fbUserId,
        fbUserName,
        req.user.id,
        consumedState.login_mode,
        consumedState.login_mode === 'business' ? config.FB_LOGIN_CONFIG_ID || null : null,
        encryptedUserToken.ciphertext,
        encryptedUserToken.keyId,
        encryptedUserToken.iv,
        encryptedUserToken.authTag,
        grantedScopes,
        declinedScopes,
        tokenStatus,
        tokenExpiresAt,
        dataAccessExpiresAt,
      ]
    );

    const account = accountRes.rows[0];
    const syncSummary = await syncAccountPagesInTx(client, {
      config,
      connectedAccountId: account.id,
      rawPages,
      actorUserId: req.user.id,
      ipAddress: ip,
      userAgent,
    });

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'OAUTH_CONNECTED',
      entityType: 'fb_connected_account',
      entityId: account.id,
      ipAddress: ip,
      userAgent,
      metadata: {
        fb_user_id: fbUserId,
        login_mode: consumedState.login_mode,
        ...syncSummary,
      },
    });

    return { account, syncSummary };
  });

  return {
    connected_account: serializeConnectedAccount(saved.account),
    sync_summary: saved.syncSummary,
  };
}

/**
 * M1.7: Lấy danh sách tài khoản Facebook chính đã kết nối (DTO Whitelist).
 */
export async function listConnectedAccounts({ dbPool }) {
  const res = await dbPool.query(
    `SELECT
       a.id,
       a.fb_user_id,
       a.fb_user_name,
       a.connected_by_user_id,
       a.login_mode,
       a.login_config_id,
       a.granted_scopes,
       a.declined_scopes,
       a.token_status,
       a.token_expires_at,
       a.data_access_expires_at,
       a.reauth_reason,
       a.reauth_instructions,
       a.last_debugged_at,
       a.last_synced_at,
       a.created_at,
       a.updated_at,
       COUNT(p.id) FILTER (WHERE p.status = 'active') AS active_pages_count,
       COUNT(p.id) AS total_pages_count
     FROM fb_connected_accounts a
     LEFT JOIN fb_pages p ON p.connected_account_id = a.id
     GROUP BY a.id
     ORDER BY a.created_at DESC`
  );

  return {
    items: res.rows.map(serializeConnectedAccount),
  };
}

async function markAccountReauthRequired(
  dbPool,
  { accountId, reason, instructions, actorUserId = null, ipAddress = null, userAgent = null }
) {
  await withTransaction(dbPool, async (client) => {
    await client.query(
      `UPDATE fb_connected_accounts
       SET token_status = 'reauth_required',
           reauth_reason = $2,
           reauth_instructions = $3,
           last_debugged_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [accountId, reason, instructions]
    );

    await client.query(
      `UPDATE fb_pages
       SET token_status = 'reauth_required',
           is_auto_post_enabled = FALSE,
           pause_reason = 'TOKEN_EXPIRED_190',
           paused_at = COALESCE(paused_at, NOW()),
           reauth_reason = $2,
           updated_at = NOW()
       WHERE connected_account_id = $1
         AND status != 'revoked'`,
      [accountId, reason]
    );

    const existingAlert = await client.query(
      `SELECT id FROM system_alerts
       WHERE connected_account_id = $1 AND alert_type = 'REAUTH_REQUIRED' AND is_resolved = FALSE
       LIMIT 1`,
      [accountId]
    );
    if (existingAlert.rowCount === 0) {
      await client.query(
        `INSERT INTO system_alerts (
           alert_type, severity, connected_account_id, title, message, action_instructions
         ) VALUES (
           'REAUTH_REQUIRED', 'critical', $1, $2, $3, $4
         )`,
        [
          accountId,
          'Tài khoản Facebook cần kết nối lại OAuth',
          reason,
          instructions,
        ]
      );
    }

    await writeAuditLog(client, {
      userId: actorUserId,
      action: 'FB_ACCOUNT_REAUTH_REQUIRED',
      entityType: 'fb_connected_account',
      entityId: accountId,
      ipAddress,
      userAgent,
      metadata: { reason },
    });
  });
}

/**
 * M1.8 + Worker `page-sync-check`: Đồng bộ lại danh sách Page & kiểm tra /debug_token cho 1 connected account.
 */
export async function syncConnectedAccountById({
  dbPool,
  config,
  graphClient,
  accountId,
  actorUserId = null,
  ipAddress = null,
  userAgent = null,
}) {
  const accountRes = await dbPool.query(
    `SELECT * FROM fb_connected_accounts WHERE id = $1 LIMIT 1`,
    [accountId]
  );
  const account = accountRes.rows[0];
  if (!account) {
    throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy tài khoản Facebook đã kết nối');
  }
  if (account.token_status === 'revoked') {
    throw new AppError(
      409,
      'ACCOUNT_DISCONNECTED',
      'Tài khoản đã ngắt kết nối (revoked), vui lòng kết nối lại qua OAuth'
    );
  }

  const userAccessToken = decryptToken(
    {
      ciphertext: account.encrypted_user_token,
      keyId: account.encryption_key_id,
      iv: account.encryption_iv,
      authTag: account.encryption_auth_tag,
    },
    config.ENCRYPTION_KEYS_JSON
  );

  let debugInfo;
  try {
    debugInfo = await graphClient.debugToken({ inputToken: userAccessToken });
  } catch (err) {
    // Mã lỗi OAuth 190 của Meta -> yêu cầu kết nối lại (cần đối chiếu tài liệu Meta cho đầy đủ subcode)
    if (err instanceof GraphApiError && Number(err.fbCode) === 190) {
      const reason = `Meta từ chối token (code 190${err.fbSubcode ? `, subcode ${err.fbSubcode}` : ''})`;
      await markAccountReauthRequired(dbPool, {
        accountId,
        reason,
        instructions: 'Vui lòng thực hiện OAuth lại từ Admin để cấp mới User Access Token.',
        actorUserId,
        ipAddress,
        userAgent,
      });
      throw new AppError(409, 'FB_REAUTH_REQUIRED', reason);
    }
    throw err;
  }

  if (debugInfo?.is_valid === false) {
    const reason = 'Kết quả /debug_token trả về is_valid = false';
    await markAccountReauthRequired(dbPool, {
      accountId,
      reason,
      instructions: 'Vui lòng thực hiện OAuth lại từ Admin để cấp mới User Access Token.',
      actorUserId,
      ipAddress,
      userAgent,
    });
    throw new AppError(409, 'FB_REAUTH_REQUIRED', reason);
  }

  let rawPages;
  try {
    rawPages = await graphClient.listAllManagedPages({ userAccessToken });
  } catch (err) {
    if (err instanceof GraphApiError && Number(err.fbCode) === 190) {
      const reason = `Token hết hạn khi quét /me/accounts (code 190)`;
      await markAccountReauthRequired(dbPool, {
        accountId,
        reason,
        instructions: 'Vui lòng thực hiện OAuth lại từ Admin để cấp mới User Access Token.',
        actorUserId,
        ipAddress,
        userAgent,
      });
      throw new AppError(409, 'FB_REAUTH_REQUIRED', reason);
    }
    throw err;
  }

  const { tokenExpiresAt, dataAccessExpiresAt } = parseDebugTokenTimestamps(debugInfo, null);
  const newTokenStatus = classifyTokenExpiryStatus({ tokenExpiresAt, dataAccessExpiresAt });
  const grantedScopes = Array.isArray(debugInfo?.scopes)
    ? debugInfo.scopes.map(String)
    : account.granted_scopes || [];

  const result = await withTransaction(dbPool, async (client) => {
    const updatedAccountRes = await client.query(
      `UPDATE fb_connected_accounts
       SET granted_scopes = $2::text[],
           token_status = $3,
           token_expires_at = COALESCE($4, token_expires_at),
           data_access_expires_at = COALESCE($5, data_access_expires_at),
           reauth_reason = NULL,
           reauth_instructions = NULL,
           last_debugged_at = NOW(),
           last_synced_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [accountId, grantedScopes, newTokenStatus, tokenExpiresAt, dataAccessExpiresAt]
    );

    const syncSummary = await syncAccountPagesInTx(client, {
      config,
      connectedAccountId: accountId,
      rawPages,
      actorUserId,
      ipAddress,
      userAgent,
    });

    await writeAuditLog(client, {
      userId: actorUserId,
      action: 'CONNECTED_ACCOUNT_SYNCED',
      entityType: 'fb_connected_account',
      entityId: accountId,
      ipAddress,
      userAgent,
      metadata: syncSummary,
    });

    return {
      connected_account: serializeConnectedAccount(updatedAccountRes.rows[0]),
      sync_summary: syncSummary,
    };
  });

  return result;
}

/**
 * M1.12: Ngắt kết nối tài khoản Facebook chính (soft revoke, tắt auto-post toàn bộ Page thuộc tài khoản).
 */
export async function disconnectConnectedAccountById({ dbPool, req, accountId }) {
  const ip = extractClientIp(req);
  const userAgent = extractSafeUserAgent(req);

  const result = await withTransaction(dbPool, async (client) => {
    const accountRes = await client.query(
      `UPDATE fb_connected_accounts
       SET token_status = 'revoked',
           reauth_reason = 'Admin đã ngắt kết nối tài khoản',
           reauth_instructions = 'Kết nối lại tài khoản Facebook qua OAuth khi cần sử dụng.',
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [accountId]
    );

    if (accountRes.rowCount === 0) {
      throw new AppError(404, 'RESOURCE_NOT_FOUND', 'Không tìm thấy tài khoản Facebook');
    }

    const pagesRes = await client.query(
      `UPDATE fb_pages
       SET status = 'revoked',
           token_status = 'revoked',
           is_auto_post_enabled = FALSE,
           pause_reason = 'ACCOUNT_DISCONNECTED',
           paused_at = COALESCE(paused_at, NOW()),
           updated_at = NOW()
       WHERE connected_account_id = $1
         AND status != 'revoked'
       RETURNING id`,
      [accountId]
    );

    await writeAuditLog(client, {
      userId: req.user.id,
      action: 'CONNECTED_ACCOUNT_DISCONNECTED',
      entityType: 'fb_connected_account',
      entityId: accountId,
      ipAddress: ip,
      userAgent,
      metadata: {
        revoked_pages_count: pagesRes.rowCount ?? 0,
      },
    });

    return {
      connected_account: serializeConnectedAccount(accountRes.rows[0]),
      revoked_pages_count: pagesRes.rowCount ?? 0,
    };
  });

  return result;
}

/**
 * Hàm chạy nền độc lập cho queue `page-sync-check` (Worker sẽ gọi ở đợt sau).
 * Quét tất cả tài khoản đang `valid` / `expiring_soon` (hoặc 1 account cụ thể trong `jobData`).
 */
export async function runPageSyncCheckJob({ dbPool, config, graphClient, jobData = {} }) {
  const params = [];
  let sql = `SELECT id FROM fb_connected_accounts WHERE token_status IN ('valid', 'expiring_soon')`;
  if (jobData?.connectedAccountId) {
    params.push(jobData.connectedAccountId);
    sql = `SELECT id FROM fb_connected_accounts WHERE id = $1 AND token_status != 'revoked'`;
  }

  const accountsRes = await dbPool.query(sql, params);
  const summary = {
    checked_accounts: 0,
    synced_pages: 0,
    revoked_pages: 0,
    reauth_required_accounts: 0,
    failed_accounts: 0,
  };

  for (const row of accountsRes.rows) {
    summary.checked_accounts += 1;
    try {
      const res = await syncConnectedAccountById({
        dbPool,
        config,
        graphClient,
        accountId: row.id,
      });
      summary.synced_pages += res.sync_summary.synced_pages_count;
      summary.revoked_pages += res.sync_summary.revoked_pages_count;
    } catch (err) {
      if (err instanceof AppError && err.code === 'FB_REAUTH_REQUIRED') {
        summary.reauth_required_accounts += 1;
      } else {
        summary.failed_accounts += 1;
        logger.error('page-sync-check job failed for account', {
          connected_account_id: row.id,
          error: err?.message,
        });
      }
    }
  }

  return summary;
}
