import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bell, CheckCircle2, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { formatApiError, loadAllPagesCatalog } from '../components/PostFormHelpers';
import { formatDateTime, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { alertsApi } from '../lib/api';
import type { AlertSeverity, AlertType, FbPage, SystemAlertDto } from '../types/api';

const ALERT_TYPE_OPTIONS: AlertType[] = [
  'REAUTH_REQUIRED',
  'PAGE_PAUSED_368',
  'PAGE_REVOKED',
  'RATE_LIMIT_BUC_80001',
  'STUCK_POST_UNCONFIRMED',
  'INSIGHT_METRIC_DEPRECATED',
];

function getSeverityBadge(severity: AlertSeverity): {
  label: string;
  tone: 'blue' | 'amber' | 'red';
} {
  switch (severity) {
    case 'critical':
      return { label: 'critical', tone: 'red' };
    case 'warning':
      return { label: 'warning', tone: 'amber' };
    default:
      return { label: 'info', tone: 'blue' };
  }
}

export function AlertsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';

  const [alerts, setAlerts] = useState<SystemAlertDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  const [pages, setPages] = useState<FbPage[]>([]);

  // Filters
  const [resolvedFilter, setResolvedFilter] = useState<'all' | 'false' | 'true'>('false');
  const [severityFilter, setSeverityFilter] = useState<'' | AlertSeverity>('');
  const [typeFilter, setTypeFilter] = useState<'' | AlertType>('');
  const [pageFilter, setPageFilter] = useState('');

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Resolve modal (Admin only)
  const [resolvingAlert, setResolvingAlert] = useState<SystemAlertDto | null>(null);
  const [resolutionNote, setResolutionNote] = useState('');
  const [submittingResolve, setSubmittingResolve] = useState(false);

  useEffect(() => {
    void loadAllPagesCatalog()
      .then(setPages)
      .catch(() => {
        // Không làm gián đoạn tải alerts nếu danh sách Page chưa sẵn sàng
      });
  }, []);

  const loadAlerts = useCallback(
    async (cursor?: string | null) => {
      const isMore = Boolean(cursor);
      if (isMore) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);

      try {
        const res = await alertsApi.list({
          limit: 20,
          cursor: cursor || undefined,
          resolved: resolvedFilter === 'all' ? undefined : resolvedFilter === 'true',
          severity: severityFilter || undefined,
          alert_type: typeFilter || undefined,
          page_id: pageFilter || undefined,
        });
        setAlerts((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        setErrorMsg(formatApiError(err, 'Không tải được danh sách cảnh báo vận hành'));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [resolvedFilter, severityFilter, typeFilter, pageFilter]
  );

  useEffect(() => {
    void loadAlerts(null);
  }, [loadAlerts]);

  async function handleResolveSubmit(e: FormEvent) {
    e.preventDefault();
    if (!isAdmin || !resolvingAlert) return;

    setErrorMsg(null);
    setFeedback(null);
    setSubmittingResolve(true);
    try {
      await alertsApi.resolve(resolvingAlert.id, resolutionNote);
      setFeedback(`Đã xử lý cảnh báo "${resolvingAlert.title}".`);
      setResolvingAlert(null);
      setResolutionNote('');
      await loadAlerts(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể xử lý cảnh báo'));
    } finally {
      setSubmittingResolve(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Cảnh báo vận hành</h1>
          <p className="text-sm text-slate-600">
            Theo dõi sự cố token, Page tạm dừng (code 368), giới hạn BUC, bài cần đối soát và metric
            deprecated.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadAlerts(null)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Làm mới
        </button>
      </div>

      {/* Filters */}
      <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
        <select
          value={resolvedFilter}
          onChange={(e) => setResolvedFilter(e.target.value as 'all' | 'false' | 'true')}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-2"
        >
          <option value="false">Chưa xử lý (unresolved)</option>
          <option value="true">Đã xử lý (resolved)</option>
          <option value="all">Tất cả trạng thái</option>
        </select>

        <select
          value={severityFilter}
          onChange={(e) => setSeverityFilter(e.target.value as '' | AlertSeverity)}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-2"
        >
          <option value="">Tất cả mức độ (severity)</option>
          <option value="critical">critical</option>
          <option value="warning">warning</option>
          <option value="info">info</option>
        </select>

        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as '' | AlertType)}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-2"
        >
          <option value="">Tất cả loại cảnh báo</option>
          {ALERT_TYPE_OPTIONS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>

        <select
          value={pageFilter}
          onChange={(e) => setPageFilter(e.target.value)}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-2"
        >
          <option value="">Tất cả Page</option>
          {pages.map((p) => (
            <option key={p.id} value={p.id}>
              {p.page_name}
            </option>
          ))}
        </select>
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

      {/* Alert Cards */}
      {loading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
          Đang tải danh sách cảnh báo...
        </div>
      ) : alerts.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
          <Bell className="mx-auto mb-2 h-6 w-6 text-slate-400" />
          Không có cảnh báo nào phù hợp bộ lọc.
        </div>
      ) : (
        <div className="space-y-3">
          {alerts.map((alert) => {
            const sev = getSeverityBadge(alert.severity);
            return (
              <div
                key={alert.id}
                className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-4 shadow-xs text-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <ShieldAlert className="h-4 w-4 text-slate-700" />
                      <h3 className="text-sm font-semibold text-slate-900">{alert.title}</h3>
                      <StatusBadge label={sev.label} tone={sev.tone} />
                      <StatusBadge label={alert.alert_type} tone="slate" />
                      {alert.is_resolved ? (
                        <StatusBadge label="Đã xử lý" tone="green" />
                      ) : (
                        <StatusBadge label="Chưa xử lý" tone="amber" />
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      <span>Tạo lúc: {formatDateTime(alert.created_at)}</span>
                      {alert.page_name && (
                        <span>
                          {' '}
                          · Page: <strong className="text-slate-700">{alert.page_name}</strong>
                        </span>
                      )}
                      {alert.is_resolved && alert.resolved_at && (
                        <span> · Đóng lúc: {formatDateTime(alert.resolved_at)}</span>
                      )}
                    </div>
                  </div>

                  {isAdmin && !alert.is_resolved && (
                    <button
                      type="button"
                      onClick={() => {
                        setResolutionNote('');
                        setResolvingAlert(alert);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Xử lý cảnh báo
                    </button>
                  )}
                </div>

                <p className="text-slate-700">{alert.message}</p>

                {alert.action_instructions && (
                  <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sky-900">
                    <span className="font-semibold">Hướng dẫn xử lý: </span>
                    {alert.action_instructions}
                  </div>
                )}
              </div>
            );
          })}

          {nextCursor && (
            <div className="pt-2 text-center">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void loadAlerts(nextCursor)}
                className="rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {loadingMore ? 'Đang tải thêm...' : 'Tải thêm cảnh báo'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Resolve Modal (Admin only) */}
      {isAdmin && resolvingAlert && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleResolveSubmit}
            className="w-full max-w-md space-y-4 rounded-xl bg-white p-5 shadow-xl text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-base font-semibold text-slate-900">Đánh dấu đã xử lý cảnh báo</h3>
              <button
                type="button"
                onClick={() => setResolvingAlert(null)}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="rounded-lg bg-slate-50 p-3 text-slate-700">
              <div className="font-semibold text-slate-900">{resolvingAlert.title}</div>
              <div className="mt-1">{resolvingAlert.message}</div>
            </div>

            <div>
              <label className="mb-1 block font-medium text-slate-700">
                Ghi chú xử lý (resolution_note, tùy chọn)
              </label>
              <textarea
                rows={3}
                maxLength={500}
                value={resolutionNote}
                onChange={(e) => setResolutionNote(e.target.value)}
                placeholder="VD: Đã kết nối lại tài khoản Facebook và đồng bộ token Page..."
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-200 pt-3">
              <button
                type="button"
                onClick={() => setResolvingAlert(null)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 font-medium text-slate-700"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={submittingResolve}
                className="rounded-lg bg-slate-900 px-4 py-1.5 font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {submittingResolve ? 'Đang lưu...' : 'Xác nhận đã xử lý'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
