import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Check, Film, FolderKanban, Image as ImageIcon, RefreshCw, Search, Upload, X } from 'lucide-react';
import { ApiError, mediaApi, pageGroupsApi, pagesApi } from '../lib/api';
import type { FbPage, MediaAsset, PageGroup, PostTargetDto, PostType, QuotaToday } from '../types/api';
import { formatBytes, getPageStatusBadge, StatusBadge } from './StatusBadge';

export function buildFacebookPostUrl(
  target: Pick<PostTargetDto, 'fb_permalink_url' | 'fb_post_id' | 'fb_page_id'>,
  postType?: PostType
): string | null {
  if (target.fb_permalink_url) {
    return target.fb_permalink_url;
  }
  if (!target.fb_post_id) {
    return null;
  }
  if (postType === 'video' && !target.fb_post_id.includes('_') && target.fb_page_id) {
    return `https://www.facebook.com/${target.fb_page_id}/videos/${target.fb_post_id}`;
  }
  return `https://www.facebook.com/${target.fb_post_id}`;
}

export function formatApiError(err: unknown, fallback: string): string {
  if (!(err instanceof ApiError)) {
    return err instanceof Error ? err.message : fallback;
  }
  const base = `[${err.code}] ${err.message}`;
  if (!err.details || typeof err.details !== 'object') {
    return base;
  }
  const detailsObj = err.details as Record<string, unknown>;
  const extraParts: string[] = [];

  if (Array.isArray(detailsObj.issues) && detailsObj.issues.length > 0) {
    const issueSummary = detailsObj.issues
      .slice(0, 4)
      .map((item) => {
        if (!item || typeof item !== 'object') return String(item);
        const rec = item as Record<string, unknown>;
        const path = Array.isArray(rec.path) ? rec.path.join('.') : String(rec.path ?? '');
        const msg = String(rec.message ?? '');
        return path ? `${path}: ${msg}` : msg;
      })
      .join('; ');
    if (issueSummary) extraParts.push(issueSummary);
  }

  if (Array.isArray(detailsObj.pages) && detailsObj.pages.length > 0) {
    const pageSummary = detailsObj.pages
      .slice(0, 5)
      .map((p) => {
        if (!p || typeof p !== 'object') return String(p);
        const rec = p as Record<string, unknown>;
        return `${rec.page_name || rec.page_id || 'Page'}: ${rec.reason || rec.status || 'không hợp lệ'}`;
      })
      .join('; ');
    if (pageSummary) extraParts.push(pageSummary);
  }

  if (typeof detailsObj.post_id === 'string') {
    extraParts.push(`post_id=${detailsObj.post_id}`);
  }
  if (Array.isArray(detailsObj.blocked_pages) && detailsObj.blocked_pages.length > 0) {
    extraParts.push(`Page bị chặn: ${detailsObj.blocked_pages.length}`);
  }

  return extraParts.length > 0 ? `${base} — ${extraParts.join(' | ')}` : base;
}

export async function loadAllPagesCatalog(): Promise<FbPage[]> {
  const collected: FbPage[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i += 1) {
    const res = await pagesApi.list({ limit: 100, cursor });
    collected.push(...res.data.items);
    if (!res.data.pagination.has_more || !res.data.pagination.next_cursor) break;
    cursor = res.data.pagination.next_cursor;
  }
  return collected;
}

export async function loadAllPageGroupsCatalog(): Promise<PageGroup[]> {
  const collected: PageGroup[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i += 1) {
    const res = await pageGroupsApi.list({ limit: 100, cursor });
    collected.push(...res.data.items);
    if (!res.data.next_cursor) break;
    cursor = res.data.next_cursor;
  }
  return collected;
}

export async function loadReadyMediaCatalog(): Promise<MediaAsset[]> {
  const collected: MediaAsset[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 3; i += 1) {
    const res = await mediaApi.list({ limit: 100, status: 'ready', cursor });
    collected.push(...res.data.items);
    if (!res.data.next_cursor) break;
    cursor = res.data.next_cursor;
  }
  return collected;
}

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

export function toVnDatetimeLocalInput(date: Date): string {
  const vn = new Date(date.getTime() + VN_OFFSET_MS);
  const y = vn.getUTCFullYear();
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  const hh = String(vn.getUTCHours()).padStart(2, '0');
  const mm = String(vn.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${d}T${hh}:${mm}`;
}

export function vnDatetimeLocalToIsoOffset(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed}:00+07:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed}+07:00`;
  }
  return trimmed;
}

export function toVnTodayYmd(): string {
  return toVnDatetimeLocalInput(new Date()).slice(0, 10);
}

export function validatePostContentClient({
  postType,
  baseMessage,
  linkUrl,
  mediaAssetIds,
}: {
  postType: PostType;
  baseMessage: string;
  linkUrl: string;
  mediaAssetIds: string[];
}): string | null {
  const msg = baseMessage.trim();
  const link = linkUrl.trim();

  if (postType === 'text') {
    if (!msg) return 'Bài văn bản bắt buộc có nội dung.';
    if (link) return 'Bài văn bản không được kèm đường dẫn liên kết (hãy chọn loại Liên kết).';
    if (mediaAssetIds.length > 0) return 'Bài văn bản không đính kèm media.';
  } else if (postType === 'link') {
    if (!link) return 'Bài liên kết bắt buộc có đường dẫn URL.';
    if (mediaAssetIds.length > 0) return 'Bài liên kết không đính kèm media.';
  } else if (postType === 'photo') {
    if (link) return 'Bài 1 ảnh không dùng đường dẫn URL riêng.';
    if (mediaAssetIds.length !== 1) return 'Bài 1 ảnh phải chọn đúng 1 ảnh.';
  } else if (postType === 'multi_photo') {
    if (link) return 'Bài nhiều ảnh không dùng đường dẫn URL riêng.';
    if (mediaAssetIds.length < 2 || mediaAssetIds.length > 10) {
      return 'Bài nhiều ảnh cần chọn từ 2 đến 10 ảnh.';
    }
  } else if (postType === 'video') {
    if (link) return 'Bài video không dùng đường dẫn URL riêng.';
    if (mediaAssetIds.length !== 1) return 'Bài video phải chọn đúng 1 video.';
  }
  return null;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

export function MediaPickerSection({
  postType,
  selectedIds,
  mediaCatalog,
  loading,
  onRefresh,
  onChange,
}: {
  postType: PostType;
  selectedIds: string[];
  mediaCatalog: MediaAsset[];
  loading?: boolean;
  onRefresh: () => void;
  onChange: (nextIds: string[]) => void;
}) {
  const [search, setSearch] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const expectedMediaType =
    postType === 'video' ? 'video' : postType === 'photo' || postType === 'multi_photo' ? 'image' : null;

  const filteredMedia = useMemo(() => {
    const q = search.trim().toLowerCase();
    return mediaCatalog.filter((item) => {
      if (item.status !== 'ready') return false;
      if (expectedMediaType && item.media_type !== expectedMediaType) return false;
      if (!q) return true;
      const name = (item.original_filename || item.remote_url || item.id).toLowerCase();
      return name.includes(q);
    });
  }, [mediaCatalog, expectedMediaType, search]);

  if (!expectedMediaType) {
    return null;
  }

  const maxAllowed = postType === 'multi_photo' ? 10 : 1;
  const acceptAttr =
    postType === 'video' ? 'video/mp4,video/quicktime,video/webm' : 'image/jpeg,image/png,image/webp,image/gif';

  async function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;

    setUploadError(null);
    const maxBytes = postType === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    const maxLabel = postType === 'video' ? '200 MB' : '10 MB';

    for (const file of files) {
      if (file.size > maxBytes) {
        setUploadError(`Tệp "${file.name}" vượt quá dung lượng tối đa (${maxLabel}).`);
        return;
      }
    }

    setUploading(true);
    const uploadedIds: string[] = [];
    try {
      for (const file of files) {
        const res = await mediaApi.upload(file);
        uploadedIds.push(res.data.media.id);
      }

      await Promise.resolve(onRefresh());

      if (uploadedIds.length > 0) {
        if (maxAllowed === 1) {
          onChange([uploadedIds[uploadedIds.length - 1]]);
        } else {
          const merged = [...selectedIds];
          for (const id of uploadedIds) {
            if (!merged.includes(id) && merged.length < maxAllowed) {
              merged.push(id);
            }
          }
          onChange(merged);
        }
      }
    } catch (err) {
      setUploadError(formatApiError(err, 'Không thể tải tệp lên từ máy'));
    } finally {
      setUploading(false);
    }
  }

  function toggleMedia(id: string) {
    if (selectedIds.includes(id)) {
      onChange(selectedIds.filter((item) => item !== id));
      return;
    }
    if (maxAllowed === 1) {
      onChange([id]);
      return;
    }
    if (selectedIds.length >= maxAllowed) return;
    onChange([...selectedIds, id]);
  }

  return (
    <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-slate-800">
            Chọn Media đính kèm ({selectedIds.length}/{maxAllowed === 1 ? '1' : '2..10'})
          </div>
          <div className="text-[11px] text-slate-500">
            {postType === 'video'
              ? 'Chỉ hiển thị media loại video đang ở trạng thái ready.'
              : 'Chỉ hiển thị media loại ảnh (image) đang ở trạng thái ready.'}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept={acceptAttr}
            multiple={postType === 'multi_photo'}
            onChange={(e) => void handleFileChange(e)}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="inline-flex items-center gap-1 rounded border border-indigo-300 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
          >
            <Upload className={`h-3.5 w-3.5 ${uploading ? 'animate-pulse' : ''}`} />
            {uploading ? 'Đang tải lên...' : 'Tải từ máy'}
          </button>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading || uploading}
            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới kho Media
          </button>
        </div>
      </div>

      {uploadError && (
        <div className="rounded border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
          {uploadError}
        </div>
      )}

      <div className="relative">
        <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Tìm theo tên file hoặc URL..."
          className="w-full rounded-md border border-slate-300 bg-white py-1.5 pr-3 pl-8 text-xs focus:border-slate-500 focus:outline-none"
        />
      </div>

      {filteredMedia.length === 0 ? (
        <div className="rounded border border-dashed border-slate-300 bg-white px-3 py-4 text-center text-xs text-slate-500">
          Chưa có {expectedMediaType === 'video' ? 'video' : 'ảnh'} phù hợp trong kho Media. Hãy
          vào mục <strong>Thư viện Media</strong> để tải lên trước.
        </div>
      ) : (
        <div className="grid max-h-48 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
          {filteredMedia.map((item) => {
            const checked = selectedIds.includes(item.id);
            const orderIdx = selectedIds.indexOf(item.id);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => toggleMedia(item.id)}
                className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition ${
                  checked
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-200 bg-white text-slate-700 hover:border-slate-400'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {item.media_type === 'video' ? (
                    <Film className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ImageIcon className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="truncate font-medium">
                    {item.original_filename || item.remote_url || item.id.slice(0, 8)}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-[11px] opacity-85">
                  <span>{formatBytes(item.file_size_bytes)}</span>
                  {checked && (
                    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-white px-1 text-[10px] font-bold text-slate-900">
                      {maxAllowed === 1 ? <Check className="h-3 w-3" /> : orderIdx + 1}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function getPagePreflightIssue(
  page: FbPage,
  quota?: QuotaToday | null
): string | null {
  if (page.status === 'revoked' || page.token_status === 'revoked') {
    return 'Đã bị thu hồi quyền kết nối';
  }
  if (page.status === 'reauth_required' || page.token_status === 'reauth_required') {
    return 'Cần xác thực lại Facebook (OAuth)';
  }
  if (!page.is_auto_post_enabled || page.status === 'paused') {
    return page.pause_reason
      ? `Đang tạm dừng đăng tự động (${page.pause_reason})`
      : 'Đang tạm dừng đăng tự động';
  }
  if (page.buc_cooldown_until && Date.parse(page.buc_cooldown_until) > Date.now()) {
    return 'Đang trong thời gian tạm giãn cách (cooldown BUC)';
  }
  if (quota && quota.remaining <= 0) {
    return `Đã hết quota hôm nay (${quota.used}/${quota.max_posts_per_day})`;
  }
  return null;
}

export function PageAndGroupSelector({
  pages,
  groups,
  selectedPageIds,
  selectedGroupIds,
  pageVariants,
  onChangePageIds,
  onChangeGroupIds,
  onChangePageVariants,
  maxTargets = 50,
  showBulkSelectButtons = false,
  quotaByPageId,
  quotaLoading = false,
  disableUnavailablePages = false,
  showStatusOnlyWhenIssue = false,
  expandedList = false,
}: {
  pages: FbPage[];
  groups: PageGroup[];
  selectedPageIds: string[];
  selectedGroupIds: string[];
  pageVariants: Record<string, string>;
  onChangePageIds: (ids: string[]) => void;
  onChangeGroupIds?: (ids: string[]) => void;
  onChangePageVariants: (next: Record<string, string>) => void;
  maxTargets?: number;
  showBulkSelectButtons?: boolean;
  quotaByPageId?: Record<string, QuotaToday>;
  quotaLoading?: boolean;
  disableUnavailablePages?: boolean;
  showStatusOnlyWhenIssue?: boolean;
  expandedList?: boolean;
}) {
  const [pageSearch, setPageSearch] = useState('');
  const [groupFilterId, setGroupFilterId] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'eligible' | 'issue'>('all');
  const [groupActionNote, setGroupActionNote] = useState<string | null>(null);
  const [variantEditorPageId, setVariantEditorPageId] = useState('');

  const pageMap = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);
  const groupMap = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);

  const resolvedUniquePageIds = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const id of selectedPageIds) {
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    for (const gid of selectedGroupIds) {
      const grp = groupMap.get(gid);
      if (!grp) continue;
      for (const pid of grp.page_ids) {
        if (!seen.has(pid)) {
          seen.add(pid);
          ordered.push(pid);
        }
      }
    }
    return ordered;
  }, [selectedPageIds, selectedGroupIds, groupMap]);

  const issueByPageId = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const p of pages) {
      map.set(p.id, getPagePreflightIssue(p, quotaByPageId?.[p.id]));
    }
    return map;
  }, [pages, quotaByPageId]);

  const filteredPages = useMemo(() => {
    const q = pageSearch.trim().toLowerCase();
    const filterGroupSet = groupFilterId
      ? new Set(groupMap.get(groupFilterId)?.page_ids || [])
      : null;

    return pages.filter((p) => {
      if (filterGroupSet && !filterGroupSet.has(p.id)) return false;
      const issue = issueByPageId.get(p.id) ?? null;
      if (statusFilter === 'eligible' && issue !== null) return false;
      if (statusFilter === 'issue' && issue === null) return false;
      if (!q) return true;
      return p.page_name.toLowerCase().includes(q) || p.fb_page_id.toLowerCase().includes(q);
    });
  }, [pages, pageSearch, groupFilterId, groupMap, statusFilter, issueByPageId]);

  function unselectSinglePageCleanly(id: string) {
    const nextDirect = selectedPageIds.filter((x) => x !== id);
    if (onChangeGroupIds && selectedGroupIds.length > 0) {
      const groupsContaining = selectedGroupIds.filter((gid) =>
        groupMap.get(gid)?.page_ids.includes(id)
      );
      if (groupsContaining.length > 0) {
        const nextGroups = selectedGroupIds.filter((gid) => !groupsContaining.includes(gid));
        const mergedRemaining = new Set(nextDirect);
        for (const gid of groupsContaining) {
          for (const memberPid of groupMap.get(gid)?.page_ids || []) {
            if (memberPid !== id) mergedRemaining.add(memberPid);
          }
        }
        onChangeGroupIds(nextGroups);
        onChangePageIds(Array.from(mergedRemaining));
        return;
      }
    }
    onChangePageIds(nextDirect);
  }

  function togglePage(id: string) {
    setGroupActionNote(null);
    if (resolvedUniquePageIds.includes(id)) {
      unselectSinglePageCleanly(id);
    } else {
      onChangePageIds([...selectedPageIds, id]);
    }
  }

  function handleGroupAction(group: PageGroup) {
    setGroupActionNote(null);
    const allMembers = group.page_ids.filter((pid) => pageMap.has(pid));
    const eligibleMembers = disableUnavailablePages
      ? allMembers.filter((pid) => (issueByPageId.get(pid) ?? null) === null)
      : allMembers;
    const skippedCount = allMembers.length - eligibleMembers.length;

    const isAllEligibleSelected =
      eligibleMembers.length > 0 &&
      eligibleMembers.every((pid) => resolvedUniquePageIds.includes(pid));
    const isGroupMarked = selectedGroupIds.includes(group.id);

    if (isGroupMarked || isAllEligibleSelected) {
      const nextGroups = selectedGroupIds.filter((id) => id !== group.id);
      const stillInOtherGroups = new Set<string>();
      for (const gid of nextGroups) {
        for (const pid of groupMap.get(gid)?.page_ids || []) {
          stillInOtherGroups.add(pid);
        }
      }
      const groupSet = new Set(allMembers);
      const nextPages = selectedPageIds.filter(
        (pid) => !groupSet.has(pid) || stillInOtherGroups.has(pid)
      );
      if (onChangeGroupIds) onChangeGroupIds(nextGroups);
      onChangePageIds(nextPages);
      return;
    }

    // Tick toàn bộ Page hợp lệ trong nhóm vào selectedPageIds
    const mergedPages = Array.from(new Set([...selectedPageIds, ...eligibleMembers]));
    onChangePageIds(mergedPages);

    if (onChangeGroupIds) {
      // Chỉ gửi target_group_ids nếu mọi thành viên đều hợp lệ; nếu có Page bị vô hiệu hóa thì chỉ tick các Page hợp lệ
      if (skippedCount === 0 && allMembers.length > 0) {
        onChangeGroupIds([...selectedGroupIds, group.id]);
      } else if (skippedCount > 0) {
        setGroupActionNote(
          `Đã tick ${eligibleMembers.length} Page hợp lệ từ nhóm "${group.name}" (bỏ qua ${skippedCount} Page đang tạm dừng hoặc hết quota).`
        );
      }
    }
  }

  function setVariantText(pageId: string, text: string) {
    const next = { ...pageVariants };
    if (!text.trim()) {
      delete next[pageId];
    } else {
      next[pageId] = text;
    }
    onChangePageVariants(next);
  }

  const validFilteredPages = useMemo(
    () => filteredPages.filter((p) => (issueByPageId.get(p.id) ?? null) === null),
    [filteredPages, issueByPageId]
  );

  const validPages = useMemo(
    () => pages.filter((p) => (issueByPageId.get(p.id) ?? null) === null),
    [pages, issueByPageId]
  );

  function selectAllValidPages() {
    setGroupActionNote(null);
    const source = groupFilterId || statusFilter !== 'all' || pageSearch.trim() ? validFilteredPages : validPages;
    const merged = Array.from(new Set([...selectedPageIds, ...source.map((p) => p.id)])).slice(
      0,
      maxTargets
    );
    onChangePageIds(merged);
  }

  function clearAllSelections() {
    setGroupActionNote(null);
    onChangePageIds([]);
    if (onChangeGroupIds) {
      onChangeGroupIds([]);
    }
  }

  const exceedsLimit = resolvedUniquePageIds.length > maxTargets;

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-slate-800">
          Page đích ({resolvedUniquePageIds.length}/{maxTargets} Page đã chọn)
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {showBulkSelectButtons && (
            <>
              <button
                type="button"
                onClick={selectAllValidPages}
                disabled={validFilteredPages.length === 0}
                className="rounded border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
              >
                Chọn tất cả hợp lệ ({Math.min(validFilteredPages.length, maxTargets)})
              </button>
              <button
                type="button"
                onClick={clearAllSelections}
                disabled={resolvedUniquePageIds.length === 0}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                Bỏ chọn tất cả
              </button>
            </>
          )}
          {exceedsLimit && (
            <span className="rounded bg-rose-100 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
              Vượt quá giới hạn {maxTargets} Page!
            </span>
          )}
        </div>
      </div>

      {groups.length > 0 && (
        <div className="space-y-1.5">
          <div
            className="text-[11px] font-medium text-slate-600"
            title={
              onChangeGroupIds
                ? 'Trường API: target_group_ids — Tự động mở rộng và tick các Page trong nhóm'
                : undefined
            }
          >
            {onChangeGroupIds ? 'Chọn nhanh theo Nhóm Page:' : 'Điền nhanh từ Nhóm Page:'}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {groups.map((grp) => {
              const allGroupMembers = grp.page_ids.filter((pid) => pageMap.has(pid));
              const eligibleMembers = disableUnavailablePages
                ? allGroupMembers.filter((pid) => (issueByPageId.get(pid) ?? null) === null)
                : allGroupMembers;
              const active =
                selectedGroupIds.includes(grp.id) ||
                (eligibleMembers.length > 0 &&
                  eligibleMembers.every((pid) => resolvedUniquePageIds.includes(pid)));
              return (
                <button
                  key={grp.id}
                  type="button"
                  onClick={() => handleGroupAction(grp)}
                  title={
                    onChangeGroupIds
                      ? `Nhóm "${grp.name}" (${grp.page_count} Page) — Trường API: target_group_ids`
                      : undefined
                  }
                  className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                    active
                      ? 'border-slate-900 bg-slate-900 text-white'
                      : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <FolderKanban className="h-3 w-3" />
                  <span>{grp.name}</span>
                  <span className="opacity-75">({grp.page_count})</span>
                </button>
              );
            })}
          </div>
          {groupActionNote && (
            <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">
              {groupActionNote}
            </div>
          )}
        </div>
      )}

      {/* Chip các Page đã chọn */}
      {resolvedUniquePageIds.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium text-slate-600">
            Page đã chọn ({resolvedUniquePageIds.length}):
          </div>
          <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto rounded-md border border-slate-200 bg-white p-2">
            {resolvedUniquePageIds.map((pid) => {
              const p = pageMap.get(pid);
              const issue = issueByPageId.get(pid) ?? null;
              return (
                <span
                  key={pid}
                  title={issue || p?.page_name || pid}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                    issue
                      ? 'border-rose-300 bg-rose-50 text-rose-800'
                      : 'border-indigo-200 bg-indigo-50 text-indigo-800'
                  }`}
                >
                  <span className="max-w-[150px] truncate">{p?.page_name || pid}</span>
                  <button
                    type="button"
                    onClick={() => unselectSinglePageCleanly(pid)}
                    className="rounded-full p-0.5 hover:bg-black/10"
                    aria-label={`Bỏ chọn ${p?.page_name || pid}`}
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              );
            })}
          </div>
        </div>
      )}

      {/* Thanh tìm kiếm & lọc nhóm / trạng thái */}
      <div className="space-y-2">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
          <div className="relative sm:col-span-6">
            <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={pageSearch}
              onChange={(e) => setPageSearch(e.target.value)}
              placeholder="Tìm Page theo tên hoặc ID..."
              className="w-full rounded-md border border-slate-300 bg-white py-1.5 pr-3 pl-8 text-xs focus:border-slate-500 focus:outline-none"
            />
          </div>
          <div className="sm:col-span-3">
            <select
              aria-label="Lọc theo nhóm Page"
              value={groupFilterId}
              onChange={(e) => setGroupFilterId(e.target.value)}
              className="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-700"
            >
              <option value="">Tất cả nhóm</option>
              {groups.map((grp) => (
                <option key={grp.id} value={grp.id}>
                  Nhóm: {grp.name} ({grp.page_count})
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-3">
            <select
              aria-label="Lọc theo trạng thái Page"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'eligible' | 'issue')}
              className="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-700"
            >
              <option value="all">Tất cả trạng thái</option>
              <option value="eligible">Sẵn sàng đăng</option>
              <option value="issue">Có vấn đề / hết quota</option>
            </select>
          </div>
        </div>

        {filteredPages.length === 0 ? (
          <div className="rounded-md border border-dashed border-slate-300 bg-white px-3 py-4 text-center text-xs text-slate-500">
            Không có Page nào khớp bộ lọc hiện tại.
          </div>
        ) : (
          <div
            className={`grid grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2 ${
              expandedList ? 'max-h-80' : 'max-h-48'
            }`}
          >
            {filteredPages.map((page) => {
              const checked = resolvedUniquePageIds.includes(page.id);
              const badge = getPageStatusBadge(page.status);
              const quota = quotaByPageId?.[page.id] ?? null;
              const issue = issueByPageId.get(page.id) ?? null;
              const isDisabled = Boolean(disableUnavailablePages && issue !== null);
              const quotaText = quota
                ? `Quota hôm nay: ${quota.used}/${quota.max_posts_per_day}`
                : quotaLoading
                  ? `Quota: .../${page.max_posts_per_day}`
                  : `Giới hạn: ${page.max_posts_per_day}/ngày`;

              const issueBadgeLabel =
                quota && quota.remaining <= 0
                  ? 'Hết quota'
                  : page.status !== 'active'
                    ? badge.label
                    : !page.is_auto_post_enabled
                      ? 'Tạm dừng'
                      : page.token_status !== 'valid'
                        ? 'Lỗi token'
                        : 'Cooldown';

              return (
                <label
                  key={page.id}
                  title={issue || undefined}
                  className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs transition ${
                    isDisabled
                      ? 'cursor-not-allowed border-slate-200 bg-slate-100/80 opacity-75'
                      : checked
                        ? 'cursor-pointer border-slate-900 bg-white ring-1 ring-slate-900'
                        : 'cursor-pointer border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isDisabled}
                      onChange={() => togglePage(page.id)}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-slate-900 disabled:cursor-not-allowed"
                    />
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-slate-800">
                        {page.page_name}
                      </span>
                      <span
                        className={`block text-[10px] ${
                          issue ? 'font-medium text-rose-700' : 'text-slate-500'
                        }`}
                      >
                        {quotaText}
                        {issue ? ` · ${issue}` : ''}
                      </span>
                    </span>
                  </span>
                  {(!showStatusOnlyWhenIssue || issue !== null) && (
                    <StatusBadge
                      label={issue !== null ? issueBadgeLabel : badge.label}
                      tone={issue !== null ? 'red' : badge.tone}
                    />
                  )}
                </label>
              );
            })}
          </div>
        )}
      </div>

      {resolvedUniquePageIds.length > 0 && (
        <div className="space-y-2 border-t border-slate-200 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className="text-[11px] font-semibold text-slate-700"
              title="Trường API: page_variants — Biến mẫu hỗ trợ {{page_name}} và các biến cấu hình của Page"
            >
              Biến thể nội dung riêng theo Page (tùy chọn, hỗ trợ {'{{page_name}}'}, biến của Page...)
            </span>
            <select
              value={variantEditorPageId}
              onChange={(e) => setVariantEditorPageId(e.target.value)}
              className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700"
            >
              <option value="">+ Thêm biến thể cho Page...</option>
              {resolvedUniquePageIds
                .filter((id) => !Object.hasOwn(pageVariants, id))
                .map((id) => (
                  <option key={id} value={id}>
                    {pageMap.get(id)?.page_name || id}
                  </option>
                ))}
            </select>
          </div>

          {variantEditorPageId && !Object.hasOwn(pageVariants, variantEditorPageId) && (
            <div className="flex items-center gap-2 rounded border border-slate-200 bg-white p-2">
              <span className="text-xs font-medium text-slate-700">
                {pageMap.get(variantEditorPageId)?.page_name || variantEditorPageId}
              </span>
              <button
                type="button"
                onClick={() => {
                  onChangePageVariants({ ...pageVariants, [variantEditorPageId]: '' });
                  setVariantEditorPageId('');
                }}
                className="ml-auto rounded bg-slate-900 px-2 py-1 text-xs font-medium text-white"
              >
                Mở ô nhập biến thể
              </button>
            </div>
          )}

          {Object.entries(pageVariants)
            .filter(([pid]) => resolvedUniquePageIds.includes(pid))
            .map(([pid, text]) => (
              <div key={pid} className="space-y-1 rounded border border-slate-200 bg-white p-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-800">
                    Biến thể cho: {pageMap.get(pid)?.page_name || pid}
                  </span>
                  <button
                    type="button"
                    onClick={() => setVariantText(pid, '')}
                    className="text-slate-400 hover:text-rose-600"
                    title="Xóa biến thể"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <textarea
                  rows={2}
                  value={text}
                  onChange={(e) =>
                    onChangePageVariants({ ...pageVariants, [pid]: e.target.value })
                  }
                  placeholder="Nội dung riêng cho Page này (bỏ trống sẽ dùng nội dung chung)..."
                  className="w-full rounded border border-slate-300 px-2 py-1 text-xs focus:border-slate-500 focus:outline-none"
                />
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
