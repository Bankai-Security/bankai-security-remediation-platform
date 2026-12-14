import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import BrandLoadingScreen from './components/BrandLoadingScreen';
import DesktopTitleBar from './components/DesktopTitleBar';
import DesktopMenuBridge from './components/DesktopMenuBridge';
import { useCurrentUser } from './lib/auth-context';
import './app-mode.css';
import AccountSettings from './pages/AccountSettings';
import DesktopAuthCallback from './pages/DesktopAuthCallback';

// Lazy so framer-motion and the landing sections stay out of the app bundle
// for authenticated users going straight to /login or /projects.
const Landing = lazy(() => import('./pages/landing/Landing'));
const Terms = lazy(() => import('./pages/legal/Terms'));
const Privacy = lazy(() => import('./pages/legal/Privacy'));
const Docs = lazy(() => import('./pages/docs/Docs'));

function AppStart() {
  const { user, loading } = useCurrentUser();
  const location = useLocation();
  const isDesktopLaunch = new URLSearchParams(location.search).has('_bankaiDesktopLaunch');
  if (!isDesktopLaunch) return <Suspense fallback={null}><Landing /></Suspense>;
  if (loading) return <BrandLoadingScreen />;
  return <Navigate to={user ? '/projects' : '/login'} replace />;
}
import ForgotPassword from './pages/ForgotPassword';
import InviteAccept from './pages/InviteAccept';
import OrgInviteAccept from './pages/OrgInviteAccept';
import TeamInviteAccept from './pages/TeamInviteAccept';
import Login from './pages/Login';
import ResetPassword from './pages/ResetPassword';
import SignUp from './pages/SignUp';
import Onboarding from './pages/Onboarding';
import Projects from './pages/Projects';
import NewProject from './pages/NewProject';
import CreateOrg from './pages/CreateOrg';
import OrgRollup from './pages/OrgRollup';
import OrgSettings from './pages/OrgSettings';
import TeamSettings from './pages/TeamSettings';
import Workspace from './pages/Workspace';
import RequireAuth from './components/RequireAuth';
import {
  RemediationWorkflow,
  Overview,
  ReportIntake,
  AITriage,
  Tickets,
  Activity,
  History,
  Settings,
  IntakeDetail,
  DefectGenerationDetail,
  JiraTicketsDetail,
  JenkinsDownload,
} from './pages/workspace-pages';

export default function App() {
  return (
    <>
    <DesktopTitleBar />
    <DesktopMenuBridge />
    <Routes>
      <Route path="/" element={<AppStart />} />
      <Route path="/auth/desktop-callback" element={<DesktopAuthCallback />} />
      <Route
        path="/terms"
        element={
          <Suspense fallback={<div style={{ minHeight: 'calc(100vh - var(--bankai-titlebar-h, 0px))', background: 'var(--color-bg)' }} />}>
            <Terms />
          </Suspense>
        }
      />
      <Route
        path="/privacy"
        element={
          <Suspense fallback={<div style={{ minHeight: 'calc(100vh - var(--bankai-titlebar-h, 0px))', background: 'var(--color-bg)' }} />}>
            <Privacy />
          </Suspense>
        }
      />
      <Route
        path="/docs"
        element={
          <Suspense fallback={<div style={{ minHeight: 'calc(100vh - var(--bankai-titlebar-h, 0px))', background: 'var(--color-bg)' }} />}>
            <Docs />
          </Suspense>
        }
      />
      <Route path="/login" element={<Login />} />
      <Route path="/signup" element={<SignUp />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/invites/:token" element={<InviteAccept />} />
      <Route path="/org-invites/:token" element={<OrgInviteAccept />} />
      <Route path="/team-invites/:token" element={<TeamInviteAccept />} />

      <Route element={<RequireAuth />}>
        <Route path="/onboarding" element={<Onboarding />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/new" element={<NewProject />} />
        <Route path="/orgs/new" element={<CreateOrg />} />
        <Route path="/orgs/:orgId" element={<OrgRollup />} />
        <Route path="/orgs/:orgId/settings" element={<OrgSettings />} />
        <Route path="/orgs/:orgId/teams/:teamId" element={<TeamSettings />} />
        <Route path="/settings" element={<AccountSettings />} />
        <Route path="/workspace/:projectId" element={<Workspace />}>
          <Route index element={<Navigate to="workflow" replace />} />
          <Route path="workflow" element={<RemediationWorkflow />} />
          <Route path="workflow/intake-triage" element={<IntakeDetail />} />
          <Route path="workflow/defect-generation" element={<DefectGenerationDetail />} />
          <Route path="workflow/jira-tickets" element={<JiraTicketsDetail />} />
          <Route path="overview" element={<Overview />} />
          <Route path="intake" element={<ReportIntake />} />
          <Route path="triage" element={<AITriage />} />
          <Route path="tickets" element={<Tickets />} />
          <Route path="activity" element={<Activity />} />
          <Route path="history" element={<History />} />
          <Route path="jenkins" element={<JenkinsDownload />} />
          <Route path="settings" element={<Settings />} />
        </Route>
      </Route>

      <Route path="*" element={<Navigate to="/login" replace />} />
    </Routes>
    </>
  );
}
