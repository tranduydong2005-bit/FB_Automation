/**
 * Meta Graph API Client (`src/infra/graph-client.mjs`)
 * - Injectable `fetchImpl` để unit/integration test mock 100%, tuyệt đối không gọi mạng thật trong test.
 * - Mọi request có User/Page access token đều gửi token qua header `Authorization: Bearer <TOKEN>`
 *   và đính kèm `appsecret_proof = HMAC-SHA256(token, FB_APP_SECRET)`.
 * - `POST /oauth/access_token` gửi toàn bộ tham số qua body `application/x-www-form-urlencoded`
 *   (tuyệt đối không đưa `client_secret` hoặc `access_token` lên URL query).
 * - Che sạch mọi thông tin nhạy cảm qua `logger.mjs` khi có lỗi Graph API.
 */

import fs from 'node:fs';
import path from 'node:path';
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
  graphVideoBaseOrigin = 'https://graph-video.facebook.com',
  timeoutMs = 15_000,
  videoStatusPollIntervalMs = 1_500,
}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetchImpl là bắt buộc để khởi tạo Graph API Client');
  }

  const version = config.GRAPH_API_VERSION;
  const baseOrigin = new URL(graphBaseOrigin).origin;
  const videoBaseOrigin = new URL(graphVideoBaseOrigin).origin;
  const versionPrefix = `${baseOrigin}/${version}`;
  const videoVersionPrefix = `${videoBaseOrigin}/${version}`;

  function normalizePermalinkUrl(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('/')) {
      return `https://www.facebook.com${trimmed}`;
    }
    return trimmed;
  }

  async function waitShortDelay(ms, signal) {
    const delayMs = Math.max(0, Number(ms) || 0);
    if (delayMs === 0 || signal?.aborted) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      function onAbort() {
        clearTimeout(timer);
        resolve();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function requestJson({
    method,
    url,
    headers = {},
    body = undefined,
    logLabel,
    signal = undefined,
    requestTimeoutMs = timeoutMs,
  }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    const combinedSignal = signal
      ? AbortSignal.any([controller.signal, signal])
      : controller.signal;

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
        signal: combinedSignal,
      });
      rawText = await response.text();
    } catch (err) {
      const isTimeoutAbort = controller.signal.aborted && !signal?.aborted;
      const rawMessage = isTimeoutAbort
        ? `Quá thời gian chờ Meta Graph API (${Math.round(requestTimeoutMs / 1000)}s)`
        : err?.message || 'Network failure';
      const safeMsg = redactString(rawMessage, [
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
   * Đăng bài text / link / multi_photo (`attached_media`) lên Page (`POST /{page-id}/feed`).
   * Hỗ trợ đăng ngay (`published=true`) hoặc hẹn giờ native trên Facebook (`published=false`, `scheduled_publish_time`).
   * (Cần đối chiếu tài liệu Meta cho các tham số mở rộng và giới hạn `attached_media`.)
   */
  async function publishFeedPost({
    fbPageId,
    pageAccessToken,
    message = undefined,
    link = undefined,
    attachedMediaIds = undefined,
    published = true,
    scheduledPublishTime = undefined,
    signal = undefined,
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
    if (Array.isArray(attachedMediaIds) && attachedMediaIds.length > 0) {
      attachedMediaIds.forEach((mediaId, idx) => {
        form.set(`attached_media[${idx}]`, JSON.stringify({ media_fbid: String(mediaId) }));
      });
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
      signal,
    });
  }

  /**
   * Đăng ảnh đơn hoặc upload ảnh tạm (`published=false`) qua `POST /{page-id}/photos`.
   * Cần đối chiếu tài liệu Meta cho giới hạn kích thước, trường trả về (`id` vs `post_id`) và lịch hẹn native.
   */
  async function publishPhotoPost({
    fbPageId,
    pageAccessToken,
    caption = undefined,
    imageBuffer = undefined,
    imagePath = undefined,
    filename = 'image.jpg',
    mimeType = 'image/jpeg',
    imageUrl = undefined,
    published = true,
    scheduledPublishTime = undefined,
    signal = undefined,
  }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const form = new FormData();
    form.set('appsecret_proof', proof);
    form.set('published', published ? 'true' : 'false');
    if (typeof caption === 'string' && caption.length > 0) {
      form.set('caption', caption);
    }
    if (published === false && scheduledPublishTime !== undefined && scheduledPublishTime !== null) {
      form.set('scheduled_publish_time', String(scheduledPublishTime));
    }

    if (imageBuffer || imagePath) {
      const buf = imageBuffer || (await fs.promises.readFile(imagePath));
      const resolvedName = imagePath ? path.basename(imagePath) : filename;
      form.set('source', new Blob([buf], { type: mimeType }), resolvedName);
    } else if (imageUrl) {
      form.set('url', String(imageUrl));
    } else {
      throw new AppError(400, 'VALIDATION_ERROR', 'Thiếu nguồn ảnh (file hoặc url) khi gọi /{page-id}/photos');
    }

    return requestJson({
      method: 'POST',
      url: `${versionPrefix}/${encodeURIComponent(String(fbPageId))}/photos`,
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      body: form,
      logLabel: published ? 'POST /{page-id}/photos' : 'POST /{page-id}/photos (unpublished)',
      signal,
    });
  }

  async function uploadUnpublishedPhoto(params) {
    return publishPhotoPost({ ...params, published: false, caption: undefined });
  }

  /**
   * Kiểm tra trạng thái xử lý & xuất bản của video (`GET /{video-id}?fields=id,status,permalink_url,published`).
   * Dùng host `https://graph.facebook.com/{version}` (metadata endpoint).
   */
  async function getVideoStatus({ videoId, pageAccessToken, signal = undefined }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/${encodeURIComponent(String(videoId))}`);
    url.searchParams.set('fields', 'id,status,permalink_url,published');
    url.searchParams.set('appsecret_proof', proof);

    const payload = await requestJson({
      method: 'GET',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      logLabel: 'GET /{video-id}?fields=id,status,permalink_url,published',
      signal,
    });

    return {
      ...payload,
      id: payload?.id ? String(payload.id) : String(videoId),
      status: payload?.status ?? null,
      permalink_url: normalizePermalinkUrl(payload?.permalink_url),
      published: payload?.published ?? null,
    };
  }

  /**
   * Poll best-effort trạng thái video sau pha finish (khi `published === true`).
   * Nếu Meta báo `video_status === 'error'` hoặc `publishing_phase.status === 'error'`,
   * ném GraphApiError rõ ràng để Worker không đánh dấu `published` ảo.
   */
  async function verifyPublishedVideoStatus({ videoId, pageAccessToken, signal }) {
    const maxAttempts = 3;
    let lastStatusRes = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let statusRes;
      try {
        statusRes = await getVideoStatus({ videoId, pageAccessToken, signal });
      } catch {
        // Best-effort: nếu endpoint status chưa sẵn sàng hoặc mock không hỗ trợ thì không làm fail upload
        break;
      }

      lastStatusRes = statusRes;
      const videoStatus = statusRes?.status?.video_status;
      const publishingPhaseStatus = statusRes?.status?.publishing_phase?.status;

      if (videoStatus === 'error' || publishingPhaseStatus === 'error') {
        const detailMsg =
          statusRes?.status?.publishing_phase?.errors?.[0]?.message ||
          statusRes?.status?.processing_phase?.errors?.[0]?.message ||
          `video_status=${videoStatus ?? 'unknown'}, publishing_phase=${publishingPhaseStatus ?? 'unknown'}`;
        throw new GraphApiError({
          statusCode: 502,
          code: 'FB_VIDEO_PROCESSING_ERROR',
          message: `Meta Graph API báo lỗi xử lý/đăng video (${videoId}): ${detailMsg}`,
          isTransient: false,
          isAmbiguousAfterSend: false,
        });
      }

      if (videoStatus !== 'processing' || attempt === maxAttempts || signal?.aborted) {
        break;
      }

      await waitShortDelay(videoStatusPollIntervalMs, signal);
    }

    return lastStatusRes;
  }

  /**
   * Đăng video qua Resumable Upload 3 pha (`start` -> `transfer` -> `finish`) hoặc `file_url`
   * trên host `https://graph-video.facebook.com/{version}/{page-id}/videos`.
   * Cần đối chiếu tài liệu Meta về tham số `upload_phase` và giới hạn chunk/dung lượng video.
   */
  async function publishVideoResumable({
    fbPageId,
    pageAccessToken,
    videoPath = undefined,
    videoBuffer = undefined,
    fileSize = undefined,
    videoUrl = undefined,
    title = undefined,
    description = undefined,
    filename = 'video.mp4',
    mimeType = 'video/mp4',
    published = true,
    scheduledPublishTime = undefined,
    signal = undefined,
  }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const endpoint = `${videoVersionPrefix}/${encodeURIComponent(String(fbPageId))}/videos`;

    if (videoUrl && !videoPath && !videoBuffer) {
      const form = new URLSearchParams({
        appsecret_proof: proof,
        file_url: String(videoUrl),
        published: published ? 'true' : 'false',
      });
      if (typeof title === 'string' && title.length > 0) form.set('title', title);
      if (typeof description === 'string' && description.length > 0) form.set('description', description);
      if (!published && scheduledPublishTime !== undefined && scheduledPublishTime !== null) {
        form.set('scheduled_publish_time', String(scheduledPublishTime));
      }
      const fileUrlRes = await requestJson({
        method: 'POST',
        url: endpoint,
        headers: {
          Authorization: `Bearer ${pageAccessToken}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        logLabel: 'POST /{page-id}/videos (file_url)',
        signal,
      });
      const resolvedVideoId = fileUrlRes?.id || fileUrlRes?.video_id || null;
      let statusRes = null;
      if (published && resolvedVideoId) {
        statusRes = await verifyPublishedVideoStatus({
          videoId: String(resolvedVideoId),
          pageAccessToken,
          signal,
        });
      }
      const resolvedPermalink =
        statusRes?.permalink_url || normalizePermalinkUrl(fileUrlRes?.permalink_url) || null;
      return {
        ...fileUrlRes,
        ...(resolvedVideoId ? { id: String(resolvedVideoId) } : {}),
        ...(resolvedPermalink ? { permalink_url: resolvedPermalink } : {}),
      };
    }

    if (!videoPath && !videoBuffer) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Thiếu nguồn video khi gọi /{page-id}/videos');
    }

    const totalSize = Number(
      fileSize ?? (videoBuffer ? videoBuffer.length : (await fs.promises.stat(videoPath)).size)
    );
    const resolvedFilename = videoPath ? path.basename(videoPath) : filename;

    // Pha 1: start
    const startForm = new URLSearchParams({
      appsecret_proof: proof,
      upload_phase: 'start',
      file_size: String(totalSize),
    });
    const startRes = await requestJson({
      method: 'POST',
      url: endpoint,
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: startForm.toString(),
      logLabel: 'POST /{page-id}/videos (start)',
      signal,
    });

    const uploadSessionId = startRes?.upload_session_id;
    let startOffset = Number(startRes?.start_offset ?? 0);
    let endOffset = Number(startRes?.end_offset ?? totalSize);
    if (!uploadSessionId) {
      throw new GraphApiError({
        statusCode: 502,
        code: 'GRAPH_API_INVALID_RESPONSE',
        message: 'Meta Graph API không trả về upload_session_id ở pha start video',
      });
    }

    // Pha 2: transfer từng chunk (đọc tuần tự từ fileHandle để tránh nạp 200MB vào RAM)
    let fileHandle = null;
    try {
      if (!videoBuffer) {
        fileHandle = await fs.promises.open(videoPath, 'r');
      }
      let chunkSafety = 0;
      const maxChunks = Math.max(64, Math.ceil(totalSize / 1024) + 16);
      while (startOffset < totalSize && chunkSafety < maxChunks) {
        chunkSafety += 1;
        if (signal?.aborted) {
          throw new GraphApiError({
            statusCode: 502,
            code: 'GRAPH_API_UNREACHABLE',
            message: 'Upload video bị hủy do job.signal aborted',
            isTransient: true,
            isAmbiguousAfterSend: true,
          });
        }
        const safeEnd = Math.min(totalSize, Math.max(startOffset + 1, endOffset));
        const chunkLen = safeEnd - startOffset;
        let chunkBuf;
        if (videoBuffer) {
          chunkBuf = videoBuffer.subarray(startOffset, safeEnd);
        } else {
          chunkBuf = Buffer.allocUnsafe(chunkLen);
          const { bytesRead } = await fileHandle.read(chunkBuf, 0, chunkLen, startOffset);
          if (bytesRead <= 0) break;
          if (bytesRead < chunkLen) {
            chunkBuf = chunkBuf.subarray(0, bytesRead);
          }
        }

        const transferForm = new FormData();
        transferForm.set('appsecret_proof', proof);
        transferForm.set('upload_phase', 'transfer');
        transferForm.set('upload_session_id', String(uploadSessionId));
        transferForm.set('start_offset', String(startOffset));
        transferForm.set(
          'video_file_chunk',
          new Blob([chunkBuf], { type: mimeType }),
          resolvedFilename
        );

        const transferRes = await requestJson({
          method: 'POST',
          url: endpoint,
          headers: {
            Authorization: `Bearer ${pageAccessToken}`,
          },
          body: transferForm,
          logLabel: `POST /{page-id}/videos (transfer chunk ${chunkSafety})`,
          signal,
        });

        const nextStart = Number(transferRes?.start_offset ?? safeEnd);
        const nextEnd = Number(transferRes?.end_offset ?? totalSize);
        if (nextStart <= startOffset) {
          startOffset = safeEnd;
          endOffset = totalSize;
        } else {
          startOffset = nextStart;
          endOffset = nextEnd;
        }
      }
    } finally {
      if (fileHandle) {
        await fileHandle.close().catch(() => {});
      }
    }

    // Pha 3: finish
    const finishForm = new URLSearchParams({
      appsecret_proof: proof,
      upload_phase: 'finish',
      upload_session_id: String(uploadSessionId),
      published: published ? 'true' : 'false',
    });
    if (typeof title === 'string' && title.length > 0) {
      finishForm.set('title', title);
    }
    if (typeof description === 'string' && description.length > 0) {
      finishForm.set('description', description);
    }
    if (!published && scheduledPublishTime !== undefined && scheduledPublishTime !== null) {
      finishForm.set('scheduled_publish_time', String(scheduledPublishTime));
    }

    const finishRes = await requestJson({
      method: 'POST',
      url: endpoint,
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: finishForm.toString(),
      logLabel: 'POST /{page-id}/videos (finish)',
      signal,
    });

    const videoId = String(
      finishRes?.video_id || startRes?.video_id || finishRes?.id || uploadSessionId
    );
    let statusRes = null;
    if (published && videoId) {
      statusRes = await verifyPublishedVideoStatus({
        videoId,
        pageAccessToken,
        signal,
      });
    }
    const resolvedPermalink =
      statusRes?.permalink_url || normalizePermalinkUrl(finishRes?.permalink_url) || null;

    return {
      ...finishRes,
      id: videoId,
      ...(resolvedPermalink ? { permalink_url: resolvedPermalink } : {}),
    };
  }

  /**
   * Hủy / xóa node trên Meta Graph API (`DELETE /{node-id}`).
   * Dùng cho hủy bài `scheduled_on_fb` (`DELETE /{fb_post_id}`).
   */
  async function deleteNode({ nodeId, pageAccessToken, signal = undefined }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/${encodeURIComponent(String(nodeId))}`);
    url.searchParams.set('appsecret_proof', proof);

    return requestJson({
      method: 'DELETE',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      logLabel: 'DELETE /{fb-post-id}',
      signal,
    });
  }

  /**
   * Lấy danh sách bài đã đăng trên Page (`GET /{page-id}/published_posts`),
   * hỗ trợ phân trang cursor `after` và trả về `{ items, paging }`.
   * Lưu ý: danh sách fields (`id,message,created_time,permalink_url,full_picture,attachments{media_type,media,url},reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares`)
   * cần đối chiếu tài liệu Meta theo phiên bản Graph API thực tế (một số loại bài/quyền có thể không trả về đầy đủ `full_picture` hoặc `attachments`).
   */
  async function listPublishedPosts({
    fbPageId,
    pageAccessToken,
    limit = 10,
    after = undefined,
    signal = undefined,
  }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/${encodeURIComponent(String(fbPageId))}/published_posts`);
    url.searchParams.set(
      'fields',
      'id,message,created_time,permalink_url,full_picture,attachments{media_type,media,url},reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares'
    );
    url.searchParams.set('limit', String(limit));
    if (after) {
      url.searchParams.set('after', String(after));
    }
    url.searchParams.set('appsecret_proof', proof);

    const payload = await requestJson({
      method: 'GET',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      logLabel: 'GET /{page-id}/published_posts',
      signal,
      requestTimeoutMs: Math.max(timeoutMs, 30_000),
    });

    const items = Array.isArray(payload?.data) ? payload.data : [];
    const pagingObj = payload?.paging && typeof payload.paging === 'object' ? payload.paging : null;
    const hasNextUrl = typeof pagingObj?.next === 'string' && pagingObj.next.trim().length > 0;
    const rawAfter =
      typeof pagingObj?.cursors?.after === 'string' && pagingObj.cursors.after.trim().length > 0
        ? pagingObj.cursors.after.trim()
        : null;
    let nextFromUrl = null;
    if (!rawAfter && hasNextUrl) {
      try {
        nextFromUrl = new URL(pagingObj.next).searchParams.get('after') || null;
      } catch {
        nextFromUrl = null;
      }
    }
    const nextCursor = rawAfter || nextFromUrl;
    const nextExplicitlyFalse = pagingObj !== null && 'next' in pagingObj && !pagingObj.next;
    const hasMore = items.length > 0 && !nextExplicitlyFalse && Boolean(hasNextUrl || nextCursor);

    return {
      items,
      paging: {
        next_cursor: hasMore ? nextCursor : null,
        has_more: hasMore,
      },
    };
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

  /**
   * Truy vấn tương tác cơ bản trực tiếp trên Post node (tách riêng khỏi `/insights`):
   * `GET /{fb_post_id}?fields=reactions.summary(total_count),comments.summary(total_count),shares`
   * (cần đối chiếu tài liệu Meta khi sử dụng trên Graph API mới).
   */
  async function getPostEngagementSummary({ fbPostId, pageAccessToken, signal = undefined }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/${encodeURIComponent(String(fbPostId))}`);
    url.searchParams.set(
      'fields',
      'reactions.summary(total_count),comments.summary(total_count),shares'
    );
    url.searchParams.set('appsecret_proof', proof);

    const payload = await requestJson({
      method: 'GET',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      logLabel: 'GET /{fb-post-id}?fields=reactions,comments,shares',
      signal,
    });

    return {
      reactionsCount: Number(payload?.reactions?.summary?.total_count ?? 0) || 0,
      commentsCount: Number(payload?.comments?.summary?.total_count ?? 0) || 0,
      sharesCount: Number(payload?.shares?.count ?? 0) || 0,
      raw: payload,
    };
  }

  /**
   * Truy vấn metric từ edge `GET /{fb_post_id}/insights?metric=...`.
   * Danh sách metric khả dụng sau 15/06/2026 cần đối chiếu tài liệu Meta chính thức.
   */
  async function getPostInsightsMetrics({
    fbPostId,
    pageAccessToken,
    metrics = [],
    signal = undefined,
  }) {
    const normalized = Array.isArray(metrics)
      ? metrics.map((m) => String(m || '').trim()).filter(Boolean)
      : [];
    if (normalized.length === 0) {
      return { data: [], byName: {} };
    }

    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/${encodeURIComponent(String(fbPostId))}/insights`);
    url.searchParams.set('metric', normalized.join(','));
    url.searchParams.set('appsecret_proof', proof);

    const payload = await requestJson({
      method: 'GET',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      logLabel: 'GET /{fb-post-id}/insights',
      signal,
    });

    const items = Array.isArray(payload?.data) ? payload.data : [];
    const byName = {};
    for (const item of items) {
      if (item && typeof item.name === 'string') {
        const latestVal = Array.isArray(item.values) && item.values.length > 0
          ? item.values[item.values.length - 1]?.value
          : item.value ?? null;
        byName[item.name] = {
          value: latestVal,
          period: item.period ?? null,
          title: item.title ?? null,
          raw: item,
        };
      }
    }

    return { data: items, byName };
  }

  /**
   * Đăng ký nhận webhook Page qua `POST /{fb_page_id}/subscribed_apps`.
   * Danh sách `subscribed_fields` hợp lệ cần đối chiếu tài liệu Meta.
   */
  async function subscribePageWebhook({
    fbPageId,
    pageAccessToken,
    subscribedFields = ['feed'],
    signal = undefined,
  }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const endpoint = `${versionPrefix}/${encodeURIComponent(String(fbPageId))}/subscribed_apps`;
    const form = new URLSearchParams({
      appsecret_proof: proof,
      subscribed_fields: (Array.isArray(subscribedFields) && subscribedFields.length > 0
        ? subscribedFields
        : ['feed']
      ).join(','),
    });

    return requestJson({
      method: 'POST',
      url: endpoint,
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      logLabel: 'POST /{page-id}/subscribed_apps',
      signal,
    });
  }

  /**
   * Lấy `permalink_url` của 1 post/video/photo trên Facebook (`GET /{fb_post_id}?fields=permalink_url`).
   * Dùng best-effort ngay sau khi publish thật thành công.
   */
  async function getNodePermalink({ nodeId, pageAccessToken, signal = undefined }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/${encodeURIComponent(String(nodeId))}`);
    url.searchParams.set('fields', 'permalink_url');
    url.searchParams.set('appsecret_proof', proof);

    const payload = await requestJson({
      method: 'GET',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      logLabel: 'GET /{fb-post-id}?fields=permalink_url',
      signal,
    });

    return normalizePermalinkUrl(payload?.permalink_url);
  }

  /**
   * Hủy đăng ký nhận webhook Page qua `DELETE /{fb_page_id}/subscribed_apps`.
   */
  async function unsubscribePageWebhook({ fbPageId, pageAccessToken, signal = undefined }) {
    const proof = computeAppSecretProof(pageAccessToken, config.FB_APP_SECRET);
    const url = new URL(`${versionPrefix}/${encodeURIComponent(String(fbPageId))}/subscribed_apps`);
    url.searchParams.set('appsecret_proof', proof);

    return requestJson({
      method: 'DELETE',
      url: url.toString(),
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      logLabel: 'DELETE /{page-id}/subscribed_apps',
      signal,
    });
  }

  return {
    computeAppSecretProof: (token) => computeAppSecretProof(token, config.FB_APP_SECRET),
    exchangeCodeForShortLivedToken,
    exchangeForLongLivedUserToken,
    debugToken,
    getMe,
    listAllManagedPages,
    publishFeedPost,
    publishPhotoPost,
    uploadUnpublishedPhoto,
    publishVideoResumable,
    getVideoStatus,
    deleteNode,
    listPublishedPosts,
    listScheduledPosts,
    getNodePermalink,
    getPostEngagementSummary,
    getPostInsightsMetrics,
    subscribePageWebhook,
    unsubscribePageWebhook,
  };
}
