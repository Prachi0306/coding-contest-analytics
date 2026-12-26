import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { lazy, Suspense, useEffect } from 'react';
import useAuthStore from './store/authStore';
import useThemeStore from './store/themeStore';
import { ErrorBoundary, PageLoader, ToastProvider } from './components/ui';
import Navbar from './components/Navbar';

const HomePage = lazy(() => import('./pages/HomePage'));
const LoginPage = lazy(() => import('./pages/LoginPage'));
const RegisterPage = lazy(() => import('./pages/RegisterPage'));
const VerifyEmailPage = lazy(() => import('./pages/VerifyEmailPage'));
const ForgotPasswordPage = lazy(() => import('./pages/ForgotPasswordPage'));
const ResetPasswordPage = lazy(() => import('./pages/ResetPasswordPage'));
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const ContestsPage = lazy(() => import('./pages/ContestsPage'));
const LeaderboardPage = lazy(() => import('./pages/LeaderboardPage'));
const ConnectPlatformsPage = lazy(() => import('./pages/ConnectPlatformsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const SchedulePage = lazy(() => import('./pages/SchedulePage'));
const UpsolvePage = lazy(() => import('./pages/UpsolvePage'));
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'));

function ProtectedRoute({ children }) {
  const user = useAuthStore((state) => state.user);
  const loading = useAuthStore((state) => state.loading);
  const location = useLocation();

  if (loading) {
    return <PageLoader label="Checking session..." fullHeight />;
  }

  if (!user) {
    const returnUrl = `${location.pathname}${location.search || ''}${location.hash || ''}`;
    const target =
      returnUrl && returnUrl !== '/'
        ? `/login?redirect=${encodeURIComponent(returnUrl)}`
        : '/login';
    return <Navigate to={target} replace />;
  }

  return children;
}

function AppRoutes() {
  const location = useLocation();

  return (
    <ErrorBoundary resetKey={location.pathname}>
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <Navbar />
      <Suspense fallback={<PageLoader label="Loading page..." fullHeight />}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/verify-email" element={<VerifyEmailPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/contests" element={<ContestsPage />} />
          <Route path="/leaderboard" element={<LeaderboardPage />} />
          <Route
            path="/dashboard"
            element={
              <ProtectedRoute>
                <DashboardPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/schedule"
            element={
              <ProtectedRoute>
                <SchedulePage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/connect-platforms"
            element={
              <ProtectedRoute>
                <ConnectPlatformsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/upsolve"
            element={
              <ProtectedRoute>
                <UpsolvePage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/settings"
            element={
              <ProtectedRoute>
                <SettingsPage />
              </ProtectedRoute>
            }
          />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
    </ErrorBoundary>
  );
}

export default function App() {
  const checkAuth = useAuthStore(state => state.checkAuth);
  const initTheme = useThemeStore(state => state.initTheme);

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    return initTheme();
  }, [initTheme]);

  return (
    <ToastProvider>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </ToastProvider>
  );
}
