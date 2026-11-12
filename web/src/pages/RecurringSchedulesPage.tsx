import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  CalendarClock,
  PauseCircle,
  Pencil,
  PlayCircle,
  Plus,
  RefreshCw,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import {
  formatApiError,
  loadAllPageGroupsCatalog,
  loadAllPagesCatalog,
  loadReadyMediaCatalog,
  MediaPickerSection,
  PageAndGroupSelector,
  toVnTodayYmd,
  validatePostContentClient,
} from '../components/PostFormHelpers';
import { formatDateTime, StatusBadge } from '../components/StatusBadge';
import { recurringApi } from '../lib/api';
import type {
  FbPage,
  MediaAsset,
  PageGroup,
  PostType,
  RecurringFrequency,
  RecurringScheduleDto,
} from '../types/api';

const WEEKDAYS: Array<{ value: number; label: string }> = [
  { value: 1, label: 'T2' },
  { value: 2, label: 'T3' },
  { value: 3, label: 'T4' },
  { value: 4, label: 'T5' },
  { value: 5, label: 'T6' },
  { value: 6, label: 'T7' },
  { value: 7, label: 'CN' },
];

function parseSimpleCronToSchedule(cronText: string): {
  frequency: RecurringFrequency;
  daysOfWeek: number[];
  timeOfDay: string;
} | null {
  const parts = cronText.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minStr, hourStr, domStr, monStr, dowStr] = parts;
  if (domStr !== '*' || monStr !== '*') return null;
  if (!/^\d{1,2}$/.test(minStr) || !/^\d{1,2}$/.test(hourStr)) return null;
  const mm = Number(minStr);
  const hh = Number(hourStr);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;

  const timeOfDay = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  if (dowStr === '*') {
    return { frequency: 'daily', daysOfWeek: [], timeOfDay };
  }

  const parsedDays = dowStr.split(',').map((token) => {
    if (!/^[0-7]$/.test(token)) return NaN;
    const n = Number(token);
    return n === 0 ? 7 : n;
  });
  if (parsedDays.some((n) => Number.isNaN(n) || n < 1 || n > 7)) return null;

  const uniqueDays = Array.from(new Set(parsedDays)).sort((a, b) => a - b);
  return { frequency: 'weekly', daysOfWeek: uniqueDays, timeOfDay };
}

function formatFrequencySummary(item: RecurringScheduleDto): string {
  const hhmm = item.time_of_day.slice(0, 5);
  if (item.frequency === 'daily') {
    return `Hằng ngày lúc ${hhmm}`;
  }
  const dayLabels = item.days_of_week
    .map((d) => WEEKDAYS.find((w) => w.value === d)?.label || String(d))
    .join(', ');
  return `Hằng tuần (${dayLabels}) lúc ${hhmm}`;
}

export function RecurringSchedulesPage() {
  const [schedules, setSchedules] = useState<RecurringScheduleDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  const [activeFilter, setActiveFilter] = useState<'all' | 'true' | 'false'>('all');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Catalogs
  const [pages, setPages] = useState<FbPage[]>([]);
  const [groups, setGroups] = useState<PageGroup[]>([]);
  const [mediaCatalog, setMediaCatalog] = useState<MediaAsset[]>([]);
  const [mediaLoading, setMediaLoading] = useState(false);

  // Create / Edit modal
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [postType, setPostType] = useState<PostType>('text');
  const [baseMessage, setBaseMessage] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [mediaAssetIds, setMediaAssetIds] = useState<string[]>([]);

  const [frequency, setFrequency] = useState<RecurringFrequency>('daily');
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([]);
  const [timeOfDay, setTimeOfDay] = useState('08:00');
  const [startDate, setStartDate] = useState(() => toVnTodayYmd());
  const [endDate, setEndDate] = useState('');
  const [staggerDelaySec, setStaggerDelaySec] = useState(60);
  const [jitterMaxSec, setJitterMaxSec] = useState(30);
  const [selectedPageIds, setSelectedPageIds] = useState<string[]>([]);
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [pageVariants, setPageVariants] = useState<Record<string, string>>({});
  const [cronHelperInput, setCronHelperInput] = useState('');

  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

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

  const refreshMedia = useCallback(async () => {
    setMediaLoading(true);
    try {
      setMediaCatalog(await loadReadyMediaCatalog());
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không tải được kho Media'));
    } finally {
      setMediaLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalogs();
  }, [loadCatalogs]);

  const loadSchedules = useCallback(
    async (cursor?: string | null) => {
      const isMore = Boolean(cursor);
      if (isMore) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);

      try {
        const res = await recurringApi.list({
          limit: 20,
          cursor: cursor || undefined,
          is_active: activeFilter === 'all' ? undefined : activeFilter === 'true',
        });
        setSchedules((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        setErrorMsg(formatApiError(err, 'Không tải được danh sách lịch định kỳ'));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [activeFilter]
  );

  useEffect(() => {
    void loadSchedules(null);
  }, [loadSchedules]);

  async function openCreateModal() {
    setErrorMsg(null);
    setFeedback(null);
    setEditingId(null);
    setTitle('');
    setPostType('text');
    setBaseMessage('');
    setLinkUrl('');
    setMediaAssetIds([]);
    setFrequency('daily');
    setDaysOfWeek([]);
    setTimeOfDay('08:00');
    setStartDate(toVnTodayYmd());
    setEndDate('');
    setStaggerDelaySec(60);
    setJitterMaxSec(30);
    setSelectedPageIds([]);
    setSelectedGroupIds([]);
    setPageVariants({});
    setCronHelperInput('');
    setEditorOpen(true);
    await refreshMedia();
  }

  async function openEditModal(item: RecurringScheduleDto) {
    setErrorMsg(null);
    setFeedback(null);
    setEditingId(item.id);
    setTitle(item.title);
    setPostType(item.post_type);
    setBaseMessage(item.base_message || '');
    setLinkUrl(item.link_url || '');
    setMediaAssetIds(item.media_asset_ids || []);
    setFrequency(item.frequency);
    setDaysOfWeek(item.frequency === 'weekly' ? item.days_of_week : []);
    setTimeOfDay(item.time_of_day.slice(0, 5));
    setStartDate(String(item.start_date).slice(0, 10));
    setEndDate(item.end_date ? String(item.end_date).slice(0, 10) : '');
    setStaggerDelaySec(item.stagger_delay_sec);
    setJitterMaxSec(item.jitter_max_sec);
    setSelectedPageIds(item.target_page_ids || []);
    setSelectedGroupIds(item.target_group_ids || []);
    setPageVariants(item.page_variants || {});
    setCronHelperInput('');
    setEditorOpen(true);
    await refreshMedia();
  }

  function applyCronHelper() {
    const parsed = parseSimpleCronToSchedule(cronHelperInput);
    if (!parsed) {
      setErrorMsg(
        'Cron helper chỉ hỗ trợ dạng "phút giờ * * ngày_trong_tuần" (VD: "0 8 * * *" hoặc "30 9 * * 1,3,5").'
      );
      return;
    }
    setErrorMsg(null);
    setFrequency(parsed.frequency);
    setDaysOfWeek(parsed.daysOfWeek);
    setTimeOfDay(parsed.timeOfDay);
  }

  function toggleWeekday(day: number) {
    setDaysOfWeek((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b)
    );
  }

  function handleChangePostType(nextType: PostType) {
    setPostType(nextType);
    if (nextType === 'text' || nextType === 'link') setMediaAssetIds([]);
    if (nextType !== 'link') setLinkUrl('');
    if (nextType === 'photo' || nextType === 'video') {
      setMediaAssetIds((prev) => prev.slice(0, 1));
    }
  }

  async function handleSaveSchedule(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setFeedback(null);

    if (title.trim().length < 2) {
      setErrorMsg('Tiêu đề lịch phải có tối thiểu 2 ký tự.');
      return;
    }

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

    if (selectedPageIds.length === 0 && selectedGroupIds.length === 0) {
      setErrorMsg('Phải chọn ít nhất 1 Page hoặc 1 Nhóm Page.');
      return;
    }

    if (frequency === 'weekly' && daysOfWeek.length === 0) {
      setErrorMsg('Lịch weekly bắt buộc chọn ít nhất 1 ngày trong tuần (T2..CN).');
      return;
    }

    if (endDate && endDate < startDate) {
      setErrorMsg('Ngày kết thúc (end_date) phải lớn hơn hoặc bằng ngày bắt đầu.');
      return;
    }

    const cleanVariants: Record<string, string> = {};
    for (const [pid, text] of Object.entries(pageVariants)) {
      if (text.trim()) cleanVariants[pid] = text.trim();
    }

    const normalizedDays = frequency === 'daily' ? [] : daysOfWeek;

    setSaving(true);
    try {
      if (editingId) {
        const res = await recurringApi.update(editingId, {
          title: title.trim(),
          base_message: baseMessage.trim(),
          link_url: postType === 'link' ? linkUrl.trim() : null,
          media_asset_ids: mediaAssetIds,
          frequency,
          days_of_week: normalizedDays,
          time_of_day: timeOfDay,
          start_date: startDate,
          end_date: endDate ? endDate : null,
          stagger_delay_sec: staggerDelaySec,
          jitter_max_sec: jitterMaxSec,
          target_page_ids: selectedPageIds,
          target_group_ids: selectedGroupIds,
          page_variants: cleanVariants,
        });
        setFeedback(`Đã cập nhật lịch "${res.data.recurring_schedule.title}".`);
      } else {
        const res = await recurringApi.create({
          title: title.trim(),
          post_type: postType,
          base_message: baseMessage.trim(),
          link_url: postType === 'link' ? linkUrl.trim() : undefined,
          media_asset_ids: mediaAssetIds,
          frequency,
          days_of_week: normalizedDays,
          time_of_day: timeOfDay,
          timezone: 'Asia/Ho_Chi_Minh',
          start_date: startDate,
          end_date: endDate || undefined,
          stagger_delay_sec: staggerDelaySec,
          jitter_max_sec: jitterMaxSec,
          target_page_ids: selectedPageIds,
          target_group_ids: selectedGroupIds,
          page_variants: cleanVariants,
        });
        setFeedback(`Đã tạo lịch định kỳ "${res.data.recurring_schedule.title}".`);
      }
      setEditorOpen(false);
      await loadSchedules(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể lưu lịch định kỳ'));
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleActive(item: RecurringScheduleDto) {
    setErrorMsg(null);
    setFeedback(null);
    setBusyId(item.id);
    try {
      const res = await recurringApi.update(item.id, { is_active: !item.is_active });
      setFeedback(
        `Đã ${res.data.recurring_schedule.is_active ? 'bật' : 'tạm dừng'} lịch "${item.title}".`
      );
      await loadSchedules(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không cập nhật được trạng thái lịch'));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(item: RecurringScheduleDto) {
    if (!window.confirm(`Xác nhận xóa lịch định kỳ "${item.title}"?`)) return;
    setErrorMsg(null);
    setFeedback(null);
    setBusyId(item.id);
    try {
      await recurringApi.remove(item.id);
      setFeedback(`Đã xóa lịch "${item.title}".`);
      await loadSchedules(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không xóa được lịch định kỳ'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Lịch đăng định kỳ (Recurring)</h1>
          <p className="text-sm text-slate-600">
            Tự động tạo bài và xếp hàng theo chu kỳ hằng ngày hoặc hằng tuần (giờ{' '}
            <code className="rounded bg-slate-100 px-1 py-0.5 text-xs">Asia/Ho_Chi_Minh</code>).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadSchedules(null)}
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
            Tạo lịch định kỳ
          </button>
        </div>
      </div>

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

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-3 text-xs">
        <span className="font-medium text-slate-600">Trạng thái:</span>
        <select
          value={activeFilter}
          onChange={(e) => setActiveFilter(e.target.value as 'all' | 'true' | 'false')}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5"
        >
          <option value="all">Tất cả</option>
          <option value="true">Đang bật (active)</option>
          <option value="false">Đang tắt (paused)</option>
        </select>
        <span className="ml-auto text-slate-500">Đang hiển thị {schedules.length} lịch</span>
      </div>

      {/* Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 font-semibold text-slate-600">
              <tr>
                <th className="px-4 py-3">Tiêu đề & Loại</th>
                <th className="px-4 py-3">Chu kỳ chạy</th>
                <th className="px-4 py-3">Phạm vi</th>
                <th className="px-4 py-3">Lần chạy kế / gần nhất</th>
                <th className="px-4 py-3">Trạng thái</th>
                <th className="px-4 py-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    Đang tải lịch định kỳ...
                  </td>
                </tr>
              ) : schedules.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    Chưa có lịch định kỳ nào.
                  </td>
                </tr>
              ) : (
                schedules.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-900">{item.title}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-medium text-slate-700">
                          {item.post_type}
                        </span>
                        {item.is_dry_run && <StatusBadge label="dry_run" tone="amber" />}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      <div className="font-medium">{formatFrequencySummary(item)}</div>
                      <div className="text-[11px] text-slate-500">
                        Từ {String(item.start_date).slice(0, 10)}
                        {item.end_date ? ` đến ${String(item.end_date).slice(0, 10)}` : ''}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      <div>{item.target_page_ids.length} Page lẻ</div>
                      <div className="text-[11px] text-slate-500">
                        {item.target_group_ids.length} Nhóm Page
                      </div>
                    </td>
                    <td className="px-4 py-3 text-slate-600">
                      <div>
                        <span className="font-medium text-slate-800">Next:</span>{' '}
                        {formatDateTime(item.next_run_at)}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Last: {formatDateTime(item.last_run_at)}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge
                        label={item.is_active ? 'Đang bật' : 'Tạm dừng'}
                        tone={item.is_active ? 'green' : 'slate'}
                      />
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex flex-wrap items-center justify-end gap-1">
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => void handleToggleActive(item)}
                          className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          {item.is_active ? (
                            <>
                              <PauseCircle className="h-3 w-3" />
                              Tạm dừng
                            </>
                          ) : (
                            <>
                              <PlayCircle className="h-3 w-3" />
                              Bật lại
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void openEditModal(item)}
                          className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <Pencil className="h-3 w-3" />
                          Sửa
                        </button>
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => void handleDelete(item)}
                          className="inline-flex items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                        >
                          <Trash2 className="h-3 w-3" />
                          Xóa
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {nextCursor && (
          <div className="border-t border-slate-200 bg-slate-50 px-4 py-3 text-center">
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void loadSchedules(nextCursor)}
              className="rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {loadingMore ? 'Đang tải thêm...' : 'Tải thêm'}
            </button>
          </div>
        )}
      </div>

      {/* Create / Edit Modal */}
      {editorOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleSaveSchedule}
            className="flex max-h-[92vh] w-full max-w-3xl flex-col rounded-xl bg-white shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div className="flex items-center gap-2">
                <CalendarClock className="h-4 w-4 text-slate-700" />
                <h3 className="text-base font-semibold text-slate-900">
                  {editingId ? 'Chỉnh sửa lịch định kỳ' : 'Tạo lịch định kỳ mới'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label className="mb-1 block font-medium text-slate-700">Tiêu đề lịch</label>
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="VD: Tin chào buổi sáng..."
                    className="w-full rounded-lg border border-slate-300 px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Loại bài</label>
                  <select
                    value={postType}
                    disabled={Boolean(editingId)}
                    onChange={(e) => handleChangePostType(e.target.value as PostType)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 disabled:bg-slate-100"
                  >
                    <option value="text">text</option>
                    <option value="link">link</option>
                    <option value="photo">photo</option>
                    <option value="multi_photo">multi_photo</option>
                    <option value="video">video</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block font-medium text-slate-700">
                  Nội dung mẫu (base_message)
                </label>
                <textarea
                  rows={3}
                  value={baseMessage}
                  onChange={(e) => setBaseMessage(e.target.value)}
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

              {/* Schedule Timing Box */}
              <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-800">
                    Cấu hình chu kỳ (Asia/Ho_Chi_Minh)
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setFrequency('daily');
                        setDaysOfWeek([]);
                        setTimeOfDay('08:00');
                      }}
                      className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] hover:bg-slate-100"
                    >
                      Hằng ngày 08:00
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setFrequency('weekly');
                        setDaysOfWeek([1, 3, 5]);
                        setTimeOfDay('09:00');
                      }}
                      className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] hover:bg-slate-100"
                    >
                      T2-T4-T6 09:00
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setFrequency('weekly');
                        setDaysOfWeek([6, 7]);
                        setTimeOfDay('10:00');
                      }}
                      className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] hover:bg-slate-100"
                    >
                      Cuối tuần 10:00
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={cronHelperInput}
                    onChange={(e) => setCronHelperInput(e.target.value)}
                    placeholder="Tùy chọn: dán cron VD 30 9 * * 1,3,5 rồi bấm Quy đổi"
                    className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    onClick={applyCronHelper}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  >
                    <Wand2 className="h-3 w-3" />
                    Quy đổi Cron
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                  <div>
                    <label className="mb-1 block font-medium text-slate-700">Tần suất</label>
                    <select
                      value={frequency}
                      onChange={(e) => {
                        const next = e.target.value as RecurringFrequency;
                        setFrequency(next);
                        if (next === 'daily') setDaysOfWeek([]);
                      }}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                    >
                      <option value="daily">daily (Hằng ngày)</option>
                      <option value="weekly">weekly (Theo thứ)</option>
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block font-medium text-slate-700">Giờ chạy</label>
                    <input
                      type="time"
                      required
                      value={timeOfDay}
                      onChange={(e) => setTimeOfDay(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block font-medium text-slate-700">Ngày bắt đầu</label>
                    <input
                      type="date"
                      required
                      value={startDate}
                      onChange={(e) => setStartDate(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block font-medium text-slate-700">
                      Ngày kết thúc (tùy chọn)
                    </label>
                    <input
                      type="date"
                      value={endDate}
                      onChange={(e) => setEndDate(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2"
                    />
                  </div>
                </div>

                {frequency === 'weekly' && (
                  <div className="space-y-1">
                    <div className="font-medium text-slate-700">Chọn các ngày trong tuần:</div>
                    <div className="flex flex-wrap gap-1.5">
                      {WEEKDAYS.map((day) => {
                        const active = daysOfWeek.includes(day.value);
                        return (
                          <button
                            key={day.value}
                            type="button"
                            onClick={() => toggleWeekday(day.value)}
                            className={`rounded-md border px-3 py-1 text-xs font-semibold ${
                              active
                                ? 'border-slate-900 bg-slate-900 text-white'
                                : 'border-slate-300 bg-white text-slate-700'
                            }`}
                          >
                            {day.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block font-medium text-slate-700">
                      Giãn cách giữa Page (giây)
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
                      Jitter ngẫu nhiên (giây)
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
              />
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
                {saving ? 'Đang lưu...' : editingId ? 'Lưu cập nhật' : 'Tạo lịch định kỳ'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
