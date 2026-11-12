import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { ApiError, oauthApi } from '../lib/api';
import type { ConnectedAccount, SyncSummary } from '../types/api';

export function OAuthCallbackPage() {
  const location = useLocation();
  const invokedRef = useRef(false);

  const [status, setStatus] = useState<'loading' | 'success' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [account, setAccount] = useState<ConnectedAccount | null>(null);
  const [syncSummary, setSyncSummary] = useState<SyncSummary | null>(null);

  useEffect(() => {
    if (invokedRef.current) return;
    invokedRef.current = true;

    if (!location.search || !location.search.includes('state=')) {
      setStatus('error');
      setErrorMsg('Thiếu tham số state từ Facebook OAuth callback.');
      return;
    }

    (async () => {
      try {
        const res = await oauthApi.completeCallback(location.search);
        setAccount(res.data.connected_account);
        setSyncSummary(res.data.sync_summary);
        setStatus('success');
      } catch (err) {
        setStatus('error');
        setErrorMsg(
          err instanceof ApiError
            ? `[${err.code}] ${err.message}`
            : 'Hoàn tất xác thực OAuth thất bại.'
        );
      }
    })();
  }, [location.search]);

  return (
    <div className="mx-auto max-w-xl py-8">
      <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
        {status === 'loading' && (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <Loader2 className="h-8 w-8 animate-spin text-slate-700" />
            <h1 className="text-base font-semibold text-slate-900">
              Đang xác thực kết nối Facebook OAuth...
            </h1>
            <p className="text-xs text-slate-500">
              Hệ thống đang đối chiếu state và đồng bộ danh sách Page từ Meta.
            </p>
          </div>
        )}

        {status === 'success' && (
          <div className="space-y-4">
            <div className="flex items-center gap-2.5 text-emerald-700">
              <CheckCircle2 className="h-6 w-6 shrink-0" />
              <h1 className="text-lg font-bold">Kết nối Facebook thành công</h1>
            </div>
            {account && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
                <div className="font-semibold text-slate-900">{account.fb_user_name}</div>
                <div className="font-mono text-xs text-slate-500">
                  FB User ID: {account.fb_user_id} • Trạng thái: {account.token_status}
                </div>
                {syncSummary && (
                  <div className="mt-2 text-xs text-slate-700">
                    Đồng bộ Page: +{syncSummary.upserted_count ?? 0} cập nhật/mới,{' '}
                    {syncSummary.revoked_count ?? 0} thu hồi.
                  </div>
                )}
              </div>
            )}
            <div className="flex gap-2">
              <Link
                to="/accounts"
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Về Tài khoản Facebook
              </Link>
              <Link
                to="/pages"
                className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Xem danh sách Pages
              </Link>
            </div>
          </div>
        )}

        {status === 'error' && (
          <div className="space-y-4">
            <div className="flex items-center gap-2.5 text-rose-700">
              <XCircle className="h-6 w-6 shrink-0" />
              <h1 className="text-lg font-bold">Kết nối Facebook thất bại</h1>
            </div>
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm text-rose-800">
              {errorMsg}
            </div>
            <Link
              to="/accounts"
              className="inline-block rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              Quay lại Tài khoản Facebook
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
