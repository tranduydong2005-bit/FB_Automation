import {
  Bell,
  CalendarClock,
  FileText,
  FolderKanban,
  History,
  Image as ImageIcon,
  KeyRound,
  LayoutGrid,
  Link2,
  LogOut,
  Shield,
  TrendingUp,
  Users,
} from 'lucide-react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { DryRunBanner } from './DryRunBanner';

interface NavItem {
  to: string;
  label: string;
  icon: typeof LayoutGrid;
  adminOnly?: boolean;
  badge?: string;
}

const PRIMARY_ITEMS: NavItem[] = [
  { to: '/pages', label: 'Quản lý Pages', icon: LayoutGrid },
  { to: '/page-groups', label: 'Nhóm Page', icon: FolderKanban },
  { to: '/accounts', label: 'Tài khoản Facebook', icon: Link2, adminOnly: true },
  { to: '/account/security', label: 'Bảo mật & Phiên', icon: KeyRound },
];

const PHASE_2_ITEMS: NavItem[] = [
  { to: '/coming-soon/posts', label: 'Bài viết & Đăng bài', icon: FileText, badge: 'Đợt 2' },
  { to: '/coming-soon/media', label: 'Thư viện Media', icon: ImageIcon, badge: 'Đợt 2' },
  { to: '/coming-soon/schedules', label: 'Lịch định kỳ', icon: CalendarClock, badge: 'Đợt 2' },
];

const PHASE_3_ITEMS: NavItem[] = [
  { to: '/coming-soon/insights', label: 'Thống kê Insights', icon: TrendingUp, badge: 'Đợt 3' },
  { to: '/coming-soon/alerts', label: 'Cảnh báo vận hành', icon: Bell, badge: 'Đợt 3' },
  { to: '/coming-soon/users', label: 'Người dùng & Quyền', icon: Users, adminOnly: true, badge: 'Đợt 3' },
  { to: '/coming-soon/audit-logs', label: 'Audit Logs', icon: History, adminOnly: true, badge: 'Đợt 3' },
];

export function AppLayout() {
  const { user, dryRun, logout } = useAuth();
  const navigate = useNavigate();
  const isAdmin = user?.role === 'admin';

  async function handleLogout() {
    await logout();
    navigate('/login', { replace: true });
  }

  function renderNavGroup(title: string, items: NavItem[]) {
    const visible = items.filter((item) => !item.adminOnly || isAdmin);
    if (visible.length === 0) return null;

    return (
      <div className="space-y-1">
        <div className="px-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          {title}
        </div>
        {visible.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                `flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${
                  isActive
                    ? 'bg-slate-900 text-white shadow-xs'
                    : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                }`
              }
            >
              <span className="flex items-center gap-2.5 truncate">
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </span>
              {item.badge && (
                <span className="rounded bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                  {item.badge}
                </span>
              )}
            </NavLink>
          );
        })}
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-slate-50">
      <DryRunBanner dryRun={dryRun} />

      <div className="flex flex-1 flex-col md:flex-row">
        <aside className="w-full shrink-0 border-b border-slate-200 bg-white md:w-64 md:border-r md:border-b-0">
          <div className="flex h-14 items-center gap-2 border-b border-slate-200 px-4">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-white">
              <Shield className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-bold text-slate-900">FB Automation</div>
              <div className="truncate text-[11px] text-slate-500">Quản trị đa Page</div>
            </div>
          </div>

          <nav className="space-y-5 p-3">
            {renderNavGroup('Đợt 1 — Vận hành', PRIMARY_ITEMS)}
            {renderNavGroup('Đợt 2 — Nội dung', PHASE_2_ITEMS)}
            {renderNavGroup('Đợt 3 — Giám sát', PHASE_3_ITEMS)}
          </nav>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-6">
            <div className="text-sm text-slate-600">
              Xin chào,{' '}
              <span className="font-semibold text-slate-900">{user?.full_name || user?.email}</span>
              <span className="ml-2 rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                {user?.role === 'admin' ? 'Admin' : 'Sub-user'}
              </span>
            </div>

            <button
              type="button"
              onClick={handleLogout}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100"
            >
              <LogOut className="h-3.5 w-3.5" />
              Đăng xuất
            </button>
          </header>

          <main className="flex-1 p-4 sm:p-6">
            <Outlet />
          </main>
        </div>
      </div>
    </div>
  );
}
