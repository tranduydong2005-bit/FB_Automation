import type {
  ApiErrorEnvelope,
  ApiSuccessEnvelope,
  AuthMeData,
  ChangePasswordData,
  ConnectedAccount,
  FbPage,
  LoginData,
  PageGroup,
  PageStatus,
  QuotaToday,
  SessionItem,
  SyncSummary,
  TimeWindow,
  TokenStatus,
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
  if (options.body !== undefined) {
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
