// 拾念 SHINIAN - 应用主组件（桌面 / Web 兼容双模式路由 + 会话）
// - 桌面模式（isDesktopRuntime() === true）：遵循 DESKTOP-001BC 契约 §5.3 提案 A/B，
//   不强制跳转 /login，接入 /workspace 工作空间管理与统一桌面工作栏/命令面板；
// - Web 模式：保持原有 /login 强制守卫与完整路由零回归。
import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useNavigate, useParams, useLocation } from 'react-router-dom';
import LoginPage from './pages/LoginPage';
import SettingsAiPage from './pages/SettingsAiPage';
import ActivityPage from './pages/ActivityPage';
import ReviewPage from './pages/ReviewPage';
import ReviewDetailPage from './pages/ReviewDetailPage';
import NextActionPage from './pages/NextActionPage';
import ResearchPage from './pages/ResearchPage';
import ExperienceDetailPage from './pages/ExperienceDetailPage';
import HomeV2Page from './v2/HomeV2Page';
import SearchV2Page from './v2/SearchV2Page';
import TopicsV2Page from './v2/TopicsV2Page';
import ExperiencesV2Page from './v2/ExperiencesV2Page';
import ScheduleV2Page from './v2/ScheduleV2Page';
import ResearchV2Page from './v2/ResearchV2Page';
import ExploreV2DetailPage from './v2/ExploreV2DetailPage';
import CaptureV2Page from './v2/CaptureV2Page';
import AttemptV2Page from './v2/AttemptV2Page';
import KitPage from './v2/KitPage';
import CoPlanningPrototypePage from './v2/prototype/CoPlanningPrototypePage';
import AskV2Page from './v2/AskV2Page';
import AskV2DetailPage from './v2/AskV2DetailPage';
import TopicV2Page from './v2/TopicV2Page';
import PlansV2Page from './v2/PlansV2Page';
import PlanV2Page from './v2/PlanV2Page';
import GraphV2Page from './v2/GraphV2Page';
import MemoriesV2Page from './v2/MemoriesV2Page';
import ResourcesV2Page from './v2/ResourcesV2Page';
import ResourceV2DetailPage from './v2/ResourceV2DetailPage';
import WorkspaceV2Page from './v2/WorkspaceV2Page';
import GrowthDiaryV2Page from './v2/GrowthDiaryV2Page';
import SettingsV2Page from './v2/SettingsV2Page';
import DesktopTopbar from './v2/desktop/DesktopTopbar';
import CommandPalette from './v2/desktop/CommandPalette';
import { DesktopProvider } from './v2/desktop/DesktopContext';
import Rail from './v2/ui/Rail';
import CosmosBackdrop from './v2/ui/CosmosBackdrop';
import { useV2Theme } from './v2/theme';
import './v2/tokens.css';
import './v2/legacy-cosmos.css';
import api from './api';
import { isDesktopRuntime } from './desktop/bridge';

function KeepQueryRedirect({ to }: { to: string }) {
  const location = useLocation();
  return <Navigate to={to + location.search} replace />;
}

function CaptureRedirect() {
  const { captureId } = useParams();
  return <Navigate to={'/capture/' + (captureId ?? '')} replace />;
}

function AttemptRedirect() {
  const { attemptId } = useParams();
  return <Navigate to={'/attempt/' + (attemptId ?? '')} replace />;
}

function ResourceRedirect() {
  const { resourceId } = useParams();
  return <Navigate to={'/resource/' + (resourceId ?? '')} replace />;
}

function Shell() {
  const navigate = useNavigate();
  const location = useLocation();
  const [username, setUsername] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [v2Theme] = useV2Theme();

  useEffect(() => {
    api
      .checkSession()
      .then((res) => setUsername(res.username))
      .catch(() => setUsername(null))
      .finally(() => setChecked(true));
  }, []);

  // Web 模式保持单人登录守卫；桌面模式遵循 DESKTOP-001BC 契约 §5.3 提案 A 不强制跳 /login
  useEffect(() => {
    if (checked && !username && location.pathname !== '/login' && !isDesktopRuntime()) {
      navigate('/login', { replace: true });
    }
  }, [checked, username, location.pathname, navigate]);

  if (!checked) {
    return (
      <div className="app-loading">
        <span className="spinner" aria-hidden="true" />
        <span>拾念加载中…</span>
      </div>
    );
  }

  const V2_EXACT = [
    '/',
    '/search',
    '/topics',
    '/plans',
    '/experiences',
    '/schedule',
    '/research',
    '/memories',
    '/resources',
    '/workspace',
    '/diary',
    '/settings',
    '/settings/ai',
  ];
  const v2Mode =
    location.pathname === '/kit' ||
    location.pathname.startsWith('/prototype/') ||
    location.pathname === '/ask' ||
    location.pathname.startsWith('/ask/') ||
    location.pathname.startsWith('/topics/') ||
    location.pathname.startsWith('/plans/') ||
    location.pathname.startsWith('/resource/') ||
    location.pathname.startsWith('/resources/') ||
    location.pathname.startsWith('/research/explore/') ||
    location.pathname === '/graph' ||
    V2_EXACT.includes(location.pathname) ||
    location.pathname.startsWith('/capture/') ||
    location.pathname.startsWith('/attempt/');
  const isLogin = location.pathname === '/login';
  const showLegacyRail = !v2Mode && !isLogin;
  const isWideLegacy =
    (location.pathname.startsWith('/research/') && !location.pathname.startsWith('/research/explore/')) ||
    location.pathname === '/review' ||
    location.pathname.startsWith('/review/');

  return (
    <div
      className={`app${v2Mode ? ' v2-mode' : ''}${showLegacyRail ? ' legacy-with-rail' : ''}${isWideLegacy ? ' wide' : ''}${isLogin ? ' no-shell' : ''}`}
      data-v2-theme={showLegacyRail ? v2Theme : undefined}
    >
      {showLegacyRail && (
        <>
          <CosmosBackdrop active={v2Theme === 'dark'} />
          <div className="v2-chrome" data-v2-theme={v2Theme}>
            <DesktopTopbar hasRightPanel={false} />
            <Rail />
          </div>
        </>
      )}

      {!isLogin && <CommandPalette />}

      <main className="app-main">
        <Routes>
          {/* ---------- V2 / 桌面正式路径 ---------- */}
          <Route path="/" element={<HomeV2Page />} />
          <Route path="/search" element={<SearchV2Page />} />
          <Route path="/topics" element={<TopicsV2Page />} />
          <Route path="/plans" element={<PlansV2Page />} />
          <Route path="/plans/:planId" element={<PlanV2Page />} />
          <Route path="/experiences" element={<ExperiencesV2Page />} />
          <Route path="/schedule" element={<ScheduleV2Page />} />
          <Route path="/research" element={<ResearchV2Page />} />
          <Route path="/research/explore/:exploreId" element={<ExploreV2DetailPage />} />
          <Route path="/memories" element={<MemoriesV2Page />} />
          <Route path="/resources" element={<ResourcesV2Page />} />
          <Route path="/resource/:resourceId" element={<ResourceV2DetailPage />} />
          <Route path="/resources/:resourceId" element={<ResourceRedirect />} />
          <Route path="/capture/:captureId" element={<CaptureV2Page />} />
          <Route path="/attempt/:attemptId" element={<AttemptV2Page />} />
          <Route path="/workspace" element={<WorkspaceV2Page />} />
          <Route path="/diary" element={<GrowthDiaryV2Page />} />
          <Route path="/settings" element={<SettingsV2Page />} />
          <Route path="/settings/ai" element={<SettingsV2Page defaultSection="ai" />} />
          <Route path="/settings/legacy" element={<SettingsAiPage />} />
          {import.meta.env.DEV && <Route path="/kit" element={<KitPage />} />}
          {import.meta.env.DEV && (
            <Route path="/prototype/co-planning" element={<CoPlanningPrototypePage />} />
          )}

          {/* ---------- 二级详情与兼容页面（共享桌面顶栏与左侧导航） ---------- */}
          <Route path="/topics/:topicId" element={<TopicV2Page />} />
          <Route path="/experience/:id" element={<ExperienceDetailPage />} />
          <Route path="/research/:researchId" element={<ResearchPage />} />
          <Route path="/next-action/:nextActionId" element={<NextActionPage />} />
          <Route path="/activity" element={<ActivityPage />} />
          <Route path="/review" element={<ReviewPage />} />
          <Route path="/review/:reviewId" element={<ReviewDetailPage />} />
          <Route path="/ask" element={<AskV2Page />} />
          <Route path="/ask/:queryId" element={<AskV2DetailPage />} />
          <Route path="/graph" element={<GraphV2Page />} />
          <Route path="/login" element={<LoginPage onLogin={setUsername} />} />

          {/* ---------- 未匹配与老书签兼容 ---------- */}
          <Route path="*" element={<Navigate to="/" replace />} />
          <Route path="/v2" element={<Navigate to="/" replace />} />
          <Route path="/v2/search" element={<KeepQueryRedirect to="/search" />} />
          <Route path="/v2/topics" element={<KeepQueryRedirect to="/topics" />} />
          <Route path="/v2/experiences" element={<KeepQueryRedirect to="/experiences" />} />
          <Route path="/v2/schedule" element={<KeepQueryRedirect to="/schedule" />} />
          <Route path="/v2/research" element={<KeepQueryRedirect to="/research" />} />
          <Route path="/v2/capture/:captureId" element={<CaptureRedirect />} />
          <Route path="/v2/attempt/:attemptId" element={<AttemptRedirect />} />
        </Routes>
      </main>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <DesktopProvider>
        <Shell />
      </DesktopProvider>
    </BrowserRouter>
  );
}
