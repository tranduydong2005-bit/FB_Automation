import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw, TrendingUp, X } from 'lucide-react';
import { insightsApi } from '../lib/api';
import type { InsightSnapshotDto, PostTargetInsightsData } from '../types/api';
import { formatApiError } from './PostFormHelpers';
import { formatDateTime, StatusBadge } from './StatusBadge';

export function TargetInsightsModal({
  targetId,
  initialIncludeDryRun = false,
  canSync = true,
  onClose,
  onSyncQueued,
}: {
  targetId: string;
  initialIncludeDryRun?: boolean;
  canSync?: boolean;
  onClose: () => void;
  onSyncQueued?: (message: string) => void;
}) {
  const [targetInfo, setTargetInfo] = useState<PostTargetInsightsData['target'] | null>(null);
  const [snapshots, setSnapshots] = useState<InsightSnapshotDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [includeDryRun, setIncludeDryRun] = useState(initialIncludeDryRun);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const loadHistory = useCallback(
    async (cursor?: string | null) => {
      const isMore = Boolean(cursor);
      if (isMore) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);

      try {
        const res = await insightsApi.getTargetInsights(targetId, {
          limit: 20,
          cursor: cursor || undefined,
          include_dry_run: includeDryRun,
        });
        setTargetInfo(res.data.target);
        setSnapshots((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        setErrorMsg(formatApiError(err, 'Không tải được lịch sử Insights của bài viết'));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [targetId, includeDryRun]
  );

  useEffect(() => {
    void loadHistory(null);
  }, [loadHistory]);

  async function handleSync() {
    setErrorMsg(null);
    setFeedback(null);
    setSyncing(true);
    try {
      const res = await insightsApi.syncTarget(targetId);
      const msg = res.data.already_queued
        ? `Page đang có job đồng bộ Insights đang chờ xử lý (page_id=${res.data.page_id}).`
        : `Đã đẩy job thu thập Insights vào hàng đợi (job_id=${res.data.job_id || 'ok'}).`;
      setFeedback(msg);
      onSyncQueued?.(msg);
      await loadHistory(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể đồng bộ Insights'));
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col rounded-xl bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-slate-700" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Lịch sử Insights (Time-series)
              </h3>
              <p className="font-mono text-[11px] text-slate-500">
                target_id={targetId}
                {targetInfo?.fb_post_id ? ` · fb_post_id=${targetInfo.fb_post_id}` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-3">
              {targetInfo && (
                <span className="font-semibold text-slate-800">{targetInfo.page_name}</span>
              )}
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-700">
                <input
                  type="checkbox"
                  checked={includeDryRun}
                  onChange={(e) => setIncludeDryRun(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300"
                />
                <span>Bao gồm snapshot dry_run</span>
              </label>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void loadHistory(null)}
                disabled={loading}
                className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                Làm mới
              </button>
              {canSync && (
                <button
                  type="button"
                  disabled={syncing || (targetInfo !== null && targetInfo.status !== 'published')}
                  onClick={() => void handleSync()}
                  className="inline-flex items-center gap-1 rounded bg-slate-900 px-3 py-1.5 font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                  {syncing ? 'Đang xếp hàng...' : 'Đồng bộ Insights'}
                </button>
              )}
            </div>
          </div>

          {errorMsg && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-800">
              {errorMsg}
            </div>
          )}
          {feedback && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-800">
              {feedback}
            </div>
          )}

          <div className="overflow-hidden rounded-lg border border-slate-200">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 font-semibold text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">Thời điểm thu thập</th>
                  <th className="px-3 py-2.5 text-right">Reactions</th>
                  <th className="px-3 py-2.5 text-right">Comments</th>
                  <th className="px-3 py-2.5 text-right">Shares</th>
                  <th className="px-3 py-2.5 text-right">Reach / Metric</th>
                  <th className="px-3 py-2.5">Trạng thái metric</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                      Đang tải lịch sử snapshot...
                    </td>
                  </tr>
                ) : snapshots.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                      Chưa có dữ liệu snapshot nào cho target này.
                    </td>
                  </tr>
                ) : (
                  snapshots.map((snap) => (
                    <tr key={snap.id} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2.5 text-slate-800">
                        <div className="font-medium">{formatDateTime(snap.fetched_at)}</div>
                        {snap.is_dry_run && <StatusBadge label="dry_run" tone="amber" />}
                      </td>
                      <td className="px-3 py-2.5 text-right font-semibold text-slate-900">
                        {snap.reactions_count.toLocaleString('vi-VN')}
                      </td>
                      <td className="px-3 py-2.5 text-right font-semibold text-slate-900">
                        {snap.comments_count.toLocaleString('vi-VN')}
                      </td>
                      <td className="px-3 py-2.5 text-right font-semibold text-slate-900">
                        {snap.shares_count.toLocaleString('vi-VN')}
                      </td>
                      <td className="px-3 py-2.5 text-right text-slate-800">
                        <div className="font-semibold">
                          {snap.reach_count !== null
                            ? snap.reach_count.toLocaleString('vi-VN')
                            : '—'}
                        </div>
                        {snap.reach_metric_name && (
                          <div className="font-mono text-[10px] text-slate-500">
                            {snap.reach_metric_name}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        {snap.deprecated_metrics.length > 0 ? (
                          <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                            <AlertTriangle className="h-3 w-3" />
                            Deprecated: {snap.deprecated_metrics.join(', ')}
                          </span>
                        ) : (
                          <StatusBadge label="Hợp lệ" tone="green" />
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {nextCursor && (
            <div className="text-center">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void loadHistory(nextCursor)}
                className="rounded-lg border border-slate-300 bg-white px-4 py-1.5 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {loadingMore ? 'Đang tải thêm...' : 'Tải thêm snapshot'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
