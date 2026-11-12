import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Link2, RefreshCw, Unplug } from 'lucide-react';
import { formatDateTime, getTokenStatusBadge, StatusBadge } from '../components/StatusBadge';
import { ApiError, oauthApi } from '../lib/api';
import type { ConnectedAccount } from '../types/api';

export function ConnectedAccountsPage() {
  const [accounts, setAccounts] = useState<ConnectedAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadAccounts = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await oauthApi.listConnectedAccounts();
      setAccounts(res.data.items);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError
          ? `[${err.code}] ${err.message}`
          : 'Không tải được danh sách tài khoản Facebook'
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  async function handleConnectFacebook() {
    setConnecting(true);
    setErrorMsg(null);
    try {
      const res = await oauthApi.getFacebookUrl();
      window.location.assign(res.data.url);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError
          ? `[${err.code}] ${err.message}`
          : 'Không khởi tạo được liên kết OAuth Facebook'
      );
      setConnecting(false);
    }
  }

  async function handleSync(account: ConnectedAccount) {
    setBusyId(account.id);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await oauthApi.syncConnectedAccount(account.id);
      const summary = res.data.sync_summary;
      setFeedback(
        `Đã đồng bộ ${account.fb_user_name}: cập nhật/thêm ${summary.upserted_count ?? 0} Page, thu hồi ${summary.revoked_count ?? 0} Page.`
      );
      await loadAccounts();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError
          ? `[${err.code}] ${err.message}`
          : 'Đồng bộ tài khoản Facebook thất bại'
      );
    } finally {
      setBusyId(null);
    }
  }

  async function handleDisconnect(account: ConnectedAccount) {
    if (
      !window.confirm(
        `Ngắt kết nối tài khoản "${account.fb_user_name}"? Toàn bộ Page phụ thuộc sẽ chuyển sang revoked và tắt auto-post.`
      )
    ) {
      return;
    }
    setBusyId(account.id);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await oauthApi.disconnectConnectedAccount(account.id);
      setFeedback(
        `Đã ngắt kết nối ${account.fb_user_name} (revoked ${res.data.revoked_pages_count} Page).`
      );
      await loadAccounts();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError
          ? `[${err.code}] ${err.message}`
          : 'Ngắt kết nối tài khoản thất bại'
      );
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Tài khoản Facebook & OAuth</h1>
          <p className="mt-1 text-sm text-slate-600">
            Chỉ Admin được kết nối OAuth (Facebook Login for Business), đồng bộ danh sách Page và ngắt kết nối tài khoản chính.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadAccounts()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
          <button
            type="button"
            onClick={() => void handleConnectFacebook()}
            disabled={connecting}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            <Link2 className="h-3.5 w-3.5" />
            {connecting ? 'Đang chuyển tới Meta...' : 'Kết nối tài khoản Facebook'}
            <ExternalLink className="h-3 w-3 opacity-80" />
          </button>
        </div>
      </div>

      <div className="rounded-lg border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-xs text-sky-900">
        Lưu ý cấu hình Meta OAuth Redirect URI: để chuyển hướng trực tiếp về giao diện SPA, đặt{' '}
        <code className="rounded bg-sky-100 px-1 py-0.5 font-mono">
          FB_OAUTH_REDIRECT_URI=http://localhost:5173/oauth/facebook/callback
        </code>{' '}
        (trùng với Redirect URI trong Meta App Dashboard). Giao diện sẽ tự chuyển tiếp <code className="font-mono">code</code> &{' '}
        <code className="font-mono">state</code> về Backend API kèm phiên Admin hiện tại.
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

      {loading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Đang tải danh sách tài khoản Facebook...
        </div>
      ) : accounts.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
          Chưa có tài khoản Facebook nào được kết nối. Hãy nhấn &quot;Kết nối tài khoản Facebook&quot; khi đã cấu hình App Meta.
        </div>
      ) : (
        <div className="grid gap-4">
          {accounts.map((acc) => {
            const badge = getTokenStatusBadge(acc.token_status);
            const busy = busyId === acc.id;
            return (
              <div
                key={acc.id}
                className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-base font-semibold text-slate-900">
                        {acc.fb_user_name}
                      </h2>
                      <StatusBadge label={badge.label} tone={badge.tone} />
                      <StatusBadge
                        label={`Mode: ${acc.login_mode}`}
                        tone="blue"
                      />
                    </div>
                    <div className="font-mono text-xs text-slate-500">
                      FB User ID: {acc.fb_user_id}
                      {acc.login_config_id ? ` • Config ID: ${acc.login_config_id}` : ''}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy || acc.token_status === 'revoked'}
                      onClick={() => void handleSync(acc)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                      Đồng bộ lại
                    </button>
                    <button
                      type="button"
                      disabled={busy || acc.token_status === 'revoked'}
                      onClick={() => void handleDisconnect(acc)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                    >
                      <Unplug className="h-3.5 w-3.5" />
                      Ngắt kết nối
                    </button>
                  </div>
                </div>

                <div className="mt-4 grid gap-3 border-t border-slate-100 pt-3 text-xs text-slate-600 sm:grid-cols-4">
                  <div>
                    <div className="text-slate-400">Số Page</div>
                    <div className="font-medium text-slate-800">
                      {acc.active_pages_count ?? 0} hoạt động / {acc.total_pages_count ?? 0} tổng
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Token hết hạn</div>
                    <div className="font-medium text-slate-800">
                      {formatDateTime(acc.token_expires_at)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Data access hết hạn</div>
                    <div className="font-medium text-slate-800">
                      {formatDateTime(acc.data_access_expires_at)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Đồng bộ gần nhất</div>
                    <div className="font-medium text-slate-800">
                      {formatDateTime(acc.last_synced_at)}
                    </div>
                  </div>
                </div>

                {(acc.granted_scopes.length > 0 || acc.declined_scopes.length > 0) && (
                  <div className="mt-3 flex flex-wrap gap-1.5 text-[11px]">
                    {acc.granted_scopes.map((s) => (
                      <span
                        key={s}
                        className="rounded bg-emerald-50 px-2 py-0.5 font-mono text-emerald-700"
                      >
                        +{s}
                      </span>
                    ))}
                    {acc.declined_scopes.map((s) => (
                      <span
                        key={s}
                        className="rounded bg-rose-50 px-2 py-0.5 font-mono text-rose-700"
                      >
                        -{s}
                      </span>
                    ))}
                  </div>
                )}

                {(acc.reauth_reason || acc.reauth_instructions) && (
                  <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    {acc.reauth_reason && <div className="font-semibold">{acc.reauth_reason}</div>}
                    {acc.reauth_instructions && <div className="mt-0.5">{acc.reauth_instructions}</div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
