import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  KeyRound,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Unlock,
  Users,
  X,
} from 'lucide-react';
import { formatApiError, loadAllPagesCatalog } from '../components/PostFormHelpers';
import { formatDateTime, getPageStatusBadge, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { usersApi } from '../lib/api';
import type { FbPage, ManagedUserDto, PagePermissionSummary, UserRole } from '../types/api';

function validateStrongPassword(pw: string): string | null {
  if (pw.length < 10) return 'Mật khẩu tối thiểu 10 ký tự.';
  if (!/[A-Z]/.test(pw)) return 'Mật khẩu phải có ít nhất 1 chữ hoa.';
  if (!/[a-z]/.test(pw)) return 'Mật khẩu phải có ít nhất 1 chữ thường.';
  if (!/[0-9]/.test(pw)) return 'Mật khẩu phải có ít nhất 1 chữ số.';
  return null;
}

export function UsersPage() {
  const { user: currentUser } = useAuth();

  const [users, setUsers] = useState<ManagedUserDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  // Filters
  const [roleFilter, setRoleFilter] = useState<'' | UserRole>('');
  const [activeFilter, setActiveFilter] = useState<'all' | 'true' | 'false'>('all');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create / Edit User modal
  const [userModalOpen, setUserModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<ManagedUserDto | null>(null);
  const [emailInput, setEmailInput] = useState('');
  const [fullNameInput, setFullNameInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [roleInput, setRoleInput] = useState<UserRole>('sub_user');
  const [isActiveInput, setIsActiveInput] = useState(true);
  const [savingUser, setSavingUser] = useState(false);

  // Page Permissions Matrix Modal (`sub_user` only)
  const [permUser, setPermUser] = useState<ManagedUserDto | null>(null);
  const [allPages, setAllPages] = useState<FbPage[]>([]);
  const [permMatrix, setPermMatrix] = useState<Record<string, PagePermissionSummary>>({});
  const [permSearch, setPermSearch] = useState('');
  const [permLoading, setPermLoading] = useState(false);
  const [savingPerms, setSavingPerms] = useState(false);

  const loadUsers = useCallback(
    async (cursor?: string | null) => {
      const isMore = Boolean(cursor);
      if (isMore) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);

      try {
        const res = await usersApi.list({
          limit: 20,
          cursor: cursor || undefined,
          role: roleFilter || undefined,
          is_active: activeFilter === 'all' ? undefined : activeFilter === 'true',
          search: appliedSearch || undefined,
        });
        setUsers((prev) => (isMore ? [...prev, ...res.data.items] : res.data.items));
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        setErrorMsg(formatApiError(err, 'Không tải được danh sách người dùng'));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [roleFilter, activeFilter, appliedSearch]
  );

  useEffect(() => {
    void loadUsers(null);
  }, [loadUsers]);

  function openCreateUserModal() {
    setErrorMsg(null);
    setFeedback(null);
    setEditingUser(null);
    setEmailInput('');
    setFullNameInput('');
    setPasswordInput('');
    setRoleInput('sub_user');
    setIsActiveInput(true);
    setUserModalOpen(true);
  }

  function openEditUserModal(target: ManagedUserDto) {
    setErrorMsg(null);
    setFeedback(null);
    setEditingUser(target);
    setEmailInput(target.email);
    setFullNameInput(target.full_name);
    setPasswordInput('');
    setRoleInput(target.role);
    setIsActiveInput(target.is_active);
    setUserModalOpen(true);
  }

  async function handleSaveUser(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setFeedback(null);

    if (fullNameInput.trim().length < 2) {
      setErrorMsg('Họ tên phải có tối thiểu 2 ký tự.');
      return;
    }

    if (!editingUser) {
      const pwErr = validateStrongPassword(passwordInput);
      if (pwErr) {
        setErrorMsg(pwErr);
        return;
      }
      setSavingUser(true);
      try {
        const res = await usersApi.create({
          email: emailInput.trim().toLowerCase(),
          password: passwordInput,
          full_name: fullNameInput.trim(),
          role: roleInput,
        });
        setFeedback(`Đã tạo tài khoản ${res.data.user.email} (${res.data.user.role}).`);
        setUserModalOpen(false);
        await loadUsers(null);
      } catch (err) {
        setErrorMsg(formatApiError(err, 'Không thể tạo tài khoản'));
      } finally {
        setSavingUser(false);
      }
      return;
    }

    // Update existing user
    if (passwordInput) {
      const pwErr = validateStrongPassword(passwordInput);
      if (pwErr) {
        setErrorMsg(pwErr);
        return;
      }
    }

    setSavingUser(true);
    try {
      const patch: {
        full_name?: string;
        password?: string;
        is_active?: boolean;
        role?: UserRole;
      } = {
        full_name: fullNameInput.trim(),
        is_active: isActiveInput,
        role: roleInput,
      };
      if (passwordInput) {
        patch.password = passwordInput;
      }
      const res = await usersApi.update(editingUser.id, patch);
      setFeedback(
        `Đã cập nhật ${res.data.user.email}${
          res.data.revoked_sessions_count > 0
            ? ` (đã thu hồi ${res.data.revoked_sessions_count} phiên)`
            : ''
        }.`
      );
      setUserModalOpen(false);
      await loadUsers(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể cập nhật người dùng'));
    } finally {
      setSavingUser(false);
    }
  }

  async function handleUnlockUser(target: ManagedUserDto) {
    setErrorMsg(null);
    setFeedback(null);
    setBusyId(target.id);
    try {
      await usersApi.unlock(target.id);
      setFeedback(`Đã mở khóa tài khoản ${target.email}.`);
      await loadUsers(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể mở khóa tài khoản'));
    } finally {
      setBusyId(null);
    }
  }

  async function handleRevokeSessions(target: ManagedUserDto) {
    if (!window.confirm(`Thu hồi toàn bộ phiên đăng nhập của ${target.email}?`)) return;
    setErrorMsg(null);
    setFeedback(null);
    setBusyId(target.id);
    try {
      const res = await usersApi.revokeSessions(target.id);
      setFeedback(`Đã thu hồi ${res.data.revoked_count} phiên của ${target.email}.`);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể thu hồi phiên'));
    } finally {
      setBusyId(null);
    }
  }

  async function openPermissionsModal(target: ManagedUserDto) {
    setErrorMsg(null);
    setFeedback(null);
    setPermUser(target);
    setPermSearch('');
    setPermLoading(true);
    try {
      const [pagesList, permRes] = await Promise.all([
        allPages.length > 0 ? Promise.resolve(allPages) : loadAllPagesCatalog(),
        usersApi.getPagePermissions(target.id),
      ]);
      setAllPages(pagesList);

      const map: Record<string, PagePermissionSummary> = {};
      for (const p of pagesList) {
        map[p.id] = {
          page_id: p.id,
          can_create_post: false,
          can_schedule_post: false,
          can_publish_now: false,
          can_view_insights: false,
        };
      }
      for (const granted of permRes.data.permissions) {
        map[granted.page_id] = {
          page_id: granted.page_id,
          can_create_post: Boolean(granted.can_create_post),
          can_schedule_post: Boolean(granted.can_schedule_post),
          can_publish_now: Boolean(granted.can_publish_now),
          can_view_insights: Boolean(granted.can_view_insights),
        };
      }
      setPermMatrix(map);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không tải được ma trận phân quyền Page'));
      setPermUser(null);
    } finally {
      setPermLoading(false);
    }
  }

  function togglePermFlag(
    pageId: string,
    field: 'can_create_post' | 'can_schedule_post' | 'can_publish_now' | 'can_view_insights'
  ) {
    setPermMatrix((prev) => {
      const cur = prev[pageId] || {
        page_id: pageId,
        can_create_post: false,
        can_schedule_post: false,
        can_publish_now: false,
        can_view_insights: false,
      };
      return {
        ...prev,
        [pageId]: {
          ...cur,
          [field]: !cur[field],
        },
      };
    });
  }

  function setAllFlagsForPage(pageId: string, enabled: boolean) {
    setPermMatrix((prev) => ({
      ...prev,
      [pageId]: {
        page_id: pageId,
        can_create_post: enabled,
        can_schedule_post: enabled,
        can_publish_now: enabled,
        can_view_insights: enabled,
      },
    }));
  }

  const filteredPagesForPerm = useMemo(() => {
    const q = permSearch.trim().toLowerCase();
    if (!q) return allPages;
    return allPages.filter(
      (p) => p.page_name.toLowerCase().includes(q) || p.fb_page_id.toLowerCase().includes(q)
    );
  }, [allPages, permSearch]);

  async function handleSavePermissions() {
    if (!permUser) return;
    setErrorMsg(null);
    setFeedback(null);

    // Chỉ gửi các Page có ít nhất 1 quyền TRUE để bảng user_page_permissions gọn và tránh cấp quyền xem alert nhầm
    const nonEmptyPermissions = Object.values(permMatrix).filter(
      (p) =>
        p.can_create_post ||
        p.can_schedule_post ||
        p.can_publish_now ||
        p.can_view_insights
    );

    if (nonEmptyPermissions.length > 500) {
      setErrorMsg('Mỗi lượt cập nhật tối đa 500 Page.');
      return;
    }

    setSavingPerms(true);
    try {
      const res = await usersApi.setPagePermissions(permUser.id, nonEmptyPermissions);
      setFeedback(
        `Đã lưu quyền ${res.data.permissions.length} Page cho ${permUser.full_name} (${permUser.email}).`
      );
      setPermUser(null);
    } catch (err) {
      setErrorMsg(formatApiError(err, 'Không thể lưu quyền Page cho người dùng'));
    } finally {
      setSavingPerms(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Người dùng & Phân quyền Page</h1>
          <p className="text-sm text-slate-600">
            Quản lý tài khoản <code className="text-xs">admin</code> /{' '}
            <code className="text-xs">sub_user</code>, mở khóa đăng nhập, thu hồi phiên và ma trận
            quyền theo từng Page.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadUsers(null)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
          <button
            type="button"
            onClick={openCreateUserModal}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            <Plus className="h-3.5 w-3.5" />
            Tạo người dùng
          </button>
        </div>
      </div>

      {/* Filters */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setAppliedSearch(searchInput.trim());
        }}
        className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-3 text-xs"
      >
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Tìm theo email hoặc họ tên..."
            className="w-full rounded-md border border-slate-300 py-1.5 pr-3 pl-8"
          />
        </div>

        <select
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value as '' | UserRole)}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5"
        >
          <option value="">Tất cả vai trò</option>
          <option value="sub_user">sub_user</option>
          <option value="admin">admin</option>
        </select>

        <select
          value={activeFilter}
          onChange={(e) => setActiveFilter(e.target.value as 'all' | 'true' | 'false')}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5"
        >
          <option value="all">Tất cả trạng thái</option>
          <option value="true">Đang hoạt động</option>
          <option value="false">Đã vô hiệu hóa</option>
        </select>

        <button
          type="submit"
          className="rounded-md bg-slate-900 px-3 py-1.5 font-medium text-white hover:bg-slate-800"
        >
          Tìm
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

      {/* Users Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 font-semibold text-slate-600">
              <tr>
                <th className="px-4 py-3">Người dùng</th>
                <th className="px-4 py-3">Vai trò</th>
                <th className="px-4 py-3">Trạng thái</th>
                <th className="px-4 py-3">Đăng nhập gần nhất</th>
                <th className="px-4 py-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    Đang tải danh sách người dùng...
                  </td>
                </tr>
              ) : users.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    Không tìm thấy người dùng nào.
                  </td>
                </tr>
              ) : (
                users.map((u) => {
                  const isLocked =
                    Boolean(u.locked_until && Date.parse(u.locked_until) > Date.now()) ||
                    u.failed_login_attempts > 0;
                  const isSelf = currentUser?.id === u.id;

                  return (
                    <tr key={u.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-slate-900">{u.full_name}</span>
                          {isSelf && <StatusBadge label="Bạn" tone="blue" />}
                        </div>
                        <div className="text-[11px] text-slate-500">{u.email}</div>
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge
                          label={u.role}
                          tone={u.role === 'admin' ? 'blue' : 'slate'}
                        />
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusBadge
                            label={u.is_active ? 'Hoạt động' : 'Vô hiệu hóa'}
                            tone={u.is_active ? 'green' : 'red'}
                          />
                          {isLocked && (
                            <StatusBadge
                              label={
                                u.locked_until
                                  ? `Khóa (${u.failed_login_attempts} lần sai)`
                                  : `Sai ${u.failed_login_attempts} lần`
                              }
                              tone="amber"
                            />
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {formatDateTime(u.last_login_at)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1">
                          {u.role === 'sub_user' && (
                            <button
                              type="button"
                              onClick={() => void openPermissionsModal(u)}
                              className="inline-flex items-center gap-1 rounded border border-sky-300 bg-sky-50 px-2 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100"
                            >
                              <KeyRound className="h-3 w-3" />
                              Quyền Page
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => openEditUserModal(u)}
                            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Pencil className="h-3 w-3" />
                            Sửa
                          </button>
                          {isLocked && (
                            <button
                              type="button"
                              disabled={busyId === u.id}
                              onClick={() => void handleUnlockUser(u)}
                              className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                            >
                              <Unlock className="h-3 w-3" />
                              Mở khóa
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busyId === u.id}
                            onClick={() => void handleRevokeSessions(u)}
                            className="inline-flex items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                          >
                            <LogOut className="h-3 w-3" />
                            Thu hồi phiên
                          </button>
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
              onClick={() => void loadUsers(nextCursor)}
              className="rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {loadingMore ? 'Đang tải thêm...' : 'Tải thêm'}
            </button>
          </div>
        )}
      </div>

      {/* Create / Edit User Modal */}
      {userModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleSaveUser}
            className="w-full max-w-md space-y-4 rounded-xl bg-white p-5 shadow-xl text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2">
                <Users className="h-4 w-4 text-slate-700" />
                <h3 className="text-base font-semibold text-slate-900">
                  {editingUser ? `Chỉnh sửa: ${editingUser.email}` : 'Tạo người dùng mới'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setUserModalOpen(false);
                  setErrorMsg(null);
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

            {!editingUser && (
              <div>
                <label className="mb-1 block font-medium text-slate-700">Email</label>
                <input
                  type="email"
                  required
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="operator@example.com"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2"
                />
              </div>
            )}

            <div>
              <label className="mb-1 block font-medium text-slate-700">Họ và tên</label>
              <input
                type="text"
                required
                minLength={2}
                value={fullNameInput}
                onChange={(e) => setFullNameInput(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>

            <div>
              <label className="mb-1 block font-medium text-slate-700">
                {editingUser ? 'Mật khẩu mới (để trống nếu giữ nguyên)' : 'Mật khẩu'}
              </label>
              <input
                type="password"
                required={!editingUser}
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                placeholder="Tối thiểu 10 ký tự, gồm hoa + thường + số"
                className="w-full rounded-lg border border-slate-300 px-3 py-2"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block font-medium text-slate-700">Vai trò</label>
                <select
                  value={roleInput}
                  disabled={editingUser?.id === currentUser?.id}
                  onChange={(e) => setRoleInput(e.target.value as UserRole)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 disabled:bg-slate-100"
                >
                  <option value="sub_user">sub_user</option>
                  <option value="admin">admin</option>
                </select>
              </div>

              {editingUser && (
                <div className="flex items-end pb-1">
                  <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-slate-700">
                    <input
                      type="checkbox"
                      checked={isActiveInput}
                      disabled={editingUser.id === currentUser?.id}
                      onChange={(e) => setIsActiveInput(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300"
                    />
                    <span>Tài khoản hoạt động</span>
                  </label>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-200 pt-3">
              <button
                type="button"
                onClick={() => setUserModalOpen(false)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 font-medium text-slate-700"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={savingUser}
                className="rounded-lg bg-slate-900 px-4 py-1.5 font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {savingUser ? 'Đang lưu...' : editingUser ? 'Lưu thay đổi' : 'Tạo người dùng'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Page Permissions Matrix Modal (`sub_user`) */}
      {permUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="flex max-h-[90vh] w-full max-w-4xl flex-col rounded-xl bg-white shadow-xl text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Phân quyền theo Page: {permUser.full_name}
                </h3>
                <p className="text-[11px] text-slate-500">
                  {permUser.email} — Mặc định mọi quyền là tắt (false). Bật quyền nào cho Page nào
                  sẽ áp dụng ngay sau khi bấm Lưu.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPermUser(null);
                  setErrorMsg(null);
                }}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {errorMsg && (
              <div className="mx-5 mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {errorMsg}
              </div>
            )}

            <div className="border-b border-slate-200 bg-slate-50 px-5 py-3">
              <div className="relative max-w-sm">
                <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="text"
                  value={permSearch}
                  onChange={(e) => setPermSearch(e.target.value)}
                  placeholder="Tìm nhanh Page theo tên hoặc Facebook Page ID..."
                  className="w-full rounded-md border border-slate-300 bg-white py-1.5 pr-3 pl-8"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-3">
              {permLoading ? (
                <div className="py-10 text-center text-slate-500">
                  Đang tải danh sách Page & quyền hiện tại...
                </div>
              ) : filteredPagesForPerm.length === 0 ? (
                <div className="py-10 text-center text-slate-500">
                  Không có Page nào khớp từ khóa tìm kiếm.
                </div>
              ) : (
                <table className="min-w-full divide-y divide-slate-200 text-left">
                  <thead className="bg-slate-50 font-semibold text-slate-600">
                    <tr>
                      <th className="px-3 py-2.5">Page</th>
                      <th className="px-3 py-2.5 text-center">Tạo bài (create)</th>
                      <th className="px-3 py-2.5 text-center">Hẹn lịch (schedule)</th>
                      <th className="px-3 py-2.5 text-center">Đăng ngay (publish_now)</th>
                      <th className="px-3 py-2.5 text-center">Xem Insights</th>
                      <th className="px-3 py-2.5 text-right">Nhanh</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredPagesForPerm.map((page) => {
                      const row = permMatrix[page.id] || {
                        page_id: page.id,
                        can_create_post: false,
                        can_schedule_post: false,
                        can_publish_now: false,
                        can_view_insights: false,
                      };
                      const pageBadge = getPageStatusBadge(page.status);
                      const allOn =
                        row.can_create_post &&
                        row.can_schedule_post &&
                        row.can_publish_now &&
                        row.can_view_insights;

                      return (
                        <tr key={page.id} className="hover:bg-slate-50/70">
                          <td className="px-3 py-2.5">
                            <div className="font-semibold text-slate-900">{page.page_name}</div>
                            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                              <span className="font-mono">{page.fb_page_id}</span>
                              <StatusBadge label={pageBadge.label} tone={pageBadge.tone} />
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-center">
                            <input
                              type="checkbox"
                              checked={row.can_create_post}
                              onChange={() => togglePermFlag(page.id, 'can_create_post')}
                              className="h-4 w-4 rounded border-slate-300"
                            />
                          </td>
                          <td className="px-3 py-2.5 text-center">
                            <input
                              type="checkbox"
                              checked={row.can_schedule_post}
                              onChange={() => togglePermFlag(page.id, 'can_schedule_post')}
                              className="h-4 w-4 rounded border-slate-300"
                            />
                          </td>
                          <td className="px-3 py-2.5 text-center">
                            <input
                              type="checkbox"
                              checked={row.can_publish_now}
                              onChange={() => togglePermFlag(page.id, 'can_publish_now')}
                              className="h-4 w-4 rounded border-slate-300"
                            />
                          </td>
                          <td className="px-3 py-2.5 text-center">
                            <input
                              type="checkbox"
                              checked={row.can_view_insights}
                              onChange={() => togglePermFlag(page.id, 'can_view_insights')}
                              className="h-4 w-4 rounded border-slate-300"
                            />
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => setAllFlagsForPage(page.id, !allOn)}
                              className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                            >
                              {allOn ? 'Bỏ hết' : 'Chọn cả 4'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3">
              <button
                type="button"
                onClick={() => setPermUser(null)}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 font-medium text-slate-700 hover:bg-slate-50"
              >
                Đóng
              </button>
              <button
                type="button"
                disabled={savingPerms || permLoading}
                onClick={() => void handleSavePermissions()}
                className="rounded-lg bg-slate-900 px-4 py-2 font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {savingPerms ? 'Đang lưu phân quyền...' : 'Lưu quyền Page'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
