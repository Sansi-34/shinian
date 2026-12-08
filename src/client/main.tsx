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
