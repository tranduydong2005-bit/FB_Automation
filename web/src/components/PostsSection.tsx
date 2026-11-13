import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Ban,
  CalendarClock,
  CheckCircle2,
  ExternalLink,
  Eye,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Trash2,
  TrendingUp,
  X,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  buildFacebookPostUrl,
  formatApiError,
  loadAllPageGroupsCatalog,
  loadAllPagesCatalog,
  loadReadyMediaCatalog,
  MediaPickerSection,
  PageAndGroupSelector,
  toVnDatetimeLocalInput,
  validatePostContentClient,
  vnDatetimeLocalToIsoOffset,
} from './PostFormHelpers';
import {
  formatDateTime,
  getPostStatusBadge,
  getPostTargetStatusBadge,
  getPostTypeLabel,
  StatusBadge,
} from './StatusBadge';
import { TargetInsightsModal } from './TargetInsightsModal';
import { useAuth } from '../context/AuthContext';
import { postsApi } from '../lib/api';
import type {
  FbPage,
  MediaAsset,
  PageGroup,
  PostDto,
  PostStatus,
  PostTargetDto,
  PostType,
} from '../types/api';

const POST_STATUS_OPTIONS: Array<{ value: '' | PostStatus; label: string }> = [
  { value: '', label: 'Tất cả trạng thái' },
  { value: 'draft', label: 'Nháp (draft)' },
  { value: 'scheduled', label: 'Đã hẹn lịch (scheduled)' },
  { value: 'processing', label: 'Đang xử lý (processing)' },
  { value: 'completed', label: 'Hoàn thành (completed)' },
  { value: 'partial_failed', label: 'Lỗi một phần (partial_failed)' },
  { value: 'failed', label: 'Thất bại (failed)' },
  { value: 'cancelled', label: 'Đã hủy (cancelled)' },
];

export interface DraftPrefillInput {
  key: number;
  message: string;
  title?: string;
}

export function PostsSection({
  fixedPageId,
  fixedPageName,
  showHeader = true,
  createSignal = 0,
  onCreateSignalConsumed,
  draftPrefill = null,
  onDraftPrefillConsumed,
  refreshSignal = 0,
}: {
  fixedPageId?: string;
  fixedPageName?: string;
  showHeader?: boolean;
  createSignal?: number;
  onCreateSignalConsumed?: () => void;
  draftPrefill?: DraftPrefillInput | null;
  onDraftPrefillConsumed?: () => void;
  refreshSignal?: number;
}) {
  const { dryRun } = useAuth();

  const [posts, setPosts] = useState<PostDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  // Filters
  const [statusFilter, setStatusFilter] = useState<'' | PostStatus>('');
  const [pageFilter, setPageFilter] = useState(fixedPageId || '');
  const [typeFilter, setTypeFilter] = useState<'' | PostType>('');
  const [includeDryRun, setIncludeDryRun] = useState(true);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Catalogs for filters & editor
  const [pages, setPages] = useState<FbPage[]>([]);
  const [groups, setGroups] = useState<PageGroup[]>([]);
  const [mediaCatalog, setMediaCatalog] = useState<MediaAsset[]>([]);
  const [mediaLoading, setMediaLoading] = useState(false);

  // Create/Edit Modal
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingPostId, setEditingPostId] = useState<string | null>(null);
  const [editingPostStatus, setEditingPostStatus] = useState<PostStatus | null>(null);
  const [title, setTitle] = useState('');
  const [postType, setPostType] = useState<PostType>('text');
  const [baseMessage, setBaseMessage] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [mediaAssetIds, setMediaAssetIds] = useState<string[]>([]);
  const [dedupWindowHours, setDedupWindowHours] = useState(24);
  const [selectedPageIds, setSelectedPageIds] = useState<string[]>([]);
  const [pageVariants, setPageVariants] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // Detail modal
  const [viewingPost, setViewingPost] = useState<PostDto | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [insightsTargetId, setInsightsTargetId] = useState<string | null>(null);
  const [insightsIncludeDryRun, setInsightsIncludeDryRun] = useState(false);

  // Publish Now modal
  const [publishModalPost, setPublishModalPost] = useState<PostDto | null>(null);
  const [pubStaggerSec, setPubStaggerSec] = useState(0);
  const [pubJitterSec, setPubJitterSec] = useState(0);

  // Schedule modal
  const [scheduleModalPost, setScheduleModalPost] = useState<PostDto | null>(null);
  const [schedMode, setSchedMode] = useState<'internal' | 'fb_native'>('internal');
  const [schedLocalAt, setSchedLocalAt] = useState(() =>
    toVnDatetimeLocalInput(new Date(Date.now() + 20 * 60 * 1000))
  );
  const [schedStaggerSec, setSchedStaggerSec] = useState(0);
  const [schedJitterSec, setSchedJitterSec] = useState(0);

  // Bulk selection & delete (cho bài draft / cancelled)
  const [selectMode, setSelectMode] = useState(false);
  const [selectedPostIds, setSelectedPostIds] = useState<string[]>([]);
  const [confirmBulkDeletePosts, setConfirmBulkDeletePosts] = useState<PostDto[] | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkDeleteProgress, setBulkDeleteProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  useEffect(() => {
    if (fixedPageId) {
      setPageFilter(fixedPageId);
    }
  }, [fixedPageId]);

  const loadCatalogs = useCallback(async () => {
    try {
      const [loadedPages, loadedGroups] = await Promise.all([
        loadAllPagesCatalog(),
        loadAllPageGroupsCatalog(),
      ]);
      setPages(loadedPages);
      setGroups(loadedGroups);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không tải được danh sách Page / Nhóm Page'));
    }
  }, []);

  const refreshMediaCatalog = useCallback(async () => {
    setMediaLoading(true);
    try {
      const list = await loadReadyMediaCatalog();
      setMediaCatalog(list);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không tải được kho Media'));
    } finally {
      setMediaLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalogs();
  }, [loadCatalogs]);

  const activePageId = fixedPageId || pageFilter;

  const loadPosts = useCallback(
    async (cursor?: string | null) => {
      const isMore = Boolean(cursor);
      if (isMore) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);

      try {
        const res = await postsApi.list({
          limit: 20,
          cursor: cursor || undefined,
          status: statusFilter || undefined,
          page_id: activePageId || undefined,
          include_dry_run: includeDryRun,
        });
        setPosts((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        setErrorMsg(formatApiError(err, 'Không tải được danh sách bài viết'));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [statusFilter, activePageId, includeDryRun]
  );

  useEffect(() => {
    void loadPosts(null);
  }, [loadPosts, refreshSignal]);

  const visiblePosts = useMemo(() => {
    if (!typeFilter) return posts;
    return posts.filter((p) => p.post_type === typeFilter);
  }, [posts, typeFilter]);

  const deletableVisiblePosts = useMemo(
    () => visiblePosts.filter((p) => p.status === 'draft' || p.status === 'cancelled'),
    [visiblePosts]
  );

  const openCreateModal = useCallback(
    async (prefill?: { message?: string; title?: string }) => {
      setErrorMsg(null);
      setFeedback(null);
      setEditingPostId(null);
      setEditingPostStatus(null);
      setTitle(prefill?.title ?? '');
      setPostType('text');
      setBaseMessage(prefill?.message ?? '');
      setLinkUrl('');
      setMediaAssetIds([]);
      setDedupWindowHours(24);
      setSelectedPageIds(fixedPageId ? [fixedPageId] : []);
      setPageVariants({});
      setEditorOpen(true);
      await refreshMediaCatalog();
    },
    [fixedPageId, refreshMediaCatalog]
  );

  const lastCreateSignalRef = useRef(0);
  useEffect(() => {
    if (createSignal === 0) {
      lastCreateSignalRef.current = 0;
      return;
    }
    if (createSignal > 0 && createSignal !== lastCreateSignalRef.current) {
      lastCreateSignalRef.current = createSignal;
      void openCreateModal();
      onCreateSignalConsumed?.();
    }
  }, [createSignal, openCreateModal, onCreateSignalConsumed]);

  const lastPrefillKeyRef = useRef<number | null>(null);
  useEffect(() => {
    if (draftPrefill && draftPrefill.key !== lastPrefillKeyRef.current) {
      lastPrefillKeyRef.current = draftPrefill.key;
      void openCreateModal({
        message: draftPrefill.message,
        title: draftPrefill.title,
      });
      onDraftPrefillConsumed?.();
    }
  }, [draftPrefill, openCreateModal, onDraftPrefillConsumed]);

  async function openEditModal(post: PostDto) {
    setErrorMsg(null);
    setFeedback(null);
    setEditingPostId(post.id);
    setEditingPostStatus(post.status);
    setTitle(post.title || '');
    setPostType(post.post_type);
    setBaseMessage(post.base_message || '');
    setLinkUrl(post.link_url || '');
    setMediaAssetIds(post.media_asset_ids || []);
    setDedupWindowHours(post.dedup_window_hours ?? 24);

    const uniquePageIds: string[] = [];
    const variants: Record<string, string> = {};
    for (const t of post.targets) {
      if (!uniquePageIds.includes(t.page_id)) {
        uniquePageIds.push(t.page_id);
      }
      if (t.variant_message) {
        variants[t.page_id] = t.variant_message;
      }
    }
    setSelectedPageIds(uniquePageIds);
    setPageVariants(variants);
    setEditorOpen(true);
    await refreshMediaCatalog();
  }

  function handleChangePostType(nextType: PostType) {
    setPostType(nextType);
    if (nextType === 'text' || nextType === 'link') {
      setMediaAssetIds([]);
    }
    if (nextType !== 'link') {
      setLinkUrl('');
    }
    if (nextType === 'photo' || nextType === 'video') {
      setMediaAssetIds((prev) => prev.slice(0, 1));
    }
  }

  async function handleSavePost(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setFeedback(null);

    const validationErr = validatePostContentClient({
      postType,
      baseMessage,
      linkUrl,
      mediaAssetIds,
    });
    if (validationErr) {
      setErrorMsg(validationErr);
      return;
    }

    if (selectedPageIds.length > 50) {
      setErrorMsg('Mỗi bài viết tối đa 50 Page đích.');
      return;
    }

    const targets = selectedPageIds.map((pid) => {
      const variant = pageVariants[pid]?.trim();
      return variant ? { page_id: pid, variant_message: variant } : { page_id: pid };
    });

    setSaving(true);
    try {
      if (editingPostId) {
        const canEditTargets = editingPostStatus === 'draft';
        const res = await postsApi.update(editingPostId, {
          title: title.trim() ? title.trim() : null,
          post_type: postType,
          base_message: baseMessage.trim(),
          link_url: postType === 'link' ? linkUrl.trim() : null,
          media_asset_ids: mediaAssetIds,
          dedup_window_hours: dedupWindowHours,
          ...(canEditTargets ? { targets } : {}),
        });
        setFeedback(`Đã cập nhật bài viết ${res.data.post.title || res.data.post.id}.`);
        if (viewingPost?.id === editingPostId) {
          setViewingPost(res.data.post);
        }
      } else {
        const res = await postsApi.create({
          title: title.trim() || undefined,
          post_type: postType,
          base_message: baseMessage.trim(),
          link_url: postType === 'link' ? linkUrl.trim() : undefined,
          media_asset_ids: mediaAssetIds,
          dedup_window_hours: dedupWindowHours,
          targets,
        });
        setFeedback(`Đã tạo bài nháp ${res.data.post.title || res.data.post.id}.`);
      }
      setEditorOpen(false);
      await loadPosts(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể lưu bài viết'));
    } finally {
      setSaving(false);
    }
  }

  async function openDetails(postId: string) {
    setDetailLoading(true);
    setErrorMsg(null);
    try {
      const res = await postsApi.getDetails(postId, true);
      setViewingPost(res.data.post);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không tải được chi tiết bài viết'));
    } finally {
      setDetailLoading(false);
    }
  }

  async function handlePublishNowSubmit(e: FormEvent) {
    e.preventDefault();
    if (!publishModalPost) return;
    setErrorMsg(null);
    setFeedback(null);
    setBusyActionId(publishModalPost.id);
    try {
      const res = await postsApi.publishNow(publishModalPost.id, {
        stagger_delay_sec: pubStaggerSec,
        jitter_max_sec: pubJitterSec,
      });
      setFeedback(
        `Đã đẩy hàng đợi đăng ngay (${res.data.queued_target_ids?.length ?? 0} target).`
      );
      setPublishModalPost(null);
      if (viewingPost?.id === res.data.post.id) {
        setViewingPost(res.data.post);
      }
      await loadPosts(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể xuất bản ngay'));
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleScheduleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!scheduleModalPost) return;
    setErrorMsg(null);
    setFeedback(null);

    const iso = vnDatetimeLocalToIsoOffset(schedLocalAt);
    const ms = Date.parse(iso);
    if (!iso || Number.isNaN(ms)) {
      setErrorMsg('Thời gian hẹn lịch không hợp lệ.');
      return;
    }

    const diffMs = ms - Date.now();
    if (schedMode === 'fb_native') {
      if (diffMs < 10 * 60 * 1000 || diffMs > 30 * 24 * 60 * 60 * 1000) {
        setErrorMsg(
          'Chế độ fb_native yêu cầu thời gian hẹn nằm trong khoảng 10 phút đến 30 ngày kể từ hiện tại.'
        );
        return;
      }
    } else if (diffMs <= 30 * 1000) {
      setErrorMsg('Chế độ internal yêu cầu thời gian hẹn lớn hơn hiện tại ít nhất 30 giây.');
      return;
    }

    setBusyActionId(scheduleModalPost.id);
    try {
      const res = await postsApi.schedule(scheduleModalPost.id, {
        schedule_mode: schedMode,
        scheduled_at: iso,
        timezone: 'Asia/Ho_Chi_Minh',
        stagger_delay_sec: schedStaggerSec,
        jitter_max_sec: schedJitterSec,
      });
      setFeedback(
        `Đã hẹn lịch (${schedMode}) cho bài viết (${res.data.scheduled_target_ids?.length ?? 0} target).`
      );
      setScheduleModalPost(null);
      if (viewingPost?.id === res.data.post.id) {
        setViewingPost(res.data.post);
      }
      await loadPosts(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể hẹn lịch bài viết'));
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleCancelPost(post: PostDto) {
    if (!window.confirm(`Hủy toàn bộ target đang chờ của bài "${post.title || post.id}"?`)) {
      return;
    }
    setErrorMsg(null);
    setFeedback(null);
    setBusyActionId(post.id);
    try {
      const res = await postsApi.cancel(post.id);
      setFeedback(
        `Đã hủy ${res.data.cancelled_target_ids?.length ?? 0} target của bài viết.`
      );
      if (viewingPost?.id === post.id && res.data.post) {
        setViewingPost(res.data.post);
      }
      await loadPosts(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể hủy bài viết'));
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleDeletePost(post: PostDto) {
    if (!window.confirm(`Xóa vĩnh viễn bài viết "${post.title || post.id}"?`)) {
      return;
    }
    setErrorMsg(null);
    setFeedback(null);
    setBusyActionId(post.id);
    try {
      await postsApi.remove(post.id);
      setFeedback(`Đã xóa bài viết ${post.title || post.id}.`);
      if (viewingPost?.id === post.id) setViewingPost(null);
      await loadPosts(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể xóa bài viết'));
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleRetryTarget(target: PostTargetDto) {
    setErrorMsg(null);
    setFeedback(null);
    setBusyActionId(target.id);
    try {
      const res = await postsApi.retryTarget(target.id);
      if (res.data.already_published) {
        setFeedback(
          `Target ${target.page_name || target.page_id} đã được phát hiện đăng thành công trước đó (reconcile).`
        );
      } else {
        setFeedback(`Đã đưa target ${target.page_name || target.page_id} vào hàng đợi thử lại.`);
      }
      if (viewingPost) {
        await openDetails(viewingPost.id);
      }
      await loadPosts(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể thử lại target'));
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleCancelTarget(target: PostTargetDto) {
    if (!window.confirm(`Hủy target cho Page "${target.page_name || target.page_id}"?`)) {
      return;
    }
    setErrorMsg(null);
    setFeedback(null);
    setBusyActionId(target.id);
    try {
      await postsApi.cancelTarget(target.id);
      setFeedback(`Đã hủy target cho Page ${target.page_name || target.page_id}.`);
      if (viewingPost) {
        await openDetails(viewingPost.id);
      }
      await loadPosts(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể hủy target'));
    } finally {
      setBusyActionId(null);
    }
  }

  function togglePostSelection(postId: string) {
    setSelectedPostIds((prev) =>
      prev.includes(postId) ? prev.filter((id) => id !== postId) : [...prev, postId]
    );
  }

  function toggleSelectAllDeletablePosts() {
    const allIds = deletableVisiblePosts.map((p) => p.id);
    if (allIds.length > 0 && allIds.every((id) => selectedPostIds.includes(id))) {
      setSelectedPostIds([]);
    } else {
      setSelectedPostIds(allIds);
    }
  }

  async function handleConfirmBulkDeletePosts() {
    if (!confirmBulkDeletePosts || confirmBulkDeletePosts.length === 0) return;
    const targets = confirmBulkDeletePosts;
    setBulkDeleting(true);
    setBulkDeleteProgress({ done: 0, total: targets.length });
    setErrorMsg(null);
    setFeedback(null);

    const succeededIds: string[] = [];
    const failures: Array<{ label: string; error: string }> = [];

    for (let idx = 0; idx < targets.length; idx += 1) {
      const p = targets[idx];
      try {
        await postsApi.remove(p.id);
        succeededIds.push(p.id);
      } catch (err) {
        failures.push({
          label: p.title || p.base_message.slice(0, 30) || p.id,
          error: formatApiError(err, 'Không thể xóa bài viết'),
        });
      }
      setBulkDeleteProgress({ done: idx + 1, total: targets.length });
    }

    if (succeededIds.length > 0) {
      const deletedSet = new Set(succeededIds);
      setPosts((prev) => prev.filter((p) => !deletedSet.has(p.id)));
      setSelectedPostIds((prev) => prev.filter((id) => !deletedSet.has(id)));
      if (viewingPost && deletedSet.has(viewingPost.id)) {
        setViewingPost(null);
      }
    }

    setConfirmBulkDeletePosts(null);
    setBulkDeleting(false);
    setBulkDeleteProgress(null);

    if (failures.length === 0) {
      setSelectMode(false);
      setSelectedPostIds([]);
      setFeedback(`Đã xóa thành công ${succeededIds.length} bài viết.`);
    } else {
      if (succeededIds.length > 0) {
        setFeedback(`Đã xóa ${succeededIds.length}/${targets.length} bài viết.`);
      }
      setErrorMsg(
        `${failures.length}/${targets.length} bài không xóa được: ${failures
          .slice(0, 3)
          .map((f) => `${f.label} (${f.error})`)
          .join('; ')}${failures.length > 3 ? '...' : ''}`
      );
    }
  }

  return (
    <div className="space-y-4">
      {showHeader ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-slate-900">Bài viết & Lên lịch</h1>
            <p className="text-sm text-slate-600">
              Soạn bài, tùy biến nội dung từng Page, đăng ngay hoặc hẹn lịch nội bộ / Facebook
              native.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/bulk-posts"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <Layers className="h-3.5 w-3.5" />
              Đăng hàng loạt
            </Link>
            <button
              type="button"
              onClick={() => void loadPosts(null)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Làm mới
            </button>
            <button
              type="button"
              onClick={() => void openCreateModal()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              <Plus className="h-3.5 w-3.5" />
              Tạo bài viết
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-medium text-slate-600">
            Đang lọc các bài viết có target trên Page{' '}
            <strong className="text-slate-900">{fixedPageName || fixedPageId}</strong>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadPosts(null)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Làm mới
            </button>
            <button
              type="button"
              onClick={() => void openCreateModal()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
            >
              <Plus className="h-3.5 w-3.5" />
              Tạo bài viết cho Page này
            </button>
          </div>
        </div>
      )}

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

      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-3 text-xs">
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as '' | PostStatus)}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5"
        >
          {POST_STATUS_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        {!fixedPageId && (
          <select
            value={pageFilter}
            onChange={(e) => setPageFilter(e.target.value)}
            className="max-w-xs rounded-md border border-slate-300 bg-white px-2.5 py-1.5"
          >
            <option value="">Tất cả Page</option>
            {pages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.page_name}
              </option>
            ))}
          </select>
        )}

        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as '' | PostType)}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5"
        >
          <option value="">Tất cả loại bài</option>
          <option value="text">text</option>
          <option value="link">link</option>
          <option value="photo">photo</option>
          <option value="multi_photo">multi_photo</option>
          <option value="video">video</option>
        </select>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-700">
          <input
            type="checkbox"
            checked={includeDryRun}
            onChange={(e) => setIncludeDryRun(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-slate-300"
          />
          <span>Hiển thị target mô phỏng (dry_run)</span>
        </label>

        <span className="ml-auto text-slate-500">Đang hiển thị {visiblePosts.length} bài</span>
      </div>

      {/* Bulk Select Toolbar (draft / cancelled) */}
      {deletableVisiblePosts.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs shadow-xs">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setSelectMode((prev) => !prev);
                setSelectedPostIds([]);
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-medium transition-colors ${
                selectMode
                  ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {selectMode ? 'Thoát chọn' : 'Chọn bài'}
            </button>

            {selectMode && (
              <>
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-medium text-slate-700">
                  <input
                    type="checkbox"
                    checked={
                      deletableVisiblePosts.length > 0 &&
                      deletableVisiblePosts.every((p) => selectedPostIds.includes(p.id))
                    }
                    onChange={toggleSelectAllDeletablePosts}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
                  />
                  <span>Chọn tất cả bài xóa được ({deletableVisiblePosts.length})</span>
                </label>
                <span className="text-slate-500">
                  Đã chọn <strong className="text-slate-800">{selectedPostIds.length}</strong> bài
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {selectMode && selectedPostIds.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  const selectedSet = new Set(selectedPostIds);
                  setConfirmBulkDeletePosts(
                    deletableVisiblePosts.filter((p) => selectedSet.has(p.id))
                  );
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 font-medium text-white hover:bg-rose-700"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Xóa đã chọn ({selectedPostIds.length})
              </button>
            )}
          </div>
        </div>
      )}

      {/* Posts Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 font-semibold text-slate-600">
              <tr>
                {selectMode && <th className="w-10 px-3 py-3 text-center">Chọn</th>}
                <th className="px-4 py-3">Tiêu đề / Nội dung</th>
                <th className="px-4 py-3">Loại</th>
                <th className="px-4 py-3">Trạng thái</th>
                <th className="px-4 py-3">Tiến độ Target</th>
                <th className="px-4 py-3">Lịch / Cập nhật</th>
                <th className="px-4 py-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={selectMode ? 7 : 6} className="px-4 py-8 text-center text-slate-500">
                    Đang tải danh sách bài viết...
                  </td>
                </tr>
              ) : visiblePosts.length === 0 ? (
                <tr>
                  <td colSpan={selectMode ? 7 : 6} className="px-4 py-8 text-center text-slate-500">
                    Chưa có bài viết nào phù hợp bộ lọc.
                  </td>
                </tr>
              ) : (
                visiblePosts.map((post) => {
                  const statusBadge = getPostStatusBadge(post.status);
                  const canEdit = post.status === 'draft' || post.status === 'scheduled';
                  const canHardDelete = post.status === 'draft' || post.status === 'cancelled';
                  const canScheduleOrPublish =
                    post.targets.length > 0 &&
                    (post.status === 'draft' || post.status === 'scheduled');
                  const canCancel =
                    post.status === 'scheduled' || post.status === 'processing';
                  const hasReconcile = post.targets.some((t) => t.needs_reconcile);

                  return (
                    <tr key={post.id} className="hover:bg-slate-50/70">
                      {selectMode && (
                        <td className="px-3 py-3 text-center">
                          <input
                            type="checkbox"
                            disabled={!canHardDelete}
                            checked={canHardDelete && selectedPostIds.includes(post.id)}
                            title={
                              canHardDelete
                                ? 'Chọn để xóa'
                                : 'Chỉ xóa cứng được bài ở trạng thái draft hoặc cancelled'
                            }
                            onChange={() => togglePostSelection(post.id)}
                            className="h-4 w-4 rounded border-slate-300 text-indigo-600 disabled:cursor-not-allowed disabled:opacity-35"
                          />
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <div className="max-w-sm">
                          <div className="truncate font-semibold text-slate-900">
                            {post.title || post.base_message.slice(0, 60) || '(Không tiêu đề)'}
                          </div>
                          <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-500">
                            {post.base_message || post.link_url || '—'}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-700">
                        <span className="rounded bg-slate-100 px-2 py-0.5 font-medium">
                          {post.post_type}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1">
                          <StatusBadge label={statusBadge.label} tone={statusBadge.tone} />
                          {hasReconcile && <StatusBadge label="Cần đối soát" tone="amber" />}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-700">
                        <div className="font-medium">
                          {post.target_summary.published}/{post.target_summary.total} đã đăng
                        </div>
                        <div className="text-[11px] text-slate-500">
                          Chờ: {post.target_summary.scheduled} · Lỗi:{' '}
                          {post.target_summary.failed + post.target_summary.failed_retryable}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {post.scheduled_at ? (
                          <div>
                            <div className="font-medium text-slate-800">
                              {formatDateTime(post.scheduled_at)}
                            </div>
                            <div className="text-[11px] text-slate-500">{post.schedule_mode}</div>
                          </div>
                        ) : (
                          <span>{formatDateTime(post.updated_at)}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => void openDetails(post.id)}
                            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Eye className="h-3 w-3" />
                            Chi tiết
                          </button>
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => void openEditModal(post)}
                              className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                            >
                              <Pencil className="h-3 w-3" />
                              Sửa
                            </button>
                          )}
                          {canScheduleOrPublish && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setPubStaggerSec(0);
                                  setPubJitterSec(0);
                                  setPublishModalPost(post);
                                }}
                                className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100"
                              >
                                <Send className="h-3 w-3" />
                                Đăng ngay
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setSchedMode('internal');
                                  setSchedLocalAt(
                                    toVnDatetimeLocalInput(new Date(Date.now() + 20 * 60 * 1000))
                                  );
                                  setSchedStaggerSec(0);
                                  setSchedJitterSec(0);
                                  setScheduleModalPost(post);
                                }}
                                className="inline-flex items-center gap-1 rounded border border-sky-300 bg-sky-50 px-2 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100"
                              >
                                <CalendarClock className="h-3 w-3" />
                                Hẹn lịch
                              </button>
                            </>
                          )}
                          {canCancel && (
                            <button
                              type="button"
                              disabled={busyActionId === post.id}
                              onClick={() => void handleCancelPost(post)}
                              className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                            >
                              <Ban className="h-3 w-3" />
                              Hủy
                            </button>
                          )}
                          {canHardDelete && (
                            <button
                              type="button"
                              disabled={busyActionId === post.id}
                              onClick={() => void handleDeletePost(post)}
                              className="inline-flex items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                            >
                              <Trash2 className="h-3 w-3" />
                              Xóa
                            </button>
                          )}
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
              onClick={() => void loadPosts(nextCursor)}
              className="rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {loadingMore ? 'Đang tải thêm...' : 'Tải thêm'}
            </button>
          </div>
        )}
      </div>

      {/* Create / Edit Post Modal */}
      {editorOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleSavePost}
            className="flex max-h-[92vh] w-full max-w-3xl flex-col rounded-xl bg-white shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <h3 className="text-base font-semibold text-slate-900">
                {editingPostId ? 'Chỉnh sửa bài viết' : 'Tạo bài viết mới'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setEditorOpen(false);
                  setErrorMsg('');
                }}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
              {errorMsg && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                  {errorMsg}
                </div>
              )}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label className="mb-1 block font-medium text-slate-700">
                    Tiêu đề nội bộ (tùy chọn)
                  </label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="VD: Chiến dịch cuối tuần..."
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
                  Nội dung bài viết (base_message)
                </label>
                <textarea
                  rows={4}
                  value={baseMessage}
                  onChange={(e) => setBaseMessage(e.target.value)}
                  placeholder="Nhập nội dung bài viết (có thể dùng biến {{ten_page}}, {{branch_name}}...)"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2"
                />
              </div>

              {postType === 'link' && (
                <div>
                  <label className="mb-1 block font-medium text-slate-700">
                    Link URL (bắt buộc cho bài link)
                  </label>
                  <input
                    type="url"
                    required
                    value={linkUrl}
                    onChange={(e) => setLinkUrl(e.target.value)}
                    placeholder="https://example.com/landing-page"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2"
                  />
                </div>
              )}

              <MediaPickerSection
                postType={postType}
                selectedIds={mediaAssetIds}
                mediaCatalog={mediaCatalog}
                loading={mediaLoading}
                onRefresh={() => void refreshMediaCatalog()}
                onChange={setMediaAssetIds}
              />

              {editingPostId && editingPostStatus !== 'draft' ? (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-800">
                  Bài viết đang ở trạng thái <strong>{editingPostStatus}</strong> — chỉ được chỉnh
                  sửa nội dung/tiêu đề/media, không thể thay đổi danh sách Page đích.
                </div>
              ) : (
                <PageAndGroupSelector
                  pages={pages}
                  groups={groups}
                  selectedPageIds={selectedPageIds}
                  selectedGroupIds={[]}
                  pageVariants={pageVariants}
                  onChangePageIds={setSelectedPageIds}
                  onChangePageVariants={setPageVariants}
                  maxTargets={50}
                />
              )}

              <div className="max-w-xs">
                <label className="mb-1 block font-medium text-slate-700">
                  Cửa sổ chống trùng nội dung (giờ, 0..720)
                </label>
                <input
                  type="number"
                  min={0}
                  max={720}
                  value={dedupWindowHours}
                  onChange={(e) => setDedupWindowHours(Number(e.target.value || 0))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {saving ? 'Đang lưu...' : editingPostId ? 'Lưu cập nhật' : 'Lưu bài nháp'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Post & Targets Detail Modal */}
      {(detailLoading || viewingPost) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="flex max-h-[92vh] w-full max-w-4xl flex-col rounded-xl bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Chi tiết bài viết & Trạng thái từng Page
                </h3>
                {viewingPost && (
                  <p className="font-mono text-[11px] text-slate-500">{viewingPost.id}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setViewingPost(null)}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
              {detailLoading ? (
                <div className="py-10 text-center text-slate-500">Đang tải chi tiết...</div>
              ) : viewingPost ? (
                <>
                  <div className="grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3 sm:grid-cols-2">
                    <div>
                      <span className="font-semibold text-slate-600">Tiêu đề: </span>
                      <span className="text-slate-900">{viewingPost.title || '—'}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-slate-600">Trạng thái:</span>
                      <StatusBadge
                        label={getPostStatusBadge(viewingPost.status).label}
                        tone={getPostStatusBadge(viewingPost.status).tone}
                      />
                    </div>
                    <div>
                      <span className="font-semibold text-slate-600">Loại bài: </span>
                      <span className="text-slate-900">
                        {getPostTypeLabel(viewingPost.post_type)}
                      </span>
                    </div>
                    <div>
                      <span className="font-semibold text-slate-600">Lịch hẹn: </span>
                      <span className="text-slate-900">
                        {viewingPost.scheduled_at
                          ? `${formatDateTime(viewingPost.scheduled_at)} (${viewingPost.schedule_mode})`
                          : 'Chưa hẹn lịch'}
                      </span>
                    </div>
                    <div className="sm:col-span-2">
                      <span className="font-semibold text-slate-600">Nội dung gốc:</span>
                      <pre className="mt-1 whitespace-pre-wrap rounded border border-slate-200 bg-white p-2 font-sans text-slate-800">
                        {viewingPost.base_message || '(Trống)'}
                      </pre>
                    </div>
                    {viewingPost.link_url && (
                      <div className="sm:col-span-2">
                        <span className="font-semibold text-slate-600">Link URL: </span>
                        <a
                          href={viewingPost.link_url}
                          target="_blank"
                          rel="noreferrer"
                          className="break-all text-sky-700 underline"
                        >
                          {viewingPost.link_url}
                        </a>
                      </div>
                    )}
                    {viewingPost.media_asset_ids.length > 0 && (
                      <div className="sm:col-span-2">
                        <span className="font-semibold text-slate-600">
                          Media đính kèm ({viewingPost.media_asset_ids.length}):{' '}
                        </span>
                        <span className="font-mono text-[11px] text-slate-700">
                          {viewingPost.media_asset_ids.join(', ')}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h4 className="text-sm font-semibold text-slate-900">
                        Danh sách Targets ({viewingPost.targets.length})
                      </h4>
                      <button
                        type="button"
                        onClick={() => void openDetails(viewingPost.id)}
                        className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <RefreshCw className="h-3 w-3" />
                        Cập nhật trạng thái
                      </button>
                    </div>

                    {viewingPost.targets.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-slate-300 p-4 text-center text-slate-500">
                        Bài viết chưa gắn Page đích nào.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {viewingPost.targets.map((target) => {
                          const tBadge = getPostTargetStatusBadge(target.status);
                          const canRetry =
                            target.status === 'failed' ||
                            target.status === 'failed_retryable' ||
                            target.needs_reconcile;
                          const canCancelTarget =
                            target.status === 'draft' ||
                            target.status === 'scheduled' ||
                            target.status === 'scheduled_on_fb' ||
                            target.status === 'failed_retryable';

                          return (
                            <div
                              key={target.id}
                              className="space-y-2 rounded-lg border border-slate-200 bg-white p-3"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-semibold text-slate-900">
                                    {target.page_name || target.page_id}
                                  </span>
                                  <StatusBadge label={tBadge.label} tone={tBadge.tone} />
                                  {target.is_dry_run && <StatusBadge label="dry_run" tone="amber" />}
                                  {target.needs_reconcile && (
                                    <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                                      <AlertTriangle className="h-3 w-3" />
                                      needs_reconcile
                                    </span>
                                  )}
                                </div>

                                <div className="flex items-center gap-1.5">
                                  {target.status === 'published' && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setInsightsIncludeDryRun(target.is_dry_run);
                                        setInsightsTargetId(target.id);
                                      }}
                                      className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100"
                                    >
                                      <TrendingUp className="h-3 w-3" />
                                      Insights
                                    </button>
                                  )}
                                  {canRetry && (
                                    <button
                                      type="button"
                                      disabled={busyActionId === target.id}
                                      onClick={() => void handleRetryTarget(target)}
                                      className="inline-flex items-center gap-1 rounded border border-sky-300 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100 disabled:opacity-50"
                                    >
                                      <RotateCcw className="h-3 w-3" />
                                      Retry
                                    </button>
                                  )}
                                  {canCancelTarget && (
                                    <button
                                      type="button"
                                      disabled={busyActionId === target.id}
                                      onClick={() => void handleCancelTarget(target)}
                                      className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                                    >
                                      <Ban className="h-3 w-3" />
                                      Hủy target
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="grid grid-cols-1 gap-1.5 text-[11px] text-slate-600 sm:grid-cols-3">
                                <div>
                                  <strong>Attempts:</strong> {target.attempt_count}/
                                  {target.max_attempts}
                                </div>
                                <div>
                                  <strong>Scheduled:</strong>{' '}
                                  {formatDateTime(target.scheduled_for)}
                                </div>
                                <div>
                                  <strong>Published:</strong>{' '}
                                  {formatDateTime(target.published_at)}
                                </div>
                                <div className="sm:col-span-2">
                                  <strong>fb_post_id:</strong>{' '}
                                  <span className="font-mono text-slate-900">
                                    {target.fb_post_id || '—'}
                                  </span>
                                  {(() => {
                                    const fbUrl = buildFacebookPostUrl(target, viewingPost.post_type);
                                    if (!fbUrl) return null;
                                    return (
                                      <a
                                        href={fbUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="ml-2 inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline"
                                      >
                                        <ExternalLink className="h-3 w-3" />
                                        Xem bài trên Facebook
                                      </a>
                                    );
                                  })()}
                                </div>
                                <div>
                                  <strong>Mode:</strong> {target.schedule_mode || '—'}
                                </div>
                              </div>

                              {target.rendered_message && (
                                <div className="rounded bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-700">
                                  <strong className="text-slate-500">Nội dung render:</strong>{' '}
                                  {target.rendered_message}
                                </div>
                              )}

                              {target.last_error_message && (
                                <div className="rounded border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800">
                                  <strong>Lỗi:</strong> {target.last_error_message}
                                  {target.last_error_code
                                    ? ` (code=${target.last_error_code}${
                                        target.last_error_subcode
                                          ? `, subcode=${target.last_error_subcode}`
                                          : ''
                                      })`
                                    : ''}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* Publish Now Modal */}
      {publishModalPost && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handlePublishNowSubmit}
            className="w-full max-w-md space-y-4 rounded-xl bg-white p-5 shadow-xl text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-base font-semibold text-slate-900">Đăng bài ngay</h3>
              <button
                type="button"
                onClick={() => {
                  setPublishModalPost(null);
                  setErrorMsg('');
                }}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {errorMsg && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {errorMsg}
              </div>
            )}
            <p className="text-slate-600">
              Hệ thống đang ở chế độ{' '}
              <strong>{dryRun ? 'DRY_RUN (mô phỏng)' : 'LIVE (đăng thật)'}</strong>. Bài viết:{' '}
              <strong>{publishModalPost.title || publishModalPost.id}</strong> (
              {publishModalPost.targets.length} Page).
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block font-medium text-slate-700">
                  Giãn cách giữa Page (giây)
                </label>
                <input
                  type="number"
                  min={0}
                  max={3600}
                  value={pubStaggerSec}
                  onChange={(e) => setPubStaggerSec(Number(e.target.value || 0))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">
                  Jitter ngẫu nhiên (giây)
                </label>
                <input
                  type="number"
                  min={0}
                  max={600}
                  value={pubJitterSec}
                  onChange={(e) => setPubJitterSec(Number(e.target.value || 0))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-200 pt-3">
              <button
                type="button"
                onClick={() => setPublishModalPost(null)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 font-medium text-slate-700"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={busyActionId === publishModalPost.id}
                className="rounded-lg bg-emerald-600 px-4 py-1.5 font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {busyActionId === publishModalPost.id ? 'Đang xếp hàng...' : 'Xác nhận đăng ngay'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Schedule Modal */}
      {scheduleModalPost && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleScheduleSubmit}
            className="w-full max-w-md space-y-4 rounded-xl bg-white p-5 shadow-xl text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-base font-semibold text-slate-900">Hẹn lịch bài viết</h3>
              <button
                type="button"
                onClick={() => {
                  setScheduleModalPost(null);
                  setErrorMsg('');
                }}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {errorMsg && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {errorMsg}
              </div>
            )}

            <div>
              <label className="mb-1 block font-medium text-slate-700">Chế độ hẹn lịch</label>
              <select
                value={schedMode}
                onChange={(e) => setSchedMode(e.target.value as 'internal' | 'fb_native')}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2"
              >
                <option value="internal">
                  internal — Hàng đợi pg-boss nội bộ (tối thiểu +30 giây)
                </option>
                <option value="fb_native">
                  fb_native — Hẹn lịch trực tiếp trên Meta (10 phút .. 30 ngày)
                </option>
              </select>
            </div>

            <div>
              <label className="mb-1 block font-medium text-slate-700">
                Thời gian dự kiến (giờ Việt Nam, Asia/Ho_Chi_Minh)
              </label>
              <input
                type="datetime-local"
                required
                value={schedLocalAt}
                onChange={(e) => setSchedLocalAt(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block font-medium text-slate-700">
                  Giãn cách (stagger_delay_sec)
                </label>
                <input
                  type="number"
                  min={0}
                  max={3600}
                  value={schedStaggerSec}
                  onChange={(e) => setSchedStaggerSec(Number(e.target.value || 0))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">
                  Jitter ngẫu nhiên (giây)
                </label>
                <input
                  type="number"
                  min={0}
                  max={600}
                  value={schedJitterSec}
                  onChange={(e) => setSchedJitterSec(Number(e.target.value || 0))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-200 pt-3">
              <button
                type="button"
                onClick={() => setScheduleModalPost(null)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 font-medium text-slate-700"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={busyActionId === scheduleModalPost.id}
                className="rounded-lg bg-slate-900 px-4 py-1.5 font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {busyActionId === scheduleModalPost.id ? 'Đang lưu lịch...' : 'Xác nhận hẹn lịch'}
              </button>
            </div>
          </form>
        </div>
      )}

      {insightsTargetId && (
        <TargetInsightsModal
          targetId={insightsTargetId}
          initialIncludeDryRun={insightsIncludeDryRun}
          onClose={() => setInsightsTargetId(null)}
          onSyncQueued={(msg) => setFeedback(msg)}
        />
      )}

      {confirmBulkDeletePosts && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Trash2 className="h-4 w-4 text-rose-600" />
                <h3 className="text-sm font-semibold text-slate-900">
                  Xác nhận xóa {confirmBulkDeletePosts.length} bài viết
                </h3>
              </div>
              <button
                type="button"
                disabled={bulkDeleting}
                onClick={() => setConfirmBulkDeletePosts(null)}
                className="rounded p-1 text-slate-400 hover:bg-slate-100 disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2 text-xs text-slate-700">
              <p>
                Bạn sắp xóa vĩnh viễn{' '}
                <strong className="text-slate-900">{confirmBulkDeletePosts.length}</strong> bài viết
                ở trạng thái <span className="font-mono">draft/cancelled</span>:
              </p>
              <ul className="max-h-32 space-y-1 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-[11px] text-slate-600">
                {confirmBulkDeletePosts.slice(0, 6).map((p) => (
                  <li key={p.id} className="truncate">
                    • {p.title || p.base_message.slice(0, 45) || p.id}
                  </li>
                ))}
                {confirmBulkDeletePosts.length > 6 && (
                  <li className="text-slate-400">
                    ...và {confirmBulkDeletePosts.length - 6} bài viết khác
                  </li>
                )}
              </ul>
              {bulkDeleting && bulkDeleteProgress && (
                <p className="font-medium text-indigo-700">
                  Đang xóa: {bulkDeleteProgress.done}/{bulkDeleteProgress.total} bài...
                </p>
              )}
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={bulkDeleting}
                onClick={() => setConfirmBulkDeletePosts(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={bulkDeleting}
                onClick={() => void handleConfirmBulkDeletePosts()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-60"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {bulkDeleting
                  ? 'Đang xóa...'
                  : `Xóa ${confirmBulkDeletePosts.length} bài viết`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
