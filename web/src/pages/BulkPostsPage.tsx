import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { CheckCircle2, Layers, RefreshCw, Send } from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  formatApiError,
  loadAllPageGroupsCatalog,
  loadAllPagesCatalog,
  loadReadyMediaCatalog,
  MediaPickerSection,
  PageAndGroupSelector,
  toVnDatetimeLocalInput,
  validatePostContentClient,
  vnDatetimeLocalToIsoOffset,
} from '../components/PostFormHelpers';
import { getPostStatusBadge, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { ApiError, bulkPostsApi, postsApi } from '../lib/api';
import type { FbPage, MediaAsset, PageGroup, PostDto, PostType, ScheduleMode } from '../types/api';

type BulkModeOption = 'immediate' | 'internal' | 'fb_native' | 'draft';

export function BulkPostsPage() {
  const { dryRun } = useAuth();

  const [pages, setPages] = useState<FbPage[]>([]);
  const [groups, setGroups] = useState<PageGroup[]>([]);
  const [mediaCatalog, setMediaCatalog] = useState<MediaAsset[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [mediaLoading, setMediaLoading] = useState(false);

  // Form fields
  const [title, setTitle] = useState('');
  const [postType, setPostType] = useState<PostType>('text');
  const [baseMessage, setBaseMessage] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [mediaAssetIds, setMediaAssetIds] = useState<string[]>([]);

  const [selectedPageIds, setSelectedPageIds] = useState<string[]>([]);
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [pageVariants, setPageVariants] = useState<Record<string, string>>({});

  const [mode, setMode] = useState<BulkModeOption>('immediate');
  const [scheduledLocalAt, setScheduledLocalAt] = useState(() =>
    toVnDatetimeLocalInput(new Date(Date.now() + 20 * 60 * 1000))
  );
  const [staggerDelaySec, setStaggerDelaySec] = useState(60);
  const [jitterMaxSec, setJitterMaxSec] = useState(15);
  const [dedupWindowHours, setDedupWindowHours] = useState(24);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorDetailsJson, setErrorDetailsJson] = useState<string | null>(null);
  const [createdResult, setCreatedResult] = useState<{
    post: PostDto;
    targetCount: number;
  } | null>(null);

  const loadCatalogs = useCallback(async () => {
    setCatalogLoading(true);
    try {
      const [loadedPages, loadedGroups, loadedMedia] = await Promise.all([
        loadAllPagesCatalog(),
        loadAllPageGroupsCatalog(),
        loadReadyMediaCatalog(),
      ]);
      setPages(loadedPages);
      setGroups(loadedGroups);
      setMediaCatalog(loadedMedia);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không tải được dữ liệu Page / Nhóm / Media'));
    } finally {
      setCatalogLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalogs();
  }, [loadCatalogs]);

  async function refreshMedia() {
    setMediaLoading(true);
    try {
      setMediaCatalog(await loadReadyMediaCatalog());
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không tải lại được kho Media'));
    } finally {
      setMediaLoading(false);
    }
  }

  const resolvedUniquePageIds = useMemo(() => {
    const groupMap = new Map(groups.map((g) => [g.id, g]));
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
  }, [selectedPageIds, selectedGroupIds, groups]);

  function handleChangePostType(nextType: PostType) {
    setPostType(nextType);
    if (nextType === 'text' || nextType === 'link') setMediaAssetIds([]);
    if (nextType !== 'link') setLinkUrl('');
    if (nextType === 'photo' || nextType === 'video') {
      setMediaAssetIds((prev) => prev.slice(0, 1));
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setErrorDetailsJson(null);
    setCreatedResult(null);

    const contentErr = validatePostContentClient({
      postType,
      baseMessage,
      linkUrl,
      mediaAssetIds,
    });
    if (contentErr) {
      setErrorMsg(contentErr);
      return;
    }

    if (resolvedUniquePageIds.length === 0) {
      setErrorMsg('Vui lòng chọn ít nhất 1 Page hoặc 1 Nhóm Page đích.');
      return;
    }
    if (resolvedUniquePageIds.length > 50) {
      setErrorMsg(
        `Tổng số Page duy nhất (${resolvedUniquePageIds.length}) vượt quá giới hạn tối đa 50 Page mỗi lượt.`
      );
      return;
    }

    const filteredVariants: Record<string, string> = {};
    for (const pid of resolvedUniquePageIds) {
      const val = pageVariants[pid]?.trim();
      if (val) filteredVariants[pid] = val;
    }

    setSubmitting(true);
    try {
      if (mode === 'draft') {
        const res = await postsApi.create({
          title: title.trim() || undefined,
          post_type: postType,
          base_message: baseMessage.trim(),
          link_url: postType === 'link' ? linkUrl.trim() : undefined,
          media_asset_ids: mediaAssetIds,
          dedup_window_hours: dedupWindowHours,
          targets: resolvedUniquePageIds.map((pid) =>
            filteredVariants[pid]
              ? { page_id: pid, variant_message: filteredVariants[pid] }
              : { page_id: pid }
          ),
        });
        setCreatedResult({
          post: res.data.post,
          targetCount: res.data.post.targets.length,
        });
        return;
      }

      let scheduledIso: string | undefined;
      if (mode === 'internal' || mode === 'fb_native') {
        scheduledIso = vnDatetimeLocalToIsoOffset(scheduledLocalAt);
        const ms = Date.parse(scheduledIso);
        if (!scheduledIso || Number.isNaN(ms)) {
          setErrorMsg('Thời gian hẹn lịch không hợp lệ.');
          setSubmitting(false);
          return;
        }
        const diffMs = ms - Date.now();
        if (mode === 'fb_native') {
          const maxSpanMs =
            Math.max(0, resolvedUniquePageIds.length - 1) * staggerDelaySec * 1000 +
            jitterMaxSec * 1000;
          if (
            diffMs < 10 * 60 * 1000 ||
            diffMs + maxSpanMs > 30 * 24 * 60 * 60 * 1000
          ) {
            setErrorMsg(
              'Với fb_native, mốc đầu tiên phải >= hiện tại + 10 phút và mốc Page cuối cùng (sau khi cộng stagger + jitter) <= hiện tại + 30 ngày.'
            );
            setSubmitting(false);
            return;
          }
        } else if (diffMs <= 30 * 1000) {
          setErrorMsg('Với internal, scheduled_at phải lớn hơn hiện tại ít nhất 30 giây.');
          setSubmitting(false);
          return;
        }
      }

      const scheduleMode: ScheduleMode = mode;
      const res = await bulkPostsApi.create({
        post_type: postType,
        title: title.trim() || undefined,
        base_message: baseMessage.trim(),
        link_url: postType === 'link' ? linkUrl.trim() : undefined,
        media_asset_ids: mediaAssetIds,
        target_page_ids: selectedPageIds,
        target_group_ids: selectedGroupIds,
        page_variants: filteredVariants,
        schedule_mode: scheduleMode,
        scheduled_at: scheduledIso,
        timezone: 'Asia/Ho_Chi_Minh',
        stagger_delay_sec: staggerDelaySec,
        jitter_max_sec: jitterMaxSec,
        dedup_window_hours: dedupWindowHours,
      });

      setCreatedResult({
        post: res.data.post,
        targetCount:
          res.data.resolved_page_ids?.length ?? res.data.post.targets.length,
      });
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Tạo chiến dịch đăng hàng loạt thất bại'));
      if (err instanceof ApiError && err.details) {
        setErrorDetailsJson(JSON.stringify(err.details, null, 2));
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Đăng hàng loạt (Bulk Posts)</h1>
          <p className="text-sm text-slate-600">
            Xuất bản hoặc hẹn lịch 1 chiến dịch tới tối đa 50 Page (chọn lẻ hoặc qua Nhóm Page),
            áp dụng giãn cách + kiểm tra All-or-Nothing.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadCatalogs()}
          disabled={catalogLoading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${catalogLoading ? 'animate-spin' : ''}`} />
          Tải lại Page & Nhóm
        </button>
      </div>

      {errorMsg && (
        <div className="space-y-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800">
          <div className="font-semibold">
            Lỗi All-or-Nothing / Dữ liệu không hợp lệ (không có target nào bị xếp hàng nửa chừng):
          </div>
          <div>{errorMsg}</div>
          {errorDetailsJson && (
            <pre className="max-h-48 overflow-auto rounded border border-rose-200 bg-white p-2 font-mono text-[11px] text-rose-900">
              {errorDetailsJson}
            </pre>
          )}
        </div>
      )}

      {createdResult && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-900">
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
            <div>
              <div className="font-semibold">
                Đã tạo thành công chiến dịch ({createdResult.targetCount} Page đích)!
              </div>
              <div className="mt-1 flex items-center gap-2">
                <span>Post ID:</span>
                <span className="font-mono">{createdResult.post.id}</span>
                <StatusBadge
                  label={getPostStatusBadge(createdResult.post.status).label}
                  tone={getPostStatusBadge(createdResult.post.status).tone}
                />
              </div>
            </div>
          </div>
          <Link
            to="/posts"
            className="rounded-lg bg-emerald-700 px-3 py-1.5 font-semibold text-white hover:bg-emerald-800"
          >
            Xem danh sách Bài viết
          </Link>
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="space-y-5 rounded-xl border border-slate-200 bg-white p-5 shadow-xs text-xs"
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <label className="mb-1 block font-medium text-slate-700">
              Tiêu đề chiến dịch (tùy chọn)
            </label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="VD: Ra mắt bộ sưu tập tháng 11..."
              className="w-full rounded-lg border border-slate-300 px-3 py-2"
            />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-700">Loại bài</label>
            <select
              value={postType}
              onChange={(e) => handleChangePostType(e.target.value as PostType)}
              className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
            >
              <option value="text">Văn bản (text)</option>
              <option value="link">Liên kết (link)</option>
              <option value="photo">1 Ảnh (photo)</option>
              <option value="multi_photo">Nhiều ảnh (multi_photo)</option>
              <option value="video">Video (video)</option>
            </select>
          </div>
        </div>

        <div>
          <label className="mb-1 block font-medium text-slate-700">
            Nội dung chung (base_message)
          </label>
          <textarea
            rows={4}
            value={baseMessage}
            onChange={(e) => setBaseMessage(e.target.value)}
            placeholder="Hỗ trợ biến mẫu {{ten_page}}, {{branch_name}}, {{hotline}}..."
            className="w-full rounded-lg border border-slate-300 px-3 py-2"
          />
        </div>

        {postType === 'link' && (
          <div>
            <label className="mb-1 block font-medium text-slate-700">Link URL</label>
            <input
              type="url"
              required
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              placeholder="https://example.com/offer"
              className="w-full rounded-lg border border-slate-300 px-3 py-2"
            />
          </div>
        )}

        <MediaPickerSection
          postType={postType}
          selectedIds={mediaAssetIds}
          mediaCatalog={mediaCatalog}
          loading={mediaLoading}
          onRefresh={() => void refreshMedia()}
          onChange={setMediaAssetIds}
        />

        <PageAndGroupSelector
          pages={pages}
          groups={groups}
          selectedPageIds={selectedPageIds}
          selectedGroupIds={selectedGroupIds}
          pageVariants={pageVariants}
          onChangePageIds={setSelectedPageIds}
          onChangeGroupIds={setSelectedGroupIds}
          onChangePageVariants={setPageVariants}
          maxTargets={50}
        />

        {/* Scheduling & Anti-spam config */}
        <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <Layers className="h-4 w-4" />
            Chế độ xuất bản & Giãn cách giữa các Page
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="mb-1 block font-medium text-slate-700">Chế độ</label>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value as BulkModeOption)}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
              >
                <option value="immediate">Đăng ngay hàng loạt (immediate)</option>
                <option value="internal">Hẹn lịch nội bộ (internal)</option>
                <option value="fb_native">Hẹn lịch Meta native (fb_native)</option>
                <option value="draft">Lưu nháp nhiều Page (draft)</option>
              </select>
            </div>

            {(mode === 'internal' || mode === 'fb_native') && (
              <div>
                <label className="mb-1 block font-medium text-slate-700">
                  Mốc bắt đầu (Asia/Ho_Chi_Minh)
                </label>
                <input
                  type="datetime-local"
                  required
                  value={scheduledLocalAt}
                  onChange={(e) => setScheduledLocalAt(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                />
              </div>
            )}

            <div>
              <label className="mb-1 block font-medium text-slate-700">
                Giãn cách (stagger_delay_sec)
              </label>
              <input
                type="number"
                min={0}
                max={3600}
                value={staggerDelaySec}
                onChange={(e) => setStaggerDelaySec(Number(e.target.value || 0))}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
              />
            </div>

            <div>
              <label className="mb-1 block font-medium text-slate-700">
                Jitter ngẫu nhiên (0..600s)
              </label>
              <input
                type="number"
                min={0}
                max={600}
                value={jitterMaxSec}
                onChange={(e) => setJitterMaxSec(Number(e.target.value || 0))}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
              />
            </div>

            <div>
              <label className="mb-1 block font-medium text-slate-700">
                Chống trùng nội dung (giờ)
              </label>
              <input
                type="number"
                min={0}
                max={720}
                value={dedupWindowHours}
                onChange={(e) => setDedupWindowHours(Number(e.target.value || 0))}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
              />
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
          <div className="text-slate-600">
            Chế độ hệ thống:{' '}
            <strong>{dryRun ? 'DRY_RUN (mô phỏng an toàn)' : 'LIVE (đăng thật)'}</strong> · Tổng
            Page đích duy nhất: <strong>{resolvedUniquePageIds.length}/50</strong>
          </div>
          <button
            type="submit"
            disabled={submitting || resolvedUniquePageIds.length === 0 || resolvedUniquePageIds.length > 50}
            className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-5 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            {submitting
              ? 'Đang gửi chiến dịch...'
              : mode === 'draft'
                ? 'Lưu nháp nhiều Page'
                : 'Khởi tạo chiến dịch hàng loạt'}
          </button>
        </div>
      </form>
    </div>
  );
}
