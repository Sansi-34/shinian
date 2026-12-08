// 拾念 V2 · 轻量外部资料收藏面板
// 支持：PDF 文件上传（真实字节解析，扫描件诚实提示，拒绝不支持格式）、
//       网页链接收藏（支持抓取正文，失败时可一键改为仅保存书签链接）、
//       纯文本/文档/论文文摘粘贴保存。
import { useRef, useState, type DragEvent } from 'react';
import api, { ApiError, readFileAsBase64 } from '../../api';
import {
  resourceErrorText,
  resourceExtractionReasonText,
  type ExternalResource,
  type Topic,
} from '../../types';
import Spinner from '../ui/Spinner';
import styles from './ResourceQuickImportPanel.module.css';

export type ImportTab = 'pdf' | 'url' | 'text';

const MAX_PDF_BYTES = 10 * 1024 * 1024;

export default function ResourceQuickImportPanel({
  defaultTab = 'pdf',
  compact = false,
  topics = [],
  defaultTopicId = null,
  onImported,
  onClose,
}: {
  defaultTab?: ImportTab;
  compact?: boolean;
  topics?: Topic[];
  defaultTopicId?: string | null;
  onImported: (outcome: {
    resource: ExternalResource;
    duplicate: boolean;
    linkedTopicId: string | null;
  }) => void;
  onClose?: () => void;
}) {
  const [tab, setTab] = useState<ImportTab>(defaultTab);
  const [topicId, setTopicId] = useState<string>(defaultTopicId ?? '');

  // PDF 上传状态
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pdfTitle, setPdfTitle] = useState('');
  const [pdfDesc, setPdfDesc] = useState('');
  const [dragOver, setDragOver] = useState(false);

  // URL 保存状态
  const [urlValue, setUrlValue] = useState('');
  const [urlTitle, setUrlTitle] = useState('');
  const [urlDesc, setUrlDesc] = useState('');
  const [noFetch, setNoFetch] = useState(false);
  const [offerBookmarkFallback, setOfferBookmarkFallback] = useState(false);

  // 文本/文摘状态
  const [textTitle, setTextTitle] = useState('');
  const [textBody, setTextBody] = useState('');
  const [textDesc, setTextDesc] = useState('');
  const [textKind, setTextKind] = useState<'text' | 'doc' | 'paper'>('doc');

  // 提交与反馈状态
  const [submitting, setSubmitting] = useState<'uploading' | 'parsing' | 'fetching' | 'saving' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warnNotice, setWarnNotice] = useState<string | null>(null);

  function resetMessages() {
    setError(null);
    setWarnNotice(null);
    setOfferBookmarkFallback(false);
  }

  function handleSelectFile(file: File | null) {
    resetMessages();
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (file.size === 0) {
      setSelectedFile(null);
      setError('所选文件内容为空，请选择有效的 PDF 文档。');
      return;
    }
    if (file.size > MAX_PDF_BYTES) {
      setSelectedFile(null);
      setError('文件体积超过 10 MB 上限，请精简或拆分 PDF 后再上传。');
      return;
    }
    const lowerName = file.name.toLowerCase();
    const isPdfMime = file.type === 'application/pdf' || lowerName.endsWith('.pdf');
    if (!isPdfMime) {
      setSelectedFile(null);
      setError(
        `不支持的文件格式「${file.name.split('.').pop() || file.type || '未知'}」。文件上传当前仅支持标准 PDF；若为 Markdown 或纯文本，请切换至「粘贴文摘」直接保存。`
      );
      return;
    }
    setSelectedFile(file);
    if (!pdfTitle.trim()) {
      setPdfTitle(file.name.replace(/\.pdf$/i, ''));
    }
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0] ?? null;
    handleSelectFile(file);
  }

  async function maybeLinkTopic(resource: ExternalResource): Promise<string | null> {
    const targetTopic = topicId.trim();
    if (!targetTopic) return null;
    try {
      await api.createKnowledgeRelation({
        sourceRef: `resource:${resource.id}`,
        targetRef: `topic:${targetTopic}`,
        type: 'related',
        basis: `关联外部资料《${resource.title.slice(0, 80)}》作为主题参考`,
      });
      return targetTopic;
    } catch (e) {
      // 若已关联（409 knowledge_relation_exists）视作已关联成功
      if (e instanceof ApiError && e.body?.error === 'knowledge_relation_exists') {
        return targetTopic;
      }
      return null;
    }
  }

  async function submitPdf() {
    if (!selectedFile || submitting) return;
    resetMessages();
    setSubmitting('uploading');
    try {
      const contentBase64 = await readFileAsBase64(selectedFile);
      setSubmitting('parsing');
      const outcome = await api.uploadPdfResource({
        filename: selectedFile.name,
        contentBase64,
        title: pdfTitle.trim() || undefined,
        description: pdfDesc.trim() || undefined,
      });
      const linkedTopicId = await maybeLinkTopic(outcome.resource);
      if (outcome.resource.extractionStatus !== 'completed') {
        setWarnNotice(
          resourceExtractionReasonText(
            outcome.resource.extractionStatus,
            outcome.resource.extractionError
          )
        );
      }
      setSelectedFile(null);
      setPdfTitle('');
      setPdfDesc('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      onImported({ ...outcome, linkedTopicId });
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg = e instanceof ApiError ? String(e.body?.message ?? '') : undefined;
      setError(resourceErrorText(code, 'PDF 上传或解析失败，请检查文件是否有效。', msg));
    } finally {
      setSubmitting(null);
    }
  }

  async function submitUrl(forceBookmarkOnly = false) {
    const cleanUrl = urlValue.trim();
    if (!cleanUrl || submitting) return;
    if (!/^https?:\/\/.+/i.test(cleanUrl)) {
      setError('请输入以 http:// 或 https:// 开头的完整网页链接。');
      return;
    }
    resetMessages();
    const skipFetch = forceBookmarkOnly || noFetch;
    setSubmitting(skipFetch ? 'saving' : 'fetching');
    try {
      const outcome = await api.importUrlResource({
        url: cleanUrl,
        title: urlTitle.trim() || undefined,
        description: urlDesc.trim() || undefined,
        noFetch: skipFetch,
      });
      const linkedTopicId = await maybeLinkTopic(outcome.resource);
      setUrlValue('');
      setUrlTitle('');
      setUrlDesc('');
      onImported({ ...outcome, linkedTopicId });
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg = e instanceof ApiError ? String(e.body?.message ?? '') : undefined;
      setError(resourceErrorText(code, '网页导入失败，请稍后重试。', msg));
      if (code === 'fetch_failed' || code === 'unsupported_content_type') {
        setOfferBookmarkFallback(true);
      }
    } finally {
      setSubmitting(null);
    }
  }

  async function submitText() {
    if (!textTitle.trim() || !textBody.trim() || submitting) {
      if (!textTitle.trim() || !textBody.trim()) {
        setError('请填写资料标题与正文内容后再保存。');
      }
      return;
    }
    resetMessages();
    setSubmitting('saving');
    try {
      const outcome = await api.createTextResource({
        title: textTitle.trim(),
        text: textBody.trim(),
        description: textDesc.trim() || undefined,
        resourceType: textKind,
      });
      const linkedTopicId = await maybeLinkTopic(outcome.resource);
      setTextTitle('');
      setTextBody('');
      setTextDesc('');
      onImported({ ...outcome, linkedTopicId });
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg = e instanceof ApiError ? String(e.body?.message ?? '') : undefined;
      setError(resourceErrorText(code, '保存文本资料失败，请稍后重试。', msg));
    } finally {
      setSubmitting(null);
    }
  }

  const busyLabel =
    submitting === 'uploading'
      ? '正在上传文件…'
      : submitting === 'parsing'
        ? '正在解析 PDF 文字层…'
        : submitting === 'fetching'
          ? '正在抓取并提取网页正文…'
          : submitting === 'saving'
            ? '正在保存资料…'
            : null;

  return (
    <section
      className={compact ? styles.compactPanel : styles.panel}
      aria-label="收藏外部资料"
      data-testid="resource-import-panel"
    >
      <div className={styles.headRow}>
        <div className={styles.tabs} role="tablist" aria-label="资料导入方式">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'pdf'}
            className={`${styles.tabBtn} ${tab === 'pdf' ? styles.tabBtnActive : ''}`}
            onClick={() => {
              resetMessages();
              setTab('pdf');
            }}
            data-testid="resource-tab-pdf"
          >
            上传 PDF
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'url'}
            className={`${styles.tabBtn} ${tab === 'url' ? styles.tabBtnActive : ''}`}
            onClick={() => {
              resetMessages();
              setTab('url');
            }}
            data-testid="resource-tab-url"
          >
            网页链接
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'text'}
            className={`${styles.tabBtn} ${tab === 'text' ? styles.tabBtnActive : ''}`}
            onClick={() => {
              resetMessages();
              setTab('text');
            }}
            data-testid="resource-tab-text"
          >
            粘贴文摘
          </button>
        </div>
        {onClose && (
          <button type="button" className={styles.closeBtn} onClick={onClose}>
            收起
          </button>
        )}
      </div>

      {tab === 'pdf' && (
        <div className={styles.formGrid}>
          <div
            className={`${styles.dropZone} ${dragOver ? styles.dropZoneActive : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={onDrop}
          >
            <div className={styles.dropInfo}>
              <span className={styles.dropTitle}>
                {selectedFile
                  ? `已选：${selectedFile.name}（${Math.max(1, Math.round(selectedFile.size / 1024))} KB）`
                  : '选择或拖入文字版 PDF 文档'}
              </span>
              <span className={styles.dropHint}>
                单份最大 10 MB，自动提取页码与段落以供检索和 AI 原文引用；扫描件不会伪造文本
              </span>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,application/pdf"
              className={styles.hiddenInput}
              onChange={(e) => handleSelectFile(e.target.files?.[0] ?? null)}
              data-testid="resource-pdf-file-input"
            />
            <button
              type="button"
              className={styles.filePickBtn}
              onClick={() => fileInputRef.current?.click()}
              disabled={Boolean(submitting)}
            >
              {selectedFile ? '更换 PDF' : '选择 PDF 文件'}
            </button>
          </div>
          <div className={styles.row2}>
            <input
              type="text"
              className={styles.input}
              placeholder="资料标题（留空则沿用文件名）"
              value={pdfTitle}
              onChange={(e) => setPdfTitle(e.target.value)}
              disabled={Boolean(submitting)}
              data-testid="resource-pdf-title-input"
            />
            {topics.length > 0 && (
              <select
                className={styles.select}
                value={topicId}
                onChange={(e) => setTopicId(e.target.value)}
                disabled={Boolean(submitting)}
                aria-label="可选关联主题"
                data-testid="resource-import-topic-select"
              >
                <option value="">不立即关联主题</option>
                {topics.map((t) => (
                  <option key={t.id} value={t.id}>
                    关联主题：{t.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          {!compact && (
            <input
              type="text"
              className={styles.input}
              placeholder="一句话备注（可选，例如：第 3 章讲死区寄存器配置）"
              value={pdfDesc}
              onChange={(e) => setPdfDesc(e.target.value)}
              disabled={Boolean(submitting)}
            />
          )}
        </div>
      )}

      {tab === 'url' && (
        <div className={styles.formGrid}>
          <input
            type="url"
            className={styles.input}
            placeholder="https://example.com/article 或 GitHub 仓库/文档链接"
            value={urlValue}
            onChange={(e) => setUrlValue(e.target.value)}
            disabled={Boolean(submitting)}
            data-testid="resource-url-input"
          />
          <div className={styles.row2}>
            <input
              type="text"
              className={styles.input}
              placeholder="自定义标题（可选，留空自动提取网页标题）"
              value={urlTitle}
              onChange={(e) => setUrlTitle(e.target.value)}
              disabled={Boolean(submitting)}
              data-testid="resource-url-title-input"
            />
            {topics.length > 0 && (
              <select
                className={styles.select}
                value={topicId}
                onChange={(e) => setTopicId(e.target.value)}
                disabled={Boolean(submitting)}
                aria-label="可选关联主题"
              >
                <option value="">不立即关联主题</option>
                {topics.map((t) => (
                  <option key={t.id} value={t.id}>
                    关联主题：{t.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          {!compact && (
            <input
              type="text"
              className={styles.input}
              placeholder="收藏备注（可选）"
              value={urlDesc}
              onChange={(e) => setUrlDesc(e.target.value)}
              disabled={Boolean(submitting)}
            />
          )}
          <label className={styles.checkLabel}>
            <input
              type="checkbox"
              checked={noFetch}
              onChange={(e) => setNoFetch(e.target.checked)}
              disabled={Boolean(submitting)}
              data-testid="resource-url-nofetch-checkbox"
            />
            <span>仅保存书签链接，不抓取网页正文（正文将明确标记为不可用）</span>
          </label>
        </div>
      )}

      {tab === 'text' && (
        <div className={styles.formGrid}>
          <div className={styles.row2}>
            <input
              type="text"
              className={styles.input}
              placeholder="资料标题（必填，例如：STM32 定时器死区应用笔记节选）"
              value={textTitle}
              onChange={(e) => setTextTitle(e.target.value)}
              disabled={Boolean(submitting)}
              data-testid="resource-text-title-input"
            />
            <select
              className={styles.select}
              value={textKind}
              onChange={(e) => setTextKind(e.target.value as 'text' | 'doc' | 'paper')}
              disabled={Boolean(submitting)}
              aria-label="资料类型"
              data-testid="resource-text-type-select"
            >
              <option value="doc">文档摘录</option>
              <option value="paper">论文资料</option>
              <option value="text">文本笔记</option>
            </select>
          </div>
          <textarea
            className={styles.textarea}
            placeholder="粘贴需要收藏供后续阅读与 AI 讨论的外部原文内容…"
            value={textBody}
            onChange={(e) => setTextBody(e.target.value)}
            disabled={Boolean(submitting)}
            data-testid="resource-text-body-input"
          />
          <div className={styles.row2}>
            <input
              type="text"
              className={styles.input}
              placeholder="来源说明或备注（可选）"
              value={textDesc}
              onChange={(e) => setTextDesc(e.target.value)}
              disabled={Boolean(submitting)}
            />
            {topics.length > 0 && (
              <select
                className={styles.select}
                value={topicId}
                onChange={(e) => setTopicId(e.target.value)}
                disabled={Boolean(submitting)}
                aria-label="可选关联主题"
              >
                <option value="">不立即关联主题</option>
                {topics.map((t) => (
                  <option key={t.id} value={t.id}>
                    关联主题：{t.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      )}

      {error && (
        <div className={styles.alertError} role="alert" data-testid="resource-import-error">
          <span>{error}</span>
          {tab === 'url' && offerBookmarkFallback && (
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => void submitUrl(true)}
              disabled={Boolean(submitting)}
              data-testid="resource-url-fallback-bookmark-btn"
            >
              仅保存链接（标记正文不可用）
            </button>
          )}
        </div>
      )}

      {warnNotice && (
        <div className={styles.alertWarn} role="status" data-testid="resource-import-warn">
          <span>{warnNotice}</span>
        </div>
      )}

      <div className={styles.footer}>
        <span className={styles.hintText}>
          {busyLabel ?? '保存资料不会自动生成记忆或计划；原文与 AI 解读严格分离。'}
        </span>
        <div className={styles.actions}>
          {tab === 'pdf' && (
            <button
              type="button"
              className={styles.submitBtn}
              disabled={!selectedFile || Boolean(submitting)}
              onClick={() => void submitPdf()}
              data-testid="resource-pdf-submit-btn"
            >
              {submitting && <Spinner />}
              <span>{busyLabel ?? '上传并提取文字'}</span>
            </button>
          )}
          {tab === 'url' && (
            <button
              type="button"
              className={styles.submitBtn}
              disabled={!urlValue.trim() || Boolean(submitting)}
              onClick={() => void submitUrl(false)}
              data-testid="resource-url-submit-btn"
            >
              {submitting && <Spinner />}
              <span>{busyLabel ?? (noFetch ? '仅保存链接' : '保存并提取正文')}</span>
            </button>
          )}
          {tab === 'text' && (
            <button
              type="button"
              className={styles.submitBtn}
              disabled={!textTitle.trim() || !textBody.trim() || Boolean(submitting)}
              onClick={() => void submitText()}
              data-testid="resource-text-submit-btn"
            >
              {submitting && <Spinner />}
              <span>{busyLabel ?? '保存资料'}</span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
