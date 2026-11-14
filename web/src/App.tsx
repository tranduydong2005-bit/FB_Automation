import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppLayout } from './components/AppLayout';
import { AuthProvider, useAuth } from './context/AuthContext';
import { BackgroundTasksProvider } from './context/BackgroundTasksContext';
import { AlertsPage } from './pages/AlertsPage';
import { AuditLogsPage } from './pages/AuditLogsPage';
import { BulkPostsPage } from './pages/BulkPostsPage';
import { ConnectedAccountsPage } from './pages/ConnectedAccountsPage';
import { InsightsPage } from './pages/InsightsPage';
import { LoginPage } from './pages/LoginPage';
import { MediaPage } from './pages/MediaPage';
import { OAuthCallbackPage } from './pages/OAuthCallbackPage';
import { PageGroupsPage } from './pages/PageGroupsPage';
import { PageDetailPage } from './pages/PageDetailPage';
import { PagesPage } from './pages/PagesPage';
import { PostsPage } from './pages/PostsPage';
import { RecurringSchedulesPage } from './pages/RecurringSchedulesPage';
import { SecurityPage } from './pages/SecurityPage';
import { UsersPage } from './pages/UsersPage';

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
      <BackgroundTasksProvider>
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
            <Route path="/pages/:pageId" element={<PageDetailPage />} />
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

            {/* Routes cho Frontend Đợt 3 */}
            <Route path="/insights" element={<InsightsPage />} />
            <Route path="/alerts" element={<AlertsPage />} />
            <Route
              path="/users"
              element={
                <RequireAdmin>
                  <UsersPage />
                </RequireAdmin>
              }
            />
            <Route
              path="/audit-logs"
              element={
                <RequireAdmin>
                  <AuditLogsPage />
                </RequireAdmin>
              }
            />
          </Route>

          <Route path="*" element={<Navigate to="/pages" replace />} />
        </Routes>
        </BrowserRouter>
      </BackgroundTasksProvider>
    </AuthProvider>
  );
}

export default App;
