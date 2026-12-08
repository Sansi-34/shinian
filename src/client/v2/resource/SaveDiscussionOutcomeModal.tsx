// 拾念 V2 · 将资料讨论结果保存为念头或经验笔记
// 核心原则：
// 1. 正式业务写入 100% 由用户审阅编辑后显式确认；
// 2. AI 对外部资料的总结诚实标记为 model_inference，明确提示不代表用户已掌握或已亲身验证；
// 3. 自动与引用的外部资料建立可追溯的真实知识网络关系（knowledge_relations）。
import { useEffect, useState } from 'react';
import api from '../../api';
import { newOperationId, type Topic, type WorkspaceAiReference } from '../../types';
import Modal from '../ui/Modal';
import Spinner from '../ui/Spinner';
import styles from './SaveDiscussionOutcomeModal.module.css';

export type SaveOutcomeKind = 'thought' | 'experience';

export default function SaveDiscussionOutcomeModal({
  open,
  initialKind = 'thought',
  question,
  answer,
  citations,
  topics = [],
  defaultTopicId = null,
  onClose,
  onSaved,
}: {
  open: boolean;
  initialKind?: SaveOutcomeKind;
  question: string;
  answer: string;
  citations: WorkspaceAiReference[];
  topics?: Topic[];
  defaultTopicId?: string | null;
  onClose: () => void;
  onSaved: (result: { kind: SaveOutcomeKind; id: string; href: string }) => void;
}) {
  const [kind, setKind] = useState<SaveOutcomeKind>(initialKind);
  const [topicId, setTopicId] = useState<string>(defaultTopicId ?? '');

  // 念头字段
  const [thoughtText, setThoughtText] = useState('');

  // 经验字段
  const [expTitle, setExpTitle] = useState('');
  const [expUnderstanding, setExpUnderstanding] = useState('');
  const [expConditions, setExpConditions] = useState('');
  const [expLimitations, setExpLimitations] = useState('');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setKind(initialKind);
    setTopicId(defaultTopicId ?? '');
    setError(null);

    const resourceTitles = citations
      .filter((c) => c.ref.startsWith('resource:'))
      .map((c) => `《${c.title}》`)
      .join('、');
    const prefix = resourceTitles ? `阅读资料${resourceTitles}的思考：\n` : '';
    setThoughtText(
      `${prefix}${question ? `问题：${question.trim()}\n` : ''}${answer.trim()}`.slice(0, 3800)
    );

    const cleanQ = question.trim().replace(/[？?。！!]+$/, '');
    setExpTitle(
      (cleanQ ? cleanQ.slice(0, 80) : resourceTitles ? `${resourceTitles}要点整理` : '资料探索笔记').slice(0, 110)
    );
    setExpUnderstanding(answer.trim().slice(0, 1800));
    setExpConditions(resourceTitles ? `参考外部资料 ${resourceTitles} 原文讨论整理` : '基于对话参考资料整理');
    setExpLimitations('尚未经过个人实践独立验证（AI 辅助总结不代表已掌握该知识）');
  }, [open, initialKind, question, answer, citations, defaultTopicId]);

  if (!open) return null;

  const resourceCitations = citations.filter((c) => c.ref.startsWith('resource:'));
  const existingRecordKeys = citations
    .map((c) => c.ref)
    .filter((ref) => /^(capture|attempt):/.test(ref));

  async function linkToResources(entityRef: string, relType: 'related' | 'supports') {
    for (const cite of resourceCitations) {
      try {
        await api.createKnowledgeRelation({
          sourceRef: entityRef,
          targetRef: cite.ref,
          type: relType,
          basis: `由资料讨论整理保存（参考《${cite.title.slice(0, 60)}》）`,
        });
      } catch {
        // 忽略重复边或已删除资源，不阻断主保存成功
      }
    }
  }

  async function handleSave() {
    if (saving) return;
    setError(null);

    if (kind === 'thought') {
      const rawText = thoughtText.trim();
      if (!rawText) {
        setError('请填写要保存的念头内容。');
        return;
      }
      setSaving(true);
      try {
        const created = await api.createCapture(rawText);
        const capId = created.capture.id;
        if (topicId) {
          await api
            .addTopicMembers(topicId, {
              captureIds: [capId],
              operationId: newOperationId(),
            })
            .catch(() => {});
        }
        await linkToResources(`capture:${capId}`, 'related');
        onSaved({ kind: 'thought', id: capId, href: `/capture/${capId}` });
        onClose();
      } catch (e) {
        const anyErr = e as { body?: { message?: string } };
        setError(anyErr?.body?.message || '保存念头失败，请稍后重试。');
      } finally {
        setSaving(false);
      }
      return;
    }

    // 保存为经验笔记
    if (!expTitle.trim() || !expUnderstanding.trim()) {
      setError('请填写经验标题与核心理解内容。');
      return;
    }
    setSaving(true);
    try {
      let sourceKeys = [...existingRecordKeys];
      let contextCaptureId: string | null = null;

      // 经验笔记契约要求至少绑定一条可核对的 capture/attempt 来源记录
      if (sourceKeys.length === 0) {
        const anchorText = `【资料阅读记录】${question ? `${question.trim()}\n` : ''}参考资料：${
          resourceCitations.map((c) => c.title).join('、') || '当前对话'
        }`;
        const anchor = await api.createCapture(anchorText.slice(0, 2000));
        contextCaptureId = anchor.capture.id;
        sourceKeys = [`capture:${anchor.capture.id}`];
        if (topicId) {
          await api
            .addTopicMembers(topicId, {
              captureIds: [anchor.capture.id],
              operationId: newOperationId(),
            })
            .catch(() => {});
        }
      }

      const expRes = await api.createExperience({
        title: expTitle.trim().slice(0, 120),
        understanding: expUnderstanding.trim().slice(0, 2000),
        conditions: expConditions.trim().slice(0, 1000),
        limitations: expLimitations.trim().slice(0, 1000),
        by: 'model',
        modelBasis: 'inference',
        originKind: 'manual',
        originQueryId: null,
        originPointIndex: null,
        originAttemptId: null,
        contextCaptureId,
        sourceKeys: sourceKeys.slice(0, 8),
        operationId: newOperationId(),
      });
      const expId = expRes.experience.id;
      if (topicId) {
        await api
          .addTopicMembers(topicId, {
            captureIds: [expId],
            operationId: newOperationId(),
          })
          .catch(() => {});
      }
      await linkToResources(`experience:${expId}`, 'supports');
      onSaved({ kind: 'experience', id: expId, href: `/experience/${expId}` });
      onClose();
    } catch (e) {
      const anyErr = e as { body?: { message?: string } };
      setError(anyErr?.body?.message || '整理保存经验失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="保存讨论结果">
      <div className={styles.body} data-testid="save-discussion-modal">
        <div className={styles.modeBar} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={kind === 'thought'}
            className={`${styles.modeBtn} ${kind === 'thought' ? styles.modeBtnActive : ''}`}
            onClick={() => setKind('thought')}
            data-testid="save-outcome-tab-thought"
          >
            保存为念头
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={kind === 'experience'}
            className={`${styles.modeBtn} ${kind === 'experience' ? styles.modeBtnActive : ''}`}
            onClick={() => setKind('experience')}
            data-testid="save-outcome-tab-experience"
          >
            整理为经验笔记
          </button>
        </div>

        <p className={styles.honestBanner}>
          {kind === 'thought'
            ? '你可以自由删改下方文字后保存为个人念头，保存后会自动与本次引用的资料建立关联。'
            : '注意：AI 对资料的总结属于「模型推断整理」，保存为经验笔记仅代表留作参考，不代表你已经亲身实践或掌握该知识。'}
        </p>

        {resourceCitations.length > 0 && (
          <div className={styles.sourceTagList}>
            {resourceCitations.map((c) => (
              <span key={c.ref} className={styles.sourceTag}>
                关联外部资料：{c.title}
              </span>
            ))}
          </div>
        )}

        {kind === 'thought' ? (
          <div className={styles.field}>
            <label className={styles.label}>念头内容</label>
            <textarea
              className={styles.textarea}
              value={thoughtText}
              onChange={(e) => setThoughtText(e.target.value)}
              data-testid="save-outcome-thought-input"
            />
          </div>
        ) : (
          <>
            <div className={styles.field}>
              <label className={styles.label}>经验标题</label>
              <input
                type="text"
                className={styles.input}
                value={expTitle}
                onChange={(e) => setExpTitle(e.target.value)}
                data-testid="save-outcome-exp-title"
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label}>核心理解（可编辑）</label>
              <textarea
                className={styles.textarea}
                value={expUnderstanding}
                onChange={(e) => setExpUnderstanding(e.target.value)}
                data-testid="save-outcome-exp-understanding"
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label}>适用条件与背景</label>
              <textarea
                className={`${styles.textarea} ${styles.textareaSmall}`}
                value={expConditions}
                onChange={(e) => setExpConditions(e.target.value)}
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label}>局限性与待验证边界</label>
              <textarea
                className={`${styles.textarea} ${styles.textareaSmall}`}
                value={expLimitations}
                onChange={(e) => setExpLimitations(e.target.value)}
              />
            </div>
          </>
        )}

        {topics.length > 0 && (
          <div className={styles.field}>
            <label className={styles.label}>同时收入主题（可选）</label>
            <select
              className={styles.select}
              value={topicId}
              onChange={(e) => setTopicId(e.target.value)}
              data-testid="save-outcome-topic-select"
            >
              <option value="">暂不收入特定主题</option>
              {topics.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
        )}

        {error && <p className={styles.error}>{error}</p>}

        <div className={styles.footer}>
          <button type="button" className={styles.cancelBtn} onClick={onClose} disabled={saving}>
            取消
          </button>
          <button
            type="button"
            className={styles.saveBtn}
            onClick={() => void handleSave()}
            disabled={saving}
            data-testid="save-outcome-confirm-btn"
          >
            {saving && <Spinner />}
            <span>{kind === 'thought' ? '确认保存为念头' : '确认保存为经验'}</span>
          </button>
        </div>
      </div>
    </Modal>
  );
}
