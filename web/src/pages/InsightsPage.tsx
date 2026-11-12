import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  History,
  RefreshCw,
  TrendingUp,
} from 'lucide-react';
import {
  formatApiError,
  loadAllPagesCatalog,
  vnDatetimeLocalToIsoOffset,
} from '../components/PostFormHelpers';
import { formatDateTime, StatusBadge } from '../components/StatusBadge';
import { TargetInsightsModal } from '../components/TargetInsightsModal';
import { insightsApi } from '../lib/api';
import type { FbPage, PageInsightsSummaryData } from '../types/api';

export function InsightsPage() {
  const [pages, setPages] = useState<FbPage[]>([]);
  const [pagesLoading, setPagesLoading] = useState(true);
  const [selectedPageId, setSelectedPageId] = useState('');

  // Filters: include_dry_run mặc định tắt (false)
  const [fromLocal, setFromLocal] = useState('');
  const [toLocal, setToLocal] = useState('');
  const [includeDryRun, setIncludeDryRun] = useState(false);

  const [summaryData, setSummaryData] = useState<PageInsightsSummaryData | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [syncingTargetId, setSyncingTargetId] = useState<string | null>(null);
  const [historyTargetId, setHistoryTargetId] = useState<string | null>(null);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function initPages() {
      setPagesLoading(true);
      try {
        const list = await loadAllPagesCatalog();
        if (!active) return;
        setPages(list);
        const firstInsightPage =
          list.find((p) => !p.my_permissions || p.my_permissions.can_view_insights) || list[0];
        if (firstInsightPage) {
          setSelectedPageId(firstInsightPage.id);
        }
      } catch (err) {
        if (active) setErrorMsg(formatApiError(err, 'Không tải được danh sách Page'));
      } finally {
        if (active) setPagesLoading(false);
      }
    }
    void initPages();
    return () => {
      active = false;
    };
  }, []);

  const loadSummary = useCallback(async () => {
    if (!selectedPageId) {
      setSummaryData(null);
      return;
    }

    const fromIso = fromLocal ? vnDatetimeLocalToIsoOffset(fromLocal) : undefined;
    const toIso = toLocal ? vnDatetimeLocalToIsoOffset(toLocal) : undefined;
    if (fromIso && toIso && Date.parse(fromIso) > Date.parse(toIso)) {
      setErrorMsg('Thời gian kết thúc (to) phải lớn hơn hoặc bằng thời gian bắt đầu (from).');
      return;
    }

    setLoadingSummary(true);
    setErrorMsg(null);
    try {
      const res = await insightsApi.getPageSummary(selectedPageId, {
        limit: 50,
        from: fromIso,
        to: toIso,
        include_dry_run: includeDryRun,
      });
      setSummaryData(res.data);
    } catch (err) {
      setSummaryData(null);
      setErrorMsg(formatApiError(err, 'Không tải được thống kê Insights của Page'));
    } finally {
      setLoadingSummary(false);
    }
  }, [selectedPageId, fromLocal, toLocal, includeDryRun]);

  useEffect(() => {
    if (selectedPageId) {
      void loadSummary();
    }
  }, [selectedPageId, loadSummary]);

  async function handleSyncTarget(targetId: string) {
    setErrorMsg(null);
    setFeedback(null);
    setSyncingTargetId(targetId);
    try {
      const res = await insightsApi.syncTarget(targetId);
      setFeedback(
        res.data.already_queued
          ? `Page đang có job đồng bộ Insights đang chờ (page_id=${res.data.page_id}).`
          : `Đã xếp hàng đồng bộ Insights mới nhất (job_id=${res.data.job_id || 'ok'}).`
      );
      await loadSummary();
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể đồng bộ Insights cho bài viết'));
    } finally {
      setSyncingTargetId(null);
    }
  }

  const summary = summaryData?.summary;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Thống kê Insights</h1>
          <p className="text-sm text-slate-600">
            Theo dõi tương tác bài viết (reactions, comments, shares, reach) và lịch sử snapshot
            theo từng Page.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadSummary()}
          disabled={!selectedPageId || loadingSummary}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loadingSummary ? 'animate-spin' : ''}`} />
          Làm mới
        </button>
      </div>

      {/* Filters */}
      <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-4 text-xs sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <label className="mb-1 block font-medium text-slate-700">Chọn Page</label>
          <select
            value={selectedPageId}
            disabled={pagesLoading}
            onChange={(e) => setSelectedPageId(e.target.value)}
            className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
          >
            {pages.length === 0 ? (
              <option value="">{pagesLoading ? 'Đang tải Page...' : 'Không có Page nào'}</option>
            ) : (
              pages.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.page_name} ({p.fb_page_id})
                </option>
              ))
            )}
          </select>
        </div>

        <div>
          <label className="mb-1 block font-medium text-slate-700">
            Từ thời điểm (Asia/Ho_Chi_Minh)
          </label>
          <input
            type="datetime-local"
            value={fromLocal}
            onChange={(e) => setFromLocal(e.target.value)}
            className="w-full rounded-lg border border-slate-300 px-2.5 py-2"
          />
        </div>

        <div>
          <label className="mb-1 block font-medium text-slate-700">
            Đến thời điểm (Asia/Ho_Chi_Minh)
          </label>
          <input
            type="datetime-local"
            value={toLocal}
            onChange={(e) => setToLocal(e.target.value)}
            className="w-full rounded-lg border border-slate-300 px-2.5 py-2"
          />
        </div>

        <div className="flex flex-col justify-end gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2 text-slate-700">
            <input
              type="checkbox"
              checked={includeDryRun}
              onChange={(e) => setIncludeDryRun(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-300"
            />
            <span>Bao gồm bài mô phỏng (include_dry_run)</span>
          </label>
          {(fromLocal || toLocal) && (
            <button
              type="button"
              onClick={() => {
                setFromLocal('');
                setToLocal('');
              }}
              className="self-start text-[11px] font-medium text-slate-500 underline hover:text-slate-800"
            >
              Xóa bộ lọc thời gian
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {errorMsg}
        </div>
      )}
      {feedback && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {feedback}
        </div>
      )}

      {/* Deprecated metrics alert */}
      {summary && summary.deprecated_metrics.length > 0 && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          <div>
            <div className="font-semibold">
              Cảnh báo metric Insights không còn hợp lệ (deprecated_metrics)
            </div>
            <p className="mt-1">
              Meta Graph API báo lỗi cho các metric:{' '}
              <code className="rounded bg-amber-100 px-1.5 py-0.5 font-mono font-semibold">
                {summary.deprecated_metrics.join(', ')}
              </code>
              . Vui lòng cập nhật lại <code className="font-mono">configured_insight_metrics</code>{' '}
              trong cấu hình Page hoặc đối chiếu tài liệu Meta mới nhất.
            </p>
          </div>
        </div>
      )}

      {/* Summary Cards */}
      {summary && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
              <BarChart3 className="h-3.5 w-3.5" />
              Bài đang theo dõi
            </div>
            <div className="mt-1.5 text-2xl font-bold text-slate-900">
              {summary.total_posts_tracked.toLocaleString('vi-VN')}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">
              {summary.total_snapshots.toLocaleString('vi-VN')} snapshot
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="text-xs font-medium text-slate-500">Tổng Reactions</div>
            <div className="mt-1.5 text-2xl font-bold text-slate-900">
              {summary.total_reactions.toLocaleString('vi-VN')}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="text-xs font-medium text-slate-500">Tổng Comments</div>
            <div className="mt-1.5 text-2xl font-bold text-slate-900">
              {summary.total_comments.toLocaleString('vi-VN')}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="text-xs font-medium text-slate-500">Tổng Shares</div>
            <div className="mt-1.5 text-2xl font-bold text-slate-900">
              {summary.total_shares.toLocaleString('vi-VN')}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
              <TrendingUp className="h-3.5 w-3.5" />
              Tổng Reach
            </div>
            <div className="mt-1.5 text-2xl font-bold text-slate-900">
              {summary.total_reach.toLocaleString('vi-VN')}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">
              Mới nhất: {formatDateTime(summary.latest_fetched_at)}
            </div>
          </div>
        </div>
      )}

      {/* Tracked Posts Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-3 text-xs">
          <div className="font-semibold text-slate-800">
            Danh sách bài viết đã thu thập Insights ({summaryData?.items.length ?? 0})
          </div>
          {summaryData?.page.configured_insight_metrics &&
            summaryData.page.configured_insight_metrics.length > 0 && (
              <div className="text-[11px] text-slate-500">
                Metrics cấu hình:{' '}
                <span className="font-mono text-slate-700">
                  {summaryData.page.configured_insight_metrics.join(', ')}
                </span>
              </div>
            )}
        </div>

        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 font-semibold text-slate-600">
              <tr>
                <th className="px-4 py-3">Facebook Post ID / Target</th>
                <th className="px-4 py-3 text-right">Reactions</th>
                <th className="px-4 py-3 text-right">Comments</th>
                <th className="px-4 py-3 text-right">Shares</th>
                <th className="px-4 py-3 text-right">Reach</th>
                <th className="px-4 py-3">Cập nhật gần nhất</th>
                <th className="px-4 py-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loadingSummary ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                    Đang tải thống kê Insights...
                  </td>
                </tr>
              ) : !summaryData || summaryData.items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                    Chưa có dữ liệu Insights nào cho Page và khoảng thời gian đã chọn.
                  </td>
                </tr>
              ) : (
                summaryData.items.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <div className="font-mono font-medium text-slate-900">
                        {item.fb_post_id || '—'}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                        <span className="font-mono">target: {item.post_target_id.slice(0, 8)}...</span>
                        {item.is_dry_run && <StatusBadge label="dry_run" tone="amber" />}
                        {item.deprecated_metrics.length > 0 && (
                          <StatusBadge
                            label={`Deprecated (${item.deprecated_metrics.length})`}
                            tone="amber"
                          />
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right font-semibold text-slate-900">
                      {item.reactions_count.toLocaleString('vi-VN')}
                    </td>
                    <td className="px-4 py-3 text-right font-semibold text-slate-900">
                      {item.comments_count.toLocaleString('vi-VN')}
                    </td>
                    <td className="px-4 py-3 text-right font-semibold text-slate-900">
                      {item.shares_count.toLocaleString('vi-VN')}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="font-semibold text-slate-900">
                        {item.reach_count !== null
                          ? item.reach_count.toLocaleString('vi-VN')
                          : '—'}
                      </div>
                      {item.reach_metric_name && (
                        <div className="font-mono text-[10px] text-slate-500">
                          {item.reach_metric_name}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-slate-600">{formatDateTime(item.fetched_at)}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setHistoryTargetId(item.post_target_id)}
                          className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <History className="h-3 w-3" />
                          Lịch sử
                        </button>
                        <button
                          type="button"
                          disabled={syncingTargetId === item.post_target_id}
                          onClick={() => void handleSyncTarget(item.post_target_id)}
                          className="inline-flex items-center gap-1 rounded border border-slate-900 bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                        >
                          <RefreshCw
                            className={`h-3 w-3 ${
                              syncingTargetId === item.post_target_id ? 'animate-spin' : ''
                            }`}
                          />
                          Đồng bộ Insights
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {historyTargetId && (
        <TargetInsightsModal
          targetId={historyTargetId}
          initialIncludeDryRun={includeDryRun}
          onClose={() => setHistoryTargetId(null)}
          onSyncQueued={(msg) => setFeedback(msg)}
        />
      )}
    </div>
  );
}
