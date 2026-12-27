/**
 * src/client/v2/diary/DailyDiaryAiDraftSection.tsx
 * 每日成长日记 · 按需 AI 辅助草稿纯受控展示区。
 *
 * 职责边界：
 *  - 仅负责渲染 AI 草稿起草入口、加载与取消态、来源删除失效清洗提醒、三态来源披露与采纳/忽略操作；
 *  - 严格保持草稿与手写正文分离，绝不直接调用网络 API 或修改全局状态。
 */
import { Link } from 'react-router-dom';
import Button from '../ui/Button';
import Spinner from '../ui/Spinner';
import type { DailyAiDraft } from './contracts';
import styles from '../GrowthDiaryV2Page.module.css';

export interface AiDraftDisclosureCounts {
  sentCount: number;
  citedCount: number;
  withheldCount: number;
  droppedCount: number;
}

export interface DailyDiaryAiDraftSectionProps {
  aiDraft: DailyAiDraft | null;
  generatedAtLabel: string | null;
  aiBusy: boolean;
  aiReady?: boolean;
  saving: boolean;
  factCount: number;
  disclosureCounts: AiDraftDisclosureCounts | null;
  onGenerate: () => void;
  onCancel: () => void;
  onAdopt: () => void;
  onDismiss: () => void;
}

export default function DailyDiaryAiDraftSection({
  aiDraft,
  generatedAtLabel,
  aiBusy,
  aiReady,
  saving,
  factCount,
  disclosureCounts,
  onGenerate,
  onCancel,
  onAdopt,
  onDismiss,
}: DailyDiaryAiDraftSectionProps) {
  return (
    <section className={styles.aiDraftSection} aria-label="按需 AI 日记草稿">
      <div className={styles.sectionRuleHead}>
        <div className={styles.sectionTitleGroup}>
          <span className={`${styles.epBar} ${styles.epBarAi}`} aria-hidden="true" />
          <h2>AI 辅助草稿</h2>
          <span className={styles.epBadgeAi}>AI 草稿 · 可选</span>
        </div>
        <div className={styles.inlineBtnRow}>
          {aiBusy ? (
            <button type="button" className={styles.textAction} onClick={onCancel}>
              取消生成
            </button>
          ) : (
            <>
              <button
                type="button"
                className={styles.quietBtn}
                disabled={factCount === 0 || aiReady === false}
                onClick={onGenerate}
                title={
                  aiReady === false
                    ? '尚未配置或启用 AI 模型，或当前处于离线模式'
                    : factCount === 0
                      ? '当天没有真实记录，AI 不会凭空起草'
                      : '基于当天真实记录按需生成可溯源草稿'
                }
              >
                {aiDraft && !aiDraft.dismissed ? '重新起草 AI 草稿' : '基于当日记录起草 AI 草稿'}
              </button>
              {aiReady === false && (
                <span className={styles.mutedCount}>
                  未配置 AI · <Link to="/settings?section=ai" className={styles.textAction}>去设置</Link>
                </span>
              )}
            </>
          )}
        </div>
      </div>

      {aiBusy && (
        <div className={styles.loadingInline}>
          <Spinner />
          <span>正在依据当日真实记录起草（不会自动改写你的正文）…</span>
        </div>
      )}

      {!aiBusy && aiDraft?.invalidated && (
        <div className={styles.invalidatedBox} role="alert">
          <strong>AI 派生草稿已失效并撤下</strong>
          <p>
            {aiDraft.invalidReason ||
              '所依据的原始记录已被删除，已失效的 AI 派生摘录不再展示。'}
          </p>
        </div>
      )}

      {!aiBusy &&
        aiDraft &&
        !aiDraft.invalidated &&
        !aiDraft.dismissed && (
          <div className={styles.aiDraftBody}>
            <div className={styles.aiDraftMeta}>
              <span>
                明确标注：以下内容为 <strong>AI 基于 {aiDraft.sourceRefs.length} 条真实来源生成的草稿</strong>
                （{aiDraft.modelLabel}{generatedAtLabel ? ` · ${generatedAtLabel}` : ''}），未经你编辑确认前不属于正式日记。
                {disclosureCounts && (
                  <>
                    {' '}· 实际发送 {disclosureCounts.sentCount} 条、直接引用 {disclosureCounts.citedCount} 条
                    {disclosureCounts.withheldCount > 0 ? `、扣留 ${disclosureCounts.withheldCount} 条未授权记忆` : ''}
                    {disclosureCounts.droppedCount > 0 ? `、预算裁剪 ${disclosureCounts.droppedCount} 条` : ''}
                  </>
                )}
              </span>
            </div>

            {aiDraft.summaryText && (
              <p className={styles.aiDraftOverview}>{aiDraft.summaryText}</p>
            )}

            {aiDraft.bullets.length > 0 && (
              <ul className={styles.aiBulletList}>
                {aiDraft.bullets.map((b, idx) => (
                  <li key={idx}>
                    <span className={styles.aiBasisTag} data-basis={b.basis}>
                      {b.basis === 'observation' ? '来源观察' : 'AI 推断'}
                    </span>
                    <span>{b.text}</span>
                  </li>
                ))}
              </ul>
            )}

            {aiDraft.uncertainties.length > 0 && (
              <div className={styles.aiUncertaintyBox}>
                <span>记录不足或待你亲自判断：</span>
                {aiDraft.uncertainties.join('；')}
              </div>
            )}

            <div className={styles.aiDraftActions}>
              <Button onClick={onAdopt}>载入正文并由我修改</Button>
              <button
                type="button"
                className={styles.mutedAction}
                disabled={saving}
                onClick={onDismiss}
              >
                忽略此草稿
              </button>
              {aiDraft.reviewId && (
                <Link to={`/review/${aiDraft.reviewId}`} className={styles.sourceAnchor}>
                  查看完整回顾来源 →
                </Link>
              )}
            </div>
          </div>
        )}

      {!aiBusy && (!aiDraft || aiDraft.dismissed) && (
        <p className={styles.quietEmpty}>
          默认不自动生成 AI 草稿。你可以只浏览当日真实事件或完全手写；需要整理线索时，再手动点击右上角起草。
        </p>
      )}
    </section>
  );
}
