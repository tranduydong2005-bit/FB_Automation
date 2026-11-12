import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { KeyRound, Laptop, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { formatDateTime, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { ApiError, authApi } from '../lib/api';
import type { SessionItem } from '../types/api';

export function SecurityPage() {
  const { user, clearLocalSession } = useAuth();
  const navigate = useNavigate();

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwdLoading, setPwdLoading] = useState(false);
  const [pwdMessage, setPwdMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const loadSessions = useCallback(async () => {
    setSessionsLoading(true);
    setSessionsError(null);
    try {
      const res = await authApi.listSessions();
      setSessions(res.data.items);
    } catch (err) {
      setSessionsError(
        err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không tải được danh sách phiên'
      );
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  async function handleChangePassword(e: FormEvent) {
    e.preventDefault();
    setPwdMessage(null);

    if (newPassword.length < 12) {
      setPwdMessage({ type: 'err', text: 'Mật khẩu mới phải có tối thiểu 12 ký tự.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwdMessage({ type: 'err', text: 'Mật khẩu xác nhận không khớp.' });
      return;
    }

    setPwdLoading(true);
    try {
      const res = await authApi.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPwdMessage({
        type: 'ok',
        text: `Đổi mật khẩu thành công (đã thu hồi ${res.data.revoked_sessions_count} phiên cũ).`,
      });
      await loadSessions();
    } catch (err) {
      setPwdMessage({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Đổi mật khẩu thất bại',
      });
    } finally {
      setPwdLoading(false);
    }
  }

  async function handleRevokeSession(session: SessionItem) {
    setActionBusy(session.id);
    try {
      await authApi.revokeSession(session.id);
      if (session.is_current) {
        clearLocalSession();
        navigate('/login', { replace: true });
        return;
      }
      await loadSessions();
    } catch (err) {
      setSessionsError(
        err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không thể thu hồi phiên'
      );
    } finally {
      setActionBusy(null);
    }
  }

  async function handleRevokeAll() {
    if (!window.confirm('Thu hồi toàn bộ phiên đăng nhập của bạn (bao gồm phiên hiện tại)?')) {
      return;
    }
    setActionBusy('all');
    try {
      await authApi.revokeAllSessions();
      clearLocalSession();
      navigate('/login', { replace: true });
    } catch (err) {
      setSessionsError(
        err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không thể thu hồi tất cả phiên'
      );
      setActionBusy(null);
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div>
        <h1 className="text-xl font-bold text-slate-900">Bảo mật & Quản lý phiên</h1>
        <p className="mt-1 text-sm text-slate-600">
          Tài khoản <span className="font-medium text-slate-900">{user?.email}</span> — đổi mật khẩu cá nhân và kiểm soát các phiên đang đăng nhập.
        </p>
      </div>

      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="mb-4 flex items-center gap-2">
          <KeyRound className="h-5 w-5 text-slate-700" />
          <h2 className="text-base font-semibold text-slate-900">Đổi mật khẩu</h2>
        </div>

        {pwdMessage && (
          <div
            className={`mb-4 rounded-lg border px-3 py-2 text-sm ${
              pwdMessage.type === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            {pwdMessage.text}
          </div>
        )}

        <form onSubmit={handleChangePassword} className="grid gap-4 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">Mật khẩu hiện tại</label>
            <input
              type="password"
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">
              Mật khẩu mới (tối thiểu 12 ký tự)
            </label>
            <input
              type="password"
              required
              minLength={12}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">Nhập lại mật khẩu mới</label>
            <input
              type="password"
              required
              minLength={12}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
            />
          </div>
          <div className="sm:col-span-3">
            <button
              type="submit"
              disabled={pwdLoading}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60"
            >
              {pwdLoading ? 'Đang cập nhật...' : 'Cập nhật mật khẩu'}
            </button>
          </div>
        </form>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Laptop className="h-5 w-5 text-slate-700" />
            <h2 className="text-base font-semibold text-slate-900">Phiên đăng nhập đang hoạt động</h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadSessions()}
              disabled={sessionsLoading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${sessionsLoading ? 'animate-spin' : ''}`} />
              Làm mới
            </button>
            <button
              type="button"
              onClick={handleRevokeAll}
              disabled={actionBusy !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-60"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              Thu hồi tất cả phiên
            </button>
          </div>
        </div>

        {sessionsError && (
          <div className="mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
            {sessionsError}
          </div>
        )}

        {sessionsLoading ? (
          <div className="py-6 text-center text-sm text-slate-500">Đang tải danh sách phiên...</div>
        ) : sessions.length === 0 ? (
          <div className="py-6 text-center text-sm text-slate-500">Không có phiên hoạt động.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-semibold text-slate-500">
                  <th className="py-2 pr-3">Trạng thái</th>
                  <th className="py-2 pr-3">IP</th>
                  <th className="py-2 pr-3">Thiết bị / User-Agent</th>
                  <th className="py-2 pr-3">Hoạt động gần nhất</th>
                  <th className="py-2 pr-3">Hết hạn</th>
                  <th className="py-2 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sessions.map((s) => (
                  <tr key={s.id}>
                    <td className="py-2.5 pr-3">
                      {s.is_current ? (
                        <StatusBadge label="Phiên hiện tại" tone="green" />
                      ) : (
                        <StatusBadge label="Đang hoạt động" tone="slate" />
                      )}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs text-slate-700">{s.ip || '—'}</td>
                    <td className="max-w-xs truncate py-2.5 pr-3 text-xs text-slate-600" title={s.user_agent || ''}>
                      {s.user_agent || '—'}
                    </td>
                    <td className="py-2.5 pr-3 text-xs text-slate-600">
                      {formatDateTime(s.last_activity_at)}
                    </td>
                    <td className="py-2.5 pr-3 text-xs text-slate-600">
                      {formatDateTime(s.expires_at)}
                    </td>
                    <td className="py-2.5 text-right">
                      <button
                        type="button"
                        disabled={actionBusy !== null}
                        onClick={() => void handleRevokeSession(s)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Thu hồi
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
