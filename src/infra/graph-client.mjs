/**
 * Meta Graph API Client (`src/infra/graph-client.mjs`)
 * - Injectable `fetchImpl` để unit/integration test mock 100%, tuyệt đối không gọi mạng thật trong test.
 * - Mọi request có User/Page access token đều gửi token qua header `Authorization: Bearer <TOKEN>`
 *   và đính kèm `appsecret_proof = HMAC-SHA256(token, FB_APP_SECRET)`.
 * - `POST /oauth/access_token` gửi toàn bộ tham số qua body `application/x-www-form-urlencoded`
 *   (tuyệt đối không đưa `client_secret` hoặc `access_token` lên URL query).
 * - Che sạch mọi thông tin nhạy cảm qua `logger.mjs` khi có lỗi Graph API.
 */

import { hmacSha256Hex } from '../common/crypto.mjs';
import { logger, redactString } from '../common/logger.mjs';
import { AppError } from '../common/errors.mjs';

// Bộ quyền mặc định khi chạy `FB_LOGIN_MODE=standard` (cần đối chiếu tài liệu Meta khi chuyển Production/Live)
export const DEFAULT_STANDARD_OAUTH_SCOPES = Object.freeze([
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'pages_read_user_content',
  'read_insights',
]);

export class GraphApiError extends AppError {
  constructor({
    statusCode = 502,
    httpStatus = null,
    code = 'GRAPH_API_ERROR',
    message,
    fbCode = null,
    fbSubcode = null,
    fbType = null,
    fbtraceId = null,
    errorUserTitle = null,
    errorUserMsg = null,
    isTransient = false,
    isAmbiguousAfterSend = false,
    bucUsage = null,
    estimatedTimeToRegainAccessMinutes = null,
  }) {
    super(statusCode, code, message);
    this.name = 'GraphApiError';
    this.httpStatus = httpStatus;
    this.fbCode = fbCode;
    this.fbSubcode = fbSubcode;
    this.fbType = fbType;
    this.fbtraceId = fbtraceId;
    this.errorUserTitle = errorUserTitle;
    this.errorUserMsg = errorUserMsg;
    this.isTransient = isTransient;
    this.isAmbiguousAfterSend = isAmbiguousAfterSend;
    this.bucUsage = bucUsage;
    this.estimatedTimeToRegainAccessMinutes = estimatedTimeToRegainAccessMinutes;
  }
}

function parseUsageHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') {
    return { bucUsage: null, estimatedTimeToRegainAccessMinutes: null };
  }
  let bucUsage = null;
  let regainMin = null;

  const rawBuc = headers.get('x-business-use-case-usage') || headers.get('x-app-usage');
  if (rawBuc) {
    try {
      bucUsage = JSON.parse(rawBuc);
      if (bucUsage && typeof bucUsage === 'object') {
        const inspect = (obj) => {
          if (Array.isArray(obj)) {
            for (const item of obj) inspect(item);
          } else if (obj && typeof obj === 'object') {
            if (typeof obj.estimated_time_to_regain_access === 'number') {
              regainMin = Math.max(regainMin ?? 0, obj.estimated_time_to_regain_access);
            }
            for (const val of Object.values(obj)) {
              if (val && typeof val === 'object') inspect(val);
            }
          }
        };
        inspect(bucUsage);
      }
    } catch {
      bucUsage = null;
    }
  }

  const retryAfterRaw = headers.get('retry-after');
  if (retryAfterRaw && regainMin === null) {
    const sec = Number(retryAfterRaw);
    if (Number.isFinite(sec) && sec > 0) {
      regainMin = Math.ceil(sec / 60);
    }
  }

  return {
    bucUsage,
    estimatedTimeToRegainAccessMinutes: regainMin,
  };
}

export function computeAppSecretProof(accessToken, appSecret) {
  return hmacSha256Hex(appSecret, accessToken);
}

/**
 * Tạo OAuth authorization URL dựa trên `FB_LOGIN_MODE` & `FB_LOGIN_CONFIG_ID` từ cấu hình server.
 */
export function buildFacebookOAuthDialogUrl({ config, state, redirectUri }) {
  const version = config.GRAPH_API_VERSION;
  const dialogUrl = new URL(`https://www.facebook.com/${version}/dialog/oauth`);
  dialogUrl.searchParams.set('client_id', config.FB_APP_ID);
  dialogUrl.searchParams.set('redirect_uri', redirectUri);
  dialogUrl.searchParams.set('state', state);
  dialogUrl.searchParams.set('response_type', 'code');

  if (config.FB_LOGIN_MODE === 'business') {
    // Facebook Login for Business sử dụng `config_id` được khai báo sẵn (cần đối chiếu tài liệu Meta cho tùy chọn override)
    dialogUrl.searchParams.set('config_id', config.FB_LOGIN_CONFIG_ID);
    dialogUrl.searchParams.set('override_default_response_type', 'true');
  } else {
    dialogUrl.searchParams.set('scope', DEFAULT_STANDARD_OAUTH_SCOPES.join(','));
  }

  return dialogUrl.toString();
}

export function createGraphClient({
  config,
  fetchImpl = globalThis.fetch,
  graphBaseOrigin = 'https://graph.facebook.com',
  timeoutMs = 15_000,
}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetchImpl là bắt buộc để khởi tạo Graph API Client');
  }

  const version = config.GRAPH_API_VERSION;
  const baseOrigin = new URL(graphBaseOrigin).origin;
  const versionPrefix = `${baseOrigin}/${version}`;

  async function requestJson({ method, url, headers = {}, body = undefined, logLabel }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    let response;
    let rawText = '';
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Accept: 'application/json',
          ...headers,
        },
        body,
        signal: controller.signal,
      });
      rawText = await response.text();
    } catch (err) {
      const safeMsg = redactString(err?.message || 'Network failure', [
        config.FB_APP_SECRET,
      ]);
      logger.error('Graph API network/timeout error', {
        endpoint: logLabel,
        method,
        error: safeMsg,
      });
      throw new GraphApiError({
        statusCode: 502,
        code: 'GRAPH_API_UNREACHABLE',
        message: `Không thể kết nối Meta Graph API (${logLabel}): ${safeMsg}`,
        isTransient: true,
        isAmbiguousAfterSend: true,
      });
    } finally {
      clearTimeout(timer);
    }

    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok || parsed?.error) {
      const fbErr = parsed?.error || {};
      const usageMeta = parseUsageHeaders(response.headers);
      const safeFbMessage = redactString(
        String(fbErr.message || `HTTP ${response.status}`),
        [config.FB_APP_SECRET]
      );
      logger.warn('Graph API error response', {
        endpoint: logLabel,
        method,
        http_status: response.status,
        fb_code: fbErr.code ?? null,
        fb_subcode: fbErr.error_subcode ?? null,
        fb_type: fbErr.type ?? null,
        fbtrace_id: fbErr.fbtrace_id ?? null,
        error: safeFbMessage,
      });

      const fbNumericCode = fbErr.code !== undefined && fbErr.code !== null ? Number(fbErr.code) : null;
      const isAmbiguous =
        response.status >= 500 ||
        fbNumericCode === 1 ||
        fbNumericCode === 2;

      throw new GraphApiError({
        statusCode: 502,
        httpStatus: response.status,
        code: 'GRAPH_API_ERROR',
        message: `Lỗi từ Meta Graph API (${logLabel}): ${safeFbMessage}`,
        fbCode: fbErr.code ?? null,
        fbSubcode: fbErr.error_subcode ?? null,
        fbType: fbErr.type ?? null,
        fbtraceId: fbErr.fbtrace_id ?? null,
        errorUserTitle: fbErr.error_user_title
          ? redactString(String(fbErr.error_user_title), [config.FB_APP_SECRET])
          : null,
        errorUserMsg: fbErr.error_user_msg
          ? redactString(String(fbErr.error_user_msg), [config.FB_APP_SECRET])
          : null,
        isTransient: Boolean(fbErr.is_transient || response.status >= 500 || response.status === 429),
        isAmbiguousAfterSend: isAmbiguous,
        bucUsage: usageMeta.bucUsage,
        estimatedTimeToRegainAccessMinutes: usageMeta.estimatedTimeToRegainAccessMinutes,
      });
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new GraphApiError({
        statusCode: 502,
        code: 'GRAPH_API_INVALID_RESPONSE',
        message: `Phản hồi không phải JSON hợp lệ từ Meta Graph API (${logLabel})`,
        isTransient: true,
      });
    }

    return parsed;
  }

  /**
   * Đổi OAuth authorization `code` sang short-lived token qua POST `application/x-www-form-urlencoded`
   */
  async function exchangeCodeForShortLivedToken({ code, redirectUri }) {
    const form = new URLSearchParams({
      client_id: config.FB_APP_ID,
      client_secret: config.FB_APP_SECRET,
      redirect_uri: redirectUri,
      code,
    });

    return requestJson({
      method: 'POST',
      url: `${versionPrefix}/oauth/access_token`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      logLabel: 'POST /oauth/access_token (code)',
    });
  }

  /**
   * Đổi short-lived token sang long-lived User access token qua POST `application/x-www-form-urlencoded`
   */
  async function exchangeForLongLivedUserToken({ shortLivedToken }) {
    const form = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: config.FB_APP_ID,
      client_secret: config.FB_APP_SECRET,
      fb_exchange_token: shortLivedToken,
    });

    return requestJson({
      method: 'POST',
      url: `${versionPrefix}/oauth/access_token`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      logLabel: 'POST /oauth/access_token (fb_exchange_token)',
    });
  }

  /**
   * Kiểm tra metadata/quyền/hạn của token qua `GET /debug_token`.
   * Dùng App Access Token qua header `Authorization: Bearer <app_id>|<app_secret>`.
   */
  async function debugToken({ inputToken }) {
    const appAccessToken = `${config.FB_APP_ID}|${config.FB_APP_SECRET}`;
    const url = new URL(`${versionPrefix}/debug_token`);
    url.searchParams.set('input_token', inputToken);

    const payload = await requestJson({
      method: 'GET',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${appAccessToken}`,
      },
      logLabel: 'GET /debug_token',
    });

    return payload.data || payload;
  }

  /**
   * Lấy thông tin người dùng Facebook hiện tại (`GET /me?fields=id,name`).
   */
  async function getMe({ userAccessToken }) {
    const proof = computeAppSecretProof(userAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/me`);
    url.searchParams.set('fields', 'id,name');
    url.searchParams.set('appsecret_proof', proof);

    return requestJson({
      method: 'GET',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${userAccessToken}`,
      },
      logLabel: 'GET /me',
    });
  }

  /**
   * Quét toàn bộ danh sách Page từ `/me/accounts` theo `paging.next` (tối đa 50 trang để chống vòng lặp vô hạn).
   * Mỗi request đính kèm `Authorization: Bearer` và `appsecret_proof`.
   */
  async function listAllManagedPages({ userAccessToken, maxPagesLoop = 50 }) {
    const proof = computeAppSecretProof(userAccessToken, config.FB_APP_SECRET);
    const firstUrl = new URL(`${versionPrefix}/me/accounts`);
    firstUrl.searchParams.set('fields', 'id,name,category,category_list,tasks,access_token');
    firstUrl.searchParams.set('limit', '100');
    firstUrl.searchParams.set('appsecret_proof', proof);

    const pages = [];
    let nextUrl = firstUrl.toString();
    let loopCount = 0;

    while (nextUrl && loopCount < maxPagesLoop) {
      loopCount += 1;
      const parsedNext = new URL(nextUrl);
      if (parsedNext.origin !== baseOrigin) {
        throw new GraphApiError({
          statusCode: 502,
          code: 'GRAPH_API_INVALID_PAGINATION_URL',
          message: 'URL paging.next trả về từ Graph API không thuộc origin hợp lệ',
        });
      }
      // Không bao giờ giữ access_token thô trên query string nếu Meta trả sẵn trong paging.next
      parsedNext.searchParams.delete('access_token');
      parsedNext.searchParams.set('appsecret_proof', proof);

      const pagePayload = await requestJson({
        method: 'GET',
        url: parsedNext.toString(),
        headers: {
          Authorization: `Bearer ${userAccessToken}`,
        },
        logLabel: `GET /me/accounts (page ${loopCount})`,
      });

      if (Array.isArray(pagePayload.data)) {
        pages.push(...pagePayload.data);
      }

      nextUrl = pagePayload?.paging?.next ? String(pagePayload.paging.next) : null;
    }

    return pages;
  }

  /**
   * Đăng bài text / link lên Page (`POST /{page-id}/feed`).
   * Hỗ trợ đăng ngay (`published=true`) hoặc hẹn giờ native trên Facebook (`published=false`, `scheduled_publish_time`).
   * (Cần đối chiếu tài liệu Meta cho các tham số mở rộng khác khi triển khai Đợt 3+)
   */
  async function publishFeedPost({
    fbPageId,
    pageAccessToken,
    message = undefined,
    link = undefined,
    published = true,
    scheduledPublishTime = undefined,
  }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const form = new URLSearchParams({
      appsecret_proof: proof,
    });
    if (typeof message === 'string' && message.length > 0) {
      form.set('message', message);
    }
    if (typeof link === 'string' && link.length > 0) {
      form.set('link', link);
    }
    if (published === false) {
      form.set('published', 'false');
      if (scheduledPublishTime !== undefined && scheduledPublishTime !== null) {
        form.set('scheduled_publish_time', String(scheduledPublishTime));
      }
    }

    return requestJson({
      method: 'POST',
      url: `${versionPrefix}/${encodeURIComponent(String(fbPageId))}/feed`,
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      logLabel: 'POST /{page-id}/feed',
    });
  }

  /**
   * Lấy danh sách bài đã đăng gần đây trên Page để đối soát (`GET /{page-id}/published_posts`).
   */
  async function listPublishedPosts({ fbPageId, pageAccessToken, limit = 10 }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/${encodeURIComponent(String(fbPageId))}/published_posts`);
    url.searchParams.set('fields', 'id,message,created_time,permalink_url');
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('appsecret_proof', proof);

    const payload = await requestJson({
      method: 'GET',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      logLabel: 'GET /{page-id}/published_posts',
    });

    return Array.isArray(payload.data) ? payload.data : [];
  }

  /**
   * Lấy danh sách bài đang hẹn giờ trực tiếp trên Facebook để đối soát (`GET /{page-id}/scheduled_posts`).
   */
  async function listScheduledPosts({ fbPageId, pageAccessToken, limit = 10 }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/${encodeURIComponent(String(fbPageId))}/scheduled_posts`);
    url.searchParams.set('fields', 'id,message,created_time,scheduled_publish_time,permalink_url');
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('appsecret_proof', proof);

    const payload = await requestJson({
      method: 'GET',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      logLabel: 'GET /{page-id}/scheduled_posts',
    });

    return Array.isArray(payload.data) ? payload.data : [];
  }

  return {
    computeAppSecretProof: (token) => computeAppSecretProof(token, config.FB_APP_SECRET),
    exchangeCodeForShortLivedToken,
    exchangeForLongLivedUserToken,
    debugToken,
    getMe,
    listAllManagedPages,
    publishFeedPost,
    listPublishedPosts,
    listScheduledPosts,
  };
}
