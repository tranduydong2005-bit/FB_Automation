import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppLayout } from './components/AppLayout';
import { AuthProvider, useAuth } from './context/AuthContext';
import { BulkPostsPage } from './pages/BulkPostsPage';
import { ConnectedAccountsPage } from './pages/ConnectedAccountsPage';
import { LoginPage } from './pages/LoginPage';
import { MediaPage } from './pages/MediaPage';
import { OAuthCallbackPage } from './pages/OAuthCallbackPage';
import { PageGroupsPage } from './pages/PageGroupsPage';
import { PagesPage } from './pages/PagesPage';
import { PlaceholderPage } from './pages/PlaceholderPage';
import { PostsPage } from './pages/PostsPage';
import { RecurringSchedulesPage } from './pages/RecurringSchedulesPage';
import { SecurityPage } from './pages/SecurityPage';

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-600">
        Đang khôi phục phiên đăng nhập...
      </div>
    );
  }

  if (!user) {
    return (
      <Navigate
        to="/login"
        replace
        state={{ from: `${location.pathname}${location.search}` }}
      />
    );
  }

  return <>{children}</>;
}

function RequireAdmin({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (user?.role !== 'admin') {
    return <Navigate to="/pages" replace />;
  }
  return <>{children}</>;
}

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />

          <Route
            element={
              <RequireAuth>
                <AppLayout />
              </RequireAuth>
            }
          >
            <Route index element={<Navigate to="/pages" replace />} />
            <Route path="/pages" element={<PagesPage />} />
            <Route path="/page-groups" element={<PageGroupsPage />} />
            <Route path="/account/security" element={<SecurityPage />} />

            <Route
              path="/accounts"
              element={
                <RequireAdmin>
                  <ConnectedAccountsPage />
                </RequireAdmin>
              }
            />
            <Route
              path="/oauth/facebook/callback"
              element={
                <RequireAdmin>
                  <OAuthCallbackPage />
                </RequireAdmin>
              }
            />

            {/* Routes cho Frontend Đợt 2 */}
            <Route path="/posts" element={<PostsPage />} />
            <Route path="/bulk-posts" element={<BulkPostsPage />} />
            <Route path="/media" element={<MediaPage />} />
            <Route path="/schedules" element={<RecurringSchedulesPage />} />

            {/* Placeholder routes cho Frontend Đợt 3 */}
            <Route
              path="/coming-soon/insights"
              element={
                <PlaceholderPage
                  title="Thống kê Insights"
                  phase="Đợt 3"
                  description="API thống kê bài viết & Page (/api/v1/pages/:pageId/insights/summary) sẽ được trực quan hóa ở Frontend Đợt 3."
                />
              }
            />
            <Route
              path="/coming-soon/alerts"
              element={
                <PlaceholderPage
                  title="Cảnh báo vận hành"
                  phase="Đợt 3"
                  description="API cảnh báo hệ thống (/api/v1/alerts) sẽ được tích hợp ở Frontend Đợt 3."
                />
              }
            />
            <Route
              path="/coming-soon/users"
              element={
                <RequireAdmin>
                  <PlaceholderPage
                    title="Người dùng & Phân quyền Page"
                    phase="Đợt 3"
                    description="API quản lý sub_user và phân quyền từng Page (/api/v1/users) sẽ được dựng ở Frontend Đợt 3."
                  />
                </RequireAdmin>
              }
            />
            <Route
              path="/coming-soon/audit-logs"
              element={
                <RequireAdmin>
                  <PlaceholderPage
                    title="Nhật ký kiểm toán (Audit Logs)"
                    phase="Đợt 3"
                    description="API tra cứu audit logs (/api/v1/audit-logs) sẽ được dựng ở Frontend Đợt 3."
                  />
                </RequireAdmin>
              }
            />
          </Route>

          <Route path="*" element={<Navigate to="/pages" replace />} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}

export default App;
