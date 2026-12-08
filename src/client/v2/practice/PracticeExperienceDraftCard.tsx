// 拾念 V2 · AI 经验整理建议组件（在对话与实践流中自然展示）
// 视觉与业务状态明确区分「AI 整理建议（未保存）」与「用户确认后的正式经验」，
// 支持编辑内容、选择性保存、全部保存、忽略建议、重新整理，并真实对接服务端 API。
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import type {
  AttemptAiExperienceDraftResponse,
  ExperiencePublic,
  PracticeAttempt,
  Topic,
} from '../../types';
import { experienceErrorText, newOperationId } from '../../types';
import Pill from '../ui/Pill';
import Button from '../ui/Button';
import styles from './PracticeExperienceDraftCard.module.css';

export type PracticeExperienceDraftCardProps = {
  practice: PracticeAttempt;
  draftResponse: AttemptAiExperienceDraftResponse;
  topics: Topic[];
  reorganizing?: boolean;
  onReorganize: () => void;
  onIgnore: () => void;
  onSaved: (result: {
    experience: ExperiencePublic | null;
    updatedPractice: PracticeAttempt | null;
    relationCreated: boolean;
  }) => void;
};

export default function PracticeExperienceDraftCard({
  practice,
  draftResponse,
  topics,
  reorganizing = false,
  onReorganize,
  onIgnore,
  onSaved,
}: PracticeExperienceDraftCardProps) {
  // 选择性保存勾选开关
  const [saveDetails, setSaveDetails] = useState(true);
  const [saveExperience, setSaveExperience] = useState(true);
  const [saveRelation, setSaveRelation] = useState(false);

  // 可编辑字段
  const [problems, setProblems] = useState(practice.problems ?? '');
  const [openQuestions, setOpenQuestions] = useState(
    practice.openQuestions ?? draftResponse.draft.limitations ?? ''
  );
  const [title, setTitle] = useState(draftResponse.draft.title);
  const [understanding, setUnderstanding] = useState(draftResponse.draft.understanding);
  const [conditions, setConditions] = useState(draftResponse.draft.conditions);
  const [limitations, setLimitations] = useState(draftResponse.draft.limitations);

  // 可选知识关联（关联到已有主题节点）
  const [relationTargetRef, setRelationTargetRef] = useState(
    practice.topicId ? `topic:${practice.topicId}` : topics[0] ? `topic:${topics[0].id}` : ''
  );
  const [relationType, setRelationType] = useState<'related' | 'supports'>('related');
  const [relationBasis, setRelationBasis] = useState('来自本次实践整理的关联经验');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsReorganize, setNeedsReorganize] = useState(false);
  const [savedResult, setSavedResult] = useState<{
    experience: ExperiencePublic | null;
    updatedPractice: PracticeAttempt | null;
    relationCreated: boolean;
  } | null>(null);

  // 重新整理返回新草案时同步表单
  useEffect(() => {
    setTitle(draftResponse.draft.title);
    setUnderstanding(draftResponse.draft.understanding);
    setConditions(draftResponse.draft.conditions);
    setLimitations(draftResponse.draft.limitations);
    setProblems(practice.problems ?? '');
    setOpenQuestions(practice.openQuestions ?? draftResponse.draft.limitations ?? '');
    setError(null);
    setNeedsReorganize(false);
  }, [draftResponse, practice.id, practice.problems, practice.openQuestions]);

  async function executeSave(mode: 'selected' | 'all') {
    if (saving || reorganizing) return;
    const doDetails = mode === 'all' ? true : saveDetails;
    const doExp = mode === 'all' ? true : saveExperience;
    const doRel = mode === 'all' ? Boolean(relationTargetRef) : saveRelation && Boolean(relationTargetRef);

    if (!doDetails && !doExp && !doRel) {
      setError('请至少勾选一项要保存的内容，或点击「忽略建议」。');
      return;
    }
    if (doExp && (!title.trim() || !understanding.trim())) {
      setError('保存为正式经验时，请填写经验标题与核心理解。');
      return;
    }

    setSaving(true);
    setError(null);
    setNeedsReorganize(false);

    let updatedPractice: PracticeAttempt | null = null;
    let createdExperience: ExperiencePublic | null = null;
    let relationCreated = false;
    let currentPracticeRevision = practice.revision;

    try {
      // 1) 若勾选同步保存问题 / 尚未解决的问题，调用 PATCH /api/attempts/:id/details
      if (doDetails && (problems.trim() || openQuestions.trim())) {
        const res = await api.updatePracticeDetails(practice.id, {
          revision: currentPracticeRevision,
          problems: problems.trim() || null,
          openQuestions: openQuestions.trim() || null,
        });
        updatedPractice = res.attempt;
        currentPracticeRevision = res.attempt.revision;
      }

      // 2) 若勾选保存为正式经验，调用 POST /api/experiences（携带来源与模型整理标注）
      if (doExp) {
        const conf = draftResponse.confirmation;
        const expRes = await api.createExperience({
          title: title.trim(),
          understanding: understanding.trim(),
          conditions: conditions.trim(),
          limitations: limitations.trim(),
          by: conf.by,
          modelBasis: conf.modelBasis,
          originKind: conf.originKind,
          originQueryId: null,
          originPointIndex: null,
          originAttemptId: conf.originAttemptId,
          contextCaptureId: conf.contextCaptureId,
          sourceKeys: conf.sourceKeys,
          expectedSourceRevision: currentPracticeRevision,
          operationId: newOperationId(),
        });
        createdExperience = expRes.experience;
      }

      // 3) 若勾选建立可选知识关联，调用 POST /api/knowledge-relations
      if (doRel && relationTargetRef) {
        const sourceRef = createdExperience
          ? `experience:${createdExperience.id}`
          : `attempt:${practice.id}`;
        if (sourceRef !== relationTargetRef) {
          await api.createKnowledgeRelation({
            sourceRef,
            targetRef: relationTargetRef,
            type: relationType,
            basis: relationBasis.trim() || '用户确认的实践关联',
          });
          relationCreated = true;
        }
      }

      const finalResult = {
        experience: createdExperience,
        updatedPractice,
        relationCreated,
      };
      setSavedResult(finalResult);
      onSaved(finalResult);
    } catch (e) {
      if (e instanceof ApiError) {
        const code = String(e.body?.error ?? '');
        if (code === 'context_changed' || code === 'revision_conflict') {
          setNeedsReorganize(true);
          setError('原始实践记录刚被修改（版本冲突），请点击「重新整理」基于最新版确认保存。');
        } else {
          setError(e.body?.message || experienceErrorText(code, '保存失败，请重试。'));
        }
      } else {
        setError('网络异常，建议内容仍保留在当前页面，未写入正式记录，请重试。');
      }
    } finally {
      setSaving(false);
    }
  }

  if (savedResult) {
    return (
      <div className={`${styles.box} ${styles.boxSaved}`} data-testid="practice-exp-saved">
        <div className={styles.head}>
          <div className={styles.headLeft}>
            <Pill kind="done">已按你的选择正式保存</Pill>
            {savedResult.experience && (
              <strong style={{ fontSize: 14 }}>{savedResult.experience.title}</strong>
            )}
          </div>
          <div className={styles.footerGroup}>
            {savedResult.experience && (
              <Link
                to={`/experience/${savedResult.experience.id}`}
                className={styles.sourceLink}
                data-testid="practice-exp-open-detail"
              >
                打开经验详情 →
              </Link>
            )}
            <Link to={`/attempt/${practice.id}`} className={styles.sourceLink}>
              查看原始实践 →
            </Link>
          </div>
        </div>
        <div className={styles.metaText}>
          {savedResult.experience ? '已写入正式经验笔记' : '未创建经验笔记'}
          {savedResult.updatedPractice ? ' · 已补充实践问题与未解问题' : ''}
          {savedResult.relationCreated ? ' · 已确认建立知识关联' : ''}
        </div>
      </div>
    );
  }

  return (
    <section className={styles.box} data-testid="practice-exp-draft-card">
      <div className={styles.head}>
        <div className={styles.headLeft}>
          <Pill kind="active">AI 经验整理建议 · 待确认</Pill>
          <Pill kind="idle">
            {draftResponse.draft.modelBasis === 'inference' ? '含模型推断' : '基于实践观察'}
          </Pill>
        </div>
        <span className={styles.metaText}>尚未写入正式记录 · 可自由改写或只存部分</span>
      </div>

      {/* 原始实践事实：实际行动 + 实际观察结果 + 来源链接 */}
      <div className={styles.sourceStrip}>
        <div className={styles.sourceRow}>
          <span className={styles.sourceLabel}>实际行动</span>
          <span>{practice.step}</span>
        </div>
        <div className={styles.sourceRow}>
          <span className={styles.sourceLabel}>实际观察结果</span>
          <span>{practice.resultText || '（未填观察文本）'}</span>
        </div>
        <div className={styles.sourceRow}>
          <span className={styles.sourceLabel}>原始记录来源</span>
          <Link to={`/attempt/${practice.id}`} className={styles.sourceLink}>
            {draftResponse.source.title || practice.step}（{draftResponse.source.ref}）→
          </Link>
        </div>
      </div>

      <div className={styles.sectionList}>
        {/* 1. 遇到的问题 & 尚未解决的问题 */}
        <div className={`${styles.sectionItem}${!saveDetails ? ' ' + styles.sectionItemDim : ''}`}>
          <label className={styles.sectionCheck}>
            <span className={styles.sectionCheckLeft}>
              <input
                type="checkbox"
                checked={saveDetails}
                disabled={saving}
                onChange={(e) => setSaveDetails(e.target.checked)}
                data-testid="exp-draft-toggle-details"
              />
              <span>遇到的问题与尚未解决的问题（写回实践详情）</span>
            </span>
          </label>
          {saveDetails && (
            <div className={styles.fieldGrid}>
              <div>
                <label className={styles.fieldLabel}>遇到的问题（可选）</label>
                <textarea
                  className={styles.textarea}
                  value={problems}
                  disabled={saving}
                  placeholder="例如：首次接线脚位接反导致 LED 未点亮…"
                  onChange={(e) => setProblems(e.target.value)}
                  data-testid="exp-draft-problems"
                />
              </div>
              <div>
                <label className={styles.fieldLabel}>尚未解决的问题（可选）</label>
                <textarea
                  className={styles.textarea}
                  value={openQuestions}
                  disabled={saving}
                  placeholder="例如：低功耗模式下 GPIO 浮空电流是否需要上拉…"
                  onChange={(e) => setOpenQuestions(e.target.value)}
                  data-testid="exp-draft-open-questions"
                />
              </div>
            </div>
          )}
        </div>

        {/* 2. 获得的经验（正式经验笔记） */}
        <div className={`${styles.sectionItem}${!saveExperience ? ' ' + styles.sectionItemDim : ''}`}>
          <label className={styles.sectionCheck}>
            <span className={styles.sectionCheckLeft}>
              <input
                type="checkbox"
                checked={saveExperience}
                disabled={saving}
                onChange={(e) => setSaveExperience(e.target.checked)}
                data-testid="exp-draft-toggle-experience"
              />
              <span>获得的经验（确认后保存为正式经验笔记）</span>
            </span>
          </label>
          {saveExperience && (
            <div className={styles.fieldGrid}>
              <div>
                <label className={styles.fieldLabel}>经验标题</label>
                <input
                  type="text"
                  className={styles.input}
                  value={title}
                  disabled={saving}
                  maxLength={120}
                  onChange={(e) => setTitle(e.target.value)}
                  data-testid="exp-draft-title"
                />
              </div>
              <div>
                <label className={styles.fieldLabel}>核心理解（可改写为你自己的表述）</label>
                <textarea
                  className={styles.textarea}
                  value={understanding}
                  disabled={saving}
                  maxLength={2000}
                  onChange={(e) => setUnderstanding(e.target.value)}
                  data-testid="exp-draft-understanding"
                />
              </div>
              <div>
                <label className={styles.fieldLabel}>适用条件（可选）</label>
                <input
                  type="text"
                  className={styles.input}
                  value={conditions}
                  disabled={saving}
                  maxLength={1000}
                  onChange={(e) => setConditions(e.target.value)}
                />
              </div>
              <div>
                <label className={styles.fieldLabel}>未验证部分 / 限制边界（可选）</label>
                <input
                  type="text"
                  className={styles.input}
                  value={limitations}
                  disabled={saving}
                  maxLength={1000}
                  onChange={(e) => setLimitations(e.target.value)}
                  data-testid="exp-draft-limitations"
                />
              </div>
            </div>
          )}
        </div>

        {/* 3. 可选知识关联 */}
        {topics.length > 0 && (
          <div className={`${styles.sectionItem}${!saveRelation ? ' ' + styles.sectionItemDim : ''}`}>
            <label className={styles.sectionCheck}>
              <span className={styles.sectionCheckLeft}>
                <input
                  type="checkbox"
                  checked={saveRelation}
                  disabled={saving}
                  onChange={(e) => setSaveRelation(e.target.checked)}
                  data-testid="exp-draft-toggle-relation"
                />
                <span>可选知识关联（建立一条真实知识关系）</span>
              </span>
            </label>
            {saveRelation && (
              <div className={styles.fieldGrid}>
                <div className={styles.relRow}>
                  <select
                    className={styles.select}
                    style={{ flex: 1, minWidth: 160 }}
                    value={relationTargetRef}
                    disabled={saving}
                    onChange={(e) => setRelationTargetRef(e.target.value)}
                  >
                    {topics.map((t) => (
                      <option key={t.id} value={`topic:${t.id}`}>
                        主题：{t.name}
                      </option>
                    ))}
                  </select>
                  <select
                    className={styles.select}
                    style={{ width: 130 }}
                    value={relationType}
                    disabled={saving}
                    onChange={(e) => setRelationType(e.target.value as 'related' | 'supports')}
                  >
                    <option value="related">相关（related）</option>
                    <option value="supports">支持（supports）</option>
                  </select>
                </div>
                <input
                  type="text"
                  className={styles.input}
                  value={relationBasis}
                  disabled={saving}
                  placeholder="关联依据（简短说明）"
                  onChange={(e) => setRelationBasis(e.target.value)}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {error && (
        <div className={styles.errBox} role="alert">
          {error}
          {needsReorganize && (
            <div style={{ marginTop: 6 }}>
              <Button variant="ghost" disabled={reorganizing} onClick={onReorganize}>
                重新整理
              </Button>
            </div>
          )}
        </div>
      )}

      <div className={styles.footer}>
        <div className={styles.footerGroup}>
          <Button
            variant="ghost"
            disabled={saving || reorganizing}
            onClick={onIgnore}
            data-testid="exp-draft-ignore"
          >
            忽略建议
          </Button>
          <Button
            variant="ghost"
            disabled={saving || reorganizing}
            onClick={onReorganize}
            data-testid="exp-draft-reorganize"
          >
            {reorganizing ? '重新整理中…' : '重新整理'}
          </Button>
        </div>

        <div className={styles.footerGroup}>
          <Button
            variant="ghost"
            disabled={saving || reorganizing}
            onClick={() => void executeSave('selected')}
            data-testid="exp-draft-save-selected"
          >
            {saving ? '保存中…' : '保存已勾选项'}
          </Button>
          <Button
            variant="primary"
            disabled={saving || reorganizing}
            onClick={() => void executeSave('all')}
            data-testid="exp-draft-save-all"
          >
            {saving ? '保存中…' : '全部保存'}
          </Button>
        </div>
      </div>
    </section>
  );
}
