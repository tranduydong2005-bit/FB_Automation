import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Eye, FolderKanban, Pencil, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { formatDateTime, getPageStatusBadge, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { ApiError, pageGroupsApi, pagesApi } from '../lib/api';
import type { FbPage, PageGroup } from '../types/api';

export function PageGroupsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';

  const [groups, setGroups] = useState<PageGroup[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');

  // Detail modal
  const [viewingGroup, setViewingGroup] = useState<PageGroup | null>(null);
  const [viewLoading, setViewLoading] = useState(false);

  // Create / Edit modal (admin only)
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupName, setGroupName] = useState('');
  const [groupDescription, setGroupDescription] = useState('');
  const [selectedPageIds, setSelectedPageIds] = useState<string[]>([]);
  const [allPages, setAllPages] = useState<FbPage[]>([]);
  const [pagesLoading, setPagesLoading] = useState(false);
  const [pageFilter, setPageFilter] = useState('');
  const [saving, setSaving] = useState(false);

  const loadGroups = useCallback(
    async (cursor?: string | null) => {
      const isMore = Boolean(cursor);
      if (isMore) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);

      try {
        const res = await pageGroupsApi.list({
          limit: 20,
          cursor: cursor || undefined,
          q: appliedQuery || undefined,
        });
        setGroups((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        setErrorMsg(
          err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không tải được nhóm Page'
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [appliedQuery]
  );

  useEffect(() => {
    void loadGroups(null);
  }, [loadGroups]);

  async function ensureAllPagesLoaded() {
    if (allPages.length > 0) return;
    setPagesLoading(true);
    try {
      const collected: FbPage[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 5; i++) {
        const res = await pagesApi.list({ limit: 100, cursor });
        collected.push(...res.data.items);
        if (!res.data.pagination.has_more || !res.data.pagination.next_cursor) break;
        cursor = res.data.pagination.next_cursor;
      }
      setAllPages(collected);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không tải được danh sách Page'
      );
    } finally {
      setPagesLoading(false);
    }
  }

  async function openDetails(groupId: string) {
    setViewLoading(true);
    setViewingGroup(null);
    try {
      const res = await pageGroupsApi.getDetails(groupId);
      setViewingGroup(res.data.page_group);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Không tải được chi tiết nhóm'
      );
    } finally {
      setViewLoading(false);
    }
  }

  async function openCreateModal() {
    if (!isAdmin) return;
    setEditingGroupId(null);
    setGroupName('');
    setGroupDescription('');
    setSelectedPageIds([]);
    setPageFilter('');
    setEditorOpen(true);
    await ensureAllPagesLoaded();
  }

  async function openEditModal(group: PageGroup) {
    if (!isAdmin) return;
    setEditingGroupId(group.id);
    setGroupName(group.name);
    setGroupDescription(group.description || '');
    setSelectedPageIds([...group.page_ids]);
    setPageFilter('');
    setEditorOpen(true);
    await ensureAllPagesLoaded();
  }

  function togglePageId(pageId: string) {
    setSelectedPageIds((prev) =>
      prev.includes(pageId) ? prev.filter((id) => id !== pageId) : [...prev, pageId]
    );
  }

  async function handleSaveGroup(e: FormEvent) {
    e.preventDefault();
    if (!isAdmin) return;
    setErrorMsg(null);
    setFeedback(null);

    if (groupName.trim().length < 2) {
      setErrorMsg('Tên nhóm Page phải có tối thiểu 2 ký tự.');
      return;
    }
    if (selectedPageIds.length === 0) {
      setErrorMsg('Vui lòng chọn ít nhất 1 Page thành viên.');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        name: groupName.trim(),
        ...(groupDescription.trim() ? { description: groupDescription.trim() } : {}),
        page_ids: selectedPageIds,
      };

      if (editingGroupId) {
        await pageGroupsApi.update(editingGroupId, payload);
        setFeedback(`Đã cập nhật nhóm "${payload.name}".`);
      } else {
        await pageGroupsApi.create(payload);
        setFeedback(`Đã tạo nhóm "${payload.name}".`);
      }
      setEditorOpen(false);
      await loadGroups(null);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Lưu nhóm Page thất bại'
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteGroup(group: PageGroup) {
    if (!isAdmin) return;
    if (!window.confirm(`Xóa nhóm Page "${group.name}"? Các Page bên trong không bị ảnh hưởng.`)) {
      return;
    }
    setErrorMsg(null);
    setFeedback(null);
    try {
      await pageGroupsApi.remove(group.id);
      setFeedback(`Đã xóa nhóm "${group.name}".`);
      await loadGroups(null);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError ? `[${err.code}] ${err.message}` : 'Xóa nhóm Page thất bại'
      );
    }
  }

  const filteredPages = allPages.filter((p) => {
    const q = pageFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      p.page_name.toLowerCase().includes(q) ||
      p.fb_page_id.toLowerCase().includes(q)
    );
  });

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Nhóm Page</h1>
          <p className="mt-1 text-sm text-slate-600">
            Gom nhóm các Page cùng chủ đề hoặc vùng miền để phục vụ đăng hàng loạt (tối đa 50 Page/nhóm).
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadGroups(null)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>

          {isAdmin && (
            <button
              type="button"
              onClick={() => void openCreateModal()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              <Plus className="h-3.5 w-3.5" />
              Tạo nhóm Page
            </button>
          )}
        </div>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setAppliedQuery(searchInput.trim());
        }}
        className="flex gap-2 rounded-xl border border-slate-200 bg-white p-3 shadow-xs"
      >
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-slate-400" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Tìm theo tên nhóm Page..."
            className="w-full rounded-lg border border-slate-300 py-2 pr-3 pl-9 text-sm focus:border-slate-900 focus:outline-none"
          />
        </div>
        <button
          type="submit"
          className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
        >
          Tìm kiếm
        </button>
      </form>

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

      {loading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Đang tải danh sách nhóm Page...
        </div>
      ) : groups.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
          Chưa có nhóm Page nào.
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {groups.map((g) => (
            <div
              key={g.id}
              className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
            >
              <div>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <FolderKanban className="h-4 w-4 shrink-0 text-slate-600" />
                    <h2 className="text-base font-semibold text-slate-900">{g.name}</h2>
                  </div>
                  <StatusBadge label={`${g.page_count} Pages`} tone="blue" />
                </div>
                <p className="mt-2 text-xs text-slate-600">
                  {g.description || 'Không có mô tả.'}
                </p>
                <div className="mt-2 text-[11px] text-slate-400">
                  Cập nhật: {formatDateTime(g.updated_at)}
                </div>
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-3">
                <button
                  type="button"
                  onClick={() => void openDetails(g.id)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Eye className="h-3.5 w-3.5" />
                  Xem thành viên
                </button>

                {isAdmin && (
                  <>
                    <button
                      type="button"
                      onClick={() => void openEditModal(g)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      Sửa
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteGroup(g)}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Xóa
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {nextCursor && (
        <div className="text-center">
          <button
            type="button"
            disabled={loadingMore}
            onClick={() => void loadGroups(nextCursor)}
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-60"
          >
            {loadingMore ? 'Đang tải thêm...' : 'Tải thêm nhóm Page'}
          </button>
        </div>
      )}

      {/* Modal xem thành viên nhóm */}
      {(viewLoading || viewingGroup) && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white p-5 shadow-xl">
            <div className="mb-4 flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-base font-bold text-slate-900">
                {viewingGroup?.name || 'Đang tải nhóm...'}
              </h3>
              <button
                type="button"
                onClick={() => setViewingGroup(null)}
                className="rounded-lg p-1 text-slate-500 hover:bg-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {viewLoading ? (
              <div className="py-6 text-center text-sm text-slate-500">Đang tải...</div>
            ) : viewingGroup ? (
              <div className="space-y-3">
                <p className="text-xs text-slate-600">
                  {viewingGroup.description || 'Không có mô tả.'}
                </p>
                <div className="max-h-72 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200">
                  {(viewingGroup.pages || []).map((member) => {
                    const st = getPageStatusBadge(member.status);
                    return (
                      <div key={member.id} className="flex items-center justify-between px-3 py-2 text-xs">
                        <div>
                          <div className="font-semibold text-slate-900">{member.page_name}</div>
                          <div className="font-mono text-[11px] text-slate-500">
                            {member.fb_page_id}
                          </div>
                        </div>
                        <StatusBadge label={st.label} tone={st.tone} />
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Modal tạo / sửa nhóm (Admin only) */}
      {editorOpen && isAdmin && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/40 p-4">
          <form
            onSubmit={handleSaveGroup}
            className="flex max-h-[90vh] w-full max-w-xl flex-col rounded-2xl bg-white shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h3 className="text-base font-bold text-slate-900">
                {editingGroupId ? 'Chỉnh sửa nhóm Page' : 'Tạo nhóm Page mới'}
              </h3>
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="rounded-lg p-1 text-slate-500 hover:bg-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5">
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Tên nhóm (2–128 ký tự)
                </label>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={128}
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="Ví dụ: Page bán hàng miền Bắc"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Mô tả (tùy chọn)
                </label>
                <textarea
                  rows={2}
                  maxLength={500}
                  value={groupDescription}
                  onChange={(e) => setGroupDescription(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="text-xs font-semibold text-slate-700">
                    Chọn Pages thành viên ({selectedPageIds.length}/50)
                  </label>
                  <input
                    type="text"
                    value={pageFilter}
                    onChange={(e) => setPageFilter(e.target.value)}
                    placeholder="Lọc tên Page..."
                    className="w-44 rounded-md border border-slate-300 px-2 py-1 text-xs focus:border-slate-900 focus:outline-none"
                  />
                </div>

                {pagesLoading ? (
                  <div className="py-4 text-center text-xs text-slate-500">
                    Đang tải danh sách Pages...
                  </div>
                ) : (
                  <div className="max-h-56 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200">
                    {filteredPages.length === 0 ? (
                      <div className="p-4 text-center text-xs text-slate-400">
                        Không có Page nào khả dụng.
                      </div>
                    ) : (
                      filteredPages.map((p) => {
                        const checked = selectedPageIds.includes(p.id);
                        return (
                          <label
                            key={p.id}
                            className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-slate-50"
                          >
                            <span className="flex items-center gap-2.5">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!checked && selectedPageIds.length >= 50}
                                onChange={() => togglePageId(p.id)}
                                className="h-4 w-4 rounded border-slate-300"
                              />
                              <span>
                                <span className="font-medium text-slate-900">{p.page_name}</span>
                                <span className="ml-2 font-mono text-[11px] text-slate-400">
                                  {p.fb_page_id}
                                </span>
                              </span>
                            </span>
                            <StatusBadge
                              label={p.status}
                              tone={getPageStatusBadge(p.status).tone}
                            />
                          </label>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
              >
                {saving ? 'Đang lưu...' : editingGroupId ? 'Cập nhật nhóm' : 'Tạo nhóm'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
