import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  Bell,
  CheckCircle2,
  Clock,
  CopyPlus,
  ExternalLink,
  Eye,
  FileText,
  Globe,
  History,
  Info,
  MessageCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Share2,
  ShieldAlert,
  SlidersHorizontal,
  ThumbsUp,
  Trash2,
  TrendingUp,
  Video,
  X,
} from 'lucide-react';
import { PageConfigDrawer } from '../components/PageConfigDrawer';
import { formatApiError, vnDatetimeLocalToIsoOffset } from '../components/PostFormHelpers';
import { PostsSection, type DraftPrefillInput } from '../components/PostsSection';
import {
  formatDateTime,
  getPageStatusBadge,
  getTokenStatusBadge,
  StatusBadge,
} from '../components/StatusBadge';
import { TargetInsightsModal } from '../components/TargetInsightsModal';
import { useAuth } from '../context/AuthContext';
import { alertsApi, insightsApi, pagesApi } from '../lib/api';
import type {
  AlertSeverity,
  AlertType,
  FacebookPagePostDto,
  FbPage,
  PageInsightsSummaryData,
  QuotaToday,
  SystemAlertDto,
} from '../types/api';

const ALERT_TYPE_OPTIONS: AlertType[] = [
  'REAUTH_REQUIRED',
  'PAGE_PAUSED_368',
  'PAGE_REVOKED',
  'RATE_LIMIT_BUC_80001',
  'STUCK_POST_UNCONFIRMED',
  'INSIGHT_METRIC_DEPRECATED',
];

function getSeverityBadge(severity: AlertSeverity): {
  label: string;
  tone: 'blue' | 'amber' | 'red';
} {
  switch (severity) {
    case 'critical':
      return { label: 'critical', tone: 'red' };
    case 'warning':
      return { label: 'warning', tone: 'amber' };
    default:
      return { label: 'info', tone: 'blue' };
  }
}

export function PageDetailPage() {
  const { pageId } = useParams<{ pageId: string }>();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';

  const [page, setPage] = useState<FbPage | null>(null);
  const [quotaToday, setQuotaToday] = useState<QuotaToday | null>(null);
  const [loadingPage, setLoadingPage] = useState(true);
  const [pageError, setPageError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<'facebook_posts' | 'posts' | 'insights_alerts'>(
    'facebook_posts'
  );
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Header action states
  const [busyAction, setBusyAction] = useState<'resume' | 'reconcile' | null>(null);
  const [actionBanner, setActionBanner] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Signals passed to PostsSection
  const [createSignal, setCreateSignal] = useState(0);
  const [draftPrefill, setDraftPrefill] = useState<DraftPrefillInput | null>(null);
  const [postsRefreshSignal, setPostsRefreshSignal] = useState(0);

  // Tab Facebook Posts (đọc trực tiếp từ Graph API)
  const [fbPosts, setFbPosts] = useState<FacebookPagePostDto[]>([]);
  const [fbNextCursor, setFbNextCursor] = useState<string | null>(null);
  const [fbHasMore, setFbHasMore] = useState(false);
  const [fbSimulatedDryRun, setFbSimulatedDryRun] = useState(false);
  const [loadingFbPosts, setLoadingFbPosts] = useState(false);
  const [loadingMoreFbPosts, setLoadingMoreFbPosts] = useState(false);
  const [fbPostsError, setFbPostsError] = useState<string | null>(null);
  const [fbPostsFeedback, setFbPostsFeedback] = useState<string | null>(null);
  const [failedDeleteFbPost, setFailedDeleteFbPost] = useState<FacebookPagePostDto | null>(null);
  const [fbSelectMode, setFbSelectMode] = useState(false);
  const [selectedFbPostIds, setSelectedFbPostIds] = useState<string[]>([]);
  const [confirmBulkDeleteFbPosts, setConfirmBulkDeleteFbPosts] = useState<
    FacebookPagePostDto[] | null
  >(null);
  const [bulkDeletingFb, setBulkDeletingFb] = useState(false);
  const [bulkDeleteFbProgress, setBulkDeleteFbProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  // Tab 2 — Insights state
  const [fromLocal, setFromLocal] = useState('');
  const [toLocal, setToLocal] = useState('');
  const [includeDryRun, setIncludeDryRun] = useState(false);
  const [summaryData, setSummaryData] = useState<PageInsightsSummaryData | null>(null);
  const [loadingInsights, setLoadingInsights] = useState(false);
  const [insightsError, setInsightsError] = useState<string | null>(null);
  const [insightsFeedback, setInsightsFeedback] = useState<string | null>(null);
  const [syncingTargetId, setSyncingTargetId] = useState<string | null>(null);
  const [historyTargetId, setHistoryTargetId] = useState<string | null>(null);

  // Tab 2 — Alerts state
  const [alerts, setAlerts] = useState<SystemAlertDto[]>([]);
  const [alertsNextCursor, setAlertsNextCursor] = useState<string | null>(null);
  const [loadingAlerts, setLoadingAlerts] = useState(false);
  const [loadingMoreAlerts, setLoadingMoreAlerts] = useState(false);
  const [alertsError, setAlertsError] = useState<string | null>(null);
  const [alertsFeedback, setAlertsFeedback] = useState<string | null>(null);
  const [resolvedFilter, setResolvedFilter] = useState<'all' | 'false' | 'true'>('false');
  const [severityFilter, setSeverityFilter] = useState<'' | AlertSeverity>('');
  const [typeFilter, setTypeFilter] = useState<'' | AlertType>('');
  const [resolvingAlert, setResolvingAlert] = useState<SystemAlertDto | null>(null);
  const [resolutionNote, setResolutionNote] = useState('');
  const [submittingResolve, setSubmittingResolve] = useState(false);

  const loadPageDetails = useCallback(async () => {
    if (!pageId) return;
    setLoadingPage(true);
    setPageError(null);
    try {
      const res = await pagesApi.getDetails(pageId);
      setPage(res.data.page);
      setQuotaToday(res.data.quota_today);
    } catch (err) {
      setPageError(formatApiError(err, 'Không tải được thông tin Page'));
    } finally {
      setLoadingPage(false);
    }
  }, [pageId]);

  useEffect(() => {
    void loadPageDetails();
  }, [loadPageDetails]);

  const loadInsights = useCallback(async () => {
    if (!pageId) return;
    const fromIso = fromLocal ? vnDatetimeLocalToIsoOffset(fromLocal) : undefined;
    const toIso = toLocal ? vnDatetimeLocalToIsoOffset(toLocal) : undefined;
    if (fromIso && toIso && Date.parse(fromIso) > Date.parse(toIso)) {
      setInsightsError('Thời gian bắt đầu (Từ) không được lớn hơn thời gian kết thúc (Đến).');
      return;
    }

    setLoadingInsights(true);
    setInsightsError(null);
    try {
      const res = await insightsApi.getPageSummary(pageId, {
        limit: 50,
        from: fromIso,
        to: toIso,
        include_dry_run: includeDryRun,
      });
      setSummaryData(res.data);
    } catch (err) {
      setSummaryData(null);
      setInsightsError(formatApiError(err, 'Không tải được thống kê Insights của Page'));
    } finally {
      setLoadingInsights(false);
    }
  }, [pageId, fromLocal, toLocal, includeDryRun]);

  const loadAlerts = useCallback(
    async (cursor?: string | null) => {
      if (!pageId) return;
      const isMore = Boolean(cursor);
      if (isMore) setLoadingMoreAlerts(true);
      else setLoadingAlerts(true);
      setAlertsError(null);

      try {
        const res = await alertsApi.list({
          limit: 20,
          cursor: cursor || undefined,
          page_id: pageId,
          resolved: resolvedFilter === 'all' ? undefined : resolvedFilter === 'true',
          severity: severityFilter || undefined,
          alert_type: typeFilter || undefined,
        });
        setAlerts((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setAlertsNextCursor(res.data.next_cursor);
      } catch (err) {
        setAlertsError(formatApiError(err, 'Không tải được danh sách cảnh báo của Page'));
      } finally {
        setLoadingAlerts(false);
        setLoadingMoreAlerts(false);
      }
    },
    [pageId, resolvedFilter, severityFilter, typeFilter]
  );

  useEffect(() => {
    if (activeTab === 'insights_alerts') {
      void loadInsights();
    }
  }, [activeTab, loadInsights]);

  useEffect(() => {
    if (activeTab === 'insights_alerts') {
      void loadAlerts();
    }
  }, [activeTab, loadAlerts]);

  const loadFacebookPosts = useCallback(
    async (after?: string | null) => {
      if (!pageId) return;
      const isMore = Boolean(after);
      if (isMore) setLoadingMoreFbPosts(true);
      else setLoadingFbPosts(true);
      setFbPostsError(null);
      setFailedDeleteFbPost(null);
      if (!isMore) {
        setFbPostsFeedback(null);
        setSelectedFbPostIds([]);
      }

      try {
        const res = await pagesApi.listFacebookPosts(pageId, {
          limit: 20,
          after: after || undefined,
        });
        setFbPosts((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setFbHasMore(res.data.pagination.has_more);
        setFbNextCursor(res.data.pagination.next_cursor);
        setFbSimulatedDryRun(Boolean(res.data.simulated_dry_run));
      } catch (err) {
        setFbPostsError(formatApiError(err, 'Không tải được bài viết cũ trên Facebook'));
      } finally {
        setLoadingFbPosts(false);
        setLoadingMoreFbPosts(false);
      }
    },
    [pageId]
  );

  useEffect(() => {
    if (activeTab === 'facebook_posts') {
      void loadFacebookPosts(null);
    }
  }, [activeTab, loadFacebookPosts]);

  function handleReuseFacebookPost(post: FacebookPagePostDto) {
    setDraftPrefill({
      key: Date.now(),
      message: post.message || '',
    });
    setActiveTab('posts');
  }

  function toggleFbPostSelection(id: string) {
    setSelectedFbPostIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  function toggleSelectAllFbPosts() {
    if (selectedFbPostIds.length === fbPosts.length) {
      setSelectedFbPostIds([]);
    } else {
      setSelectedFbPostIds(fbPosts.map((p) => p.id));
    }
  }

  async function handleConfirmBulkDeleteFbPosts() {
    if (!page || !isAdmin || !confirmBulkDeleteFbPosts || confirmBulkDeleteFbPosts.length === 0) {
      return;
    }
    const targets = confirmBulkDeleteFbPosts;
    setBulkDeletingFb(true);
    setBulkDeleteFbProgress({ done: 0, total: targets.length });
    setFbPostsError(null);
    setFbPostsFeedback(null);
    setFailedDeleteFbPost(null);

    const succeededIds: string[] = [];
    const failures: Array<{ id: string; error: string }> = [];

    for (let idx = 0; idx < targets.length; idx += 1) {
      const item = targets[idx];
      try {
        await pagesApi.deleteFacebookPost(page.id, item.id);
        succeededIds.push(item.id);
      } catch (err) {
        failures.push({
          id: item.id,
          error: formatApiError(err, 'Không xóa được bài viết'),
        });
      }
      setBulkDeleteFbProgress({ done: idx + 1, total: targets.length });
    }

    if (succeededIds.length > 0) {
      const deletedSet = new Set(succeededIds);
      setFbPosts((prev) => prev.filter((p) => !deletedSet.has(p.id)));
      setSelectedFbPostIds((prev) => prev.filter((id) => !deletedSet.has(id)));
      setPostsRefreshSignal((n) => n + 1);
    }

    setConfirmBulkDeleteFbPosts(null);
    setBulkDeletingFb(false);
    setBulkDeleteFbProgress(null);

    if (failures.length === 0) {
      setFbSelectMode(false);
      setSelectedFbPostIds([]);
      setFbPostsFeedback(`Đã xóa thành công ${succeededIds.length} bài viết.`);
    } else {
      if (succeededIds.length > 0) {
        setFbPostsFeedback(`Đã xóa ${succeededIds.length}/${targets.length} bài viết.`);
      }
      setFbPostsError(
        `${failures.length}/${targets.length} bài không xóa được (có thể do không phải bài App tạo): ${failures
          .slice(0, 3)
          .map((f) => `${f.id} (${f.error})`)
          .join('; ')}${failures.length > 3 ? '...' : ''}`
      );
    }
  }

  async function handleResumePage() {
    if (!page || !isAdmin) return;
    setBusyAction('resume');
    setActionBanner(null);
    try {
      const res = await pagesApi.resume(page.id);
      setPage((prev) =>
        res.data.page
          ? { ...res.data.page, my_permissions: prev?.my_permissions ?? res.data.page.my_permissions }
          : prev
      );
      setActionBanner({
        type: 'ok',
        text: `Đã bật lại Page "${page.page_name}".`,
      });
      void loadPageDetails();
    } catch (err) {
      setActionBanner({
        type: 'err',
        text: formatApiError(err, 'Không bật lại được Page'),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleReconcilePosts() {
    if (!page || !isAdmin) return;
    setBusyAction('reconcile');
    setActionBanner(null);
    try {
      const res = await pagesApi.reconcilePosts(page.id, 10);
      setActionBanner({
        type: 'ok',
        text: `Đã đối soát ${res.data.checked_count} target bị treo/chưa xác nhận trên Page.`,
      });
      setPostsRefreshSignal((n) => n + 1);
      void loadPageDetails();
      if (activeTab === 'insights_alerts') {
        void loadAlerts();
      }
    } catch (err) {
      setActionBanner({
        type: 'err',
        text: formatApiError(err, 'Đối soát bài đăng thất bại'),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSyncTargetInsights(targetId: string) {
    setSyncingTargetId(targetId);
    setInsightsError(null);
    setInsightsFeedback(null);
    try {
      const res = await insightsApi.syncTarget(targetId);
      setInsightsFeedback(
        res.data.already_queued
          ? `Job đồng bộ cho target ${targetId} đã có trong hàng đợi.`
          : `Đã xếp hàng đồng bộ Insights cho target ${targetId}.`
      );
      await loadInsights();
    } catch (err) {
      setInsightsError(formatApiError(err, 'Không xếp hàng đồng bộ Insights được'));
    } finally {
      setSyncingTargetId(null);
    }
  }

  async function handleResolveAlert(e: FormEvent) {
    e.preventDefault();
    if (!resolvingAlert) return;
    setSubmittingResolve(true);
    setAlertsError(null);
    setAlertsFeedback(null);
    try {
      await alertsApi.resolve(resolvingAlert.id, resolutionNote);
      setAlertsFeedback(`Đã đánh dấu xử lý cảnh báo "${resolvingAlert.title}".`);
      setResolvingAlert(null);
      setResolutionNote('');
      await loadAlerts();
    } catch (err) {
      setAlertsError(formatApiError(err, 'Không đánh dấu xử lý cảnh báo được'));
    } finally {
      setSubmittingResolve(false);
    }
  }

  function handleQuickCreatePost() {
    setActiveTab('posts');
    setCreateSignal((n) => n + 1);
  }

  if (loadingPage) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
        Đang tải thông tin chi tiết Page...
      </div>
    );
  }

  if (pageError || !page) {
    return (
      <div className="space-y-4">
        <Link
          to="/pages"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
        >
          <ArrowLeft className="h-4 w-4" />
          Quay lại danh sách Pages
        </Link>
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-4 text-sm text-rose-800">
          {pageError || 'Không tìm thấy Page.'}
        </div>
      </div>
    );
  }

  const pageBadge = getPageStatusBadge(page.status);
  const tokenBadge = getTokenStatusBadge(page.token_status);
  const canCreatePost = isAdmin || Boolean(page.my_permissions?.can_create_post);
  const canViewInsights = isAdmin || !page.my_permissions || page.my_permissions.can_view_insights;
  const canShowResume = isAdmin && (page.status === 'paused' || !page.is_auto_post_enabled);
  const hasCooldown = Boolean(
    page.buc_cooldown_until && Date.parse(page.buc_cooldown_until) > Date.now()
  );

  return (
    <div className="space-y-5">
      <div>
        <Link
          to="/pages"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Quay lại danh sách Pages
        </Link>
      </div>

      {/* Header thông tin Page */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold text-slate-900">{page.page_name}</h1>
              {page.category && (
                <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs text-slate-600">
                  {page.category}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>
                FB Page ID: <span className="font-mono text-slate-700">{page.fb_page_id}</span>
              </span>
              <span>•</span>
              <span>
                UUID: <span className="font-mono text-slate-700">{page.id}</span>
              </span>
              {quotaToday && (
                <>
                  <span>•</span>
                  <span>
                    Quota hôm nay ({quotaToday.timezone}):{' '}
                    <strong className="text-slate-800">
                      {quotaToday.used} / {quotaToday.max_posts_per_day}
                    </strong>{' '}
                    (còn {quotaToday.remaining})
                  </span>
                </>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <StatusBadge label={pageBadge.label} tone={pageBadge.tone} />
              <StatusBadge label={tokenBadge.label} tone={tokenBadge.tone} />
              <StatusBadge
                label={page.is_auto_post_enabled ? 'Auto-post: Bật' : 'Auto-post: Tắt'}
                tone={page.is_auto_post_enabled ? 'green' : 'amber'}
              />
              <StatusBadge
                label={page.webhook_subscribed ? 'Webhook: Đã bật' : 'Webhook: Chưa bật'}
                tone={page.webhook_subscribed ? 'blue' : 'slate'}
              />
              {page.buc_cooldown_until && (
                <StatusBadge
                  label={`BUC cooldown đến ${formatDateTime(page.buc_cooldown_until)}`}
                  tone={hasCooldown ? 'amber' : 'slate'}
                />
              )}
            </div>

            {(page.pause_reason || page.reauth_reason) && (
              <div className="space-y-1 pt-1 text-xs">
                {page.pause_reason && (
                  <p className="text-amber-800">
                    <strong>Lý do tạm dừng:</strong> {page.pause_reason}
                  </p>
                )}
                {page.reauth_reason && (
                  <p className="text-rose-700">
                    <strong>Lý do cần Reauth:</strong> {page.reauth_reason}
                  </p>
                )}
              </div>
            )}

            {!isAdmin && page.my_permissions && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-slate-600">
                <span className="font-medium">Quyền của bạn:</span>
                {page.my_permissions.can_create_post && (
                  <span className="rounded bg-slate-100 px-1.5 py-0.5">Tạo bài</span>
                )}
                {page.my_permissions.can_schedule_post && (
                  <span className="rounded bg-slate-100 px-1.5 py-0.5">Hẹn lịch</span>
                )}
                {page.my_permissions.can_publish_now && (
                  <span className="rounded bg-slate-100 px-1.5 py-0.5">Đăng ngay</span>
                )}
                {page.my_permissions.can_view_insights && (
                  <span className="rounded bg-slate-100 px-1.5 py-0.5">Xem Insights</span>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {isAdmin ? 'Cấu hình' : 'Xem cấu hình'}
            </button>

            {canShowResume && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleResumePage()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                <PlayCircle className="h-3.5 w-3.5" />
                {busyAction === 'resume' ? 'Đang bật...' : 'Bật lại Page'}
              </button>
            )}

            {isAdmin && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleReconcilePosts()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
              >
                <Activity className="h-3.5 w-3.5" />
                {busyAction === 'reconcile' ? 'Đang đối soát...' : 'Đối soát bài đăng'}
              </button>
            )}

            {canCreatePost && (
              <button
                type="button"
                onClick={handleQuickCreatePost}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-medium text-white shadow-sm hover:bg-indigo-700"
              >
                <Plus className="h-3.5 w-3.5" />
                Tạo bài mới
              </button>
            )}
          </div>
        </div>

        {actionBanner && (
          <div
            className={`mt-4 flex items-center justify-between rounded-lg border px-3 py-2 text-xs ${
              actionBanner.type === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            <span>{actionBanner.text}</span>
            <button
              type="button"
              onClick={() => setActionBanner(null)}
              className="ml-3 opacity-70 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200">
        <button
          type="button"
          onClick={() => setActiveTab('facebook_posts')}
          className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
            activeTab === 'facebook_posts'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <Globe className="h-4 w-4" />
          Bài viết đã đăng
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('posts')}
          className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
            activeTab === 'posts'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <FileText className="h-4 w-4" />
          Lịch sử tạo & Lên lịch
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('insights_alerts')}
          className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
            activeTab === 'insights_alerts'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <BarChart3 className="h-4 w-4" />
          Thống kê & Cảnh báo của Page
        </button>
      </div>

      {/* Tab 1 — Bài viết của Page */}
      {activeTab === 'posts' && (
        <PostsSection
          fixedPageId={page.id}
          fixedPageName={page.page_name}
          showHeader={false}
          createSignal={createSignal}
          onCreateSignalConsumed={() => setCreateSignal(0)}
          draftPrefill={draftPrefill}
          onDraftPrefillConsumed={() => setDraftPrefill(null)}
          refreshSignal={postsRefreshSignal}
        />
      )}

      {/* Tab 2 — Bài đã đăng trên Facebook */}
      {activeTab === 'facebook_posts' && (
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-xs text-sky-900">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-600" />
              <div>
                <p className="font-semibold">
                  Dữ liệu đọc trực tiếp từ Facebook (<span className="font-mono">/{page.fb_page_id}/published_posts</span>)
                </p>
                <p className="mt-0.5 text-sky-800">
                  Các bài viết cũ hoặc bài không do ứng dụng tạo chỉ hỗ trợ xem, mở trên Facebook hoặc sao chép nội dung sang bài nháp mới — không chỉnh sửa hay xóa trực tiếp qua API.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void loadFacebookPosts(null)}
              disabled={loadingFbPosts}
              className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingFbPosts ? 'animate-spin' : ''}`} />
              Tải lại từ Facebook
            </button>
          </div>

          {fbSimulatedDryRun && (
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div>
                <p className="font-semibold">Hệ thống đang bật chế độ mô phỏng (DRY_RUN=true)</p>
                <p className="mt-0.5">
                  Backend không gọi mạng tới Graph API của Facebook nên danh sách bài viết cũ trả về rỗng. Khi chuyển sang chế độ LIVE (<span className="font-mono">DRY_RUN=false</span>) với token hợp lệ, các bài đã đăng trên Facebook sẽ hiển thị tại đây.
                </p>
              </div>
            </div>
          )}

          {fbPostsError && (
            <div className="space-y-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
              <p>{fbPostsError}</p>
              {failedDeleteFbPost?.permalink_url && (
                <div>
                  <a
                    href={failedDeleteFbPost.permalink_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-xs font-medium text-rose-800 hover:bg-rose-100"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Mở bài {failedDeleteFbPost.id} trên Facebook để xóa tay
                  </a>
                </div>
              )}
            </div>
          )}

          {fbPostsFeedback && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
              {fbPostsFeedback}
            </div>
          )}

          {loadingFbPosts ? (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
              Đang tải bài viết đã đăng trên Facebook...
            </div>
          ) : fbPosts.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
              <Globe className="mx-auto mb-2 h-8 w-8 text-slate-300" />
              {fbSimulatedDryRun
                ? 'Chưa có dữ liệu bài viết Facebook trong chế độ DRY_RUN.'
                : 'Không tìm thấy bài viết đã đăng nào trên Facebook của Page này.'}
            </div>
          ) : (
            <div className="space-y-3">
              {isAdmin && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 shadow-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setFbSelectMode((prev) => !prev);
                        setSelectedFbPostIds([]);
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                        fbSelectMode
                          ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {fbSelectMode ? 'Thoát chọn' : 'Chọn bài'}
                    </button>

                    {fbSelectMode && (
                      <>
                        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700">
                          <input
                            type="checkbox"
                            checked={
                              fbPosts.length > 0 && selectedFbPostIds.length === fbPosts.length
                            }
                            onChange={toggleSelectAllFbPosts}
                            className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
                          />
                          <span>Chọn tất cả ({fbPosts.length})</span>
                        </label>
                        <span className="text-xs text-slate-500">
                          Đã chọn <strong className="text-slate-800">{selectedFbPostIds.length}</strong>{' '}
                          / {fbPosts.length} bài
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {fbSelectMode && selectedFbPostIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          const selectedSet = new Set(selectedFbPostIds);
                          setConfirmBulkDeleteFbPosts(
                            fbPosts.filter((item) => selectedSet.has(item.id))
                          );
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Xóa đã chọn ({selectedFbPostIds.length})
                      </button>
                    )}
                  </div>
                </div>
              )}

              {fbPosts.map((fbPost) => {
                const previewImg = fbPost.media_preview_url || fbPost.full_picture;
                const isVideo = fbPost.media_type === 'video';
                const mediaTypeLabel =
                  fbPost.media_type === 'video'
                    ? 'Video'
                    : fbPost.media_type === 'photo'
                      ? 'Ảnh'
                      : fbPost.media_type === 'share'
                        ? 'Chia sẻ'
                        : 'Văn bản';

                return (
                  <div
                    key={fbPost.id}
                    className={`rounded-xl border bg-white p-4 shadow-sm transition-colors ${
                      fbSelectMode && selectedFbPostIds.includes(fbPost.id)
                        ? 'border-indigo-300 ring-1 ring-indigo-200'
                        : 'border-slate-200'
                    }`}
                  >
                    <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                      {fbSelectMode && isAdmin && (
                        <label className="flex shrink-0 cursor-pointer items-center pt-1">
                          <input
                            type="checkbox"
                            checked={selectedFbPostIds.includes(fbPost.id)}
                            onChange={() => toggleFbPostSelection(fbPost.id)}
                            className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                          />
                        </label>
                      )}

                      <div className="min-w-0 flex-1 space-y-3">
                        {/* Header kiểu bài đăng Facebook */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2.5">
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-xs font-bold text-indigo-700">
                              {page.page_name.slice(0, 2).toUpperCase()}
                            </div>
                            <div>
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-semibold text-slate-900">
                                  {page.page_name}
                                </span>
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                                  {mediaTypeLabel}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                                {fbPost.created_time && (
                                  <span className="inline-flex items-center gap-1">
                                    <Clock className="h-3 w-3" />
                                    {formatDateTime(fbPost.created_time)}
                                  </span>
                                )}
                                <span>•</span>
                                <span className="font-mono text-[11px]">ID: {fbPost.id}</span>
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Nội dung bài viết */}
                        {fbPost.message ? (
                          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-800">
                            {fbPost.message}
                          </p>
                        ) : (
                          <p className="text-xs italic text-slate-400">
                            (Bài viết không có nội dung văn bản)
                          </p>
                        )}

                        {/* Xem trước ảnh / video */}
                        {isVideo && fbPost.media_source_url ? (
                          <div className="overflow-hidden rounded-lg border border-slate-200 bg-black">
                            <video
                              controls
                              preload="metadata"
                              poster={previewImg || undefined}
                              src={fbPost.media_source_url}
                              className="max-h-80 w-full object-contain"
                            />
                          </div>
                        ) : previewImg ? (
                          <div className="relative inline-block overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
                            <img
                              src={previewImg}
                              alt="Xem trước media bài viết Facebook"
                              loading="lazy"
                              className="max-h-72 rounded-lg object-cover"
                            />
                            {isVideo && (
                              <span className="absolute bottom-2 left-2 inline-flex items-center gap-1 rounded bg-black/75 px-2 py-0.5 text-[11px] font-medium text-white">
                                <Video className="h-3 w-3" />
                                Video
                              </span>
                            )}
                          </div>
                        ) : null}

                        {/* Hàng chỉ số View · Like · Comment · Share */}
                        <div className="flex flex-wrap items-center gap-4 border-t border-slate-100 pt-2.5 text-xs text-slate-600">
                          <span className="inline-flex items-center gap-1.5" title="Lượt tiếp cận / View (từ snapshot Insights)">
                            <Eye className="h-3.5 w-3.5 text-slate-400" />
                            <span>View:</span>
                            <strong className="text-slate-800">
                              {fbPost.views_count !== null
                                ? fbPost.views_count.toLocaleString('vi-VN')
                                : '—'}
                            </strong>
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <ThumbsUp className="h-3.5 w-3.5 text-sky-600" />
                            <span>Like:</span>
                            <strong className="text-slate-800">
                              {fbPost.likes_count.toLocaleString('vi-VN')}
                            </strong>
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <MessageCircle className="h-3.5 w-3.5 text-emerald-600" />
                            <span>Comment:</span>
                            <strong className="text-slate-800">
                              {fbPost.comments_count.toLocaleString('vi-VN')}
                            </strong>
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <Share2 className="h-3.5 w-3.5 text-indigo-600" />
                            <span>Share:</span>
                            <strong className="text-slate-800">
                              {fbPost.shares_count.toLocaleString('vi-VN')}
                            </strong>
                          </span>
                        </div>
                      </div>

                      {/* Các nút thao tác */}
                      <div className="flex shrink-0 flex-wrap items-center gap-2 lg:flex-col lg:items-end">
                        {fbPost.permalink_url && (
                          <a
                            href={fbPost.permalink_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                            Mở trên Facebook
                          </a>
                        )}

                        {canCreatePost && (
                          <button
                            type="button"
                            onClick={() => handleReuseFacebookPost(fbPost)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                          >
                            <CopyPlus className="h-3.5 w-3.5" />
                            Dùng lại nội dung
                          </button>
                        )}

                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() => setConfirmBulkDeleteFbPosts([fbPost])}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Xóa trên Facebook
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}

              {fbHasMore && fbNextCursor && (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    disabled={loadingMoreFbPosts}
                    onClick={() => void loadFacebookPosts(fbNextCursor)}
                    className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                  >
                    {loadingMoreFbPosts ? 'Đang tải thêm...' : 'Tải thêm bài viết'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tab 2 — Thống kê & Cảnh báo của Page */}
      {activeTab === 'insights_alerts' && (
        <div className="space-y-6">
          {/* Section A: Insights */}
          <section className="space-y-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2">
                <TrendingUp className="h-4 w-4 text-indigo-600" />
                <h2 className="text-base font-semibold text-slate-900">Thống kê Insights</h2>
              </div>
              <button
                type="button"
                onClick={() => void loadInsights()}
                disabled={loadingInsights}
                className="inline-flex items-center gap-1.5 self-start rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingInsights ? 'animate-spin' : ''}`} />
                Tải lại Insights
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm md:grid-cols-4">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Từ (giờ VN)
                </label>
                <input
                  type="datetime-local"
                  value={fromLocal}
                  onChange={(e) => setFromLocal(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-2.5 py-2 text-xs outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Đến (giờ VN)
                </label>
                <input
                  type="datetime-local"
                  value={toLocal}
                  onChange={(e) => setToLocal(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-2.5 py-2 text-xs outline-none focus:border-indigo-500"
                />
              </div>

              <div className="flex items-end pb-1.5 md:col-span-2">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={includeDryRun}
                    onChange={(e) => setIncludeDryRun(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                  />
                  Bao gồm dữ liệu mô phỏng (DRY_RUN)
                </label>
              </div>
            </div>

            {insightsError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
                {insightsError}
              </div>
            )}
            {insightsFeedback && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
                {insightsFeedback}
              </div>
            )}

            {summaryData && (
              <>
                {summaryData.summary.deprecated_metrics.length > 0 && (
                  <div className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                    <div>
                      <p className="font-semibold">Phát hiện metric Insights đã deprecated/không hợp lệ</p>
                      <p className="mt-0.5 text-xs">
                        Các metric bị Meta từ chối:{' '}
                        <span className="font-mono font-semibold">
                          {summaryData.summary.deprecated_metrics.join(', ')}
                        </span>
                        . Hãy cập nhật lại cấu hình metric của Page trong phần Cấu hình.
                      </p>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                  <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                    <p className="text-xs text-slate-500">Bài đã thu thập</p>
                    <p className="mt-1 text-2xl font-bold text-slate-900">
                      {summaryData.summary.total_posts_tracked.toLocaleString('vi-VN')}
                    </p>
                    <p className="mt-0.5 text-[11px] text-slate-400">
                      {summaryData.summary.total_snapshots} snapshot
                    </p>
                  </div>
                  <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                    <p className="text-xs text-slate-500">Reactions</p>
                    <p className="mt-1 text-2xl font-bold text-indigo-700">
                      {summaryData.summary.total_reactions.toLocaleString('vi-VN')}
                    </p>
                  </div>
                  <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                    <p className="text-xs text-slate-500">Comments</p>
                    <p className="mt-1 text-2xl font-bold text-emerald-700">
                      {summaryData.summary.total_comments.toLocaleString('vi-VN')}
                    </p>
                  </div>
                  <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                    <p className="text-xs text-slate-500">Shares</p>
                    <p className="mt-1 text-2xl font-bold text-sky-700">
                      {summaryData.summary.total_shares.toLocaleString('vi-VN')}
                    </p>
                  </div>
                  <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                    <p className="text-xs text-slate-500">Reach / Media views</p>
                    <p className="mt-1 text-2xl font-bold text-slate-900">
                      {summaryData.summary.total_reach.toLocaleString('vi-VN')}
                    </p>
                    {summaryData.summary.latest_fetched_at && (
                      <p className="mt-0.5 text-[11px] text-slate-400">
                        Cập nhật: {formatDateTime(summaryData.summary.latest_fetched_at)}
                      </p>
                    )}
                  </div>
                </div>

                <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                  <div className="border-b border-slate-100 px-4 py-3 text-xs text-slate-600">
                    Metric cấu hình:{' '}
                    <span className="font-mono text-slate-800">
                      {summaryData.page.configured_insight_metrics.join(', ') || '—'}
                    </span>
                  </div>

                  {summaryData.items.length === 0 ? (
                    <div className="p-8 text-center text-sm text-slate-500">
                      Chưa có snapshot Insights nào khớp bộ lọc hiện tại.
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                        <thead className="bg-slate-50 font-semibold uppercase tracking-wide text-slate-500">
                          <tr>
                            <th className="px-4 py-2.5">FB Post ID</th>
                            <th className="px-4 py-2.5">Thu thập lúc</th>
                            <th className="px-4 py-2.5 text-right">Reactions</th>
                            <th className="px-4 py-2.5 text-right">Comments</th>
                            <th className="px-4 py-2.5 text-right">Shares</th>
                            <th className="px-4 py-2.5 text-right">Reach / Views</th>
                            <th className="px-4 py-2.5">Chế độ</th>
                            <th className="px-4 py-2.5 text-right">Thao tác</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {summaryData.items.map((item) => (
                            <tr key={item.id} className="hover:bg-slate-50">
                              <td className="px-4 py-2.5 font-mono text-slate-800">
                                {item.fb_post_id}
                              </td>
                              <td className="px-4 py-2.5 text-slate-600">
                                {formatDateTime(item.fetched_at)}
                              </td>
                              <td className="px-4 py-2.5 text-right font-semibold text-slate-900">
                                {item.reactions_count.toLocaleString('vi-VN')}
                              </td>
                              <td className="px-4 py-2.5 text-right font-semibold text-slate-900">
                                {item.comments_count.toLocaleString('vi-VN')}
                              </td>
                              <td className="px-4 py-2.5 text-right font-semibold text-slate-900">
                                {item.shares_count.toLocaleString('vi-VN')}
                              </td>
                              <td className="px-4 py-2.5 text-right">
                                <span className="font-semibold text-slate-900">
                                  {item.reach_count !== null
                                    ? item.reach_count.toLocaleString('vi-VN')
                                    : '—'}
                                </span>
                                {item.reach_metric_name && (
                                  <span className="block font-mono text-[10px] text-slate-400">
                                    {item.reach_metric_name}
                                  </span>
                                )}
                              </td>
                              <td className="px-4 py-2.5">
                                <StatusBadge
                                  label={item.is_dry_run ? 'DRY_RUN' : 'LIVE'}
                                  tone={item.is_dry_run ? 'amber' : 'green'}
                                />
                              </td>
                              <td className="px-4 py-2.5 text-right">
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={syncingTargetId === item.post_target_id}
                                    onClick={() =>
                                      void handleSyncTargetInsights(item.post_target_id)
                                    }
                                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                                  >
                                    <RefreshCw
                                      className={`h-3 w-3 ${
                                        syncingTargetId === item.post_target_id
                                          ? 'animate-spin'
                                          : ''
                                      }`}
                                    />
                                    Đồng bộ
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setHistoryTargetId(item.post_target_id)}
                                    className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100"
                                  >
                                    <History className="h-3 w-3" />
                                    Lịch sử
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </>
            )}
          </section>

          {/* Section B: Alerts */}
          <section className="space-y-4 border-t border-slate-200 pt-6">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-amber-600" />
                <h2 className="text-base font-semibold text-slate-900">
                  Cảnh báo vận hành của Page
                </h2>
              </div>
              <button
                type="button"
                onClick={() => void loadAlerts()}
                disabled={loadingAlerts}
                className="inline-flex items-center gap-1.5 self-start rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingAlerts ? 'animate-spin' : ''}`} />
                Làm mới cảnh báo
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm md:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Trạng thái xử lý
                </label>
                <select
                  value={resolvedFilter}
                  onChange={(e) => setResolvedFilter(e.target.value as 'all' | 'false' | 'true')}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs outline-none focus:border-indigo-500"
                >
                  <option value="false">Chưa xử lý (open)</option>
                  <option value="true">Đã xử lý (resolved)</option>
                  <option value="all">Tất cả</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">Mức độ</label>
                <select
                  value={severityFilter}
                  onChange={(e) => setSeverityFilter(e.target.value as '' | AlertSeverity)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs outline-none focus:border-indigo-500"
                >
                  <option value="">Tất cả</option>
                  <option value="critical">critical</option>
                  <option value="warning">warning</option>
                  <option value="info">info</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Loại cảnh báo
                </label>
                <select
                  value={typeFilter}
                  onChange={(e) => setTypeFilter(e.target.value as '' | AlertType)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs outline-none focus:border-indigo-500"
                >
                  <option value="">Tất cả loại</option>
                  {ALERT_TYPE_OPTIONS.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {alertsError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
                {alertsError}
              </div>
            )}
            {alertsFeedback && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
                {alertsFeedback}
              </div>
            )}

            <div className="space-y-3">
              {loadingAlerts ? (
                <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
                  Đang tải cảnh báo của Page...
                </div>
              ) : alerts.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
                  <Bell className="mx-auto mb-2 h-8 w-8 text-slate-300" />
                  Không có cảnh báo nào cho Page này theo bộ lọc hiện tại.
                </div>
              ) : (
                alerts.map((alert) => {
                  const sev = getSeverityBadge(alert.severity);
                  return (
                    <div
                      key={alert.id}
                      className={`rounded-xl border bg-white p-4 shadow-sm ${
                        alert.is_resolved ? 'border-slate-200 opacity-85' : 'border-amber-200'
                      }`}
                    >
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusBadge label={sev.label} tone={sev.tone} />
                            <StatusBadge label={alert.alert_type} tone="slate" />
                            <StatusBadge
                              label={alert.is_resolved ? 'Đã xử lý' : 'Chưa xử lý'}
                              tone={alert.is_resolved ? 'green' : 'amber'}
                            />
                            <span className="inline-flex items-center gap-1 text-xs text-slate-400">
                              <Clock className="h-3 w-3" />
                              {formatDateTime(alert.created_at)}
                            </span>
                          </div>
                          <h3 className="text-sm font-semibold text-slate-900">{alert.title}</h3>
                          <p className="text-sm text-slate-700">{alert.message}</p>
                          {alert.action_instructions && (
                            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
                              <span className="font-semibold text-slate-800">Hướng xử lý: </span>
                              {alert.action_instructions}
                            </div>
                          )}
                          {alert.resolved_at && (
                            <p className="text-[11px] text-emerald-700">
                              Đã xử lý lúc {formatDateTime(alert.resolved_at)}
                            </p>
                          )}
                        </div>

                        {isAdmin && !alert.is_resolved && (
                          <button
                            type="button"
                            onClick={() => {
                              setResolvingAlert(alert);
                              setResolutionNote('');
                            }}
                            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Đánh dấu đã xử lý
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}

              {alertsNextCursor && (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    disabled={loadingMoreAlerts}
                    onClick={() => void loadAlerts(alertsNextCursor)}
                    className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                  >
                    {loadingMoreAlerts ? 'Đang tải thêm...' : 'Tải thêm cảnh báo'}
                  </button>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Drawer cấu hình Page (chia sẻ với PagesPage) */}
      <PageConfigDrawer
        pageId={drawerOpen ? page.id : null}
        isAdmin={isAdmin}
        onClose={() => setDrawerOpen(false)}
        onPageUpdated={(updated) => {
          setPage((prev) =>
            prev ? { ...updated, my_permissions: prev.my_permissions } : updated
          );
          void loadPageDetails();
        }}
        onReconcileDone={() => {
          setPostsRefreshSignal((n) => n + 1);
          void loadPageDetails();
        }}
      />

      {/* Modal lịch sử snapshot Insights */}
      {historyTargetId && (
        <TargetInsightsModal
          targetId={historyTargetId}
          initialIncludeDryRun={includeDryRun}
          canSync={canViewInsights}
          onClose={() => setHistoryTargetId(null)}
          onSyncQueued={(msg) => {
            setInsightsFeedback(msg);
            void loadInsights();
          }}
        />
      )}

      {/* Modal xử lý cảnh báo (Admin only) */}
      {resolvingAlert && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <form
            onSubmit={handleResolveAlert}
            className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl"
          >
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-emerald-600" />
                <h3 className="text-sm font-semibold text-slate-900">
                  Xác nhận đã xử lý cảnh báo
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setResolvingAlert(null)}
                className="rounded p-1 text-slate-400 hover:bg-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="mb-3 text-xs text-slate-600">{resolvingAlert.title}</p>

            <label className="mb-1 block text-xs font-medium text-slate-700">
              Ghi chú xử lý (tùy chọn)
            </label>
            <textarea
              rows={3}
              value={resolutionNote}
              onChange={(e) => setResolutionNote(e.target.value)}
              placeholder="Ví dụ: Đã kiểm tra lại webhook và đồng bộ token Page..."
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-indigo-500"
            />

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setResolvingAlert(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={submittingResolve}
                className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                {submittingResolve ? 'Đang lưu...' : 'Xác nhận xử lý'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal xác nhận xóa hàng loạt bài viết trên Facebook (Admin only) */}
      {confirmBulkDeleteFbPosts && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Trash2 className="h-4 w-4 text-rose-600" />
                <h3 className="text-sm font-semibold text-slate-900">
                  Xác nhận xóa {confirmBulkDeleteFbPosts.length} bài viết trên Facebook
                </h3>
              </div>
              <button
                type="button"
                disabled={bulkDeletingFb}
                onClick={() => setConfirmBulkDeleteFbPosts(null)}
                className="rounded p-1 text-slate-400 hover:bg-slate-100 disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2 text-xs text-slate-700">
              <p>
                Bạn sắp xóa{' '}
                <strong className="text-slate-900">{confirmBulkDeleteFbPosts.length}</strong> bài
                viết đang hiển thị trên Facebook:
              </p>
              <ul className="max-h-32 space-y-1 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px] text-slate-600">
                {confirmBulkDeleteFbPosts.slice(0, 6).map((p) => (
                  <li key={p.id} className="truncate">
                    • {p.id} {p.message ? `— ${p.message.slice(0, 40)}` : ''}
                  </li>
                ))}
                {confirmBulkDeleteFbPosts.length > 6 && (
                  <li className="text-slate-400">
                    ...và {confirmBulkDeleteFbPosts.length - 6} bài viết khác
                  </li>
                )}
              </ul>
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
                Lưu ý: Meta chỉ cho phép API xóa bài viết do chính ứng dụng này tạo. Nếu có bài cũ không phải do App tạo, hệ thống sẽ giữ lại và báo danh sách lỗi chi tiết.
              </p>
              {bulkDeletingFb && bulkDeleteFbProgress && (
                <p className="font-medium text-indigo-700">
                  Đang xử lý: {bulkDeleteFbProgress.done}/{bulkDeleteFbProgress.total} bài...
                </p>
              )}
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={bulkDeletingFb}
                onClick={() => setConfirmBulkDeleteFbPosts(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={bulkDeletingFb}
                onClick={() => void handleConfirmBulkDeleteFbPosts()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-60"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {bulkDeletingFb
                  ? 'Đang xóa hàng loạt...'
                  : `Xóa ${confirmBulkDeleteFbPosts.length} bài viết`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
