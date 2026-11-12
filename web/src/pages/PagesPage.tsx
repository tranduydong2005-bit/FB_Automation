import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Activity,
  Bell,
  BellOff,
  CheckCircle2,
  Clock,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import {
  formatDateTime,
  getPageStatusBadge,
  getTokenStatusBadge,
  StatusBadge,
} from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { ApiError, pagesApi } from '../lib/api';
import type { FbPage, PageStatus, QuotaToday, TimeWindow, TokenStatus } from '../types/api';

interface KeyValueRow {
  key: string;
  value: string;
}

export function PagesPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';

  const [pages, setPages] = useState<FbPage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<PageStatus | ''>('');
  const [tokenFilter, setTokenFilter] = useState<TokenStatus | ''>('');
  const [autoPostFilter, setAutoPostFilter] = useState<'all' | 'true' | 'false'>('all');

  // Detail / Config Drawer state
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [detailPage, setDetailPage] = useState<FbPage | null>(null);
  const [detailQuota, setDetailQuota] = useState<QuotaToday | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailMsg, setDetailMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  // Config edit form state
  const [maxPostsPerDay, setMaxPostsPerDay] = useState(5);
  const [minIntervalSeconds, setMinIntervalSeconds] = useState(300);
  const [timeWindows, setTimeWindows] = useState<TimeWindow[]>([]);
  const [templateRows, setTemplateRows] = useState<KeyValueRow[]>([]);
  const [metricsInput, setMetricsInput] = useState('');
  const [resumeNote, setResumeNote] = useState('');
  const [webhookFieldsInput, setWebhookFieldsInput] = useState('feed');

  const fetchPages = useCallback(
    async (cursor?: string | null) => {
      const isLoadMore = Boolean(cursor);
      if (isLoadMore) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setErrorMsg(null);

      try {
        const res = await pagesApi.list({
          limit: 20,
          cursor: cursor || undefined,
          search: appliedSearch || undefined,
          status: statusFilter || undefined,
          token_status: tokenFilter || undefined,
          is_auto_post_enabled:
            autoPostFilter === 'all' ? undefined : autoPostFilter === 'true',
        });

        setPages((prev) => (isLoadMore ? [...prev, ...res.data.items] : res.data.items));
        setHasMore(res.data.pagination.has_more);
        setNextCursor(res.data.pagination.next_cursor);
      } catch (err) {
        setErrorMsg(
          err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không tải được danh sách Page'
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [appliedSearch, statusFilter, tokenFilter, autoPostFilter]
  );

  useEffect(() => {
    void fetchPages(null);
  }, [fetchPages]);

  function hydrateConfigForm(page: FbPage) {
    setMaxPostsPerDay(page.max_posts_per_day);
    setMinIntervalSeconds(page.min_interval_seconds);
    setTimeWindows(
      Array.isArray(page.allowed_time_windows)
        ? page.allowed_time_windows.map((w) => ({ start: w.start, end: w.end }))
        : []
    );
    const vars = page.template_variables || {};
    setTemplateRows(Object.entries(vars).map(([key, value]) => ({ key, value: String(value) })));
    setMetricsInput((page.configured_insight_metrics || []).join(', '));
  }

  async function openPageDetail(pageId: string) {
    setSelectedPageId(pageId);
    setDetailLoading(true);
    setDetailMsg(null);
    setResumeNote('');
    try {
      const res = await pagesApi.getDetails(pageId);
      setDetailPage(res.data.page);
      setDetailQuota(res.data.quota_today);
      hydrateConfigForm(res.data.page);
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không tải được chi tiết Page',
      });
    } finally {
      setDetailLoading(false);
    }
  }

  function updateLocalPageRow(updated: FbPage) {
    setDetailPage(updated);
    setPages((prev) =>
      prev.map((p) =>
        p.id === updated.id ? { ...updated, my_permissions: p.my_permissions } : p
      )
    );
    hydrateConfigForm(updated);
  }

  async function handleSaveConfig(e: FormEvent) {
    e.preventDefault();
    if (!detailPage || !isAdmin) return;
    setDetailMsg(null);

    for (const w of timeWindows) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(w.start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(w.end)) {
        setDetailMsg({ type: 'err', text: 'Khung giờ phải đúng định dạng HH:MM (00:00-23:59).' });
        return;
      }
      if (w.start === w.end) {
        setDetailMsg({ type: 'err', text: 'Thời gian bắt đầu và kết thúc khung giờ không được trùng nhau.' });
        return;
      }
    }

    const templateVariables: Record<string, string> = {};
    for (const row of templateRows) {
      const k = row.key.trim();
      if (!k && !row.value.trim()) continue;
      if (!/^[a-zA-Z0-9_]{1,32}$/.test(k)) {
        setDetailMsg({
          type: 'err',
          text: `Key template "${k}" không hợp lệ (chỉ gồm [a-zA-Z0-9_], dài 1-32 ký tự).`,
        });
        return;
      }
      templateVariables[k] = row.value;
    }

    const configuredMetrics = metricsInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const m of configuredMetrics) {
      if (!/^[a-z0-9_]{2,64}$/.test(m)) {
        setDetailMsg({
          type: 'err',
          text: `Metric "${m}" không hợp lệ (chỉ gồm [a-z0-9_], dài 2-64 ký tự).`,
        });
        return;
      }
    }

    setActionBusy('save_config');
    try {
      const res = await pagesApi.updateConfig(detailPage.id, {
        max_posts_per_day: Number(maxPostsPerDay),
        min_interval_seconds: Number(minIntervalSeconds),
        allowed_time_windows: timeWindows,
        template_variables: templateVariables,
        configured_insight_metrics: configuredMetrics,
      });
      updateLocalPageRow(res.data.page);
      setDetailMsg({ type: 'ok', text: 'Đã cập nhật cấu hình Page.' });
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Lưu cấu hình thất bại',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handlePauseAutoPost() {
    if (!detailPage || !isAdmin) return;
    setActionBusy('pause');
    setDetailMsg(null);
    try {
      const res = await pagesApi.updateConfig(detailPage.id, { is_auto_post_enabled: false });
      updateLocalPageRow(res.data.page);
      setDetailMsg({ type: 'ok', text: 'Đã tạm dừng auto-post cho Page (MANUAL_ADMIN).' });
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không tạm dừng được Page',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handleResumeAutoPost() {
    if (!detailPage || !isAdmin) return;
    setActionBusy('resume');
    setDetailMsg(null);
    try {
      const res = await pagesApi.resume(detailPage.id, resumeNote);
      updateLocalPageRow(res.data.page);
      setResumeNote('');
      setDetailMsg({ type: 'ok', text: 'Đã mở khóa lại auto-post cho Page.' });
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không bật lại được Page',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handleReconcile() {
    if (!detailPage || !isAdmin) return;
    setActionBusy('reconcile');
    setDetailMsg(null);
    try {
      const res = await pagesApi.reconcilePosts(detailPage.id, 10);
      setDetailMsg({
        type: 'ok',
        text: `Đã đối soát ${res.data.checked_count} bài đăng kẹt/lên lịch cho Page.`,
      });
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Đối soát bài đăng thất bại',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handleWebhookToggle(enable: boolean) {
    if (!detailPage || !isAdmin) return;
    setActionBusy('webhook');
    setDetailMsg(null);
    try {
      if (enable) {
        const fields = webhookFieldsInput
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const res = await pagesApi.subscribeWebhook(
          detailPage.id,
          fields.length > 0 ? fields : ['feed']
        );
        updateLocalPageRow(res.data.page);
        setDetailMsg({
          type: 'ok',
          text: `Đã bật webhook Page (${res.data.subscribed_fields.join(', ')}).`,
        });
      } else {
        const res = await pagesApi.unsubscribeWebhook(detailPage.id);
        updateLocalPageRow(res.data.page);
        setDetailMsg({ type: 'ok', text: 'Đã tắt webhook cho Page.' });
      }
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text:
          err instanceof ApiError
            ? `[${err.code}] ${err.message}`
            : 'Cập nhật webhook Page thất bại',
      });
    } finally {
      setActionBusy(null);
    }
  }

  function handleSearchSubmit(e: FormEvent) {
    e.preventDefault();
    setAppliedSearch(searchInput.trim());
  }

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Quản lý Pages</h1>
          <p className="mt-1 text-sm text-slate-600">
            Theo dõi trạng thái token, auto-post, giới hạn đăng bài, khung giờ, BUC cooldown và cấu hình từng Page.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchPages(null)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Làm mới
        </button>
      </div>

      {/* Bộ lọc */}
      <form
        onSubmit={handleSearchSubmit}
        className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs sm:grid-cols-2 lg:grid-cols-5"
      >
        <div className="relative lg:col-span-2">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-slate-400" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Tìm theo tên Page hoặc Facebook Page ID..."
            className="w-full rounded-lg border border-slate-300 py-2 pr-3 pl-9 text-sm focus:border-slate-900 focus:outline-none"
          />
        </div>

        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as PageStatus | '')}
          className="rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
        >
          <option value="">Tất cả trạng thái Page</option>
          <option value="active">Hoạt động (active)</option>
          <option value="paused">Tạm dừng (paused)</option>
          <option value="reauth_required">Cần Reauth</option>
          <option value="revoked">Đã thu hồi (revoked)</option>
        </select>

        <select
          value={tokenFilter}
          onChange={(e) => setTokenFilter(e.target.value as TokenStatus | '')}
          className="rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
        >
          <option value="">Tất cả trạng thái Token</option>
          <option value="valid">Valid</option>
          <option value="expiring_soon">Sắp hết hạn</option>
          <option value="reauth_required">Cần Reauth</option>
          <option value="revoked">Revoked</option>
        </select>

        <div className="flex gap-2">
          <select
            value={autoPostFilter}
            onChange={(e) => setAutoPostFilter(e.target.value as 'all' | 'true' | 'false')}
            className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
          >
            <option value="all">Auto-post: Tất cả</option>
            <option value="true">Đang bật</option>
            <option value="false">Đang tắt</option>
          </select>
          <button
            type="submit"
            className="rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Lọc
          </button>
        </div>
      </form>

      {errorMsg && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {errorMsg}
        </div>
      )}

      {loading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Đang tải danh sách Pages...
        </div>
      ) : pages.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
          Không có Page nào phù hợp bộ lọc hiện tại.
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-500">
                  <th className="px-4 py-3">Facebook Page</th>
                  <th className="px-4 py-3">Trạng thái</th>
                  <th className="px-4 py-3">Auto-Post & Cooldown</th>
                  <th className="px-4 py-3">Hạn mức & Khung giờ</th>
                  <th className="px-4 py-3">Webhook</th>
                  <th className="px-4 py-3 text-right">Chi tiết</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {pages.map((p) => {
                  const st = getPageStatusBadge(p.status);
                  const tk = getTokenStatusBadge(p.token_status);
                  const bucActive =
                    p.buc_cooldown_until && new Date(p.buc_cooldown_until).getTime() > Date.now();

                  return (
                    <tr key={p.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900">{p.page_name}</div>
                        <div className="font-mono text-xs text-slate-500">ID: {p.fb_page_id}</div>
                        {p.category && (
                          <div className="text-[11px] text-slate-400">{p.category}</div>
                        )}
                      </td>

                      <td className="space-y-1 px-4 py-3">
                        <div>
                          <StatusBadge label={st.label} tone={st.tone} />
                        </div>
                        <div>
                          <StatusBadge label={tk.label} tone={tk.tone} />
                        </div>
                      </td>

                      <td className="space-y-1 px-4 py-3 text-xs">
                        {p.is_auto_post_enabled ? (
                          <StatusBadge label="Auto-post: Bật" tone="green" />
                        ) : (
                          <div>
                            <StatusBadge label="Auto-post: Tắt" tone="amber" />
                            {p.pause_reason && (
                              <div className="mt-1 font-mono text-[11px] text-amber-800">
                                {p.pause_reason}
                              </div>
                            )}
                          </div>
                        )}
                        {p.buc_cooldown_until && (
                          <div
                            className={`text-[11px] ${
                              bucActive ? 'font-semibold text-rose-700' : 'text-slate-400'
                            }`}
                          >
                            BUC cooldown: {formatDateTime(p.buc_cooldown_until)}
                          </div>
                        )}
                      </td>

                      <td className="px-4 py-3 text-xs text-slate-700">
                        <div>
                          Tối đa <strong>{p.max_posts_per_day}</strong> bài/ngày • Giãn cách{' '}
                          <strong>{p.min_interval_seconds}s</strong>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {p.allowed_time_windows.length === 0 ? (
                            <span className="text-slate-400">Không giới hạn khung giờ</span>
                          ) : (
                            p.allowed_time_windows.map((w, idx) => (
                              <span
                                key={`${w.start}-${w.end}-${idx}`}
                                className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700"
                              >
                                {w.start}–{w.end}
                              </span>
                            ))
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3 text-xs">
                        {p.webhook_subscribed ? (
                          <StatusBadge label="Đã bật" tone="blue" />
                        ) : (
                          <StatusBadge label="Chưa bật" tone="slate" />
                        )}
                      </td>

                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => void openPageDetail(p.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                        >
                          <SlidersHorizontal className="h-3.5 w-3.5" />
                          {isAdmin ? 'Cấu hình' : 'Chi tiết'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {hasMore && nextCursor && (
            <div className="border-t border-slate-200 bg-slate-50 px-4 py-3 text-center">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void fetchPages(nextCursor)}
                className="rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-60"
              >
                {loadingMore ? 'Đang tải thêm...' : 'Tải thêm Pages'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Drawer chi tiết & cấu hình Page */}
      {selectedPageId && (
        <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/40 backdrop-blur-[1px]">
          <div className="flex h-full w-full max-w-2xl flex-col bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div className="min-w-0">
                <h2 className="truncate text-base font-bold text-slate-900">
                  {detailPage?.page_name || 'Chi tiết Page'}
                </h2>
                {detailPage && (
                  <p className="font-mono text-xs text-slate-500">
                    FB ID: {detailPage.fb_page_id}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedPageId(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto p-5">
              {detailLoading ? (
                <div className="py-8 text-center text-sm text-slate-500">
                  Đang tải thông tin Page...
                </div>
              ) : !detailPage ? null : (
                <>
                  {detailMsg && (
                    <div
                      className={`rounded-lg border px-3 py-2.5 text-sm ${
                        detailMsg.type === 'ok'
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          : 'border-rose-200 bg-rose-50 text-rose-800'
                      }`}
                    >
                      {detailMsg.text}
                    </div>
                  )}

                  {/* Quota & Cooldown summary */}
                  {detailQuota && (
                    <div className="grid gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs sm:grid-cols-4">
                      <div>
                        <div className="text-slate-500">Đã dùng hôm nay</div>
                        <div className="mt-0.5 text-base font-bold text-slate-900">
                          {detailQuota.used} / {detailQuota.max_posts_per_day}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-500">Đã đăng (LIVE)</div>
                        <div className="mt-0.5 font-semibold text-slate-800">
                          {detailQuota.published_today}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-500">Đang xử lý / Hẹn FB</div>
                        <div className="mt-0.5 font-semibold text-slate-800">
                          {detailQuota.publishing_now} / {detailQuota.scheduled_on_fb_today}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-500">Còn lại hôm nay</div>
                        <div className="mt-0.5 font-semibold text-emerald-700">
                          {detailQuota.remaining}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Admin quick operations */}
                  {isAdmin && (
                    <div className="space-y-3 rounded-xl border border-slate-200 p-4">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                        Thao tác vận hành (Admin)
                      </h3>

                      <div className="flex flex-wrap gap-2">
                        {detailPage.is_auto_post_enabled ? (
                          <button
                            type="button"
                            disabled={actionBusy !== null}
                            onClick={() => void handlePauseAutoPost()}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                          >
                            <PauseCircle className="h-3.5 w-3.5" />
                            Tạm dừng Auto-Post
                          </button>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              value={resumeNote}
                              onChange={(e) => setResumeNote(e.target.value)}
                              placeholder="Ghi chú mở lại (tùy chọn)"
                              className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs focus:border-slate-900 focus:outline-none"
                            />
                            <button
                              type="button"
                              disabled={actionBusy !== null}
                              onClick={() => void handleResumeAutoPost()}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                            >
                              <PlayCircle className="h-3.5 w-3.5" />
                              Bật lại Auto-Post (Resume)
                            </button>
                          </div>
                        )}

                        <button
                          type="button"
                          disabled={actionBusy !== null}
                          onClick={() => void handleReconcile()}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          <Activity className="h-3.5 w-3.5" />
                          Đối soát bài kẹt
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                        <input
                          type="text"
                          value={webhookFieldsInput}
                          onChange={(e) => setWebhookFieldsInput(e.target.value)}
                          placeholder="feed"
                          className="w-40 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs focus:border-slate-900 focus:outline-none"
                        />
                        {detailPage.webhook_subscribed ? (
                          <button
                            type="button"
                            disabled={actionBusy !== null}
                            onClick={() => void handleWebhookToggle(false)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                          >
                            <BellOff className="h-3.5 w-3.5" />
                            Tắt Webhook
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={actionBusy !== null}
                            onClick={() => void handleWebhookToggle(true)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-800 hover:bg-sky-100 disabled:opacity-50"
                          >
                            <Bell className="h-3.5 w-3.5" />
                            Bật Webhook Page
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Sub-user permissions summary */}
                  {!isAdmin && detailPage.my_permissions && (
                    <div className="rounded-xl border border-slate-200 p-4 text-xs">
                      <div className="mb-2 font-semibold text-slate-700">Quyền của bạn trên Page này</div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>Tạo bài: {detailPage.my_permissions.can_create_post ? 'Có' : 'Không'}</div>
                        <div>Lên lịch: {detailPage.my_permissions.can_schedule_post ? 'Có' : 'Không'}</div>
                        <div>Đăng ngay: {detailPage.my_permissions.can_publish_now ? 'Có' : 'Không'}</div>
                        <div>Xem Insights: {detailPage.my_permissions.can_view_insights ? 'Có' : 'Không'}</div>
                      </div>
                    </div>
                  )}

                  {/* Edit Config Form */}
                  <form onSubmit={handleSaveConfig} className="space-y-4 rounded-xl border border-slate-200 p-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                      Cấu hình đăng bài & Insights
                    </h3>

                    <div className="grid gap-4 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-xs font-medium text-slate-700">
                          Số bài tối đa / ngày (1–50)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={50}
                          disabled={!isAdmin}
                          value={maxPostsPerDay}
                          onChange={(e) => setMaxPostsPerDay(Number(e.target.value))}
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-xs font-medium text-slate-700">
                          Giãn cách tối thiểu (60–86400 giây)
                        </label>
                        <input
                          type="number"
                          min={60}
                          max={86400}
                          disabled={!isAdmin}
                          value={minIntervalSeconds}
                          onChange={(e) => setMinIntervalSeconds(Number(e.target.value))}
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50"
                        />
                      </div>
                    </div>

                    {/* Khung giờ */}
                    <div>
                      <div className="mb-2 flex items-center justify-between">
                        <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
                          <Clock className="h-3.5 w-3.5" />
                          Khung giờ được phép đăng (Asia/Ho_Chi_Minh)
                        </label>
                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() =>
                              setTimeWindows((prev) => [...prev, { start: '08:00', end: '21:00' }])
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Plus className="h-3 w-3" />
                            Thêm khung giờ
                          </button>
                        )}
                      </div>

                      {timeWindows.length === 0 ? (
                        <div className="text-xs text-slate-400">
                          Chưa đặt khung giờ (cho phép đăng mọi lúc nếu không bị tạm dừng).
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {timeWindows.map((w, idx) => (
                            <div key={idx} className="flex items-center gap-2">
                              <input
                                type="text"
                                disabled={!isAdmin}
                                value={w.start}
                                onChange={(e) =>
                                  setTimeWindows((prev) =>
                                    prev.map((item, i) =>
                                      i === idx ? { ...item, start: e.target.value } : item
                                    )
                                  )
                                }
                                placeholder="08:00"
                                className="w-28 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs disabled:bg-slate-50"
                              />
                              <span className="text-xs text-slate-400">đến</span>
                              <input
                                type="text"
                                disabled={!isAdmin}
                                value={w.end}
                                onChange={(e) =>
                                  setTimeWindows((prev) =>
                                    prev.map((item, i) =>
                                      i === idx ? { ...item, end: e.target.value } : item
                                    )
                                  )
                                }
                                placeholder="21:00"
                                className="w-28 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs disabled:bg-slate-50"
                              />
                              {isAdmin && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setTimeWindows((prev) => prev.filter((_, i) => i !== idx))
                                  }
                                  className="rounded p-1 text-rose-600 hover:bg-rose-50"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Template variables */}
                    <div>
                      <div className="mb-2 flex items-center justify-between">
                        <label className="text-xs font-medium text-slate-700">
                          Biến mẫu nội dung (`template_variables`)
                        </label>
                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() =>
                              setTemplateRows((prev) => [...prev, { key: '', value: '' }])
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Plus className="h-3 w-3" />
                            Thêm biến
                          </button>
                        )}
                      </div>

                      {templateRows.length === 0 ? (
                        <div className="text-xs text-slate-400">Chưa có biến mẫu.</div>
                      ) : (
                        <div className="space-y-2">
                          {templateRows.map((row, idx) => (
                            <div key={idx} className="flex items-center gap-2">
                              <input
                                type="text"
                                disabled={!isAdmin}
                                value={row.key}
                                onChange={(e) =>
                                  setTemplateRows((prev) =>
                                    prev.map((r, i) =>
                                      i === idx ? { ...r, key: e.target.value } : r
                                    )
                                  )
                                }
                                placeholder="hotline"
                                className="w-36 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs disabled:bg-slate-50"
                              />
                              <input
                                type="text"
                                disabled={!isAdmin}
                                value={row.value}
                                onChange={(e) =>
                                  setTemplateRows((prev) =>
                                    prev.map((r, i) =>
                                      i === idx ? { ...r, value: e.target.value } : r
                                    )
                                  )
                                }
                                placeholder="0900xxxxxx"
                                className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs disabled:bg-slate-50"
                              />
                              {isAdmin && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setTemplateRows((prev) => prev.filter((_, i) => i !== idx))
                                  }
                                  className="rounded p-1 text-rose-600 hover:bg-rose-50"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Insight metrics */}
                    <div>
                      <label className="mb-1 block text-xs font-medium text-slate-700">
                        Insight metrics tùy chỉnh (phân cách bằng dấu phẩy)
                      </label>
                      <input
                        type="text"
                        disabled={!isAdmin}
                        value={metricsInput}
                        onChange={(e) => setMetricsInput(e.target.value)}
                        placeholder="post_total_media_view_unique, post_media_view"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs disabled:bg-slate-50"
                      />
                    </div>

                    {isAdmin && (
                      <div className="pt-1">
                        <button
                          type="submit"
                          disabled={actionBusy !== null}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          {actionBusy === 'save_config' ? 'Đang lưu...' : 'Lưu cấu hình Page'}
                        </button>
                      </div>
                    )}
                  </form>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
