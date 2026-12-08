// 拾念 V2 · 统一状态视图（加载态 / 空状态 / 错误态）
// 遵循 Apple / Notion 克制风格：无浮夸插画、无虚假占位数据、明确提供下一步操作或重试入口。
import type { ReactNode } from 'react';
import Spinner from './Spinner';
import Button from './Button';
import styles from './StateView.module.css';

export type StateKind = 'loading' | 'empty' | 'error';

export default function StateView({
  kind,
  title,
  description,
  action,
  onRetry,
  retryLabel = '重试',
  compact = false,
  testId,
}: {
  kind: StateKind;
  title?: string;
  description?: ReactNode;
  action?: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  compact?: boolean;
  testId?: string;
}) {
  if (kind === 'loading') {
    return (
      <div
        className={`${styles.wrap} ${compact ? styles.compact : ''}`}
        role="status"
        aria-live="polite"
        data-testid={testId}
      >
        <Spinner label={title ?? '正在读取本地记录…'} />
        {description && <p className={styles.desc}>{description}</p>}
      </div>
    );
  }

  return (
    <div
      className={`${styles.wrap} ${kind === 'error' ? styles.error : styles.empty} ${compact ? styles.compact : ''}`}
      role={kind === 'error' ? 'alert' : 'status'}
      data-testid={testId}
    >
      {title && <p className={styles.title}>{title}</p>}
      {description && <div className={styles.desc}>{description}</div>}
      {(onRetry || action) && (
        <div className={styles.actions}>
          {onRetry && (
            <Button variant="ghost" size="sm" onClick={onRetry}>
              {retryLabel}
            </Button>
          )}
          {action}
        </div>
      )}
    </div>
  );
}
