// 拾念 V2 · 全局速记浮窗页（/quick-capture）
// 供 Electron 全局快捷键（Alt+Shift+N / Ctrl+Shift+Space）秒开调用，也可在浏览器中直接使用：
// - 自动聚焦多行输入框，Ctrl+Enter 1 秒记下念头（严格保护中文 IME 组合态 + 同步防重复提交锁）；
// - 识别到 http(s):// 网址时支持一键存为「外部资料」或「记成念头」；
// - 保存成功后通过同源 BroadcastChannel('shinian:data-sync') 通知主窗口即时刷新。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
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
  const floating = desktop && new URLSearchParams(window.location.search).get('floating') === '1';
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const savingRef = useRef(false);
  const draftRevision = useRef(0);
  const composingRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);

  const [text, setText] = useState('');
  const [composing, setComposing] = useState(false);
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
    let timer: number;
    const focusBox = () => {
      // 刚收起又重新呼出时，旧保存的定时器不能再关掉这次打开的浮窗。
      if (floating && closeTimerRef.current !== null) {
        clearScheduledClose();
        setDoneNotice(null);
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 20);
    };
    focusBox();
    window.addEventListener('focus', focusBox);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', focusBox);
    };
  }, [clearScheduledClose, floating]);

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
    if (floating) {
      window.location.replace('/quick-capture?dismiss=1');
      return;
    }
    if (savingRef.current) return;
    if (textareaRef.current?.value.trim() && !window.confirm('速记还没有保存。确定放弃这份草稿并返回今天吗？')) {
      textareaRef.current?.focus();
      return;
    }
    navigate('/', { replace: true });
  }, [clearScheduledClose, floating, navigate]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || composingRef.current) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissWindow();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dismissWindow]);

  function markEdited() {
    draftRevision.current++;
    clearScheduledClose();
    setDoneNotice(null);
    setError(null);
  }

  function finishSave(revision: number, notice: string, warning?: string) {
    if (!textareaRef.current) return;
    // 保存期间允许继续输入。即使改回了相同文字，也不能让旧请求清空新草稿。
    const edited = draftRevision.current !== revision;
    if (!edited) setText('');
    if (warning) {
      setError(warning);
      return;
    }
    setDoneNotice(edited ? '✓ 上一条' + notice : '✓ ' + notice);
    if (edited || (floating && document.hidden)) return;
    clearScheduledClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (!textareaRef.current || draftRevision.current !== revision) return;
      setDoneNotice(null);
      if (desktop) dismissWindow();
    }, 650);
  }

  async function handleSaveCapture() {
    const clean = text.trim();
    if (!clean || savingRef.current || savingMode || composingRef.current) return;
    const revision = draftRevision.current;
    clearScheduledClose();
    savingRef.current = true;
    setSavingMode('capture');
    setError(null);
    setDoneNotice(null);
    try {
      const created = await api.createCapture(clean);
      if (!created?.capture?.id) throw new Error('未收到完整的保存结果，请先在念头列表中核对。');
      let warning: string | undefined;
      if (topicId) {
        try {
          await api.addTopicMembers(topicId, {
            captureIds: [created.capture.id],
            operationId: newOperationId(),
          });
        } catch {
          warning = '念头已保存，未能确认主题关联。请在念头详情中核对，无需重复保存。';
        }
      }
      broadcastDataSync('capture_created');
      finishSave(revision, '已记入念头', warning);
    } catch (err) {
      setError(formatQuickCaptureError(err, '保存失败，请稍后重试'));
    } finally {
      savingRef.current = false;
      setSavingMode(null);
    }
  }

  async function handleSaveResource() {
    if (!detectedUrl || savingRef.current || savingMode || composingRef.current) return;
    const revision = draftRevision.current;
    clearScheduledClose();
    savingRef.current = true;
    setSavingMode('resource');
    setError(null);
    setDoneNotice(null);
    const extraNote = text.replace(detectedUrl, '').trim();
    try {
      const result = await api.importUrlResource({
        url: detectedUrl,
        description: extraNote || undefined,
        fallbackToBookmark: true,
      });
      if (result.duplicate) {
        setError('资料已存在，未写入新的备注。可在资料库中编辑原资料。');
        return;
      }
      broadcastDataSync('resource_created');
      finishSave(revision, result.resource.extractionStatus === 'completed' ? '已存入外部资料库' : '已保存链接，未获取正文');
    } catch (err) {
      setError(formatQuickCaptureError(err, '保存外部资料失败'));
    } finally {
      savingRef.current = false;
      setSavingMode(null);
    }
  }

  return (
    <div
      className={`v2-root ${styles.shell}`}
      data-v2-theme={theme}
      data-testid="quick-capture-window"
      data-quick-capture-state={savingMode ? 'saving' : text.trim() || composing ? 'draft' : 'empty'}
    >
      <div className={styles.window}>
        <header className={styles.titlebar}>
          <div className={styles.brand}>
            <span className={styles.brandMark}>拾</span>
            <span className={styles.brandTitle}>拾念 · 速记浮窗</span>
            <span className={styles.shortcutHint}>Alt+Shift+N / Ctrl+Shift+Space</span>
          </div>
          <div className={styles.titleActions}>
            {floating && (
              <a href="/" className={styles.closeBtn} data-testid="quick-capture-back-home">
                ← 返回主窗口
              </a>
            )}
            <button
              type="button"
              className={styles.closeBtn}
              onClick={dismissWindow}
              disabled={!floating && savingMode !== null}
              title={floating ? '隐藏浮窗（Esc）' : '返回今天（Esc）'}
              aria-label={floating ? '隐藏速记浮窗' : '返回今天'}
              data-testid={floating ? 'quick-capture-dismiss' : 'quick-capture-back-home'}
            >
              {floating ? 'Esc ×' : '← 返回今天 (Esc)'}
            </button>
          </div>
        </header>

        <div className={styles.body}>
          <textarea
            ref={textareaRef}
            className={styles.textarea}
            value={text}
            onCompositionStart={() => {
              composingRef.current = true;
              setComposing(true);
              markEdited();
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              setComposing(false);
            }}
            onChange={(e) => {
              markEdited();
              setText(e.target.value);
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
              disabled={savingMode !== null}
              onChange={(e) => {
                clearScheduledClose();
                setDoneNotice(null);
                setTopicId(e.target.value);
              }}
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
