import type { ReactNode } from 'react';
import styles from './StatusBar.module.css';

export type StatusTone = 'ok' | 'warn' | 'error' | 'neutral';

/** 底部状态栏：承载真实运行态与库容量这类低频信息；指示灯颜色严格跟随真实状态，绝不虚构健康态 */
export default function StatusBar({
  left,
  right,
  tone = 'neutral',
}: {
  left: ReactNode;
  right?: ReactNode;
  tone?: StatusTone;
}) {
  return (
    <footer className={styles.bar}>
      <span className={`${styles.left} ${styles[`tone_${tone}`]}`}>{left}</span>
      {right && <span className={styles.right}>{right}</span>}
    </footer>
  );
}
