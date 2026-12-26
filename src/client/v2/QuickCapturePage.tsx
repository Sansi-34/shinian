// 拾念 V2 · 全局速记浮窗页（/quick-capture）
// 供 Electron 全局快捷键（Alt+Shift+N / Ctrl+Shift+Space）秒开调用，也可在浏览器中直接使用：
// - 自动聚焦多行输入框，Ctrl+Enter 1 秒记下念头（严格保护中文 IME 组合态 + 同步防重复提交锁）；
// - 识别到 http(s):// 网址时支持一键存为「外部资料」或「记成念头」；
// - 保存成功后通过同源 BroadcastChannel('shinian:data-sync') 通知主窗口即时刷新。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api, { ApiError } from '../api';
import { newOperationId, type Topic } from '../types';
import { isDesktopRuntime } from '../desktop/bridge';
import { useV2Theme } from './theme';
import styles from './QuickCapturePage.module.css';

const URL_RE = /https?:\/\/[^\s<>"{}|\\^`[\]）)】。，；！？]+/i;

function extractFirstUrl(text: string): string | null {
  const m = URL_RE.exec(text);
  if (!m) return null;
  return m[0].replace(/[.,;:!?)'"]+$/, '');
}

function broadcastDataSync(kind: 'capture_created' | 'resource_created') {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel('shinian:data-sync');
      ch.postMessage({ type: kind, at: Date.now() });
      ch.close();
    }
  } catch {
    /* ignore */
  }
}

function formatQuickCaptureError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const bodyMsg = typeof err.body?.message === 'string' && err.body.message.trim() ? err.body.message.trim() : '';
    return bodyMsg || err.message || fallback;
  }
  return err instanceof Error && err.message ? err.message : fallback;
}

export default function QuickCapturePage() {
  const [theme] = useV2Theme();
  const navigate = useNavigate();
  const desktop = isDesktopRuntime();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const savingRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);

  const [text, setText] = useState('');
  const [topics, setTopics] = useState<Topic[]>([]);
  const [topicId, setTopicId] = useState<string>('');
  const [savingMode, setSavingMode] = useState<'capture' | 'resource' | null>(null);
  const [doneNotice, setDoneNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const detectedUrl = useMemo(() => extractFirstUrl(text), [text]);

  const clearScheduledClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearScheduledClose, [clearScheduledClose]);

  useEffect(() => {
    const focusBox = () => {
      window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 20);
    };
    focusBox();
    window.addEventListener('focus', focusBox);
    return () => window.removeEventListener('focus', focusBox);
  }, []);

  useEffect(() => {
    let alive = true;
    void api
      .listTopics({ limit: 8, archived: 'exclude' })
      .then((res) => {
        if (alive) setTopics(res.topics ?? []);
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      alive = false;
    };
  }, []);

  const dismissWindow = useCallback(() => {
    clearScheduledClose();
    if (desktop) {
      window.close();
    } else {
      navigate('/', { replace: false });
    }
  }, [clearScheduledClose, desktop, navigate]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissWindow();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dismissWindow]);

  function scheduleCloseAfterSave() {
    clearScheduledClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setDoneNotice(null);
      if (desktop) window.close();
    }, 650);
  }

  async function handleSaveCapture() {
    const clean = text.trim();
    if (!clean || savingRef.current || savingMode) return;
    clearScheduledClose();
    savingRef.current = true;
    setSavingMode('capture');
    setError(null);
    setDoneNotice(null);
    try {
      const created = await api.createCapture(clean);
      if (topicId && created.capture?.id) {
        await api
          .addTopicMembers(topicId, {
            captureIds: [created.capture.id],
            operationId: newOperationId(),
          })
          .catch(() => {
            /* 念头已安全入库，主题关联失败不阻塞 */
          });
      }
      broadcastDataSync('capture_created');
      setText('');
      setDoneNotice('✓ 已记入念头');
      scheduleCloseAfterSave();
    } catch (err) {
      setError(formatQuickCaptureError(err, '保存失败，请稍后重试'));
    } finally {
      savingRef.current = false;
      setSavingMode(null);
    }
  }

  async function handleSaveResource() {
    if (!detectedUrl || savingRef.current || savingMode) return;
    clearScheduledClose();
    savingRef.current = true;
    setSavingMode('resource');
    setError(null);
    setDoneNotice(null);
    const extraNote = text.replace(detectedUrl, '').trim();
    try {
      try {
        await api.importUrlResource({
          url: detectedUrl,
          ...(extraNote ? { description: extraNote.slice(0, 1500) } : {}),
        });
      } catch {
        await api.importUrlResource({
          url: detectedUrl,
          ...(extraNote ? { description: extraNote.slice(0, 1500) } : {}),
          noFetch: true,
        });
      }
      broadcastDataSync('resource_created');
      setText('');
      setDoneNotice('✓ 已存入外部资料库');
      scheduleCloseAfterSave();
    } catch (err) {
      setError(formatQuickCaptureError(err, '保存外部资料失败'));
    } finally {
      savingRef.current = false;
      setSavingMode(null);
    }
  }

  return (
    <div className={`v2-root ${styles.shell}`} data-v2-theme={theme} data-testid="quick-capture-window">
      <div className={styles.window}>
        <header className={styles.titlebar}>
          <div className={styles.brand}>
            <span className={styles.brandMark}>拾</span>
            <span className={styles.brandTitle}>拾念 · 速记浮窗</span>
            <span className={styles.shortcutHint}>Alt+Shift+N / Ctrl+Shift+Space</span>
          </div>
          <div className={styles.titleActions}>
            <Link
              to="/"
              className={styles.closeBtn}
              title="返回今天主页"
              data-testid="quick-capture-back-home"
            >
              ← 返回今天
            </Link>
            <button
              type="button"
              className={styles.closeBtn}
              onClick={dismissWindow}
              title="隐藏浮窗（Esc）"
              aria-label="关闭速记浮窗"
            >
              Esc ×
            </button>
          </div>
        </header>

        <div className={styles.body}>
          <textarea
            ref={textareaRef}
            className={styles.textarea}
            value={text}
            onChange={(e) => {
              clearScheduledClose();
              setText(e.target.value);
              if (error) setError(null);
              if (doneNotice) setDoneNotice(null);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleSaveCapture();
              }
            }}
            placeholder="随手记下一个灵感、待办，或粘贴任意 GitHub / 文章链接…（Ctrl+Enter 秒存，Esc 收起）"
            rows={5}
            data-testid="quick-capture-input"
          />

          {detectedUrl && (
            <div className={styles.urlBanner} data-testid="quick-capture-url-banner">
              <span className={styles.urlTag}>识别到链接</span>
              <span className={styles.urlText} title={detectedUrl}>
                {detectedUrl}
              </span>
            </div>
          )}

          {error && (
            <div className={styles.errorText} role="alert">
              {error}
            </div>
          )}
          {doneNotice && (
            <div className={styles.doneText} role="status" data-testid="quick-capture-done">
              {doneNotice}
            </div>
          )}
        </div>

        <footer className={styles.footer}>
          <div className={styles.footerLeft}>
            <select
              className={styles.topicSelect}
              value={topicId}
              onChange={(e) => setTopicId(e.target.value)}
              aria-label="关联主题（可选）"
            >
              <option value="">不关联主题</option>
              {topics.map((t) => (
                <option key={t.id} value={t.id}>
                  归入：{t.name}
                </option>
              ))}
            </select>
            {text.trim().length > 0 && (
              <span className={styles.charHint}>{text.trim().length} 字</span>
            )}
          </div>

          <div className={styles.footerRight}>
            {detectedUrl && (
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={savingMode !== null}
                onClick={() => void handleSaveResource()}
                data-testid="quick-capture-save-resource"
              >
                {savingMode === 'resource' ? '抓取存入中…' : '存为外部资料'}
              </button>
            )}
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={!text.trim() || savingMode !== null}
              onClick={() => void handleSaveCapture()}
              data-testid="quick-capture-submit"
            >
              {savingMode === 'capture' ? '保存中…' : '记成念头 (Ctrl+↵)'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
