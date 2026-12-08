// 拾念 V2 · 统一跨页面返回上下文条与安全 returnTo 助手
// - 只接受站内相对路径（safeTopicReturnTo），防止开放重定向；
// - 自动将来源路径映射为清晰的人类可读标签（返回今天 / 返回知识大脑 / 返回成长日记 / 返回主题等）。
import { Link } from 'react-router-dom';
import { safeTopicReturnTo } from '../../components/topicNav';
import styles from './ReturnBar.module.css';

/** 给任意站内目标路径安全附加 returnTo 参数（若目标已有 returnTo 则保留原值） */
export function withReturnTo(href: string, returnTo: string | null | undefined): string {
  const safeBack = safeTopicReturnTo(returnTo);
  if (!safeBack || !href.startsWith('/')) return href;
  try {
    const url = new URL(href, 'http://shinian.local');
    if (url.pathname + url.search === safeBack) return href;
    if (!url.searchParams.has('returnTo')) {
      url.searchParams.set('returnTo', safeBack);
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return href;
  }
}

export function describeReturnTarget(returnTo: string): string {
  const cleanPath = returnTo.split('?')[0] ?? returnTo;
  if (cleanPath === '/' || cleanPath === '') return '返回今天';
  if (cleanPath === '/search') return '返回念头与检索';
  if (cleanPath === '/topics') return '返回主题列表';
  if (cleanPath.startsWith('/topics/')) return '返回主题工作空间';
  if (cleanPath === '/graph') return '返回知识大脑';
  if (cleanPath === '/diary') return '返回成长';
  if (cleanPath === '/memories') return '返回个人记忆';
  if (cleanPath === '/resources' || cleanPath.startsWith('/resource/')) return '返回个人资料';
  if (cleanPath === '/plans' || cleanPath.startsWith('/plans/')) return '返回规划';
  if (cleanPath === '/schedule') return '返回日程';
  if (cleanPath === '/experiences' || cleanPath.startsWith('/experience/')) return '返回经验库';
  if (cleanPath === '/research' || cleanPath.startsWith('/research/')) return '返回深度研究';
  if (cleanPath === '/ask' || cleanPath.startsWith('/ask/')) return '返回问我的记录';
  if (cleanPath === '/review' || cleanPath.startsWith('/review/')) return '返回阶段回顾';
  if (cleanPath === '/activity') return '返回操作动态';
  if (cleanPath === '/settings' || cleanPath.startsWith('/settings/')) return '返回设置';
  if (cleanPath === '/workspace') return '返回工作空间';
  if (cleanPath.startsWith('/capture/')) return '返回上一条念头';
  if (cleanPath.startsWith('/attempt/')) return '返回实践记录';
  return '返回刚才阅读的位置';
}

export default function ReturnBar({
  returnTo,
  label,
  contextHint,
}: {
  returnTo: string | null | undefined;
  label?: string;
  contextHint?: string;
}) {
  const safe = safeTopicReturnTo(returnTo);
  if (!safe) return null;
  const text = label ?? describeReturnTarget(safe);

  return (
    <div className={styles.bar} role="navigation" aria-label="来源页面返回导航">
      <Link to={safe} className={styles.link}>
        <span aria-hidden="true">←</span>
        <span>{text}</span>
      </Link>
      {contextHint && <span className={styles.hint}>{contextHint}</span>}
    </div>
  );
}
