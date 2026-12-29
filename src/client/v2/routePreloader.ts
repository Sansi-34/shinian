// 拾念 V2 · 路由级 Chunk 静默预热器
// 当鼠标悬停或键盘聚焦导航项时提前后台加载对应懒加载模块，实现点击 0 等待、零白闪切页。

const preloaded = new Set<string>();

const ROUTE_LOADERS: Record<string, () => Promise<unknown>> = {
  '/': () => import('./HomeV2Page'),
  '/search': () => import('./SearchV2Page'),
  '/topics': () => import('./TopicsV2Page'),
  '/plans': () => import('./PlansV2Page'),
  '/experiences': () => import('./ExperiencesV2Page'),
  '/schedule': () => import('./ScheduleV2Page'),
  '/research': () => import('./ResearchV2Page'),
  '/memories': () => import('./MemoriesV2Page'),
  '/resources': () => import('./ResourcesV2Page'),
  '/workspace': () => import('./WorkspaceV2Page'),
  '/diary': () => import('./GrowthDiaryV2Page'),
  '/graph': () => import('./GraphV2Page'),
  '/ask': () => import('./AskV2Page'),
  '/settings': () => import('./SettingsV2Page'),
  '/settings/ai': () => import('./SettingsV2Page'),
  '/quick-capture': () => import('./QuickCapturePage'),
  '/review': () => import('../pages/ReviewPage'),
  '/activity': () => import('../pages/ActivityPage'),
};

export function preloadRouteChunk(pathname: string): void {
  const clean = pathname.split('?')[0] || '/';
  if (preloaded.has(clean)) return;
  const loader = ROUTE_LOADERS[clean];
  if (!loader) return;
  preloaded.add(clean);
  void loader().catch(() => {
    // 预加载失败时移出缓存，允许后续真实导航重试
    preloaded.delete(clean);
  });
}
