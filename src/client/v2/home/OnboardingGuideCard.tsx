/**
 * src/client/v2/home/OnboardingGuideCard.tsx
 * 新手首次进入三步引导 + 可一键彻底清除的成长体验样本（绝不静默向空库写假数据）。
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { resolveApiTransportMode } from '../../api';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import styles from './OnboardingGuideCard.module.css';

const DISMISS_KEY = 'shinian.onboarding.guide.dismissed.v1';

type SampleStatus = Awaited<ReturnType<typeof api.getSampleSeedStatus>>;

function readDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

export interface OnboardingGuideCardProps {
  /** 当前工作空间是否为空（无任何念头记录） */
  readonly isEmptyWorkspace: boolean;
  /** 当前展示时区 */
  readonly timezone: string;
  /** 安装或清除样本后回调，用于刷新首页与侧栏数据 */
  readonly onMutated: () => Promise<void> | void;
  /** 可选：点选“直接写第一条念头”时的聚焦回调 */
  readonly onStartCapture?: () => void;
}

export default function OnboardingGuideCard({
  isEmptyWorkspace,
  timezone,
  onMutated,
  onStartCapture,
}: OnboardingGuideCardProps) {
  const isStandalone = resolveApiTransportMode() === 'standalone';
  const [status, setStatus] = useState<SampleStatus | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(readDismissed);
  const [busy, setBusy] = useState<'install' | 'clear' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const next = await api.getSampleSeedStatus();
      setStatus(next);
    } catch {
      // 状态不可用时不展示加载按钮
    }
  }, []);

  useEffect(() => {
    if (!isStandalone) void loadStatus();
  }, [loadStatus, isStandalone]);

  const handleDismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_KEY, '1');
    } catch {
      /* ignore */
    }
  };

  const handleInstall = async () => {
    if (busy) return;
    setBusy('install');
    setError(null);
    try {
      const res = await api.installSampleSeed(timezone);
      setStatus(res.status);
      await onMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载体验样本失败，请稍后重试。');
    } finally {
      setBusy(null);
    }
  };

  const handleClear = async () => {
    if (busy) return;
    setBusy('clear');
    setError(null);
    try {
      const res = await api.clearSampleSeed();
      setStatus(res.status);
      await onMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : '清除体验样本失败，请稍后重试。');
    } finally {
      setBusy(null);
    }
  };

  // 已加载体验样本：展示清晰可控的体验导航与一键清除栏
  if (status?.installed) {
    return (
      <section className={styles.banner} data-testid="home-sample-seed-banner" aria-label="体验样本状态">
        <div className={styles.bannerTop}>
          <p className={styles.bannerText}>
            <Pill kind="active">体验样本已加载</Pill>{' '}
            当前包含 {status.totalRecords} 条示例记录（主题 {status.counts.topics} · 念头 {status.counts.thoughts} · 实践{' '}
            {status.counts.attempts} · 经验 {status.counts.experiences} · 日记 {status.counts.diaries} · 待确认记忆{' '}
            {status.counts.memories}），<strong>一键清除绝不影响你自己写的任何记录</strong>。
          </p>
          <Button variant="ghost" disabled={busy !== null} onClick={() => void handleClear()}>
            {busy === 'clear' ? '正在清除…' : '一键彻底清除样本'}
          </Button>
        </div>
        <div className={styles.quickLinks}>
          <span>推荐逛一圈：</span>
          <Link to="/topics">主题与聚焦 →</Link>
          <Link to="/diary">成长日记 →</Link>
          <Link to="/graph">知识大脑星图 →</Link>
          <Link to="/memories">确认记忆候选 →</Link>
          <Link to="/plans">计划与日程 →</Link>
        </div>
        {error && <p className={styles.errorText}>{error}</p>}
      </section>
    );
  }

  // 非空工作空间或用户已主动关闭引导：完全隐身不打扰
  if (!isEmptyWorkspace || dismissed) return null;

  return (
    <section className={styles.card} data-testid="home-onboarding-guide" aria-label="拾念三步上手引导">
      <div className={styles.header}>
        <h2 className={styles.title}>从一个想试的念头开始</h2>
        <button type="button" className={styles.dismissBtn} onClick={handleDismiss}>
          不再显示
        </button>
      </div>

      <div className={styles.steps}>
        <div className={styles.stepItem}>
          <span className={styles.stepNum}>STEP 01</span>
          <span className={styles.stepTitle}>先记一句话</span>
          <span className={styles.stepDesc}>
            用「直记念头」写下一个问题。
            {isStandalone
              ? '静态体验版只在当前浏览器保存记录。'
              : '手机和电脑登录同一服务后，都能找到这条记录。'}
          </span>
        </div>
        <div className={styles.stepItem}>
          <span className={styles.stepNum}>STEP 02</span>
          <span className={styles.stepTitle}>安排一次尝试</span>
          <span className={styles.stepDesc}>挑一个能动手的小步骤，排进日程。试完再写下实际发生了什么。</span>
        </div>
        <div className={styles.stepItem}>
          <span className={styles.stepNum}>STEP 03</span>
          <span className={styles.stepTitle}>把发现留给下次</span>
          <span className={styles.stepDesc}>回看原来的问题，把有用的做法写成经验，也可以在成长日记里记下新发现。</span>
        </div>
      </div>

      <div className={styles.footer}>
        {status && (
          <p className={styles.hint}>可加载一套本地体验样本，随时清除。加载过程不调用模型。</p>
        )}
        <div className={styles.actions}>
          {status && (
            <Button variant="primary" disabled={busy !== null} onClick={() => void handleInstall()}>
              {busy === 'install' ? '正在装载体验样本…' : '加载可清除的成长体验样本'}
            </Button>
          )}
          {onStartCapture && (
            <Button variant={status ? 'ghost' : 'primary'} disabled={busy !== null} onClick={onStartCapture}>
              直接写我的第一条念头
            </Button>
          )}
        </div>
      </div>
      {error && <p className={styles.errorText}>{error}</p>}
    </section>
  );
}
