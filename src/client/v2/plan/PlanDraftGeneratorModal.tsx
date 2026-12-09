// 拾念 V2 · 发起「与 AI 共同规划」生成弹窗
// 适用于：主题工作空间、规划页、正式计划详情页（生成调整建议）
// 完整处理：未配置/停用 AI 降级态（直达 /settings/ai 或切换手动新建计划）、生成中取消、错误提示。
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import type { AiConfig, PlanDraft } from '../../types';
import { getAiConfigStatus, newOperationId, workspacePlanErrorText } from '../../types';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Spinner from '../ui/Spinner';
import styles from './PlanConfirmSheet.module.css';

export type PlanDraftGeneratorModalProps = {
  open: boolean;
  onClose: () => void;
  topicId?: string | null;
  topicName?: string | null;
  targetPlanId?: string;
  targetPlanTitle?: string;
  defaultPrompt?: string;
  onDraftGenerated: (draft: PlanDraft) => void;
  onSwitchManual?: () => void;
};

export default function PlanDraftGeneratorModal({
  open,
  onClose,
  topicId = null,
  topicName = null,
  targetPlanId,
  targetPlanTitle,
  defaultPrompt = '',
  onDraftGenerated,
  onSwitchManual,
}: PlanDraftGeneratorModalProps) {
  const [prompt, setPrompt] = useState(defaultPrompt);
  const [aiConfig, setAiConfig] = useState<AiConfig | null | undefined>(undefined);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    setPrompt(defaultPrompt);
    setError(null);
    setGenerating(false);
    let alive = true;
    api
      .getAiSettings()
      .then((res) => {
        if (alive) setAiConfig(res.config ?? null);
      })
      .catch(() => {
        if (alive) setAiConfig(null);
      });
    return () => {
      alive = false;
      abortRef.current?.abort();
    };
  }, [open, defaultPrompt]);

  const aiStatus = aiConfig === undefined ? 'loading' : getAiConfigStatus(aiConfig);
  const aiUnavailable = aiStatus === 'unconfigured' || aiStatus === 'disabled';

  async function handleGenerate() {
    const trimmed = prompt.trim();
    if (!trimmed || generating) return;
    setGenerating(true);
    setError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await api.generatePlanDraft(
        {
          prompt: trimmed,
          topicId: topicId ?? undefined,
          targetPlanId,
          operationId: newOperationId(),
        },
        controller.signal
      );
      if (!res.draft) {
        if (res.questions && res.questions.length > 0) {
          setError(`AI 需要补充说明后再生成草案：${res.questions.join('；')}`);
        } else {
          setError('AI 暂未生成完整草案，请补充更明确的目标或重试。');
        }
        return;
      }
      onDraftGenerated(res.draft);
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') {
        setError('已取消本次规划草案生成。');
      } else if (e instanceof ApiError) {
        setError(
          workspacePlanErrorText(e.body?.error, e.body?.message || '生成规划草案失败，请重试。')
        );
      } else {
        setError('网络异常，未能生成草案，请重试或改为手动创建。');
      }
    } finally {
      setGenerating(false);
      abortRef.current = null;
    }
  }

  return (
    <Modal
      open={open}
      title={targetPlanId ? '请 AI 给计划调整建议' : '与 AI 共同规划'}
      width={520}
      onClose={() => {
        abortRef.current?.abort();
        onClose();
      }}
      footer={
        <div className={styles.footerActions}>
          {onSwitchManual && !targetPlanId && (
            <Button
              variant="ghost"
              disabled={generating}
              onClick={() => {
                onClose();
                onSwitchManual();
              }}
            >
              改为手动创建
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={() => {
              abortRef.current?.abort();
              onClose();
            }}
          >
            {generating ? '取消生成' : '关闭'}
          </Button>
          {!aiUnavailable && (
            <Button
              variant="primary"
              disabled={generating || !prompt.trim() || aiStatus === 'loading'}
              onClick={() => void handleGenerate()}
              data-testid="plan-generate-submit"
            >
              {generating ? '正在整理草案…' : '生成可编辑草案'}
            </Button>
          )}
        </div>
      }
    >
      <div className={styles.wrap}>
        {(topicName || targetPlanTitle) && (
          <div className={styles.summaryBox}>
            <div className={styles.summaryMeta}>
              {topicName && <span>围绕主题：{topicName}</span>}
              {targetPlanTitle && <span>调整计划：《{targetPlanTitle}》</span>}
            </div>
          </div>
        )}

        {aiUnavailable ? (
          <div className={styles.conflictBox}>
            <div>
              {aiStatus === 'disabled'
                ? '当前 AI 模型处于停用状态，无法生成规划草案。'
                : '尚未配置 AI 模型，配置后即可与 AI 一起梳理目标与步骤草案。'}
            </div>
            <div className={styles.conflictActions}>
              <Link to="/settings/ai" className="v2-miniBtn" onClick={onClose}>
                前往 AI 模型设置 →
              </Link>
              {onSwitchManual && !targetPlanId && (
                <Button
                  variant="primary"
                  onClick={() => {
                    onClose();
                    onSwitchManual();
                  }}
                >
                  直接手动新建计划
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className={styles.section}>
            <label className={styles.sectionLabel} htmlFor="plan-gen-prompt">
              {targetPlanId ? '说说你现在卡在哪里，或希望怎样调整这份计划' : '说说你想推进的目标、节奏或限制条件'}
            </label>
            <textarea
              id="plan-gen-prompt"
              className="v2-textarea"
              rows={4}
              maxLength={4000}
              disabled={generating}
              value={prompt}
              placeholder={
                targetPlanId
                  ? '例如：最近工作日只有 30 分钟，想把第 2、3 步拆小一点，去掉暂时不紧急的部分…'
                  : '例如：我想两周内把个人播客最小流程跑通，每周只能抽出 3 小时，先不折腾复杂设备…'
              }
              onChange={(e) => {
                setPrompt(e.target.value);
                setError(null);
              }}
              data-testid="plan-generate-prompt"
            />
            <p className={styles.hint}>
              AI 只会生成<strong>可编辑草案</strong>，不会自动创建正式计划、实践结果或日程；你可以自由修改并逐条决定接受与否。
            </p>
          </div>
        )}

        {generating && (
          <div className="v2-loading" role="status">
            <Spinner /> 正在结合上下文整理结构化步骤草案…
          </div>
        )}

        {error && (
          <div className={styles.errorBox} role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
