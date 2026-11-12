import type {
  AlertSeverity,
  AlertType,
  ApiErrorEnvelope,
  ApiSuccessEnvelope,
  AuditLogDto,
  AuthMeData,
  ChangePasswordData,
  ConnectedAccount,
  FbPage,
  LoginData,
  ManagedUserDto,
  MediaAsset,
  MediaStatus,
  MediaType,
  PageFacebookPostsData,
  PageGroup,
  PageInsightsSummaryData,
  PagePermissionSummary,
  PageStatus,
  PostDto,
  PostStatus,
  PostTargetDto,
  PostTargetInsightsData,
  PostType,
  QuotaToday,
  RecurringFrequency,
  RecurringScheduleDto,
  ScheduleMode,
  SessionItem,
  SyncSummary,
  SystemAlertDto,
  TimeWindow,
  TokenStatus,
  UserPagePermissionItem,
  UserRole,
} from '../types/api';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  requestId?: string;

  constructor({
    status,
    code,
    message,
    details,
    requestId,
  }: {
    status: number;
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  }) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
  }
}

// Chỉ lưu CSRF token trong bộ nhớ tiến trình (không lưu localStorage/sessionStorage)
let inMemoryCsrfToken: string | null = null;
let lastKnownDryRun: boolean | null = null;

const dryRunListeners = new Set<(dryRun: boolean | null) => void>();
const unauthorizedListeners = new Set<() => void>();

export function setInMemoryCsrfToken(token: string | null) {
  inMemoryCsrfToken = token;
}

export function getInMemoryCsrfToken(): string | null {
  return inMemoryCsrfToken;
}

export function getLastKnownDryRun(): boolean | null {
  return lastKnownDryRun;
}

export function subscribeDryRun(listener: (dryRun: boolean | null) => void): () => void {
  dryRunListeners.add(listener);
  listener(lastKnownDryRun);
  return () => {
    dryRunListeners.delete(listener);
  };
}

export function subscribeUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function updateDryRun(value: unknown) {
  if (typeof value === 'boolean' && value !== lastKnownDryRun) {
    lastKnownDryRun = value;
    for (const listener of dryRunListeners) {
      listener(lastKnownDryRun);
    }
  }
}

function emitUnauthorized() {
  inMemoryCsrfToken = null;
  for (const listener of unauthorizedListeners) {
    listener();
  }
}

export interface ApiFetchOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  idempotencyKey?: string | boolean;
  skipUnauthorizedRedirect?: boolean;
  signal?: AbortSignal;
}

const MUTATION_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<ApiSuccessEnvelope<T>> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};

  if (MUTATION_METHODS.has(method)) {
    if (inMemoryCsrfToken) {
      headers['X-CSRF-Token'] = inMemoryCsrfToken;
    }
    if (options.idempotencyKey === true) {
      headers['Idempotency-Key'] = crypto.randomUUID();
    } else if (typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()) {
      headers['Idempotency-Key'] = options.idempotencyKey.trim();
    }
  }

  let encodedBody: BodyInit | undefined;
  if (options.body instanceof FormData) {
    // Tuyệt đối không tự gán Content-Type cho multipart/form-data để trình duyệt tự thêm boundary
    encodedBody = options.body;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    encodedBody = JSON.stringify(options.body);
  }

  const res = await fetch(path, {
    method,
    credentials: 'include',
    headers,
    body: encodedBody,
    signal: options.signal,
  });

  let parsed: ApiSuccessEnvelope<T> | ApiErrorEnvelope | null = null;
  const rawText = await res.text();
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as ApiSuccessEnvelope<T> | ApiErrorEnvelope;
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed.dry_run === 'boolean') {
    updateDryRun(parsed.dry_run);
  }

  if (!res.ok || !parsed || parsed.ok !== true) {
    const errPayload = parsed && 'error' in parsed ? parsed.error : undefined;
    if (res.status === 401 && !options.skipUnauthorizedRedirect) {
      emitUnauthorized();
    }
    throw new ApiError({
      status: res.status,
      code: errPayload?.code || `HTTP_${res.status}`,
      message: errPayload?.message || `Yêu cầu thất bại (HTTP ${res.status})`,
      details: errPayload?.details,
      requestId: parsed?.request_id,
    });
  }

  return parsed;
}

export const authApi = {
  async login(email: string, password: string) {
    const res = await apiFetch<LoginData>('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password },
      skipUnauthorizedRedirect: true,
    });
    setInMemoryCsrfToken(res.data.csrf_token);
    return res;
  },

  async me() {
    const res = await apiFetch<AuthMeData>('/api/v1/auth/me', {
      method: 'GET',
      skipUnauthorizedRedirect: true,
    });
    setInMemoryCsrfToken(res.data.csrf_token);
    return res;
  },

  async logout() {
    try {
      return await apiFetch<{ logged_out: boolean }>('/api/v1/auth/logout', {
        method: 'POST',
        skipUnauthorizedRedirect: true,
      });
    } finally {
      setInMemoryCsrfToken(null);
    }
  },

  async changePassword(current_password: string, new_password: string) {
    const res = await apiFetch<ChangePasswordData>('/api/v1/auth/password', {
      method: 'PATCH',
      body: { current_password, new_password },
    });
    if (res.data.csrf_token) {
      setInMemoryCsrfToken(res.data.csrf_token);
    }
    return res;
  },

  listSessions() {
    return apiFetch<{ items: SessionItem[] }>('/api/v1/auth/sessions', { method: 'GET' });
  },

  async revokeAllSessions() {
    const res = await apiFetch<{ revoked_all: boolean; revoked_count: number }>(
      '/api/v1/auth/sessions/revoke-all',
      { method: 'POST' }
    );
    setInMemoryCsrfToken(null);
    return res;
  },

  revokeSession(sessionId: string) {
    return apiFetch<{ revoked: boolean; session_id: string }>(
      `/api/v1/auth/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' }
    );
  },
};

export const oauthApi = {
  getFacebookUrl() {
    return apiFetch<{ url: string; login_mode: string; expires_in_seconds: number }>(
      '/api/v1/oauth/facebook/url',
      { method: 'GET' }
    );
  },

  completeCallback(searchQuery: string) {
    const qs = searchQuery.startsWith('?') ? searchQuery : `?${searchQuery}`;
    return apiFetch<{ connected_account: ConnectedAccount; sync_summary: SyncSummary }>(
      `/api/v1/oauth/facebook/callback${qs}`,
      { method: 'GET' }
    );
  },

  listConnectedAccounts() {
    return apiFetch<{ items: ConnectedAccount[] }>('/api/v1/connected-accounts', {
      method: 'GET',
    });
  },

  syncConnectedAccount(accountId: string) {
    return apiFetch<{ connected_account: ConnectedAccount; sync_summary: SyncSummary }>(
      `/api/v1/connected-accounts/${encodeURIComponent(accountId)}/sync`,
      { method: 'POST', idempotencyKey: true }
    );
  },

  disconnectConnectedAccount(accountId: string) {
    return apiFetch<{ connected_account: ConnectedAccount; revoked_pages_count: number }>(
      `/api/v1/connected-accounts/${encodeURIComponent(accountId)}/disconnect`,
      { method: 'POST', idempotencyKey: true }
    );
  },
};

export interface ListPagesParams {
  limit?: number;
  cursor?: string;
  search?: string;
  status?: PageStatus;
  token_status?: TokenStatus;
  is_auto_post_enabled?: boolean;
}

export interface UpdatePageConfigInput {
  is_auto_post_enabled?: false;
  max_posts_per_day?: number;
  min_interval_seconds?: number;
  allowed_time_windows?: TimeWindow[];
  template_variables?: Record<string, string>;
  configured_insight_metrics?: string[];
}

export const pagesApi = {
  list(params: ListPagesParams = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    if (params.search?.trim()) sp.set('search', params.search.trim());
    if (params.status) sp.set('status', params.status);
    if (params.token_status) sp.set('token_status', params.token_status);
    if (typeof params.is_auto_post_enabled === 'boolean') {
      sp.set('is_auto_post_enabled', String(params.is_auto_post_enabled));
    }
    const qs = sp.toString();
    return apiFetch<{
      items: FbPage[];
      pagination: { limit: number; has_more: boolean; next_cursor: string | null };
    }>(`/api/v1/pages${qs ? `?${qs}` : ''}`, { method: 'GET' });
  },

  getDetails(pageId: string) {
    return apiFetch<{ page: FbPage; quota_today: QuotaToday }>(
      `/api/v1/pages/${encodeURIComponent(pageId)}`,
      { method: 'GET' }
    );
  },

  updateConfig(pageId: string, patch: UpdatePageConfigInput) {
    return apiFetch<{ page: FbPage }>(
      `/api/v1/pages/${encodeURIComponent(pageId)}/config`,
      { method: 'PATCH', body: patch }
    );
  },

  resume(pageId: string, note?: string) {
    return apiFetch<{ page: FbPage }>(
      `/api/v1/pages/${encodeURIComponent(pageId)}/resume`,
      {
        method: 'POST',
        body: note?.trim() ? { note: note.trim() } : {},
        idempotencyKey: true,
      }
    );
  },

  reconcilePosts(pageId: string, limit = 10) {
    return apiFetch<{
      page_id: string;
      checked_count: number;
      summary: unknown;
      results: Array<{ target_id: string; outcome: string }>;
    }>(`/api/v1/pages/${encodeURIComponent(pageId)}/reconcile-posts`, {
      method: 'POST',
      body: { limit },
      idempotencyKey: true,
    });
  },

  subscribeWebhook(pageId: string, subscribedFields: string[] = ['feed']) {
    return apiFetch<{ page: FbPage; subscribed_fields: string[] }>(
      `/api/v1/pages/${encodeURIComponent(pageId)}/webhook-subscribe`,
      {
        method: 'POST',
        body: { subscribed_fields: subscribedFields },
        idempotencyKey: true,
      }
    );
  },

  unsubscribeWebhook(pageId: string) {
    return apiFetch<{ page: FbPage }>(
      `/api/v1/pages/${encodeURIComponent(pageId)}/webhook-subscribe`,
      {
        method: 'DELETE',
        idempotencyKey: true,
      }
    );
  },

  listFacebookPosts(pageId: string, params: { limit?: number; after?: string } = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.after) sp.set('after', params.after);
    const qs = sp.toString();
    return apiFetch<PageFacebookPostsData>(
      `/api/v1/pages/${encodeURIComponent(pageId)}/facebook-posts${qs ? `?${qs}` : ''}`,
      { method: 'GET' }
    );
  },

  deleteFacebookPost(pageId: string, fbPostId: string) {
    return apiFetch<{
      deleted: boolean;
      fb_post_id: string;
      simulated_dry_run: boolean;
      updated_targets_count: number;
    }>(
      `/api/v1/pages/${encodeURIComponent(pageId)}/facebook-posts/${encodeURIComponent(fbPostId)}`,
      {
        method: 'DELETE',
        idempotencyKey: true,
      }
    );
  },
};

export interface PageGroupPayload {
  name: string;
  description?: string;
  page_ids: string[];
}

export const pageGroupsApi = {
  list(params: { limit?: number; cursor?: string; q?: string } = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    if (params.q?.trim()) sp.set('q', params.q.trim());
    const qs = sp.toString();
    return apiFetch<{ items: PageGroup[]; next_cursor: string | null }>(
      `/api/v1/page-groups${qs ? `?${qs}` : ''}`,
      { method: 'GET' }
    );
  },

  getDetails(groupId: string) {
    return apiFetch<{ page_group: PageGroup }>(
      `/api/v1/page-groups/${encodeURIComponent(groupId)}`,
      { method: 'GET' }
    );
  },

  create(payload: PageGroupPayload) {
    return apiFetch<{ page_group: PageGroup }>('/api/v1/page-groups', {
      method: 'POST',
      body: payload,
      idempotencyKey: true,
    });
  },

  update(groupId: string, payload: PageGroupPayload) {
    return apiFetch<{ page_group: PageGroup }>(
      `/api/v1/page-groups/${encodeURIComponent(groupId)}`,
      {
        method: 'PUT',
        body: payload,
      }
    );
  },

  remove(groupId: string) {
    return apiFetch<{ deleted_group_id: string }>(
      `/api/v1/page-groups/${encodeURIComponent(groupId)}`,
      { method: 'DELETE' }
    );
  },
};

export interface ListMediaParams {
  limit?: number;
  cursor?: string;
  media_type?: MediaType;
  status?: MediaStatus;
}

export interface MediaFromUrlInput {
  media_type: MediaType;
  remote_url: string;
  mime_type:
    | 'image/jpeg'
    | 'image/png'
    | 'image/webp'
    | 'image/gif'
    | 'video/mp4'
    | 'video/quicktime';
}

export const mediaApi = {
  list(params: ListMediaParams = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    if (params.media_type) sp.set('media_type', params.media_type);
    if (params.status) sp.set('status', params.status);
    const qs = sp.toString();
    return apiFetch<{ items: MediaAsset[]; next_cursor: string | null }>(
      `/api/v1/media${qs ? `?${qs}` : ''}`,
      { method: 'GET' }
    );
  },

  upload(file: File) {
    const formData = new FormData();
    formData.append('file', file);
    return apiFetch<{ media: MediaAsset }>('/api/v1/media/upload', {
      method: 'POST',
      body: formData,
      idempotencyKey: true,
    });
  },

  fromUrl(payload: MediaFromUrlInput) {
    return apiFetch<{ media: MediaAsset }>('/api/v1/media/from-url', {
      method: 'POST',
      body: payload,
      idempotencyKey: true,
    });
  },

  getDetails(mediaId: string) {
    return apiFetch<{ media: MediaAsset }>(`/api/v1/media/${encodeURIComponent(mediaId)}`, {
      method: 'GET',
    });
  },

  remove(mediaId: string) {
    return apiFetch<{ media: MediaAsset }>(`/api/v1/media/${encodeURIComponent(mediaId)}`, {
      method: 'DELETE',
    });
  },
};

export interface PostTargetInput {
  page_id: string;
  variant_message?: string;
}

export interface CreatePostInput {
  title?: string;
  post_type: PostType;
  base_message: string;
  link_url?: string;
  media_asset_ids: string[];
  dedup_window_hours?: number;
  dry_run?: true;
  targets: PostTargetInput[];
}

export interface UpdatePostInput {
  title?: string | null;
  post_type?: PostType;
  base_message?: string;
  link_url?: string | null;
  media_asset_ids?: string[];
  dedup_window_hours?: number;
  targets?: PostTargetInput[];
}

export interface ListPostsParams {
  limit?: number;
  cursor?: string;
  status?: PostStatus;
  page_id?: string;
  include_dry_run?: boolean;
}

export interface PublishNowInput {
  stagger_delay_sec?: number;
  jitter_max_sec?: number;
  dry_run?: true;
}

export interface SchedulePostInput {
  schedule_mode: 'internal' | 'fb_native';
  scheduled_at: string;
  timezone: 'Asia/Ho_Chi_Minh';
  stagger_delay_sec?: number;
  jitter_max_sec?: number;
  dry_run?: true;
}

export const postsApi = {
  list(params: ListPostsParams = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    if (params.status) sp.set('status', params.status);
    if (params.page_id) sp.set('page_id', params.page_id);
    if (typeof params.include_dry_run === 'boolean') {
      sp.set('include_dry_run', String(params.include_dry_run));
    }
    const qs = sp.toString();
    return apiFetch<{ items: PostDto[]; next_cursor: string | null; has_more: boolean }>(
      `/api/v1/posts${qs ? `?${qs}` : ''}`,
      { method: 'GET' }
    );
  },

  getDetails(postId: string, includeDryRun = true) {
    const sp = new URLSearchParams();
    sp.set('include_dry_run', String(includeDryRun));
    return apiFetch<{ post: PostDto }>(
      `/api/v1/posts/${encodeURIComponent(postId)}?${sp.toString()}`,
      { method: 'GET' }
    );
  },

  create(payload: CreatePostInput) {
    return apiFetch<{ post: PostDto }>('/api/v1/posts', {
      method: 'POST',
      body: payload,
      idempotencyKey: true,
    });
  },

  update(postId: string, payload: UpdatePostInput) {
    return apiFetch<{ post: PostDto }>(`/api/v1/posts/${encodeURIComponent(postId)}`, {
      method: 'PATCH',
      body: payload,
    });
  },

  remove(postId: string) {
    return apiFetch<{ deleted_post_id?: string; post_id?: string }>(
      `/api/v1/posts/${encodeURIComponent(postId)}`,
      { method: 'DELETE' }
    );
  },

  publishNow(postId: string, payload: PublishNowInput = {}) {
    return apiFetch<{ post: PostDto; queued_target_ids?: string[] }>(
      `/api/v1/posts/${encodeURIComponent(postId)}/publish-now`,
      {
        method: 'POST',
        body: payload,
        idempotencyKey: true,
      }
    );
  },

  schedule(postId: string, payload: SchedulePostInput) {
    return apiFetch<{ post: PostDto; scheduled_target_ids?: string[] }>(
      `/api/v1/posts/${encodeURIComponent(postId)}/schedule`,
      {
        method: 'POST',
        body: payload,
        idempotencyKey: true,
      }
    );
  },

  cancel(postId: string) {
    return apiFetch<{
      post: PostDto;
      cancelled_target_ids?: string[];
      [key: string]: unknown;
    }>(`/api/v1/posts/${encodeURIComponent(postId)}/cancel`, {
      method: 'POST',
      body: {},
      idempotencyKey: true,
    });
  },

  getTargetDetails(targetId: string) {
    return apiFetch<{ post_target: PostTargetDto }>(
      `/api/v1/post-targets/${encodeURIComponent(targetId)}`,
      { method: 'GET' }
    );
  },

  cancelTarget(targetId: string) {
    return apiFetch<{
      post_target: PostTargetDto;
      cancelled_target_ids?: string[];
      post_status?: PostStatus;
    }>(`/api/v1/post-targets/${encodeURIComponent(targetId)}/cancel`, {
      method: 'POST',
      body: {},
      idempotencyKey: true,
    });
  },

  retryTarget(targetId: string) {
    return apiFetch<{
      reconciled_before_retry: boolean;
      already_published: boolean;
      queued: boolean;
      post_target: PostTargetDto;
    }>(`/api/v1/post-targets/${encodeURIComponent(targetId)}/retry`, {
      method: 'POST',
      body: {},
      idempotencyKey: true,
    });
  },
};

export interface CreateBulkPostInput {
  post_type: PostType;
  title?: string;
  base_message: string;
  link_url?: string;
  media_asset_ids: string[];
  target_page_ids: string[];
  target_group_ids: string[];
  page_variants: Record<string, string>;
  schedule_mode: ScheduleMode;
  scheduled_at?: string;
  timezone: 'Asia/Ho_Chi_Minh';
  stagger_delay_sec: number;
  jitter_max_sec: number;
  dedup_window_hours: number;
  dry_run?: true;
}

export const bulkPostsApi = {
  create(payload: CreateBulkPostInput) {
    return apiFetch<{
      post: PostDto;
      queued_target_ids?: string[];
      scheduled_target_ids?: string[];
      resolved_page_ids?: string[];
    }>('/api/v1/bulk-posts', {
      method: 'POST',
      body: payload,
      idempotencyKey: true,
    });
  },
};

export interface CreateRecurringScheduleInput {
  title: string;
  post_type: PostType;
  base_message: string;
  link_url?: string;
  media_asset_ids: string[];
  frequency: RecurringFrequency;
  days_of_week: number[];
  time_of_day: string;
  timezone: 'Asia/Ho_Chi_Minh';
  start_date: string;
  end_date?: string;
  stagger_delay_sec: number;
  jitter_max_sec: number;
  target_page_ids: string[];
  target_group_ids: string[];
  page_variants: Record<string, string>;
  dry_run?: true;
}

export interface UpdateRecurringScheduleInput {
  title?: string;
  base_message?: string;
  link_url?: string | null;
  media_asset_ids?: string[];
  frequency?: RecurringFrequency;
  days_of_week?: number[];
  time_of_day?: string;
  start_date?: string;
  end_date?: string | null;
  stagger_delay_sec?: number;
  jitter_max_sec?: number;
  target_page_ids?: string[];
  target_group_ids?: string[];
  page_variants?: Record<string, string>;
  is_active?: boolean;
}

export const recurringApi = {
  list(params: { limit?: number; cursor?: string; is_active?: boolean } = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    if (typeof params.is_active === 'boolean') sp.set('is_active', String(params.is_active));
    const qs = sp.toString();
    return apiFetch<{ items: RecurringScheduleDto[]; next_cursor: string | null }>(
      `/api/v1/recurring-schedules${qs ? `?${qs}` : ''}`,
      { method: 'GET' }
    );
  },

  getDetails(scheduleId: string) {
    return apiFetch<{ recurring_schedule: RecurringScheduleDto }>(
      `/api/v1/recurring-schedules/${encodeURIComponent(scheduleId)}`,
      { method: 'GET' }
    );
  },

  create(payload: CreateRecurringScheduleInput) {
    return apiFetch<{ recurring_schedule: RecurringScheduleDto }>('/api/v1/recurring-schedules', {
      method: 'POST',
      body: payload,
      idempotencyKey: true,
    });
  },

  update(scheduleId: string, payload: UpdateRecurringScheduleInput) {
    return apiFetch<{ recurring_schedule: RecurringScheduleDto }>(
      `/api/v1/recurring-schedules/${encodeURIComponent(scheduleId)}`,
      {
        method: 'PATCH',
        body: payload,
      }
    );
  },

  remove(scheduleId: string) {
    return apiFetch<{ deleted_schedule_id?: string; recurring_schedule_id?: string }>(
      `/api/v1/recurring-schedules/${encodeURIComponent(scheduleId)}`,
      { method: 'DELETE' }
    );
  },
};

export interface InsightsQueryParams {
  limit?: number;
  cursor?: string;
  from?: string;
  to?: string;
  include_dry_run?: boolean;
}

export const insightsApi = {
  getPageSummary(pageId: string, params: InsightsQueryParams = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.from) sp.set('from', params.from);
    if (params.to) sp.set('to', params.to);
    sp.set('include_dry_run', String(Boolean(params.include_dry_run)));
    return apiFetch<PageInsightsSummaryData>(
      `/api/v1/pages/${encodeURIComponent(pageId)}/insights/summary?${sp.toString()}`,
      { method: 'GET' }
    );
  },

  getTargetInsights(targetId: string, params: InsightsQueryParams = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    if (params.from) sp.set('from', params.from);
    if (params.to) sp.set('to', params.to);
    sp.set('include_dry_run', String(Boolean(params.include_dry_run)));
    return apiFetch<PostTargetInsightsData>(
      `/api/v1/post-targets/${encodeURIComponent(targetId)}/insights?${sp.toString()}`,
      { method: 'GET' }
    );
  },

  syncTarget(targetId: string) {
    return apiFetch<{
      queued: boolean;
      already_queued: boolean;
      job_id: string | null;
      page_id: string;
      post_target_id: string;
    }>(`/api/v1/post-targets/${encodeURIComponent(targetId)}/insights/sync`, {
      method: 'POST',
      body: {},
      idempotencyKey: true,
    });
  },
};

export interface ListAlertsParams {
  limit?: number;
  cursor?: string;
  resolved?: boolean;
  severity?: AlertSeverity;
  page_id?: string;
  alert_type?: AlertType;
}

export const alertsApi = {
  list(params: ListAlertsParams = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    if (typeof params.resolved === 'boolean') sp.set('resolved', String(params.resolved));
    if (params.severity) sp.set('severity', params.severity);
    if (params.page_id) sp.set('page_id', params.page_id);
    if (params.alert_type) sp.set('alert_type', params.alert_type);
    const qs = sp.toString();
    return apiFetch<{
      items: SystemAlertDto[];
      next_cursor: string | null;
      has_more: boolean;
    }>(`/api/v1/alerts${qs ? `?${qs}` : ''}`, { method: 'GET' });
  },

  resolve(alertId: string, resolutionNote?: string) {
    const body = resolutionNote?.trim() ? { resolution_note: resolutionNote.trim() } : {};
    return apiFetch<{ alert: SystemAlertDto; resolution_note: string | null }>(
      `/api/v1/alerts/${encodeURIComponent(alertId)}/resolve`,
      {
        method: 'PATCH',
        body,
      }
    );
  },
};

export interface ListUsersParams {
  limit?: number;
  cursor?: string;
  role?: UserRole;
  is_active?: boolean;
  search?: string;
}

export interface CreateUserInput {
  email: string;
  password: string;
  full_name: string;
  role: UserRole;
}

export interface UpdateUserInput {
  full_name?: string;
  password?: string;
  is_active?: boolean;
  role?: UserRole;
}

export const usersApi = {
  list(params: ListUsersParams = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    if (params.role) sp.set('role', params.role);
    if (typeof params.is_active === 'boolean') sp.set('is_active', String(params.is_active));
    if (params.search?.trim()) sp.set('search', params.search.trim());
    const qs = sp.toString();
    return apiFetch<{
      items: ManagedUserDto[];
      next_cursor: string | null;
      has_more: boolean;
    }>(`/api/v1/users${qs ? `?${qs}` : ''}`, { method: 'GET' });
  },

  create(payload: CreateUserInput) {
    return apiFetch<{ user: ManagedUserDto }>('/api/v1/users', {
      method: 'POST',
      body: payload,
      idempotencyKey: true,
    });
  },

  update(userId: string, patch: UpdateUserInput) {
    return apiFetch<{ user: ManagedUserDto; revoked_sessions_count: number }>(
      `/api/v1/users/${encodeURIComponent(userId)}`,
      {
        method: 'PATCH',
        body: patch,
      }
    );
  },

  unlock(userId: string) {
    return apiFetch<{ user: ManagedUserDto }>(
      `/api/v1/users/${encodeURIComponent(userId)}/unlock`,
      {
        method: 'POST',
        body: {},
        idempotencyKey: true,
      }
    );
  },

  revokeSessions(userId: string) {
    return apiFetch<{ user_id: string; revoked_count: number }>(
      `/api/v1/users/${encodeURIComponent(userId)}/revoke-sessions`,
      {
        method: 'POST',
        body: {},
        idempotencyKey: true,
      }
    );
  },

  getPagePermissions(userId: string) {
    return apiFetch<{
      user: {
        id: string;
        email: string;
        full_name: string;
        role: UserRole;
        is_active: boolean;
      };
      permissions: UserPagePermissionItem[];
    }>(`/api/v1/users/${encodeURIComponent(userId)}/page-permissions`, {
      method: 'GET',
    });
  },

  setPagePermissions(userId: string, permissions: PagePermissionSummary[]) {
    return apiFetch<{
      user: {
        id: string;
        email: string;
        full_name: string;
        role: UserRole;
        is_active: boolean;
      };
      permissions: UserPagePermissionItem[];
    }>(`/api/v1/users/${encodeURIComponent(userId)}/page-permissions`, {
      method: 'PUT',
      body: { permissions },
    });
  },
};

export interface ListAuditLogsParams {
  limit?: number;
  cursor?: string;
  user_id?: string;
  page_id?: string;
  action?: string;
  from?: string;
  to?: string;
}

export const auditLogsApi = {
  list(params: ListAuditLogsParams = {}) {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    if (params.user_id) sp.set('user_id', params.user_id);
    if (params.page_id) sp.set('page_id', params.page_id);
    if (params.action?.trim()) sp.set('action', params.action.trim());
    if (params.from) sp.set('from', params.from);
    if (params.to) sp.set('to', params.to);
    const qs = sp.toString();
    return apiFetch<{
      items: AuditLogDto[];
      next_cursor: string | null;
      has_more: boolean;
    }>(`/api/v1/audit-logs${qs ? `?${qs}` : ''}`, { method: 'GET' });
  },
};
