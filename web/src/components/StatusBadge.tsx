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

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function getPostStatusBadge(status: string): {
  label: string;
  tone: 'green' | 'amber' | 'red' | 'slate' | 'blue';
} {
  switch (status) {
    case 'draft':
      return { label: 'Nháp (draft)', tone: 'slate' };
    case 'scheduled':
      return { label: 'Đã hẹn lịch', tone: 'blue' };
    case 'processing':
      return { label: 'Đang xử lý', tone: 'amber' };
    case 'completed':
      return { label: 'Hoàn thành', tone: 'green' };
    case 'partial_failed':
      return { label: 'Lỗi một phần', tone: 'amber' };
    case 'failed':
      return { label: 'Thất bại', tone: 'red' };
    case 'cancelled':
      return { label: 'Đã hủy', tone: 'slate' };
    default:
      return { label: status, tone: 'slate' };
  }
}

export function getPostTargetStatusBadge(status: string): {
  label: string;
  tone: 'green' | 'amber' | 'red' | 'slate' | 'blue';
} {
  switch (status) {
    case 'draft':
      return { label: 'draft', tone: 'slate' };
    case 'scheduled':
      return { label: 'scheduled (internal)', tone: 'blue' };
    case 'scheduled_on_fb':
      return { label: 'scheduled_on_fb', tone: 'blue' };
    case 'publishing':
      return { label: 'publishing', tone: 'amber' };
    case 'published':
      return { label: 'published', tone: 'green' };
    case 'failed_retryable':
      return { label: 'failed_retryable', tone: 'amber' };
    case 'failed':
      return { label: 'failed', tone: 'red' };
    case 'cancelled':
      return { label: 'cancelled', tone: 'slate' };
    default:
      return { label: status, tone: 'slate' };
  }
}

export function getPostTypeLabel(postType: string): string {
  switch (postType) {
    case 'text':
      return 'Văn bản (text)';
    case 'link':
      return 'Liên kết (link)';
    case 'photo':
      return '1 Ảnh (photo)';
    case 'multi_photo':
      return 'Nhiều ảnh (multi_photo)';
    case 'video':
      return 'Video';
    default:
      return postType;
  }
}
