import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Eye, History, RefreshCw, X } from 'lucide-react';
import {
  formatApiError,
  loadAllPagesCatalog,
  vnDatetimeLocalToIsoOffset,
} from '../components/PostFormHelpers';
import { formatDateTime } from '../components/StatusBadge';
import { auditLogsApi, usersApi } from '../lib/api';
import type { AuditLogDto, FbPage, ManagedUserDto } from '../types/api';

const COMMON_AUDIT_ACTIONS = [
  'USER_LOGIN_SUCCEEDED',
  'USER_LOGIN_FAILED',
  'USER_CREATED',
  'USER_UPDATED',
  'USER_UNLOCKED',
  'USER_PAGE_PERMISSIONS_UPDATED',
  'USER_SESSIONS_REVOKED_BY_ADMIN',
  'POST_CREATED',
  'POST_PUBLISHED',
  'POST_SCHEDULED',
  'BULK_POST_CREATED',
  'RECURRING_SCHEDULE_CREATED',
  'POST_TARGET_INSIGHTS_SYNC_QUEUED',
  'ALERT_RESOLVED',
];

export function AuditLogsPage() {
  const [logs, setLogs] = useState<AuditLogDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  const [pages, setPages] = useState<FbPage[]>([]);
  const [users, setUsers] = useState<ManagedUserDto[]>([]);

  // Filters
  const [userIdFilter, setUserIdFilter] = useState('');
  const [pageIdFilter, setPageIdFilter] = useState('');
  const [actionInput, setActionInput] = useState('');
  const [appliedAction, setAppliedAction] = useState('');
  const [fromLocal, setFromLocal] = useState('');
  const [toLocal, setToLocal] = useState('');

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedLog, setSelectedLog] = useState<AuditLogDto | null>(null);

  useEffect(() => {
    void Promise.all([
      loadAllPagesCatalog().then(setPages).catch(() => {}),
      usersApi
        .list({ limit: 100 })
        .then((res) => setUsers(res.data.items))
        .catch(() => {}),
    ]);
  }, []);

  const userById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);
  const pageById = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);

  const loadLogs = useCallback(
    async (cursor?: string | null) => {
      const fromIso = fromLocal ? vnDatetimeLocalToIsoOffset(fromLocal) : undefined;
      const toIso = toLocal ? vnDatetimeLocalToIsoOffset(toLocal) : undefined;
      if (fromIso && toIso && Date.parse(fromIso) > Date.parse(toIso)) {
        setErrorMsg('Thời gian kết thúc (to) phải lớn hơn hoặc bằng thời gian bắt đầu (from).');
        return;
      }

      const isMore = Boolean(cursor);
      if (isMore) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);

      try {
        const res = await auditLogsApi.list({
          limit: 20,
          cursor: cursor || undefined,
          user_id: userIdFilter || undefined,
          page_id: pageIdFilter || undefined,
          action: appliedAction || undefined,
          from: fromIso,
          to: toIso,
        });
        setLogs((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        setErrorMsg(formatApiError(err, 'Không tải được nhật ký Audit Logs'));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [userIdFilter, pageIdFilter, appliedAction, fromLocal, toLocal]
  );

  useEffect(() => {
    void loadLogs(null);
  }, [loadLogs]);

  function handleApplyFilterForm(e: FormEvent) {
    e.preventDefault();
    setAppliedAction(actionInput.trim());
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Nhật ký kiểm toán (Audit Logs)</h1>
          <p className="text-sm text-slate-600">
            Tra cứu lịch sử thao tác quản trị, đăng bài, phân quyền và xử lý cảnh báo (metadata đã
            được che thông tin nhạy cảm).
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadLogs(null)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Làm mới
        </button>
      </div>

      {/* Filters */}
      <form
        onSubmit={handleApplyFilterForm}
        className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-4 text-xs sm:grid-cols-2 lg:grid-cols-6"
      >
        <div>
          <label className="mb-1 block font-medium text-slate-700">Người thực hiện</label>
          <select
            value={userIdFilter}
            onChange={(e) => setUserIdFilter(e.target.value)}
            className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2"
          >
            <option value="">Tất cả người dùng</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.full_name} ({u.email})
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-1 block font-medium text-slate-700">Page liên quan</label>
          <select
            value={pageIdFilter}
            onChange={(e) => setPageIdFilter(e.target.value)}
            className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2"
          >
            <option value="">Tất cả Page</option>
            {pages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.page_name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-1 block font-medium text-slate-700">Hành động (action)</label>
          <input
            type="text"
            list="audit-action-suggestions"
            value={actionInput}
            onChange={(e) => setActionInput(e.target.value)}
            placeholder="VD: USER_CREATED"
            className="w-full rounded-md border border-slate-300 px-2.5 py-2"
          />
          <datalist id="audit-action-suggestions">
            {COMMON_AUDIT_ACTIONS.map((a) => (
              <option key={a} value={a} />
            ))}
          </datalist>
        </div>

        <div>
          <label className="mb-1 block font-medium text-slate-700">Từ thời điểm</label>
          <input
            type="datetime-local"
            value={fromLocal}
            onChange={(e) => setFromLocal(e.target.value)}
            className="w-full rounded-md border border-slate-300 px-2.5 py-2"
          />
        </div>

        <div>
          <label className="mb-1 block font-medium text-slate-700">Đến thời điểm</label>
          <input
            type="datetime-local"
            value={toLocal}
            onChange={(e) => setToLocal(e.target.value)}
            className="w-full rounded-md border border-slate-300 px-2.5 py-2"
          />
        </div>

        <div className="flex items-end gap-2">
          <button
            type="submit"
            className="rounded-md bg-slate-900 px-3.5 py-2 font-semibold text-white hover:bg-slate-800"
          >
            Lọc
          </button>
          <button
            type="button"
            onClick={() => {
              setUserIdFilter('');
              setPageIdFilter('');
              setActionInput('');
              setAppliedAction('');
              setFromLocal('');
              setToLocal('');
            }}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-2 font-medium text-slate-700 hover:bg-slate-50"
          >
            Đặt lại
          </button>
        </div>
      </form>

      {errorMsg && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {errorMsg}
        </div>
      )}

      {/* Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 font-semibold text-slate-600">
              <tr>
                <th className="px-4 py-3">Thời gian</th>
                <th className="px-4 py-3">Action & Entity</th>
                <th className="px-4 py-3">Người dùng / Page</th>
                <th className="px-4 py-3">IP & User Agent</th>
                <th className="px-4 py-3">Metadata</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    Đang tải Audit Logs...
                  </td>
                </tr>
              ) : logs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    Không có bản ghi Audit Log nào phù hợp bộ lọc.
                  </td>
                </tr>
              ) : (
                logs.map((log) => {
                  const actor = log.user_id ? userById.get(log.user_id) : undefined;
                  const page = log.page_id ? pageById.get(log.page_id) : undefined;
                  const metaPreview = JSON.stringify(log.metadata ?? {});

                  return (
                    <tr key={log.id} className="align-top hover:bg-slate-50/70">
                      <td className="whitespace-nowrap px-4 py-3 text-slate-700">
                        <div className="font-medium">{formatDateTime(log.created_at)}</div>
                        <div className="font-mono text-[10px] text-slate-400">#{log.id}</div>
                      </td>
                      <td className="px-4 py-3">
                        <span className="inline-block rounded bg-slate-100 px-2 py-0.5 font-mono font-semibold text-slate-900">
                          {log.action}
                        </span>
                        <div className="mt-1 text-[11px] text-slate-500">
                          {log.entity_type}
                          {log.entity_id ? `: ${log.entity_id}` : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-700">
                        <div>
                          <span className="text-slate-500">User: </span>
                          {actor ? (
                            <span className="font-medium">{actor.email}</span>
                          ) : (
                            <span className="font-mono text-[11px]">{log.user_id || 'System'}</span>
                          )}
                        </div>
                        {log.page_id && (
                          <div className="mt-0.5">
                            <span className="text-slate-500">Page: </span>
                            {page ? (
                              <span className="font-medium">{page.page_name}</span>
                            ) : (
                              <span className="font-mono text-[11px]">{log.page_id}</span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-[11px] text-slate-600">
                        <div className="font-mono">{log.ip_address || '—'}</div>
                        <div className="mt-0.5 max-w-[200px] truncate" title={log.user_agent || ''}>
                          {log.user_agent || '—'}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-start gap-2">
                          <code className="max-w-xs truncate rounded bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-700">
                            {metaPreview}
                          </code>
                          <button
                            type="button"
                            onClick={() => setSelectedLog(log)}
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Eye className="h-3 w-3" />
                            JSON
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {nextCursor && (
          <div className="border-t border-slate-200 bg-slate-50 px-4 py-3 text-center">
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void loadLogs(nextCursor)}
              className="rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {loadingMore ? 'Đang tải thêm...' : 'Tải thêm'}
            </button>
          </div>
        )}
      </div>

      {/* Metadata Detail Modal */}
      {selectedLog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-2xl rounded-xl bg-white p-5 shadow-xl text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-slate-700" />
                <h3 className="text-base font-semibold text-slate-900">
                  Chi tiết Audit Log #{selectedLog.id}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedLog(null)}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3">
              <div className="grid grid-cols-1 gap-2 rounded-lg bg-slate-50 p-3 sm:grid-cols-2">
                <div>
                  <strong>Action:</strong> <span className="font-mono">{selectedLog.action}</span>
                </div>
                <div>
                  <strong>Thời gian:</strong> {formatDateTime(selectedLog.created_at)}
                </div>
                <div>
                  <strong>Entity:</strong> {selectedLog.entity_type} ({selectedLog.entity_id || '—'})
                </div>
                <div>
                  <strong>IP:</strong> <span className="font-mono">{selectedLog.ip_address || '—'}</span>
                </div>
                <div className="sm:col-span-2">
                  <strong>User-Agent:</strong>{' '}
                  <span className="break-all text-slate-700">{selectedLog.user_agent || '—'}</span>
                </div>
              </div>

              <div>
                <div className="mb-1 font-semibold text-slate-700">Metadata JSON</div>
                <pre className="max-h-72 overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-3 font-mono text-[11px] text-slate-100">
                  {JSON.stringify(selectedLog.metadata ?? {}, null, 2)}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
