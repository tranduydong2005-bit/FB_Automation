import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Bookmark,
  BookmarkPlus,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Eye,
  FileText,
  Film,
  FlaskConical,
  Globe,
  Image as ImageIcon,
  Info,
  Layers,
  Link2,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  buildFacebookPostUrl,
  formatApiError,
  getPagePreflightIssue,
  loadAllPageGroupsCatalog,
  loadAllPagesCatalog,
  loadReadyMediaCatalog,
  MediaPickerSection,
  PageAndGroupSelector,
  toVnDatetimeLocalInput,
  validatePostContentClient,
  vnDatetimeLocalToIsoOffset,
} from '../components/PostFormHelpers';
import {
  formatDateTime,
  getPostStatusBadge,
  getPostTargetStatusBadge,
  getPostTypeLabel,
  StatusBadge,
} from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { ApiError, bulkPostsApi, pagesApi, postsApi } from '../lib/api';
import type {
  FbPage,
  MediaAsset,
  PageGroup,
  PostDto,
  PostTargetDto,
  PostType,
  QuotaToday,
  ScheduleMode,
} from '../types/api';

type BulkModeOption = 'immediate' | 'internal' | 'fb_native' | 'draft';
type ResultFilterTab = 'all' | 'published' | 'pending' | 'failed';

interface SavedBulkTemplate {
  id: string;
  name: string;
  title: string;
  postType: PostType;
  baseMessage: string;
  linkUrl: string;
  staggerDelaySec: number;
  jitterMaxSec: number;
  dedupWindowHours: number;
  updatedAt: string;
}

interface LocalBulkDraft {
  title: string;
  postType: PostType;
  baseMessage: string;
  linkUrl: string;
  mode: BulkModeOption;
  staggerDelaySec: number;
  jitterMaxSec: number;
  dedupWindowHours: number;
  selectedPageIds: string[];
  selectedGroupIds: string[];
  pageVariants: Record<string, string>;
  updatedAt: string;
}

function readLocalJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeLocalJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Bỏ qua nếu trình duyệt chặn storage
  }
}

const TEMPLATE_RE = /\{\{([a-zA-Z0-9_]{1,32})\}\}|\{([a-zA-Z0-9_]{1,32})\}/g;

const MODE_LABELS: Record<BulkModeOption, string> = {
  internal: 'Hẹn lịch nội bộ',
  fb_native: 'Hẹn lịch trực tiếp trên Facebook',
  draft: 'Lưu nháp nhiều Page',
  immediate: 'Đăng ngay hàng loạt',
};

function buildTemplateVarsForPreview(page: FbPage | undefined): Record<string, string> {
  if (!page) return {};
  return {
    ...(page.page_name ? { page_name: page.page_name } : {}),
    ...(page.template_variables || {}),
  };
}

function renderPreviewMessage(raw: string, page: FbPage | undefined): string {
  if (!raw) return '';
  if (!page) return raw;
  const vars = buildTemplateVarsForPreview(page);
  return raw
    .replace(TEMPLATE_RE, (full, k1, k2) => {
      const key = k1 || k2;
      if (key && Object.hasOwn(vars, key) && vars[key] !== undefined && vars[key] !== null) {
        return String(vars[key]);
      }
      return full;
    })
    .trim();
}

function extractTemplateKeys(raw: string): string[] {
  const keys = new Set<string>();
  let m: RegExpExecArray | null;
  const re = new RegExp(TEMPLATE_RE.source, 'g');
  while ((m = re.exec(raw)) !== null) {
    const key = m[1] || m[2];
    if (key) keys.add(key);
  }
  return Array.from(keys);
}

function formatDurationVi(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  if (sec < 60) return `${sec} giây`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins} phút ${remSec} giây` : `${mins} phút`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} giờ ${remMins} phút` : `${hours} giờ`;
}

function isPendingTarget(target: PostTargetDto): boolean {
  return (
    target.status === 'scheduled' ||
    target.status === 'scheduled_on_fb' ||
    target.status === 'publishing' ||
    target.status === 'draft'
  );
}

function isFailedTarget(target: PostTargetDto): boolean {
  return target.status === 'failed' || target.status === 'failed_retryable';
}

export function BulkPostsPage() {
  const { dryRun, user } = useAuth();
  const templatesStorageKey = `fb_auto_bulk_templates_v1:${user?.id || 'anon'}`;
  const localDraftStorageKey = `fb_auto_bulk_local_draft_v1:${user?.id || 'anon'}`;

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

  const [mode, setMode] = useState<BulkModeOption>('internal');
  const [scheduledLocalAt, setScheduledLocalAt] = useState(() =>
    toVnDatetimeLocalInput(new Date(Date.now() + 20 * 60 * 1000))
  );
  const [staggerDelaySec, setStaggerDelaySec] = useState(60);
  const [jitterMaxSec, setJitterMaxSec] = useState(15);
  const [dedupWindowHours, setDedupWindowHours] = useState(24);

  const [previewPageId, setPreviewPageId] = useState<string>('');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorDetailsJson, setErrorDetailsJson] = useState<string | null>(null);

  // P0: Review modal, LIVE confirmation & quota/dedup pre-check
  const [reviewModalOpen, setReviewModalOpen] = useState(false);
  const [reviewForcedDryRun, setReviewForcedDryRun] = useState(false);
  const [reviewConfirmText, setReviewConfirmText] = useState('');
  const [reviewCheckLoading, setReviewCheckLoading] = useState(false);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [quotaByPageId, setQuotaByPageId] = useState<Record<string, QuotaToday>>({});
  const [recentRealPosts, setRecentRealPosts] = useState<PostDto[]>([]);

  // Campaign tracking & history
  const [recentCampaigns, setRecentCampaigns] = useState<PostDto[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const [activeCampaign, setActiveCampaign] = useState<PostDto | null>(null);
  const [resultFilter, setResultFilter] = useState<ResultFilterTab>('all');
  const [campaignFeedback, setCampaignFeedback] = useState<string | null>(null);
  const [campaignError, setCampaignError] = useState<string | null>(null);
  const [busyTargetId, setBusyTargetId] = useState<string | null>(null);
  const [bulkActionBusy, setBulkActionBusy] = useState<'retry_all' | 'cancel_all' | null>(null);

  // P2 (13): Lưu mẫu & nháp (chỉ lưu nội dung/cấu hình không nhạy cảm ở trình duyệt)
  const [savedTemplates, setSavedTemplates] = useState<SavedBulkTemplate[]>(() =>
    readLocalJson<SavedBulkTemplate[]>(templatesStorageKey, [])
  );
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [savingTemplateOpen, setSavingTemplateOpen] = useState(false);
  const [templateNameInput, setTemplateNameInput] = useState('');
  const [localDraftAvailable, setLocalDraftAvailable] = useState<LocalBulkDraft | null>(() =>
    readLocalJson<LocalBulkDraft | null>(localDraftStorageKey, null)
  );
  const [templateNotice, setTemplateNotice] = useState<string | null>(null);

  const pageMap = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);
  const mediaMap = useMemo(() => new Map(mediaCatalog.map((m) => [m.id, m])), [mediaCatalog]);

  const fetchQuotaForPageIds = useCallback(async (pageIds: string[]) => {
    if (pageIds.length === 0) return;
    setQuotaLoading(true);
    try {
      const quotaUpdates: Record<string, QuotaToday> = {};
      const batchSize = 5;
      for (let i = 0; i < pageIds.length; i += batchSize) {
        const chunk = pageIds.slice(i, i + batchSize);
        const results = await Promise.allSettled(chunk.map((pid) => pagesApi.getDetails(pid)));
        results.forEach((res, idx) => {
          if (res.status === 'fulfilled' && res.value.data.quota_today) {
            quotaUpdates[chunk[idx]] = res.value.data.quota_today;
          }
        });
      }
      if (Object.keys(quotaUpdates).length > 0) {
        setQuotaByPageId((prev) => ({ ...prev, ...quotaUpdates }));
      }
    } finally {
      setQuotaLoading(false);
    }
  }, []);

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
      void fetchQuotaForPageIds(loadedPages.map((p) => p.id));
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không tải được dữ liệu Page / Nhóm / Media'));
    } finally {
      setCatalogLoading(false);
    }
  }, [fetchQuotaForPageIds]);

  const loadRecentCampaigns = useCallback(
    async (selectNewestIfEmpty = false) => {
      setLoadingRecent(true);
      try {
        const res = await postsApi.list({ limit: 20, include_dry_run: Boolean(dryRun) });
        const bulkItems = res.data.items.filter(
          (item) => item.targets.length > 1 || item.target_summary.total > 1
        );
        setRecentCampaigns(bulkItems);
        if (selectNewestIfEmpty && bulkItems.length > 0) {
          setActiveCampaign((prev) => prev ?? bulkItems[0]);
        }
      } catch {
        // Bỏ qua lỗi nạp lịch sử phụ để không làm gián đoạn form chính
      } finally {
        setLoadingRecent(false);
      }
    },
    [dryRun]
  );

  useEffect(() => {
    void loadCatalogs();
    void loadRecentCampaigns(true);
  }, [loadCatalogs, loadRecentCampaigns]);

  // Đồng bộ templates / local draft theo user hiện tại
  useEffect(() => {
    setSavedTemplates(readLocalJson<SavedBulkTemplate[]>(templatesStorageKey, []));
    setLocalDraftAvailable(readLocalJson<LocalBulkDraft | null>(localDraftStorageKey, null));
  }, [templatesStorageKey, localDraftStorageKey]);

  // Tự động lưu nháp cục bộ (không chứa token/bí mật) khi người dùng đang soạn
  useEffect(() => {
    const hasContent =
      title.trim().length > 0 ||
      baseMessage.trim().length > 0 ||
      linkUrl.trim().length > 0 ||
      selectedPageIds.length > 0 ||
      selectedGroupIds.length > 0;
    if (!hasContent) return;

    const timer = window.setTimeout(() => {
      const snapshot: LocalBulkDraft = {
        title,
        postType,
        baseMessage,
        linkUrl,
        mode,
        staggerDelaySec,
        jitterMaxSec,
        dedupWindowHours,
        selectedPageIds,
        selectedGroupIds,
        pageVariants,
        updatedAt: new Date().toISOString(),
      };
      writeLocalJson(localDraftStorageKey, snapshot);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [
    title,
    postType,
    baseMessage,
    linkUrl,
    mode,
    staggerDelaySec,
    jitterMaxSec,
    dedupWindowHours,
    selectedPageIds,
    selectedGroupIds,
    pageVariants,
    localDraftStorageKey,
  ]);

  function handleSaveTemplate() {
    const name = templateNameInput.trim() || title.trim();
    if (!name) {
      setTemplateNotice('Vui lòng nhập tên mẫu trước khi lưu.');
      return;
    }
    const nextItem: SavedBulkTemplate = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      title,
      postType,
      baseMessage,
      linkUrl,
      staggerDelaySec,
      jitterMaxSec,
      dedupWindowHours,
      updatedAt: new Date().toISOString(),
    };
    const nextList = [nextItem, ...savedTemplates].slice(0, 25);
    setSavedTemplates(nextList);
    writeLocalJson(templatesStorageKey, nextList);
    setSelectedTemplateId(nextItem.id);
    setTemplateNameInput('');
    setSavingTemplateOpen(false);
    setTemplateNotice(`Đã lưu mẫu "${nextItem.name}".`);
  }

  function handleApplyTemplate(templateId: string) {
    setSelectedTemplateId(templateId);
    const tpl = savedTemplates.find((item) => item.id === templateId);
    if (!tpl) return;
    setTitle(tpl.title);
    handleChangePostType(tpl.postType);
    setBaseMessage(tpl.baseMessage);
    setLinkUrl(tpl.linkUrl);
    setStaggerDelaySec(tpl.staggerDelaySec);
    setJitterMaxSec(tpl.jitterMaxSec);
    setDedupWindowHours(tpl.dedupWindowHours);
    setTemplateNotice(`Đã áp dụng mẫu "${tpl.name}".`);
  }

  function handleDeleteTemplate() {
    if (!selectedTemplateId) return;
    const tpl = savedTemplates.find((item) => item.id === selectedTemplateId);
    const nextList = savedTemplates.filter((item) => item.id !== selectedTemplateId);
    setSavedTemplates(nextList);
    writeLocalJson(templatesStorageKey, nextList);
    setSelectedTemplateId('');
    if (tpl) {
      setTemplateNotice(`Đã xóa mẫu "${tpl.name}".`);
    }
  }

  function handleRestoreLocalDraft() {
    if (!localDraftAvailable) return;
    setTitle(localDraftAvailable.title || '');
    handleChangePostType(localDraftAvailable.postType || 'text');
    setBaseMessage(localDraftAvailable.baseMessage || '');
    setLinkUrl(localDraftAvailable.linkUrl || '');
    setMode(localDraftAvailable.mode || 'internal');
    setStaggerDelaySec(localDraftAvailable.staggerDelaySec ?? 60);
    setJitterMaxSec(localDraftAvailable.jitterMaxSec ?? 15);
    setDedupWindowHours(localDraftAvailable.dedupWindowHours ?? 24);
    setSelectedPageIds(localDraftAvailable.selectedPageIds || []);
    setSelectedGroupIds(localDraftAvailable.selectedGroupIds || []);
    setPageVariants(localDraftAvailable.pageVariants || {});
    setTemplateNotice('Đã khôi phục bản nháp cục bộ gần nhất.');
  }

  function handleDiscardLocalDraft() {
    try {
      window.localStorage.removeItem(localDraftStorageKey);
    } catch {
      // Bỏ qua
    }
    setLocalDraftAvailable(null);
    setTemplateNotice('Đã xóa bản nháp cục bộ.');
  }

  function handleLoadCampaignIntoForm(campaign: PostDto) {
    setTitle(campaign.title || '');
    handleChangePostType(campaign.post_type);
    setBaseMessage(campaign.base_message || '');
    setLinkUrl(campaign.link_url || '');
    setMediaAssetIds(campaign.media_asset_ids || []);
    const pageIds = Array.from(new Set(campaign.targets.map((t) => t.page_id)));
    setSelectedGroupIds([]);
    setSelectedPageIds(pageIds);
    const variants: Record<string, string> = {};
    for (const t of campaign.targets) {
      if (t.variant_message) variants[t.page_id] = t.variant_message;
    }
    setPageVariants(variants);
    setTemplateNotice(
      `Đã nạp nội dung từ "${campaign.title || campaign.id.slice(0, 8)}" (${pageIds.length} Page) vào biểu mẫu.`
    );
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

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

  // Keep previewPageId synced with selected pages
  useEffect(() => {
    if (resolvedUniquePageIds.length === 0) {
      setPreviewPageId('');
      return;
    }
    if (!previewPageId || !resolvedUniquePageIds.includes(previewPageId)) {
      setPreviewPageId(resolvedUniquePageIds[0]);
    }
  }, [resolvedUniquePageIds, previewPageId]);

  // Pre-flight check on selected pages (including quota_today)
  const preflightIssues = useMemo(() => {
    const issues: Array<{ page: FbPage; reason: string }> = [];
    for (const pid of resolvedUniquePageIds) {
      const page = pageMap.get(pid);
      if (!page) continue;
      const reason = getPagePreflightIssue(page, quotaByPageId[pid]);
      if (reason) {
        issues.push({ page, reason });
      }
    }
    return issues;
  }, [resolvedUniquePageIds, pageMap, quotaByPageId]);

  function handleRemoveInvalidPages() {
    const invalidIds = new Set(preflightIssues.map((i) => i.page.id));
    if (invalidIds.size === 0) return;

    const validSelectedSet = new Set(
      resolvedUniquePageIds.filter((pid) => !invalidIds.has(pid))
    );
    setSelectedGroupIds([]);
    setSelectedPageIds(Array.from(validSelectedSet));
  }

  function insertTemplateVariable(token: string) {
    const el = textareaRef.current;
    if (!el) {
      setBaseMessage((prev) => (prev ? `${prev} ${token}` : token));
      return;
    }
    const start = el.selectionStart ?? baseMessage.length;
    const end = el.selectionEnd ?? baseMessage.length;
    const next = baseMessage.slice(0, start) + token + baseMessage.slice(end);
    setBaseMessage(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + token.length;
      el.setSelectionRange(pos, pos);
    });
  }

  function handleChangePostType(nextType: PostType) {
    setPostType(nextType);
    if (nextType === 'text' || nextType === 'link') setMediaAssetIds([]);
    if (nextType !== 'link') setLinkUrl('');
    if (nextType === 'photo' || nextType === 'video') {
      setMediaAssetIds((prev) => prev.slice(0, 1));
    }
  }

  const submitBlockReasons = useMemo(() => {
    const reasons: string[] = [];
    const contentErr = validatePostContentClient({
      postType,
      baseMessage,
      linkUrl,
      mediaAssetIds,
    });
    if (contentErr) reasons.push(contentErr);

    if (resolvedUniquePageIds.length === 0) {
      reasons.push('Chưa chọn Page hoặc Nhóm Page đích.');
    } else if (resolvedUniquePageIds.length > 50) {
      reasons.push(
        `Đã chọn ${resolvedUniquePageIds.length} Page, vượt quá giới hạn tối đa 50 Page mỗi lượt.`
      );
    }

    if (mode === 'internal' || mode === 'fb_native') {
      const scheduledIso = vnDatetimeLocalToIsoOffset(scheduledLocalAt);
      const ms = Date.parse(scheduledIso);
      if (!scheduledIso || Number.isNaN(ms)) {
        reasons.push('Thời gian hẹn lịch chưa hợp lệ.');
      } else {
        const diffMs = ms - Date.now();
        if (mode === 'fb_native') {
          const maxSpanMs =
            Math.max(0, resolvedUniquePageIds.length - 1) * staggerDelaySec * 1000 +
            jitterMaxSec * 1000;
          if (diffMs < 10 * 60 * 1000 || diffMs + maxSpanMs > 30 * 24 * 60 * 60 * 1000) {
            reasons.push(
              'Hẹn lịch Meta native cần mốc đầu >= +10 phút và mốc Page cuối <= +30 ngày.'
            );
          }
        } else if (diffMs <= 30 * 1000) {
          reasons.push('Hẹn lịch nội bộ cần thời gian lớn hơn hiện tại ít nhất 30 giây.');
        }
      }
    }

    return reasons;
  }, [
    postType,
    baseMessage,
    linkUrl,
    mediaAssetIds,
    resolvedUniquePageIds.length,
    mode,
    scheduledLocalAt,
    staggerDelaySec,
    jitterMaxSec,
  ]);

  const dryRunBlockReason =
    mode === 'draft'
      ? 'Chế độ Lưu nháp chưa thực hiện đăng bài nên không cần chạy thử.'
      : submitBlockReasons[0] ?? null;

  async function refreshReviewChecks(targetIds: string[]) {
    setReviewCheckLoading(true);
    try {
      await fetchQuotaForPageIds(targetIds);

      if (dedupWindowHours > 0) {
        const postsRes = await postsApi.list({ limit: 50, include_dry_run: false });
        setRecentRealPosts(postsRes.data.items);
      } else {
        setRecentRealPosts([]);
      }
    } catch {
      // Best-effort check trên UI; backend vẫn kiểm tra chính thức khi submit
    } finally {
      setReviewCheckLoading(false);
    }
  }

  function openReviewModal(forcedDryRun: boolean) {
    setErrorMsg(null);
    setErrorDetailsJson(null);
    setCampaignFeedback(null);
    setCampaignError(null);

    if (submitBlockReasons.length > 0) {
      setErrorMsg(submitBlockReasons[0]);
      return;
    }
    if (forcedDryRun && mode === 'draft') {
      setErrorMsg('Chế độ Lưu nháp không hỗ trợ Chạy thử (dry run).');
      return;
    }

    setReviewForcedDryRun(forcedDryRun);
    setReviewConfirmText('');
    setReviewModalOpen(true);
    void refreshReviewChecks(resolvedUniquePageIds);
  }

  async function executeCampaignSubmit(forcedDryRun: boolean) {
    setErrorMsg(null);
    setErrorDetailsJson(null);
    setCampaignFeedback(null);
    setCampaignError(null);

    if (submitBlockReasons.length > 0) {
      setErrorMsg(submitBlockReasons[0]);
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
          ...(forcedDryRun ? { dry_run: true as const } : {}),
          targets: resolvedUniquePageIds.map((pid) =>
            filteredVariants[pid]
              ? { page_id: pid, variant_message: filteredVariants[pid] }
              : { page_id: pid }
          ),
        });
        setReviewModalOpen(false);
        setActiveCampaign(res.data.post);
        setResultFilter('all');
        setCampaignFeedback(
          `Đã lưu nháp chiến dịch cho ${res.data.post.targets.length} Page đích.`
        );
        void loadRecentCampaigns(false);
        return;
      }

      const scheduledIso =
        mode === 'internal' || mode === 'fb_native'
          ? vnDatetimeLocalToIsoOffset(scheduledLocalAt)
          : undefined;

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
        ...(forcedDryRun ? { dry_run: true as const } : {}),
      });

      const count = res.data.resolved_page_ids?.length ?? res.data.post.targets.length;
      setReviewModalOpen(false);
      setActiveCampaign(res.data.post);
      setResultFilter('all');
      try {
        window.localStorage.removeItem(localDraftStorageKey);
      } catch {
        // Bỏ qua
      }
      setLocalDraftAvailable(null);
      setCampaignFeedback(
        `Đã khởi tạo thành công chiến dịch${forcedDryRun ? ' (Chạy thử DRY RUN)' : ''} (${count} Page đích)!`
      );
      void loadRecentCampaigns(false);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Tạo chiến dịch đăng hàng loạt thất bại'));
      if (err instanceof ApiError && err.details) {
        setErrorDetailsJson(JSON.stringify(err.details, null, 2));
      }
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    openReviewModal(false);
  }

  const refreshActiveCampaign = useCallback(async (postId: string) => {
    try {
      const res = await postsApi.getDetails(postId);
      setActiveCampaign(res.data.post);
      setRecentCampaigns((prev) =>
        prev.map((item) => (item.id === res.data.post.id ? res.data.post : item))
      );
    } catch {
      // Bỏ qua lỗi poll tạm thời
    }
  }, []);

  // Poll every 3s when active campaign has scheduled or publishing targets
  const shouldPollActiveCampaign = useMemo(() => {
    if (!activeCampaign) return false;
    return activeCampaign.targets.some(
      (t) => t.status === 'scheduled' || t.status === 'publishing'
    );
  }, [activeCampaign]);

  useEffect(() => {
    if (!activeCampaign || !shouldPollActiveCampaign) return;
    const timer = window.setInterval(() => {
      void refreshActiveCampaign(activeCampaign.id);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [activeCampaign, shouldPollActiveCampaign, refreshActiveCampaign]);

  async function handleRetrySingleTarget(target: PostTargetDto) {
    if (!activeCampaign) return;
    setBusyTargetId(target.id);
    setCampaignError(null);
    setCampaignFeedback(null);
    try {
      await postsApi.retryTarget(target.id);
      setCampaignFeedback(`Đã xếp hàng thử lại cho Page "${target.page_name || target.page_id}".`);
      await refreshActiveCampaign(activeCampaign.id);
    } catch (err) {
      setCampaignError(formatApiError(err, 'Không thử lại được target'));
    } finally {
      setBusyTargetId(null);
    }
  }

  async function handleCancelSingleTarget(target: PostTargetDto) {
    if (!activeCampaign) return;
    setBusyTargetId(target.id);
    setCampaignError(null);
    setCampaignFeedback(null);
    try {
      await postsApi.cancelTarget(target.id);
      setCampaignFeedback(`Đã hủy lịch đăng cho Page "${target.page_name || target.page_id}".`);
      await refreshActiveCampaign(activeCampaign.id);
    } catch (err) {
      setCampaignError(formatApiError(err, 'Không hủy được target'));
    } finally {
      setBusyTargetId(null);
    }
  }

  async function handleRetryAllFailedTargets() {
    if (!activeCampaign) return;
    const failedTargets = activeCampaign.targets.filter(isFailedTarget);
    if (failedTargets.length === 0) return;

    setBulkActionBusy('retry_all');
    setCampaignError(null);
    setCampaignFeedback(null);
    let okCount = 0;
    const errors: string[] = [];

    for (const target of failedTargets) {
      try {
        await postsApi.retryTarget(target.id);
        okCount += 1;
      } catch (err) {
        errors.push(`${target.page_name || target.page_id}: ${formatApiError(err, 'Lỗi')}`);
      }
    }

    await refreshActiveCampaign(activeCampaign.id);
    setBulkActionBusy(null);

    if (okCount > 0) {
      setCampaignFeedback(`Đã xếp hàng thử lại ${okCount}/${failedTargets.length} target lỗi.`);
    }
    if (errors.length > 0) {
      setCampaignError(errors.slice(0, 3).join('; '));
    }
  }

  async function handleCancelAllPendingTargets() {
    if (!activeCampaign) return;
    const cancellable = activeCampaign.targets.filter(
      (t) => t.status === 'scheduled' || t.status === 'scheduled_on_fb'
    );
    if (cancellable.length === 0) return;

    setBulkActionBusy('cancel_all');
    setCampaignError(null);
    setCampaignFeedback(null);
    let okCount = 0;
    const errors: string[] = [];

    for (const target of cancellable) {
      try {
        await postsApi.cancelTarget(target.id);
        okCount += 1;
      } catch (err) {
        errors.push(`${target.page_name || target.page_id}: ${formatApiError(err, 'Lỗi')}`);
      }
    }

    await refreshActiveCampaign(activeCampaign.id);
    setBulkActionBusy(null);

    if (okCount > 0) {
      setCampaignFeedback(`Đã hủy ${okCount}/${cancellable.length} target đang chờ.`);
    }
    if (errors.length > 0) {
      setCampaignError(errors.slice(0, 3).join('; '));
    }
  }

  // Review modal computed data (per-page rendered content, quota & dedup warnings)
  const reviewItems = useMemo(() => {
    const cutoffMs = dedupWindowHours > 0 ? Date.now() - dedupWindowHours * 3600 * 1000 : 0;
    const normLink = postType === 'link' ? linkUrl.trim() : '';
    const normMediaKey = JSON.stringify(mediaAssetIds);

    const draftItems = resolvedUniquePageIds.map((pid) => {
      const page = pageMap.get(pid);
      const customVariant = pageVariants[pid]?.trim() || '';
      const rawText = customVariant || baseMessage.trim();
      const renderedText = renderPreviewMessage(rawText, page).trim();
      const quota = quotaByPageId[pid] ?? null;
      const quotaExhausted = quota ? quota.remaining <= 0 : false;
      const preflightIssue = page ? getPagePreflightIssue(page) : null;

      let recentDuplicatePostTitle: string | null = null;
      if (dedupWindowHours > 0 && renderedText) {
        for (const post of recentRealPosts) {
          if (post.post_type !== postType) continue;
          if ((post.link_url || '').trim() !== normLink) continue;
          if (JSON.stringify(post.media_asset_ids || []) !== normMediaKey) continue;

          const matchedTarget = post.targets.find((t) => {
            if (t.page_id !== pid || t.is_dry_run || t.status === 'cancelled') return false;
            const ts = Date.parse(t.published_at || t.created_at);
            if (Number.isNaN(ts) || ts < cutoffMs) return false;
            const prevMsg = (t.rendered_message || post.base_message || '').trim();
            return prevMsg === renderedText;
          });
          if (matchedTarget) {
            recentDuplicatePostTitle = post.title || post.id.slice(0, 8);
            break;
          }
        }
      }

      return {
        pageId: pid,
        page,
        hasCustomVariant: Boolean(customVariant),
        renderedText,
        quota,
        quotaExhausted,
        preflightIssue,
        recentDuplicatePostTitle,
      };
    });

    const textCounts = new Map<string, number>();
    for (const item of draftItems) {
      if (item.renderedText) {
        textCounts.set(item.renderedText, (textCounts.get(item.renderedText) || 0) + 1);
      }
    }

    return draftItems.map((item) => ({
      ...item,
      batchDuplicateCount: item.renderedText ? textCounts.get(item.renderedText) || 1 : 1,
    }));
  }, [
    resolvedUniquePageIds,
    pageMap,
    pageVariants,
    baseMessage,
    quotaByPageId,
    dedupWindowHours,
    postType,
    linkUrl,
    mediaAssetIds,
    recentRealPosts,
  ]);

  const reviewQuotaExhaustedCount = useMemo(
    () => reviewItems.filter((item) => item.quotaExhausted).length,
    [reviewItems]
  );
  const reviewRecentDupCount = useMemo(
    () => reviewItems.filter((item) => item.recentDuplicatePostTitle !== null).length,
    [reviewItems]
  );
  const reviewBatchDupPageCount = useMemo(
    () => reviewItems.filter((item) => item.batchDuplicateCount > 1).length,
    [reviewItems]
  );

  const isLiveAction = !dryRun && mode !== 'draft';
  const targetCount = resolvedUniquePageIds.length;
  const primaryButtonLabel = submitting
    ? 'Đang gửi chiến dịch...'
    : mode === 'draft'
      ? `Lưu nháp (${targetCount} Page)`
      : isLiveAction
        ? mode === 'immediate'
          ? `Đăng ngay LIVE (${targetCount} Page)`
          : `Hẹn lịch LIVE (${targetCount} Page)`
        : `Chạy mô phỏng (${targetCount} Page)`;

  const isReviewLiveConfirmRequired =
    !dryRun && !reviewForcedDryRun && mode !== 'draft';
  const expectedLiveConfirmPhrase = `ĐĂNG ${targetCount} PAGE`;
  const reviewConfirmBlockedReason =
    isReviewLiveConfirmRequired && reviewConfirmText.trim() !== expectedLiveConfirmPhrase
      ? `Cần nhập chính xác "${expectedLiveConfirmPhrase}" để mở khóa nút xuất bản LIVE.`
      : null;

  // Live preview computed values (thống nhất biến mẫu theo backend buildTemplateVarsForPage)
  const previewPage = previewPageId ? pageMap.get(previewPageId) : undefined;
  const previewPageIndex = previewPageId ? resolvedUniquePageIds.indexOf(previewPageId) : -1;
  const rawPreviewText =
    (previewPage && pageVariants[previewPage.id]?.trim()) || baseMessage.trim();
  const renderedPreviewText = renderPreviewMessage(rawPreviewText, previewPage);
  const selectedMediaItems = mediaAssetIds
    .map((id) => mediaMap.get(id))
    .filter((item): item is MediaAsset => Boolean(item));

  // Tập biến mẫu khả dụng từ backend: page_name (mặc định) + các key template_variables của Page
  const availableTemplateVars = useMemo(() => {
    const keys = new Set<string>(['page_name']);
    const sourcePages =
      resolvedUniquePageIds.length > 0
        ? resolvedUniquePageIds
            .map((id) => pageMap.get(id))
            .filter((p): p is FbPage => Boolean(p))
        : pages;
    for (const p of sourcePages) {
      for (const k of Object.keys(p.template_variables || {})) {
        if (k !== 'page_name') keys.add(k);
      }
    }
    return Array.from(keys);
  }, [resolvedUniquePageIds, pageMap, pages]);

  const previewVarsMap = useMemo(() => buildTemplateVarsForPreview(previewPage), [previewPage]);

  const missingPreviewVarKeys = useMemo(() => {
    if (!previewPage || !rawPreviewText) return [];
    const used = extractTemplateKeys(rawPreviewText);
    return used.filter((k) => !Object.hasOwn(previewVarsMap, k));
  }, [previewPage, rawPreviewText, previewVarsMap]);

  // P1 (6): Ước tính thời gian hoàn tất & cảnh báo spam khi giãn cách quá nhỏ
  const completionEstimate = useMemo(() => {
    if (mode === 'draft' || resolvedUniquePageIds.length === 0) return null;
    const anchorMs =
      mode === 'immediate'
        ? Date.now()
        : Date.parse(vnDatetimeLocalToIsoOffset(scheduledLocalAt));
    if (Number.isNaN(anchorMs)) return null;

    const minSpanSec = Math.max(0, resolvedUniquePageIds.length - 1) * Math.max(0, staggerDelaySec);
    const maxSpanSec = minSpanSec + Math.max(0, jitterMaxSec);
    const startIso = new Date(anchorMs).toISOString();
    const minEndIso = new Date(anchorMs + minSpanSec * 1000).toISOString();
    const maxEndIso = new Date(anchorMs + maxSpanSec * 1000).toISOString();
    return {
      minSpanSec,
      maxSpanSec,
      startIso,
      minEndIso,
      maxEndIso,
    };
  }, [mode, resolvedUniquePageIds.length, scheduledLocalAt, staggerDelaySec, jitterMaxSec]);

  const spamRiskWarning = useMemo(() => {
    if (mode === 'draft' || resolvedUniquePageIds.length <= 1) return null;
    if (staggerDelaySec < 10) {
      return {
        level: 'high' as const,
        message: `Cảnh báo rủi ro spam cao: Độ giãn cách (${staggerDelaySec} giây) quá nhỏ cho ${resolvedUniquePageIds.length} Page liên tiếp. Đăng dồn dập dễ bị Facebook giới hạn tốc độ hoặc đánh dấu spam; nên đặt tối thiểu 30 giây.`,
      };
    }
    if (staggerDelaySec < 30) {
      return {
        level: 'medium' as const,
        message: `Lưu ý chống spam: Độ giãn cách ${staggerDelaySec} giây khá ngắn cho ${resolvedUniquePageIds.length} Page. Khuyến nghị đặt từ 30 giây trở lên (kèm dao động ngẫu nhiên).`,
      };
    }
    return null;
  }, [mode, resolvedUniquePageIds.length, staggerDelaySec]);

  // Active campaign stats & filtered targets
  const campaignStats = useMemo(() => {
    if (!activeCampaign) {
      return { total: 0, published: 0, pending: 0, failed: 0, cancelled: 0 };
    }
    const targets = activeCampaign.targets;
    const published = targets.filter((t) => t.status === 'published').length;
    const pending = targets.filter(isPendingTarget).length;
    const failed = targets.filter(isFailedTarget).length;
    const cancelled = targets.filter((t) => t.status === 'cancelled').length;
    return {
      total: targets.length,
      published,
      pending,
      failed,
      cancelled,
    };
  }, [activeCampaign]);

  const filteredTargets = useMemo(() => {
    if (!activeCampaign) return [];
    switch (resultFilter) {
      case 'published':
        return activeCampaign.targets.filter((t) => t.status === 'published');
      case 'pending':
        return activeCampaign.targets.filter(isPendingTarget);
      case 'failed':
        return activeCampaign.targets.filter(isFailedTarget);
      default:
        return activeCampaign.targets;
    }
  }, [activeCampaign, resultFilter]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Đăng hàng loạt (Bulk Posts)</h1>
          <p className="text-sm text-slate-600">
            Xuất bản hoặc hẹn lịch 1 chiến dịch tới tối đa 50 Page, xem trước theo từng Page và
            kiểm tra an toàn All-or-Nothing trước khi gửi.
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

      {/* P2 (13): Thanh Mẫu nội dung & Nháp */}
      <section
        aria-label="Mẫu và nháp chiến dịch"
        className="space-y-2.5 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs shadow-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
              <Bookmark className="h-3.5 w-3.5 text-indigo-600" />
              Mẫu & Nháp
            </span>
            <select
              aria-label="Chọn mẫu đã lưu"
              value={selectedTemplateId}
              onChange={(e) => handleApplyTemplate(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700"
            >
              <option value="">
                {savedTemplates.length === 0
                  ? 'Chưa có mẫu nào đã lưu'
                  : `Áp dụng mẫu đã lưu (${savedTemplates.length})...`}
              </option>
              {savedTemplates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name} ({getPostTypeLabel(tpl.postType)})
                </option>
              ))}
            </select>
            {selectedTemplateId && (
              <button
                type="button"
                onClick={handleDeleteTemplate}
                title="Xóa mẫu đang chọn"
                className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Xóa mẫu
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setSavingTemplateOpen((prev) => !prev);
                if (!templateNameInput && title.trim()) {
                  setTemplateNameInput(title.trim());
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
            >
              <BookmarkPlus className="h-3.5 w-3.5" />
              Lưu thành mẫu
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {localDraftAvailable && (
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] text-amber-900">
                <FileText className="h-3.5 w-3.5 text-amber-600" />
                <span>
                  Có nháp cục bộ ({formatDateTime(localDraftAvailable.updatedAt)})
                </span>
                <button
                  type="button"
                  onClick={handleRestoreLocalDraft}
                  className="font-semibold text-indigo-700 hover:underline"
                >
                  Khôi phục
                </button>
                <button
                  type="button"
                  onClick={handleDiscardLocalDraft}
                  className="text-rose-700 hover:underline"
                >
                  Xóa
                </button>
              </div>
            )}
            <button
              type="button"
              disabled={submitting || dryRunBlockReason !== null}
              title={
                dryRunBlockReason ||
                'Chuyển hình thức sang Lưu nháp và mở hộp thoại xác nhận'
              }
              onClick={() => {
                setMode('draft');
                openReviewModal(false);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FileText className="h-3.5 w-3.5" />
              Lưu nháp lên máy chủ
            </button>
          </div>
        </div>

        {savingTemplateOpen && (
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2">
            <input
              type="text"
              value={templateNameInput}
              onChange={(e) => setTemplateNameInput(e.target.value)}
              placeholder="Đặt tên mẫu (VD: Khai trương cuối tuần)..."
              className="min-w-[240px] flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
            />
            <button
              type="button"
              onClick={handleSaveTemplate}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              Lưu mẫu
            </button>
            <button
              type="button"
              onClick={() => setSavingTemplateOpen(false)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
            >
              Hủy
            </button>
          </div>
        )}

        {templateNotice && (
          <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-[11px] text-emerald-800">
            <span>{templateNotice}</span>
            <button
              type="button"
              onClick={() => setTemplateNotice(null)}
              className="text-emerald-700 hover:underline"
            >
              Đóng
            </button>
          </div>
        )}
      </section>

      {/* Bố cục 2 cột: Trái 7 phần (Form 3 bước) — Phải 5 phần (Sticky Preview & Pre-flight) */}
      <form onSubmit={handleSubmit} className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12">
        {/* CỘT TRÁI: 3 BƯỚC */}
        <div className="space-y-5 lg:col-span-7">
          {/* Bước 1: Nội dung & Media */}
          <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 text-xs shadow-xs">
            <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-indigo-600 text-[11px] font-bold text-white">
                1
              </span>
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Nội dung & Media</h2>
                <p className="text-[11px] text-slate-500">
                  Nhập tiêu đề quản trị, nội dung chung và media đính kèm.
                </p>
              </div>
            </div>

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
                <label
                  htmlFor="bulk-post-type"
                  className="mb-1 inline-flex items-center gap-1 font-medium text-slate-700"
                  title="Trường API: post_type"
                >
                  <span>Loại bài</span>
                  <Info className="h-3 w-3 text-slate-400" />
                </label>
                <select
                  id="bulk-post-type"
                  value={postType}
                  onChange={(e) => handleChangePostType(e.target.value as PostType)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                >
                  <option value="text">Văn bản</option>
                  <option value="link">Liên kết</option>
                  <option value="photo">1 Ảnh</option>
                  <option value="multi_photo">Nhiều ảnh</option>
                  <option value="video">Video</option>
                </select>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="bulk-base-message"
                  className="inline-flex items-center gap-1 font-medium text-slate-700"
                  title="Trường API: base_message — Nội dung gốc dùng chung cho các Page không có biến thể riêng"
                >
                  <span>Nội dung bài viết</span>
                  <Info className="h-3 w-3 text-slate-400" />
                </label>
                <div className="flex flex-wrap items-center gap-1">
                  <span
                    className="text-[11px] text-slate-500"
                    title="Chèn nhanh biến mẫu chuẩn backend (page_name và template_variables của từng Page)"
                  >
                    Chèn biến:
                  </span>
                  {availableTemplateVars.map((varKey) => {
                    const token = `{{${varKey}}}`;
                    const previewVal = previewPage ? previewVarsMap[varKey] : undefined;
                    return (
                      <button
                        key={varKey}
                        type="button"
                        onClick={() => insertTemplateVariable(token)}
                        title={
                          varKey === 'page_name'
                            ? `Tên hiển thị của Page${previewVal ? ` (VD: ${previewVal})` : ''}`
                            : `Biến cấu hình "${varKey}"${previewVal ? ` (trên Page xem trước: ${previewVal})` : ''}`
                        }
                        className={`rounded border px-1.5 py-0.5 font-mono text-[11px] transition ${
                          varKey === 'page_name'
                            ? 'border-indigo-300 bg-indigo-50 font-semibold text-indigo-800 hover:bg-indigo-100'
                            : 'border-slate-300 bg-slate-50 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        +{token}
                      </button>
                    );
                  })}
                </div>
              </div>
              <textarea
                id="bulk-base-message"
                ref={textareaRef}
                rows={4}
                value={baseMessage}
                onChange={(e) => setBaseMessage(e.target.value)}
                placeholder="Nhập nội dung bài viết... Có thể chèn {{page_name}} hoặc các biến cấu hình của Page."
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
              {missingPreviewVarKeys.length > 0 && previewPage && (
                <p className="text-[11px] text-amber-700">
                  Lưu ý: Biến{' '}
                  {missingPreviewVarKeys.map((k) => `{{${k}}}`).join(', ')} chưa được cấu hình
                  trong phần Biến mẫu của Page &quot;{previewPage.page_name}&quot; (khi đăng sẽ giữ
                  nguyên ký tự gốc).
                </p>
              )}
            </div>

            {postType === 'link' && (
              <div>
                <label
                  htmlFor="bulk-link-url"
                  className="mb-1 inline-flex items-center gap-1 font-medium text-slate-700"
                  title="Trường API: link_url"
                >
                  <span>Đường dẫn liên kết</span>
                  <Info className="h-3 w-3 text-slate-400" />
                </label>
                <input
                  id="bulk-link-url"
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
          </section>

          {/* Bước 2: Chọn Page & Nhóm Page */}
          <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 text-xs shadow-xs">
            <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-indigo-600 text-[11px] font-bold text-white">
                2
              </span>
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Chọn Page & Nhóm Page</h2>
                <p className="text-[11px] text-slate-500">
                  Chọn tối đa 50 Page duy nhất, xem quota/ngày và tùy chỉnh biến thể nội dung.
                </p>
              </div>
            </div>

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
              showBulkSelectButtons
              quotaByPageId={quotaByPageId}
              quotaLoading={quotaLoading}
              disableUnavailablePages
              showStatusOnlyWhenIssue
              expandedList
            />
          </section>

          {/* Bước 3: Chế độ xuất bản & Giãn cách */}
          <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 text-xs shadow-xs">
            <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-indigo-600 text-[11px] font-bold text-white">
                3
              </span>
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Chế độ xuất bản & Giãn cách giữa các Page
                </h2>
                <p className="text-[11px] text-slate-500">
                  Thiết lập hình thức đăng, thời gian bắt đầu và độ trễ tránh spam.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="bulk-schedule-mode"
                  className="mb-1 inline-flex items-center gap-1 font-medium text-slate-700"
                  title="Trường API: schedule_mode (internal | fb_native | immediate | draft)"
                >
                  <span>Hình thức xuất bản</span>
                  <Info className="h-3 w-3 text-slate-400" />
                </label>
                <select
                  id="bulk-schedule-mode"
                  value={mode}
                  onChange={(e) => setMode(e.target.value as BulkModeOption)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                >
                  <option value="internal">Hẹn lịch nội bộ</option>
                  <option value="fb_native">Hẹn lịch trực tiếp trên Facebook</option>
                  <option value="draft">Lưu nháp nhiều Page</option>
                  <option value="immediate">Đăng ngay hàng loạt</option>
                </select>
                {mode === 'immediate' && (
                  <p className="mt-1 text-[11px] font-medium text-amber-700">
                    Chú ý: chế độ đăng ngay sẽ xếp hàng xuất bản lập tức sau khi bạn xác nhận.
                  </p>
                )}
              </div>

              {(mode === 'internal' || mode === 'fb_native') && (
                <div>
                  <label
                    htmlFor="bulk-scheduled-at"
                    className="mb-1 inline-flex items-center gap-1 font-medium text-slate-700"
                    title="Trường API: scheduled_at (múi giờ Asia/Ho_Chi_Minh)"
                  >
                    <span>Thời điểm bắt đầu (giờ Việt Nam)</span>
                    <Info className="h-3 w-3 text-slate-400" />
                  </label>
                  <input
                    id="bulk-scheduled-at"
                    type="datetime-local"
                    required
                    value={scheduledLocalAt}
                    onChange={(e) => setScheduledLocalAt(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                  />
                </div>
              )}

              <div>
                <label
                  htmlFor="bulk-stagger-delay"
                  className="mb-1 inline-flex items-center gap-1 font-medium text-slate-700"
                  title="Trường API: stagger_delay_sec (0..3600 giây) — Khoảng cách tối thiểu giữa các Page"
                >
                  <span>Độ giãn cách giữa các Page (giây)</span>
                  <Info className="h-3 w-3 text-slate-400" />
                </label>
                <input
                  id="bulk-stagger-delay"
                  type="number"
                  min={0}
                  max={3600}
                  value={staggerDelaySec}
                  onChange={(e) => setStaggerDelaySec(Number(e.target.value || 0))}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                />
              </div>

              <div>
                <label
                  htmlFor="bulk-jitter-max"
                  className="mb-1 inline-flex items-center gap-1 font-medium text-slate-700"
                  title="Trường API: jitter_max_sec (0..600 giây) — Cộng thêm ngẫu nhiên để tự nhiên hơn"
                >
                  <span>Dao động ngẫu nhiên thêm (0..600 giây)</span>
                  <Info className="h-3 w-3 text-slate-400" />
                </label>
                <input
                  id="bulk-jitter-max"
                  type="number"
                  min={0}
                  max={600}
                  value={jitterMaxSec}
                  onChange={(e) => setJitterMaxSec(Number(e.target.value || 0))}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                />
              </div>

              <div>
                <label
                  htmlFor="bulk-dedup-window"
                  className="mb-1 inline-flex items-center gap-1 font-medium text-slate-700"
                  title="Trường API: dedup_window_hours (0..720 giờ) — Thời gian chặn đăng trùng trên cùng Page"
                >
                  <span>Cửa sổ chống trùng nội dung (giờ)</span>
                  <Info className="h-3 w-3 text-slate-400" />
                </label>
                <input
                  id="bulk-dedup-window"
                  type="number"
                  min={0}
                  max={720}
                  value={dedupWindowHours}
                  onChange={(e) => setDedupWindowHours(Number(e.target.value || 0))}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                />
              </div>
            </div>

            {completionEstimate && (
              <div className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-slate-700">
                <Clock className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" />
                <div className="space-y-0.5">
                  <div>
                    <strong>Ước tính thời gian hoàn tất:</strong>{' '}
                    {targetCount <= 1 ? (
                      <>
                        tại mốc <strong>{formatDateTime(completionEstimate.startIso)}</strong>
                        {jitterMaxSec > 0 ? ` (+ tối đa ${formatDurationVi(jitterMaxSec)})` : ''}
                      </>
                    ) : (
                      <>
                        tổng thời gian rải bài khoảng{' '}
                        <strong>
                          {formatDurationVi(completionEstimate.minSpanSec)}
                          {jitterMaxSec > 0
                            ? ` – ${formatDurationVi(completionEstimate.maxSpanSec)}`
                            : ''}
                        </strong>{' '}
                        (hoàn tất dự kiến khoảng{' '}
                        <strong>{formatDateTime(completionEstimate.maxEndIso)}</strong>)
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}

            {spamRiskWarning && (
              <div
                className={`flex items-start gap-2 rounded-lg border px-3 py-2.5 ${
                  spamRiskWarning.level === 'high'
                    ? 'border-rose-300 bg-rose-50 text-rose-900'
                    : 'border-amber-300 bg-amber-50 text-amber-900'
                }`}
              >
                <AlertTriangle
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    spamRiskWarning.level === 'high' ? 'text-rose-600' : 'text-amber-600'
                  }`}
                />
                <span>{spamRiskWarning.message}</span>
              </div>
            )}

            <div className="space-y-2.5 border-t border-slate-200 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-slate-600">
                  Chế độ hệ thống:{' '}
                  <strong className={dryRun ? 'text-amber-700' : 'text-rose-700'}>
                    {dryRun ? 'DRY_RUN (mô phỏng an toàn)' : 'LIVE (đăng thật)'}
                  </strong>{' '}
                  · Tổng Page đích: <strong>{targetCount}/50</strong>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={submitting || dryRunBlockReason !== null}
                    title={dryRunBlockReason || undefined}
                    onClick={() => openReviewModal(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <FlaskConical className="h-3.5 w-3.5" />
                    Chạy thử (dry run)
                  </button>
                  <button
                    type="submit"
                    disabled={submitting || submitBlockReasons.length > 0}
                    title={submitBlockReasons[0] || undefined}
                    className={`inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-xs font-semibold text-white transition disabled:cursor-not-allowed disabled:opacity-50 ${
                      isLiveAction
                        ? 'bg-rose-600 hover:bg-rose-700 ring-2 ring-rose-200'
                        : 'bg-slate-900 hover:bg-slate-800'
                    }`}
                  >
                    <Send className="h-3.5 w-3.5" />
                    {primaryButtonLabel}
                  </button>
                </div>
              </div>

              {(submitBlockReasons.length > 0 || (mode === 'draft' && dryRunBlockReason)) && (
                <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11px] text-amber-900">
                  <span className="font-semibold">Lý do nút đang bị khóa: </span>
                  {submitBlockReasons.length > 0
                    ? submitBlockReasons.join(' • ')
                    : dryRunBlockReason}
                </div>
              )}
            </div>
          </section>
        </div>

        {/* CỘT PHẢI (STICKY): LIVE PREVIEW + PRE-FLIGHT CHECK */}
        <aside className="space-y-4 lg:sticky lg:top-4 lg:col-span-5">
          {/* Card 1: Live Preview */}
          <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 text-xs shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
              <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                <Eye className="h-4 w-4 text-indigo-600" />
                Xem trước thẻ Facebook
              </div>
              <div className="flex items-center gap-1">
                {resolvedUniquePageIds.length > 1 && (
                  <button
                    type="button"
                    aria-label="Xem trước Page trước"
                    onClick={() => {
                      const nextIdx =
                        (previewPageIndex - 1 + resolvedUniquePageIds.length) %
                        resolvedUniquePageIds.length;
                      setPreviewPageId(resolvedUniquePageIds[nextIdx]);
                    }}
                    className="rounded border border-slate-300 bg-white p-1 text-slate-600 hover:bg-slate-50"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                )}
                <select
                  aria-label="Chọn Page xem trước"
                  value={previewPageId}
                  onChange={(e) => setPreviewPageId(e.target.value)}
                  disabled={resolvedUniquePageIds.length === 0}
                  className="max-w-[180px] rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 disabled:opacity-50"
                >
                  {resolvedUniquePageIds.length === 0 ? (
                    <option value="">Chưa chọn Page nào</option>
                  ) : (
                    resolvedUniquePageIds.map((pid) => (
                      <option key={pid} value={pid}>
                        {pageMap.get(pid)?.page_name || pid}
                      </option>
                    ))
                  )}
                </select>
                {resolvedUniquePageIds.length > 1 && (
                  <button
                    type="button"
                    aria-label="Xem trước Page tiếp theo"
                    onClick={() => {
                      const nextIdx = (previewPageIndex + 1) % resolvedUniquePageIds.length;
                      setPreviewPageId(resolvedUniquePageIds[nextIdx]);
                    }}
                    className="rounded border border-slate-300 bg-white p-1 text-slate-600 hover:bg-slate-50"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Khung thẻ Facebook */}
            <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white">
                  {(previewPage?.page_name || 'FB').slice(0, 2).toUpperCase()}
                </div>
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-slate-900">
                    {previewPage?.page_name || 'Tên Page xem trước'}
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                    <Globe className="h-3 w-3" />
                    <span>{MODE_LABELS[mode]}</span>
                    <span>•</span>
                    <span>{getPostTypeLabel(postType)}</span>
                  </div>
                </div>
              </div>

              {renderedPreviewText ? (
                <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-800">
                  {renderedPreviewText}
                </p>
              ) : (
                <p className="italic text-slate-400">
                  Nhập nội dung ở Bước 1 để xem trước bài viết sau khi thay thế biến mẫu...
                </p>
              )}

              {postType === 'link' && linkUrl.trim() && (
                <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-sky-700">
                  <Link2 className="h-4 w-4 shrink-0" />
                  <span className="truncate">{linkUrl.trim()}</span>
                </div>
              )}

              {selectedMediaItems.length > 0 && (
                <div className="space-y-2">
                  {selectedMediaItems.map((media) => (
                    <div
                      key={media.id}
                      className="overflow-hidden rounded-lg border border-slate-200 bg-white"
                    >
                      {media.media_type === 'image' && media.remote_url ? (
                        <img
                          src={media.remote_url}
                          alt={media.original_filename || 'Ảnh đính kèm'}
                          className="max-h-52 w-full object-cover"
                        />
                      ) : (
                        <div className="flex items-center gap-2 px-3 py-2.5 text-xs text-slate-700">
                          {media.media_type === 'video' ? (
                            <Film className="h-4 w-4 shrink-0 text-indigo-600" />
                          ) : (
                            <ImageIcon className="h-4 w-4 shrink-0 text-emerald-600" />
                          )}
                          <span className="truncate font-medium">
                            {media.original_filename || media.remote_url || media.id}
                          </span>
                          <span className="ml-auto shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] uppercase text-slate-500">
                            {media.media_type}
                          </span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {previewPage && pageVariants[previewPage.id]?.trim() && (
              <div className="flex items-center gap-1.5 text-[11px] text-indigo-700">
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span>Đang hiển thị biến thể riêng của Page này.</span>
              </div>
            )}
          </div>

          {/* Card 2: Pre-flight Check */}
          <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 text-xs shadow-xs">
            <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
              <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
                Kiểm tra an toàn trước khi đăng (Pre-flight)
              </div>
              <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                {resolvedUniquePageIds.length} Page
              </span>
            </div>

            {resolvedUniquePageIds.length === 0 ? (
              <p className="text-slate-500">
                Chọn ít nhất 1 Page ở Bước 2 để hệ thống kiểm tra trạng thái token, auto-post và
                cooldown BUC.
              </p>
            ) : preflightIssues.length === 0 ? (
              <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-emerald-800">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                <div>
                  <div className="font-semibold">
                    Tất cả {resolvedUniquePageIds.length} Page đã chọn đều hợp lệ!
                  </div>
                  <div className="mt-0.5 text-[11px] text-emerald-700">
                    Token hoạt động, auto-post đang bật và không có Page nào bị cooldown BUC.
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5 rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-900">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <div className="flex-1">
                    <div className="font-semibold">
                      Phát hiện {preflightIssues.length} Page không hợp lệ (có thể gây lỗi
                      All-or-Nothing):
                    </div>
                    <ul className="mt-1.5 max-h-36 space-y-1 overflow-y-auto text-[11px]">
                      {preflightIssues.map(({ page, reason }) => (
                        <li key={page.id} className="flex items-start justify-between gap-2">
                          <span className="font-medium">{page.page_name}</span>
                          <span className="shrink-0 text-rose-700">{reason}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleRemoveInvalidPages}
                  className="w-full rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
                >
                  Bỏ chọn các Page không hợp lệ ({preflightIssues.length})
                </button>
              </div>
            )}
          </div>
        </aside>
      </form>

      {/* Hộp thoại xem lại trước khi đăng (P0) */}
      {reviewModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="bulk-review-title"
        >
          <div className="flex max-h-[90vh] w-full max-w-3xl flex-col rounded-xl bg-white shadow-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 id="bulk-review-title" className="text-base font-bold text-slate-900">
                    Xem lại chiến dịch trước khi {mode === 'draft' ? 'lưu nháp' : 'gửi'}
                  </h3>
                  {reviewForcedDryRun || dryRun ? (
                    <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                      CHẠY THỬ (DRY RUN)
                    </span>
                  ) : mode === 'draft' ? (
                    <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-700">
                      LƯU NHÁP
                    </span>
                  ) : (
                    <span className="rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-semibold text-rose-800">
                      ĐĂNG THẬT (LIVE)
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-600">
                  Tổng: <strong>{targetCount} Page</strong> · Hình thức:{' '}
                  <strong title={`Trường API: schedule_mode=${mode}`}>{MODE_LABELS[mode]}</strong>
                  {(mode === 'internal' || mode === 'fb_native') && (
                    <>
                      {' '}
                      · Bắt đầu: <strong>{scheduledLocalAt.replace('T', ' ')}</strong> (UTC+7)
                    </>
                  )}{' '}
                  · Giãn cách {staggerDelaySec}s + Dao động 0..{jitterMaxSec}s · Chống trùng{' '}
                  {dedupWindowHours}h
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!submitting) {
                    setReviewModalOpen(false);
                    setErrorMsg(null);
                  }
                }}
                className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                aria-label="Đóng hộp thoại xem lại"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4 text-xs">
              {errorMsg && (
                <div className="space-y-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-rose-800">
                  <div className="font-semibold">Không thể gửi chiến dịch:</div>
                  <div>{errorMsg}</div>
                  {errorDetailsJson && (
                    <pre className="max-h-36 overflow-auto rounded border border-rose-200 bg-white p-2 font-mono text-[11px] text-rose-900">
                      {errorDetailsJson}
                    </pre>
                  )}
                </div>
              )}

              {reviewCheckLoading && (
                <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-slate-600">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  Đang kiểm tra quota hôm nay và lịch sử trùng nội dung...
                </div>
              )}

              {reviewQuotaExhaustedCount > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-300 bg-rose-50 px-3 py-2.5 text-rose-900">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                  <div>
                    <div className="font-semibold">
                      Cảnh báo hết quota: {reviewQuotaExhaustedCount} Page đã đạt giới hạn bài/ngày.
                    </div>
                    <div className="mt-0.5 text-[11px] text-rose-800">
                      Nếu gửi ở chế độ LIVE, các Page hết quota có thể bị Worker từ chối hoặc báo lỗi.
                    </div>
                  </div>
                </div>
              )}

              {(reviewRecentDupCount > 0 || reviewBatchDupPageCount > 1) && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-amber-900">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <div className="space-y-1">
                    {reviewRecentDupCount > 0 && (
                      <div>
                        <strong>Cảnh báo trùng nội dung đã đăng/hẹn:</strong> Có{' '}
                        {reviewRecentDupCount} Page trùng nội dung bài viết thật trong{' '}
                        {dedupWindowHours} giờ gần đây (có thể bị backend chặn theo quy tắc chống trùng).
                      </div>
                    )}
                    {reviewBatchDupPageCount > 1 && (
                      <div>
                        <strong>Cảnh báo trùng nội dung giữa các Page:</strong> Có{' '}
                        {reviewBatchDupPageCount} Page đang có nội dung sau thay biến giống hệt nhau;
                        nên dùng biến mẫu hoặc biến thể riêng để giảm rủi ro spam.
                      </div>
                    )}
                  </div>
                </div>
              )}

              {preflightIssues.length > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-amber-900">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <div>
                    <div className="font-semibold">
                      Lưu ý trạng thái Page: {preflightIssues.length} Page đang có vấn đề (bị thu hồi / cần kết nối lại / tạm dừng / đang giãn cách).
                    </div>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <div className="font-semibold text-slate-800">
                  Danh sách Page & Nội dung đã thay biến ({reviewItems.length} Page):
                </div>
                <div className="space-y-2">
                  {reviewItems.map((item, idx) => (
                    <div
                      key={item.pageId}
                      className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] text-slate-400">#{idx + 1}</span>
                          <span className="font-semibold text-slate-900">
                            {item.page?.page_name || item.pageId}
                          </span>
                          {item.page?.fb_page_id && (
                            <span className="font-mono text-[11px] text-slate-500">
                              ({item.page.fb_page_id})
                            </span>
                          )}
                          {item.hasCustomVariant && (
                            <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-medium text-indigo-800">
                              Biến thể riêng
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          {item.quota ? (
                            <span
                              className={`rounded px-1.5 py-0.5 font-medium ${
                                item.quotaExhausted
                                  ? 'bg-rose-100 text-rose-800'
                                  : 'bg-slate-200 text-slate-700'
                              }`}
                            >
                              Quota: {item.quota.used}/{item.quota.max_posts_per_day}
                              {item.quotaExhausted ? ' (Hết quota)' : ''}
                            </span>
                          ) : (
                            <span className="rounded bg-slate-200 px-1.5 py-0.5 text-slate-600">
                              Tối đa: {item.page?.max_posts_per_day ?? '?'}/ngày
                            </span>
                          )}
                          {item.recentDuplicatePostTitle && (
                            <span className="rounded bg-rose-100 px-1.5 py-0.5 font-medium text-rose-800">
                              Trùng bài: {item.recentDuplicatePostTitle}
                            </span>
                          )}
                          {item.batchDuplicateCount > 1 && !item.recentDuplicatePostTitle && (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800">
                              Trùng nội dung ({item.batchDuplicateCount} Page)
                            </span>
                          )}
                          {item.preflightIssue && (
                            <span className="rounded bg-rose-100 px-1.5 py-0.5 font-medium text-rose-800">
                              {item.preflightIssue}
                            </span>
                          )}
                        </div>
                      </div>
                      <p className="whitespace-pre-wrap break-words rounded border border-slate-200 bg-white px-2.5 py-2 text-slate-800">
                        {item.renderedText || '(Không có văn bản)'}
                      </p>
                    </div>
                  ))}
                </div>
              </div>

              {isReviewLiveConfirmRequired && (
                <div className="space-y-2 rounded-lg border-2 border-rose-300 bg-rose-50 p-3.5 text-rose-900">
                  <label htmlFor="live-confirm-input" className="block font-semibold">
                    Xác nhận đăng thật (LIVE): Gõ chính xác{' '}
                    <code className="rounded bg-white px-1.5 py-0.5 font-mono text-rose-700">
                      {expectedLiveConfirmPhrase}
                    </code>{' '}
                    để tiếp tục
                  </label>
                  <input
                    id="live-confirm-input"
                    type="text"
                    value={reviewConfirmText}
                    onChange={(e) => setReviewConfirmText(e.target.value)}
                    placeholder={expectedLiveConfirmPhrase}
                    autoFocus
                    className="w-full rounded-lg border border-rose-300 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-rose-500 focus:outline-none"
                  />
                </div>
              )}
            </div>

            <div className="space-y-2 border-t border-slate-200 bg-slate-50 px-5 py-3.5">
              {reviewConfirmBlockedReason && (
                <div className="text-[11px] font-medium text-rose-700">
                  Nút xác nhận đang bị khóa: {reviewConfirmBlockedReason}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setReviewModalOpen(false);
                    setErrorMsg(null);
                  }}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                >
                  Quay lại chỉnh sửa
                </button>
                <button
                  type="button"
                  disabled={submitting || reviewConfirmBlockedReason !== null}
                  title={reviewConfirmBlockedReason || undefined}
                  onClick={() => void executeCampaignSubmit(reviewForcedDryRun)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50 ${
                    isReviewLiveConfirmRequired
                      ? 'bg-rose-600 hover:bg-rose-700'
                      : reviewForcedDryRun
                        ? 'bg-amber-700 hover:bg-amber-800'
                        : 'bg-slate-900 hover:bg-slate-800'
                  }`}
                >
                  <Send className="h-3.5 w-3.5" />
                  {submitting
                    ? 'Đang gửi...'
                    : reviewForcedDryRun
                      ? `Xác nhận chạy thử (${targetCount} Page)`
                      : mode === 'draft'
                        ? `Xác nhận lưu nháp (${targetCount} Page)`
                        : isReviewLiveConfirmRequired
                          ? `Xác nhận ĐĂNG LIVE (${targetCount} Page)`
                          : `Xác nhận gửi (${targetCount} Page)`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* KHỐI KẾT QUẢ & TIẾN ĐỘ CHIẾN DỊCH */}
      <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">
              Kết quả & Tiến độ chiến dịch Bulk
            </h2>
            {shouldPollActiveCampaign && (
              <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-medium text-indigo-700">
                <RefreshCw className="h-3 w-3 animate-spin" />
                Đang tự động cập nhật (3s)
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {activeCampaign && (
              <button
                type="button"
                onClick={() => void refreshActiveCampaign(activeCampaign.id)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Làm mới tiến độ
              </button>
            )}
            <Link
              to="/posts"
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Mở trang Bài viết
            </Link>
          </div>
        </div>

        {/* Chiến dịch Bulk gần đây */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-600">
            <span className="font-medium">Chiến dịch Bulk gần đây:</span>
            {loadingRecent && <span>Đang tải...</span>}
          </div>
          {recentCampaigns.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 px-3 py-3 text-xs text-slate-500">
              Chưa có chiến dịch Bulk nào gần đây.
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {recentCampaigns.slice(0, 8).map((item) => {
                const isSelected = activeCampaign?.id === item.id;
                const badge = getPostStatusBadge(item.status);
                return (
                  <div
                    key={item.id}
                    className={`inline-flex items-center gap-1 rounded-lg border p-1 transition ${
                      isSelected
                        ? 'border-indigo-600 bg-indigo-50 ring-1 ring-indigo-200'
                        : 'border-slate-200 bg-white'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setActiveCampaign(item);
                        setResultFilter('all');
                        setCampaignFeedback(null);
                        setCampaignError(null);
                      }}
                      className={`inline-flex items-center gap-2 rounded px-2 py-1 text-xs ${
                        isSelected ? 'text-indigo-900' : 'text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <span className="max-w-[180px] truncate font-medium">
                        {item.title || item.base_message.slice(0, 32) || item.id.slice(0, 8)}
                      </span>
                      <span className="text-[11px] text-slate-500">
                        ({item.target_summary.total} Page)
                      </span>
                      <StatusBadge label={badge.label} tone={badge.tone} />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleLoadCampaignIntoForm(item)}
                      title="Nạp nội dung & danh sách Page từ chiến dịch này vào biểu mẫu"
                      className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
                    >
                      Nạp vào form
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {campaignFeedback && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
            {campaignFeedback}
          </div>
        )}
        {campaignError && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {campaignError}
          </div>
        )}

        {activeCampaign && (
          <div className="space-y-4 border-t border-slate-100 pt-4">
            {/* Tổng quan & Progress bar */}
            <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900">
                    {activeCampaign.title || 'Chiến dịch không tiêu đề'}
                  </span>
                  <span className="font-mono text-[11px] text-slate-500">
                    {activeCampaign.id}
                  </span>
                  <StatusBadge
                    label={getPostStatusBadge(activeCampaign.status).label}
                    tone={getPostStatusBadge(activeCampaign.status).tone}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {campaignStats.failed > 0 && (
                    <button
                      type="button"
                      disabled={bulkActionBusy !== null}
                      onClick={() => void handleRetryAllFailedTargets()}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {bulkActionBusy === 'retry_all'
                        ? 'Đang thử lại...'
                        : `Thử lại các target lỗi (${campaignStats.failed})`}
                    </button>
                  )}
                  {campaignStats.pending > 0 && (
                    <button
                      type="button"
                      disabled={bulkActionBusy !== null}
                      onClick={() => void handleCancelAllPendingTargets()}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      {bulkActionBusy === 'cancel_all'
                        ? 'Đang hủy...'
                        : 'Hủy các target đang chờ'}
                    </button>
                  )}
                </div>
              </div>

              {/* Thanh tiến độ */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <span className="text-emerald-700">
                    Đã đăng: <strong>{campaignStats.published}</strong>
                  </span>
                  <span className="text-sky-700">
                    Đang chờ: <strong>{campaignStats.pending}</strong>
                  </span>
                  <span className="text-rose-700">
                    Lỗi: <strong>{campaignStats.failed}</strong>
                  </span>
                  {campaignStats.cancelled > 0 && (
                    <span className="text-slate-600">
                      Đã hủy: <strong>{campaignStats.cancelled}</strong>
                    </span>
                  )}
                  <span className="ml-auto text-slate-500">
                    Tổng: <strong>{campaignStats.total}</strong> target
                  </span>
                </div>
                <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
                  {campaignStats.total > 0 && (
                    <>
                      <div
                        className="bg-emerald-500 transition-all"
                        style={{
                          width: `${(campaignStats.published / campaignStats.total) * 100}%`,
                        }}
                      />
                      <div
                        className="bg-sky-500 transition-all"
                        style={{
                          width: `${(campaignStats.pending / campaignStats.total) * 100}%`,
                        }}
                      />
                      <div
                        className="bg-rose-500 transition-all"
                        style={{
                          width: `${(campaignStats.failed / campaignStats.total) * 100}%`,
                        }}
                      />
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Tab lọc nhanh */}
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  ['all', `Tất cả (${campaignStats.total})`],
                  ['published', `Đã đăng (${campaignStats.published})`],
                  ['pending', `Đang chờ (${campaignStats.pending})`],
                  ['failed', `Lỗi (${campaignStats.failed})`],
                ] as const
              ).map(([tabKey, label]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setResultFilter(tabKey)}
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                    resultFilter === tabKey
                      ? 'border-indigo-600 bg-indigo-50 text-indigo-700'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* P2 (12): Bảng kết quả theo từng Page */}
            <div className="overflow-x-auto rounded-xl border border-slate-200">
              {filteredTargets.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-slate-500">
                  Không có target nào trong nhóm lọc này.
                </div>
              ) : (
                <table
                  aria-label="Bảng kết quả theo từng Page"
                  className="min-w-full divide-y divide-slate-200 text-left text-xs"
                >
                  <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    <tr>
                      <th className="px-3.5 py-2.5">Page</th>
                      <th className="px-3.5 py-2.5">Trạng thái</th>
                      <th className="px-3.5 py-2.5">Nội dung thực tế</th>
                      <th className="px-3.5 py-2.5">Thời gian</th>
                      <th className="px-3.5 py-2.5">Chi tiết / Lỗi</th>
                      <th className="px-3.5 py-2.5 text-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {filteredTargets.map((target) => {
                      const targetBadge = getPostTargetStatusBadge(target.status);
                      const fbUrl = buildFacebookPostUrl(target, activeCampaign.post_type);
                      const previewText =
                        target.rendered_message ||
                        target.variant_message ||
                        activeCampaign.base_message;

                      return (
                        <tr key={target.id} className="align-top hover:bg-slate-50/70">
                          <td className="px-3.5 py-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Link
                                to={`/pages/${target.page_id}`}
                                className="font-semibold text-indigo-700 hover:underline"
                              >
                                {target.page_name || target.page_id}
                              </Link>
                              {target.is_dry_run && (
                                <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                                  DRY_RUN
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3">
                            <StatusBadge label={targetBadge.label} tone={targetBadge.tone} />
                          </td>
                          <td className="max-w-xs px-3.5 py-3">
                            <p
                              className="line-clamp-2 whitespace-pre-wrap break-words text-slate-700"
                              title={previewText}
                            >
                              {previewText}
                            </p>
                            {(activeCampaign.link_url ||
                              activeCampaign.media_asset_ids.length > 0) && (
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                                {activeCampaign.link_url && (
                                  <span className="inline-flex max-w-[180px] items-center gap-1 truncate">
                                    <Link2 className="h-3 w-3 shrink-0" />
                                    {activeCampaign.link_url}
                                  </span>
                                )}
                                {activeCampaign.media_asset_ids.length > 0 && (
                                  <span className="inline-flex items-center gap-1">
                                    <ImageIcon className="h-3 w-3 shrink-0" />
                                    {activeCampaign.media_asset_ids.length} media
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-[11px] text-slate-600">
                            {target.published_at ? (
                              <span className="font-medium text-emerald-700">
                                Đăng: {formatDateTime(target.published_at)}
                              </span>
                            ) : target.scheduled_for ? (
                              <span>Lịch: {formatDateTime(target.scheduled_for)}</span>
                            ) : (
                              <span>—</span>
                            )}
                          </td>
                          <td className="max-w-xs px-3.5 py-3 text-[11px]">
                            {target.last_error_message ? (
                              <span className="text-rose-700">
                                {target.last_error_message}
                              </span>
                            ) : target.fb_post_id ? (
                              <span className="font-mono text-slate-500">
                                {target.fb_post_id}
                              </span>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right">
                            <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                              {fbUrl && (
                                <a
                                  href={fbUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                                >
                                  <ExternalLink className="h-3 w-3" />
                                  Xem bài trên Facebook
                                </a>
                              )}

                              {isFailedTarget(target) && (
                                <button
                                  type="button"
                                  disabled={busyTargetId === target.id}
                                  onClick={() => void handleRetrySingleTarget(target)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  {busyTargetId === target.id ? 'Đang xử lý...' : 'Thử lại'}
                                </button>
                              )}

                              {(target.status === 'scheduled' ||
                                target.status === 'scheduled_on_fb') && (
                                <button
                                  type="button"
                                  disabled={busyTargetId === target.id}
                                  onClick={() => void handleCancelSingleTarget(target)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                                >
                                  <XCircle className="h-3 w-3" />
                                  {busyTargetId === target.id ? 'Đang hủy...' : 'Hủy'}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}
      </section>

      {/* P2 (11): Thanh tóm tắt cố định */}
      <div
        aria-label="Thanh tóm tắt chiến dịch"
        className="sticky bottom-3 z-30 rounded-xl border border-slate-300 bg-white/95 px-4 py-3 text-xs shadow-lg backdrop-blur"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-semibold text-slate-900">
              Đã chọn: <span className="text-indigo-700">{targetCount}/50 Page</span>
            </span>
            <span className="text-slate-300">|</span>
            <span className="text-slate-700">
              {getPostTypeLabel(postType)} · {MODE_LABELS[mode]}
            </span>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                dryRun ? 'bg-amber-100 text-amber-800' : 'bg-rose-100 text-rose-800'
              }`}
            >
              {dryRun ? 'DRY_RUN' : 'LIVE'}
            </span>
            {preflightIssues.length > 0 && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700">
                <AlertTriangle className="h-3.5 w-3.5" />
                {preflightIssues.length} Page cần kiểm tra
              </span>
            )}
            {submitBlockReasons.length === 0 && mode !== 'draft' ? (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Sẵn sàng gửi
              </span>
            ) : (
              (submitBlockReasons[0] || dryRunBlockReason) && (
                <span className="max-w-md truncate text-[11px] text-amber-800">
                  {submitBlockReasons[0] || dryRunBlockReason}
                </span>
              )
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={submitting || dryRunBlockReason !== null}
              title={dryRunBlockReason || undefined}
              onClick={() => openReviewModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FlaskConical className="h-3.5 w-3.5" />
              Chạy thử (dry run)
            </button>
            <button
              type="button"
              disabled={submitting || submitBlockReasons.length > 0}
              title={submitBlockReasons[0] || undefined}
              onClick={() => openReviewModal(false)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold text-white transition disabled:cursor-not-allowed disabled:opacity-50 ${
                isLiveAction
                  ? 'bg-rose-600 hover:bg-rose-700 ring-2 ring-rose-200'
                  : 'bg-slate-900 hover:bg-slate-800'
              }`}
            >
              <Send className="h-3.5 w-3.5" />
              {primaryButtonLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
