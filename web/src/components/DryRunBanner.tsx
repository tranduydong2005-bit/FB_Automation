import { AlertTriangle, ShieldCheck } from 'lucide-react';

export function DryRunBanner({ dryRun }: { dryRun: boolean | null }) {
  if (dryRun === null) {
    return (
      <div className="border-b border-slate-200 bg-slate-100 px-4 py-2 text-xs text-slate-600">
        Đang xác nhận trạng thái DRY_RUN / LIVE từ máy chủ...
      </div>
    );
  }

  if (dryRun) {
    return (
      <div className="flex items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
        <div className="flex items-center gap-2 font-medium">
          <ShieldCheck className="h-4 w-4 shrink-0 text-amber-600" />
          <span>
            <strong className="font-semibold">CHẾ ĐỘ MÔ PHỎNG (DRY_RUN = true)</strong> — Mọi thao tác đăng bài thật/hủy trên Facebook Graph API đều bị khóa an toàn ở tầng server.
          </span>
        </div>
        <span className="hidden rounded bg-amber-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-800 sm:inline-block">
          DRY_RUN
        </span>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-between gap-3 border-b border-rose-300 bg-rose-600 px-4 py-2 text-xs text-white">
      <div className="flex items-center gap-2 font-medium">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span>
          <strong className="font-semibold">CHẾ ĐỘ ĐĂNG THẬT (LIVE)</strong> — Hệ thống đang kết nối Facebook Graph API thật; hãy kiểm tra kỹ Page và lịch trước khi thực hiện thao tác.
        </span>
      </div>
      <span className="hidden rounded bg-rose-800 px-2 py-0.5 font-mono text-[11px] font-semibold text-white sm:inline-block">
        LIVE
      </span>
    </div>
  );
}
