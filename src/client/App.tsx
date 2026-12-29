// 拾念 SHINIAN - 应用主组件（桌面 / Web 兼容双模式路由 + 会话 + 路由级按需拆包）
// - 桌面模式（isDesktopRuntime() === true）：遵循 DESKTOP-001BC 契约 §5.3 提案 A/B，
//   不强制跳转 /login，接入 /workspace 工作空间管理与统一桌面工作栏/命令面板；
// - Web 模式：本地直接进入，受保护的服务通过会话检查决定是否显示登录页。
// - 性能：全部页面路由按需懒加载（含 Cytoscape 知识网络、设置页、成长日记与旧版兼容页），
//   显著降低冷启动首屏脚本解析体积。
import { lazy, Suspense, useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useParams, useLocation } from 'react-router-dom';
import DesktopTopbar from './v2/desktop/DesktopTopbar';
import CommandPalette from './v2/desktop/CommandPalette';
import { DesktopProvider } from './v2/desktop/DesktopContext';
import Rail from './v2/ui/Rail';
import CosmosBackdrop from './v2/ui/CosmosBackdrop';
import { useV2Theme } from './v2/theme';
import './v2/tokens.css';
import './v2/legacy-cosmos.css';
import api, { ApiError } from './api';
import { isDesktopRuntime } from './desktop/bridge';

const LoginPage = lazy(() => import('./pages/LoginPage'));

// ---- V2 正式页面（路由级懒加载） ----
const HomeV2Page = lazy(() => import('./v2/HomeV2Page'));
const SearchV2Page = lazy(() => import('./v2/SearchV2Page'));
const TopicsV2Page = lazy(() => import('./v2/TopicsV2Page'));
const TopicV2Page = lazy(() => import('./v2/TopicV2Page'));
const PlansV2Page = lazy(() => import('./v2/PlansV2Page'));
const PlanV2Page = lazy(() => import('./v2/PlanV2Page'));
const ExperiencesV2Page = lazy(() => import('./v2/ExperiencesV2Page'));
const ScheduleV2Page = lazy(() => import('./v2/ScheduleV2Page'));
const ResearchV2Page = lazy(() => import('./v2/ResearchV2Page'));
const ExploreV2DetailPage = lazy(() => import('./v2/ExploreV2DetailPage'));
const MemoriesV2Page = lazy(() => import('./v2/MemoriesV2Page'));
const ResourcesV2Page = lazy(() => import('./v2/ResourcesV2Page'));
const ResourceV2DetailPage = lazy(() => import('./v2/ResourceV2DetailPage'));
const CaptureV2Page = lazy(() => import('./v2/CaptureV2Page'));
const AttemptV2Page = lazy(() => import('./v2/AttemptV2Page'));
const AskV2Page = lazy(() => import('./v2/AskV2Page'));
const AskV2DetailPage = lazy(() => import('./v2/AskV2DetailPage'));
const GraphV2Page = lazy(() => import('./v2/GraphV2Page'));
const WorkspaceV2Page = lazy(() => import('./v2/WorkspaceV2Page'));
const GrowthDiaryV2Page = lazy(() => import('./v2/GrowthDiaryV2Page'));
const SettingsV2Page = lazy(() => import('./v2/SettingsV2Page'));
const QuickCapturePage = lazy(() => import('./v2/QuickCapturePage'));

// ---- 旧版兼容与二级页（按需加载） ----
const SettingsAiPage = lazy(() => import('./pages/SettingsAiPage'));
const ActivityPage = lazy(() => import('./pages/ActivityPage'));
const ReviewPage = lazy(() => import('./pages/ReviewPage'));
const ReviewDetailPage = lazy(() => import('./pages/ReviewDetailPage'));
const NextActionPage = lazy(() => import('./pages/NextActionPage'));
const ResearchPage = lazy(() => import('./pages/ResearchPage'));
const ExperienceDetailPage = lazy(() => import('./pages/ExperienceDetailPage'));

// ---- 仅开发期可见的内部组件预览（生产构建自动 tree-shake 剔除） ----
const KitPage = import.meta.env.DEV ? lazy(() => import('./v2/KitPage')) : null;
const CoPlanningPrototypePage = import.meta.env.DEV
  ? lazy(() => import('./v2/prototype/CoPlanningPrototypePage'))
  : null;

function RouteFallback() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 140);
    return () => window.clearTimeout(timer);
  }, []);
  if (!visible) {
    return <div style={{ minHeight: '40vh' }} aria-hidden="true" />;
  }
  return (
    <div className="app-loading" role="status" aria-live="polite" style={{ opacity: 0.72 }}>
      <span className="spinner" aria-hidden="true" />
      <span>正在载入…</span>
    </div>
  );
}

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
  const location = useLocation();
  const [access, setAccess] = useState<'checking' | 'login' | 'ready' | 'unavailable'>('checking');
  const [v2Theme] = useV2Theme();

  useEffect(() => {
    let active = true;
    api.checkSession().then(
      () => { if (active) setAccess('ready'); },
      (error) => {
        if (!active) return;
        const needsLogin = error instanceof ApiError && error.status === 401 && !isDesktopRuntime();
        setAccess(needsLogin ? 'login' : 'unavailable');
      },
    );
    return () => { active = false; };
  }, []);

  if (access === 'unavailable') {
    return <div className="app-loading">暂时无法连接工作区。<button onClick={() => window.location.reload()}>重试</button></div>;
  }
  if (access === 'login') {
    return location.pathname !== '/login' ? <Navigate to="/login" replace /> : (
      <Suspense fallback={<RouteFallback />}><LoginPage onLogin={() => setAccess('ready')} /></Suspense>
    );
  }
  if (access === 'checking') {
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
    '/quick-capture',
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
  const isQuickCapture = location.pathname === '/quick-capture';
  const isStandalone = isLogin || isQuickCapture;
  const showLegacyRail = !v2Mode && !isStandalone;
  const isWideLegacy =
    (location.pathname.startsWith('/research/') && !location.pathname.startsWith('/research/explore/')) ||
    location.pathname === '/review' ||
    location.pathname.startsWith('/review/');

  return (
    <div
      className={`app${v2Mode ? ' v2-mode' : ''}${showLegacyRail ? ' legacy-with-rail' : ''}${isWideLegacy ? ' wide' : ''}${isStandalone ? ' no-shell' : ''}`}
      data-v2-theme={showLegacyRail ? v2Theme : undefined}
    >
      {showLegacyRail && (
        <>
          <CosmosBackdrop active={v2Theme === 'dark'} />
          <div className="v2-chrome" data-v2-theme={v2Theme}>
            <DesktopTopbar hasRightPanel={false} toastOnly />
            <Rail />
          </div>
        </>
      )}

      {!isStandalone && <CommandPalette />}

      <main className="app-main">
        <Suspense fallback={<RouteFallback />}>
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
            <Route path="/quick-capture" element={<QuickCapturePage />} />
            <Route path="/settings" element={<SettingsV2Page />} />
            <Route path="/settings/ai" element={<SettingsV2Page defaultSection="ai" />} />
            <Route path="/settings/legacy" element={<SettingsAiPage />} />
            {import.meta.env.DEV && KitPage && <Route path="/kit" element={<KitPage />} />}
            {import.meta.env.DEV && CoPlanningPrototypePage && (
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
            <Route path="/login" element={<Navigate to="/" replace />} />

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
        </Suspense>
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
