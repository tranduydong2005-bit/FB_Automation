const TONE_CLASSES: Record<'green' | 'amber' | 'red' | 'slate' | 'blue', string> = {
  green: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20',
  amber: 'bg-amber-50 text-amber-800 ring-amber-600/20',
  red: 'bg-rose-50 text-rose-700 ring-rose-600/20',
  slate: 'bg-slate-100 text-slate-700 ring-slate-500/20',
  blue: 'bg-sky-50 text-sky-700 ring-sky-600/20',
};

export function StatusBadge({
  label,
  tone = 'slate',
}: {
  label: string;
  tone?: 'green' | 'amber' | 'red' | 'slate' | 'blue';
}) {
  return (
    <span
      className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${TONE_CLASSES[tone]}`}
    >
      {label}
    </span>
  );
}

export function getPageStatusBadge(status: string): {
  label: string;
  tone: 'green' | 'amber' | 'red' | 'slate';
} {
  switch (status) {
    case 'active':
      return { label: 'Hoạt động (active)', tone: 'green' };
    case 'paused':
      return { label: 'Tạm dừng (paused)', tone: 'amber' };
    case 'reauth_required':
      return { label: 'Cần xác thực lại', tone: 'red' };
    case 'revoked':
      return { label: 'Đã thu hồi (revoked)', tone: 'red' };
    default:
      return { label: status, tone: 'slate' };
  }
}

export function getTokenStatusBadge(tokenStatus: string): {
  label: string;
  tone: 'green' | 'amber' | 'red' | 'slate';
} {
  switch (tokenStatus) {
    case 'valid':
      return { label: 'Token hợp lệ', tone: 'green' };
    case 'expiring_soon':
      return { label: 'Sắp hết hạn', tone: 'amber' };
    case 'reauth_required':
      return { label: 'Cần Reauth', tone: 'red' };
    case 'revoked':
      return { label: 'Token bị thu hồi', tone: 'red' };
    default:
      return { label: tokenStatus, tone: 'slate' };
  }
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return new Intl.DateTimeFormat('vi-VN', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'Asia/Ho_Chi_Minh',
  }).format(dt);
}
