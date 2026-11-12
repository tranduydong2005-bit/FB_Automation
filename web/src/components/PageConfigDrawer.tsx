import { useEffect, useState, type FormEvent } from 'react';
import {
  Activity,
  Bell,
  BellOff,
  CheckCircle2,
  Clock,
  PauseCircle,
  PlayCircle,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { ApiError, pagesApi } from '../lib/api';
import type { FbPage, QuotaToday, TimeWindow } from '../types/api';

interface KeyValueRow {
  key: string;
  value: string;
}

export function PageConfigDrawer({
  pageId,
  isAdmin,
  onClose,
  onPageUpdated,
  onReconcileDone,
}: {
  pageId: string | null;
  isAdmin: boolean;
  onClose: () => void;
  onPageUpdated: (page: FbPage) => void;
  onReconcileDone?: () => void;
}) {
  const [detailPage, setDetailPage] = useState<FbPage | null>(null);
  const [detailQuota, setDetailQuota] = useState<QuotaToday | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailMsg, setDetailMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const [maxPostsPerDay, setMaxPostsPerDay] = useState(5);
  const [minIntervalSeconds, setMinIntervalSeconds] = useState(300);
  const [timeWindows, setTimeWindows] = useState<TimeWindow[]>([]);
  const [templateRows, setTemplateRows] = useState<KeyValueRow[]>([]);
  const [metricsInput, setMetricsInput] = useState('');
  const [resumeNote, setResumeNote] = useState('');
  const [webhookFieldsInput, setWebhookFieldsInput] = useState('feed');

  function hydrateConfigForm(page: FbPage) {
    setMaxPostsPerDay(page.max_posts_per_day);
    setMinIntervalSeconds(page.min_interval_seconds);
    setTimeWindows(
      Array.isArray(page.allowed_time_windows)
        ? page.allowed_time_windows.map((w) => ({ start: w.start, end: w.end }))
        : []
    );
    const vars = page.template_variables || {};
    setTemplateRows(Object.entries(vars).map(([key, value]) => ({ key, value: String(value) })));
    setMetricsInput((page.configured_insight_metrics || []).join(', '));
  }

  useEffect(() => {
    if (!pageId) {
      setDetailPage(null);
      setDetailQuota(null);
      return;
    }
    let active = true;
    setDetailLoading(true);
    setDetailMsg(null);
    setResumeNote('');

    pagesApi
      .getDetails(pageId)
      .then((res) => {
        if (!active) return;
        setDetailPage(res.data.page);
        setDetailQuota(res.data.quota_today);
        hydrateConfigForm(res.data.page);
      })
      .catch((err) => {
        if (!active) return;
        setDetailMsg({
          type: 'err',
          text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không tải được chi tiết Page',
        });
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });

    return () => {
      active = false;
    };
  }, [pageId]);

  if (!pageId) return null;

  function applyUpdatedPage(updated: FbPage) {
    setDetailPage(updated);
    hydrateConfigForm(updated);
    onPageUpdated(updated);
  }

  async function handleSaveConfig(e: FormEvent) {
    e.preventDefault();
    if (!detailPage || !isAdmin) return;
    setDetailMsg(null);

    for (const w of timeWindows) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(w.start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(w.end)) {
        setDetailMsg({ type: 'err', text: 'Khung giờ phải đúng định dạng HH:MM (00:00-23:59).' });
        return;
      }
      if (w.start === w.end) {
        setDetailMsg({
          type: 'err',
          text: 'Thời gian bắt đầu và kết thúc khung giờ không được trùng nhau.',
        });
        return;
      }
    }

    const templateVariables: Record<string, string> = {};
    for (const row of templateRows) {
      const k = row.key.trim();
      if (!k && !row.value.trim()) continue;
      if (!/^[a-zA-Z0-9_]{1,32}$/.test(k)) {
        setDetailMsg({
          type: 'err',
          text: `Key template "${k}" không hợp lệ (chỉ gồm [a-zA-Z0-9_], dài 1-32 ký tự).`,
        });
        return;
      }
      templateVariables[k] = row.value;
    }

    const configuredMetrics = metricsInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const m of configuredMetrics) {
      if (!/^[a-z0-9_]{2,64}$/.test(m)) {
        setDetailMsg({
          type: 'err',
          text: `Metric "${m}" không hợp lệ (chỉ gồm [a-z0-9_], dài 2-64 ký tự).`,
        });
        return;
      }
    }

    setActionBusy('save_config');
    try {
      const res = await pagesApi.updateConfig(detailPage.id, {
        max_posts_per_day: Number(maxPostsPerDay),
        min_interval_seconds: Number(minIntervalSeconds),
        allowed_time_windows: timeWindows,
        template_variables: templateVariables,
        configured_insight_metrics: configuredMetrics,
      });
      applyUpdatedPage(res.data.page);
      setDetailMsg({ type: 'ok', text: 'Đã cập nhật cấu hình Page.' });
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Lưu cấu hình thất bại',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handlePauseAutoPost() {
    if (!detailPage || !isAdmin) return;
    setActionBusy('pause');
    setDetailMsg(null);
    try {
      const res = await pagesApi.updateConfig(detailPage.id, { is_auto_post_enabled: false });
      applyUpdatedPage(res.data.page);
      setDetailMsg({ type: 'ok', text: 'Đã tạm dừng auto-post cho Page (MANUAL_ADMIN).' });
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không tạm dừng được Page',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handleResumeAutoPost() {
    if (!detailPage || !isAdmin) return;
    setActionBusy('resume');
    setDetailMsg(null);
    try {
      const res = await pagesApi.resume(detailPage.id, resumeNote);
      applyUpdatedPage(res.data.page);
      setResumeNote('');
      setDetailMsg({ type: 'ok', text: 'Đã mở khóa lại auto-post cho Page.' });
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không bật lại được Page',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handleReconcile() {
    if (!detailPage || !isAdmin) return;
    setActionBusy('reconcile');
    setDetailMsg(null);
    try {
      const res = await pagesApi.reconcilePosts(detailPage.id, 10);
      setDetailMsg({
        type: 'ok',
        text: `Đã đối soát ${res.data.checked_count} bài đăng kẹt/lên lịch cho Page.`,
      });
      onReconcileDone?.();
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text: err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Đối soát bài đăng thất bại',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handleWebhookToggle(enable: boolean) {
    if (!detailPage || !isAdmin) return;
    setActionBusy('webhook');
    setDetailMsg(null);
    try {
      if (enable) {
        const fields = webhookFieldsInput
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const res = await pagesApi.subscribeWebhook(
          detailPage.id,
          fields.length > 0 ? fields : ['feed']
        );
        applyUpdatedPage(res.data.page);
        setDetailMsg({
          type: 'ok',
          text: `Đã bật webhook Page (${res.data.subscribed_fields.join(', ')}).`,
        });
      } else {
        const res = await pagesApi.unsubscribeWebhook(detailPage.id);
        applyUpdatedPage(res.data.page);
        setDetailMsg({ type: 'ok', text: 'Đã tắt webhook cho Page.' });
      }
    } catch (err) {
      setDetailMsg({
        type: 'err',
        text:
          err instanceof ApiError
            ? `[${err.code}] ${err.message}`
            : 'Cập nhật webhook Page thất bại',
      });
    } finally {
      setActionBusy(null);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/40 backdrop-blur-[1px]">
      <div className="flex h-full w-full max-w-2xl flex-col bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <h2 className="truncate text-base font-bold text-slate-900">
              {detailPage?.page_name || 'Cấu hình Page'}
            </h2>
            {detailPage && (
              <p className="font-mono text-xs text-slate-500">FB ID: {detailPage.fb_page_id}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {detailLoading ? (
            <div className="py-8 text-center text-sm text-slate-500">
              Đang tải thông tin Page...
            </div>
          ) : !detailPage ? (
            detailMsg && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm text-rose-800">
                {detailMsg.text}
              </div>
            )
          ) : (
            <>
              {detailMsg && (
                <div
                  className={`rounded-lg border px-3 py-2.5 text-sm ${
                    detailMsg.type === 'ok'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : 'border-rose-200 bg-rose-50 text-rose-800'
                  }`}
                >
                  {detailMsg.text}
                </div>
              )}

              {detailQuota && (
                <div className="grid gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs sm:grid-cols-4">
                  <div>
                    <div className="text-slate-500">Đã dùng hôm nay</div>
                    <div className="mt-0.5 text-base font-bold text-slate-900">
                      {detailQuota.used} / {detailQuota.max_posts_per_day}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Đã đăng (LIVE)</div>
                    <div className="mt-0.5 font-semibold text-slate-800">
                      {detailQuota.published_today}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Đang xử lý / Hẹn FB</div>
                    <div className="mt-0.5 font-semibold text-slate-800">
                      {detailQuota.publishing_now} / {detailQuota.scheduled_on_fb_today}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Còn lại hôm nay</div>
                    <div className="mt-0.5 font-semibold text-emerald-700">
                      {detailQuota.remaining}
                    </div>
                  </div>
                </div>
              )}

              {isAdmin && (
                <div className="space-y-3 rounded-xl border border-slate-200 p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    Thao tác vận hành (Admin)
                  </h3>

                  <div className="flex flex-wrap gap-2">
                    {detailPage.is_auto_post_enabled ? (
                      <button
                        type="button"
                        disabled={actionBusy !== null}
                        onClick={() => void handlePauseAutoPost()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                      >
                        <PauseCircle className="h-3.5 w-3.5" />
                        Tạm dừng Auto-Post
                      </button>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          value={resumeNote}
                          onChange={(e) => setResumeNote(e.target.value)}
                          placeholder="Ghi chú mở lại (tùy chọn)"
                          className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs focus:border-slate-900 focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={actionBusy !== null}
                          onClick={() => void handleResumeAutoPost()}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                        >
                          <PlayCircle className="h-3.5 w-3.5" />
                          Bật lại Auto-Post (Resume)
                        </button>
                      </div>
                    )}

                    <button
                      type="button"
                      disabled={actionBusy !== null}
                      onClick={() => void handleReconcile()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <Activity className="h-3.5 w-3.5" />
                      Đối soát bài kẹt
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                    <input
                      type="text"
                      value={webhookFieldsInput}
                      onChange={(e) => setWebhookFieldsInput(e.target.value)}
                      placeholder="feed"
                      className="w-40 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs focus:border-slate-900 focus:outline-none"
                    />
                    {detailPage.webhook_subscribed ? (
                      <button
                        type="button"
                        disabled={actionBusy !== null}
                        onClick={() => void handleWebhookToggle(false)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                      >
                        <BellOff className="h-3.5 w-3.5" />
                        Tắt Webhook
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={actionBusy !== null}
                        onClick={() => void handleWebhookToggle(true)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-800 hover:bg-sky-100 disabled:opacity-50"
                      >
                        <Bell className="h-3.5 w-3.5" />
                        Bật Webhook Page
                      </button>
                    )}
                  </div>
                </div>
              )}

              {!isAdmin && detailPage.my_permissions && (
                <div className="rounded-xl border border-slate-200 p-4 text-xs">
                  <div className="mb-2 font-semibold text-slate-700">
                    Quyền của bạn trên Page này
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>Tạo bài: {detailPage.my_permissions.can_create_post ? 'Có' : 'Không'}</div>
                    <div>
                      Lên lịch: {detailPage.my_permissions.can_schedule_post ? 'Có' : 'Không'}
                    </div>
                    <div>
                      Đăng ngay: {detailPage.my_permissions.can_publish_now ? 'Có' : 'Không'}
                    </div>
                    <div>
                      Xem Insights: {detailPage.my_permissions.can_view_insights ? 'Có' : 'Không'}
                    </div>
                  </div>
                </div>
              )}

              <form onSubmit={handleSaveConfig} className="space-y-4 rounded-xl border border-slate-200 p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Cấu hình đăng bài & Insights
                </h3>

                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-700">
                      Số bài tối đa / ngày (1–50)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      disabled={!isAdmin}
                      value={maxPostsPerDay}
                      onChange={(e) => setMaxPostsPerDay(Number(e.target.value))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-700">
                      Giãn cách tối thiểu (60–86400 giây)
                    </label>
                    <input
                      type="number"
                      min={60}
                      max={86400}
                      disabled={!isAdmin}
                      value={minIntervalSeconds}
                      onChange={(e) => setMinIntervalSeconds(Number(e.target.value))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50"
                    />
                  </div>
                </div>

                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
                      <Clock className="h-3.5 w-3.5" />
                      Khung giờ được phép đăng (Asia/Ho_Chi_Minh)
                    </label>
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() =>
                          setTimeWindows((prev) => [...prev, { start: '08:00', end: '21:00' }])
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Plus className="h-3 w-3" />
                        Thêm khung giờ
                      </button>
                    )}
                  </div>

                  {timeWindows.length === 0 ? (
                    <div className="text-xs text-slate-400">
                      Chưa đặt khung giờ (cho phép đăng mọi lúc nếu không bị tạm dừng).
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {timeWindows.map((w, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input
                            type="text"
                            disabled={!isAdmin}
                            value={w.start}
                            onChange={(e) =>
                              setTimeWindows((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, start: e.target.value } : item
                                )
                              )
                            }
                            placeholder="08:00"
                            className="w-28 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs disabled:bg-slate-50"
                          />
                          <span className="text-xs text-slate-400">đến</span>
                          <input
                            type="text"
                            disabled={!isAdmin}
                            value={w.end}
                            onChange={(e) =>
                              setTimeWindows((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, end: e.target.value } : item
                                )
                              )
                            }
                            placeholder="21:00"
                            className="w-28 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs disabled:bg-slate-50"
                          />
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() =>
                                setTimeWindows((prev) => prev.filter((_, i) => i !== idx))
                              }
                              className="rounded p-1 text-rose-600 hover:bg-rose-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <label className="text-xs font-medium text-slate-700">
                      Biến mẫu nội dung (template_variables)
                    </label>
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() =>
                          setTemplateRows((prev) => [...prev, { key: '', value: '' }])
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Plus className="h-3 w-3" />
                        Thêm biến
                      </button>
                    )}
                  </div>

                  {templateRows.length === 0 ? (
                    <div className="text-xs text-slate-400">Chưa có biến mẫu.</div>
                  ) : (
                    <div className="space-y-2">
                      {templateRows.map((row, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input
                            type="text"
                            disabled={!isAdmin}
                            value={row.key}
                            onChange={(e) =>
                              setTemplateRows((prev) =>
                                prev.map((r, i) =>
                                  i === idx ? { ...r, key: e.target.value } : r
                                )
                              )
                            }
                            placeholder="hotline"
                            className="w-36 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs disabled:bg-slate-50"
                          />
                          <input
                            type="text"
                            disabled={!isAdmin}
                            value={row.value}
                            onChange={(e) =>
                              setTemplateRows((prev) =>
                                prev.map((r, i) =>
                                  i === idx ? { ...r, value: e.target.value } : r
                                )
                              )
                            }
                            placeholder="0900xxxxxx"
                            className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs disabled:bg-slate-50"
                          />
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() =>
                                setTemplateRows((prev) => prev.filter((_, i) => i !== idx))
                              }
                              className="rounded p-1 text-rose-600 hover:bg-rose-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    Insight metrics tùy chỉnh (phân cách bằng dấu phẩy)
                  </label>
                  <input
                    type="text"
                    disabled={!isAdmin}
                    value={metricsInput}
                    onChange={(e) => setMetricsInput(e.target.value)}
                    placeholder="post_total_media_view_unique, post_media_view"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs disabled:bg-slate-50"
                  />
                </div>

                {isAdmin && (
                  <div className="pt-1">
                    <button
                      type="submit"
                      disabled={actionBusy !== null}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {actionBusy === 'save_config' ? 'Đang lưu...' : 'Lưu cấu hình Page'}
                    </button>
                  </div>
                )}
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
