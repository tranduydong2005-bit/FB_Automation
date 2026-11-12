import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink, RefreshCw, Search, SlidersHorizontal } from 'lucide-react';
import { PageConfigDrawer } from '../components/PageConfigDrawer';
import {
  formatDateTime,
  getPageStatusBadge,
  getTokenStatusBadge,
  StatusBadge,
} from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { ApiError, pagesApi } from '../lib/api';
import type { FbPage, PageStatus, TokenStatus } from '../types/api';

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

  const [configPageId, setConfigPageId] = useState<string | null>(null);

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
                  <th className="px-4 py-3 text-right">Thao tác</th>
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
                        <Link
                          to={`/pages/${p.id}`}
                          className="font-semibold text-slate-900 hover:text-indigo-700 hover:underline"
                        >
                          {p.page_name}
                        </Link>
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
                        <div className="inline-flex items-center gap-1.5">
                          <Link
                            to={`/pages/${p.id}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                            Chi tiết
                          </Link>
                          <button
                            type="button"
                            onClick={() => setConfigPageId(p.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                          >
                            <SlidersHorizontal className="h-3.5 w-3.5" />
                            Cấu hình
                          </button>
                        </div>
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

      <PageConfigDrawer
        pageId={configPageId}
        isAdmin={isAdmin}
        onClose={() => setConfigPageId(null)}
        onPageUpdated={(updated) => {
          setPages((prev) =>
            prev.map((p) =>
              p.id === updated.id ? { ...updated, my_permissions: p.my_permissions } : p
            )
          );
        }}
      />
    </div>
  );
}
