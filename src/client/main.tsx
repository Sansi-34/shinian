// 拾念 SHINIAN v0.1 - 入口
import { createRoot } from 'react-dom/client';
// 基础旧版样式先加载，确保 App 内导入的 V2 tokens 与双主题桥接层（legacy-cosmos.css）始终拥有更高后置优先级
import './gz-tokens.css';
import './styles.css';
import './gz-pages.css';
import './experience-notes.css';
import './home-first-screen.css';
import App from './App';
// 动效层放最后：需要覆盖各页面自己的 keyframes（入场编排 / 图谱动效）
import './ui-motion.css';
import './graph-motion.css';

const root = createRoot(document.getElementById('root')!);
root.render(<App />);

// SYNC-ENGINE-001：仅在 Web / 移动端浏览器环境注册 PWA Service Worker（桌面 Electron 壳层零注册）
if (
  typeof window !== 'undefined'
  && 'serviceWorker' in navigator
  && !(window as unknown as { shinianDesktop?: unknown }).shinianDesktop
) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      /* 非 HTTPS 环境或浏览器禁用 SW 时静默忽略 */
    });
  });
}
