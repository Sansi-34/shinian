// 拾念 V2 · 统一 AI 伙伴能力调用透明化组件（FRONTEND-009A §7 & §10）
// 原则：
// 1. 正在执行状态 100% 来自后端真实事件（POST /api/ai/intent 真实意图响应或具体真实 API 请求生命周期）；
// 2. 普通只读工具调用详情（CompanionResponse.steps）默认折叠，不暴露底层生硬代码名；
// 3. 诚实呈现模型不支持工具调用降级（no_tool_calling）、工具不可用（executionStatus=failed）与等待授权状态。
import { useState } from 'react';
import type { CompanionToolStep } from '../../types';
import Spinner from '../ui/Spinner';
import Pill, { type StatusKind } from '../ui/Pill';
import styles from './CompanionBlocks.module.css';

export type RealStageKind =
  | 'routing'
  | 'reading_topic'
  | 'querying_records'
  | 'finding_resources'
  | 'analyzing_schedule'
  | 'generating_reply'
  | 'generating_plan_draft'
  | 'waiting_confirm';

export const STAGE_TEXT: Record<RealStageKind, string> = {
  routing: '正在理解你的表达…',
  reading_topic: '正在读取主题…',
  querying_records: '正在查询历史记录…',
  finding_resources: '正在查找资料…',
  analyzing_schedule: '正在分析可用时间…',
  generating_reply: '正在生成回应…',
  generating_plan_draft: '正在整理可编辑规划草案…',
  waiting_confirm: '等待用户确认',
};

export function toolHumanLabel(toolId: string): string {
  if (toolId === 'internal.search_captures') return '查询历史念头与记录';
  if (toolId === 'internal.search_experiences') return '查询历史实践经验';
  if (toolId === 'internal.list_topics' || toolId === 'internal.get_topic') return '读取主题信息';
  if (toolId === 'internal.get_plan') return '读取计划版本';
  if (toolId === 'internal.search_memories') return '查询已确认个人记忆';
  if (toolId === 'internal.search_knowledge' || toolId === 'internal.get_related_knowledge') {
    return '查询知识网络关联';
  }
  if (toolId === 'internal.list_schedules') return '分析可用日程时间';
  if (toolId === 'internal.search_resources') return '查找外部资料原文';
  if (toolId === 'internal.web_search') return '实时联网搜索公开资料';
  if (toolId === 'internal.fetch_webpage') return '抓取并读取网页正文';
  if (toolId === 'internal.propose_memory') return '整理候选记忆建议（待你确认）';
  if (toolId === 'internal.propose_plan') return '整理规划草案建议（待你确认）';
  if (toolId.startsWith('mcp.')) {
    const parts = toolId.split('.');
    return `外部工具 · ${parts.slice(2).join('.') || toolId}`;
  }
  return toolId;
}

function isStepSuccess(step: CompanionToolStep): boolean {
  return (
    step.permissionStatus === 'allowed' &&
    (step.executionStatus === 'ok' || step.executionStatus === 'succeeded')
  );
}

function stepStatusMeta(step: CompanionToolStep): { kind: StatusKind; label: string } {
  if (step.permissionStatus !== 'allowed') {
    const waitingAuth =
      step.permissionStatus === 'approval_required' ||
      step.permissionStatus === 'requires_confirmation';
    if (step.errorCode === 'mcp_execution_disabled' || step.permissionStatus === 'mcp_execution_disabled') {
      return { kind: 'partial', label: '当前禁止执行（外部 MCP 已关闭）' };
    }
    if (step.errorCode === 'mcp_external_write_unverified') {
      return { kind: 'partial', label: '当前禁止执行（外部写边界未核验）' };
    }
    if (step.errorCode === 'memory_access_denied') {
      return { kind: 'partial', label: '长期记忆未授权（已拦截）' };
    }
    if (step.errorCode === 'mcp_schema_unsupported') {
      return { kind: 'partial', label: '参数 Schema 含不支持约束（已拦截）' };
    }
    if (step.errorCode === 'mcp_schema_missing') {
      return { kind: 'partial', label: '工具未声明参数 Schema（已拦截）' };
    }
    if (step.errorCode === 'tool_invalid_arguments' || step.errorCode === 'tool_arguments_too_large') {
      return { kind: 'partial', label: '工具参数未通过安全校验（已拦截）' };
    }
    if (step.errorCode === 'data_scope_denied') {
      return { kind: 'partial', label: '超出当前主题范围（已拦截）' };
    }
    if (step.errorCode === 'tool_not_authorized') {
      return { kind: 'partial', label: '不在本轮授权范围（已拦截）' };
    }
    return {
      kind: 'partial',
      label: waitingAuth ? '等待授权确认' : '当前禁止执行（服务端已拦截）',
    };
  }
  if (isStepSuccess(step)) {
    return { kind: 'done', label: '已完成' };
  }
  if (
    step.executionStatus === 'error' ||
    step.executionStatus === 'failed' ||
    step.executionStatus === 'timeout' ||
    step.executionStatus === 'blocked'
  ) {
    return {
      kind: 'fail',
      label: step.executionStatus === 'timeout' ? '工具超时' : '工具不可用',
    };
  }
  return { kind: 'idle', label: step.executionStatus || '未执行' };
}

export default function CompanionToolStatus({
  loading = false,
  stage = 'generating_reply',
  steps = [],
  degraded = 'none',
  waitingConfirmation = false,
  onStop,
}: {
  loading?: boolean;
  stage?: RealStageKind;
  steps?: CompanionToolStep[];
  degraded?: string;
  waitingConfirmation?: boolean;
  onStop?: () => void;
}) {
  const [open, setOpen] = useState(false);

  if (loading) {
    return (
      <div className={styles.toolBar} data-testid="companion-tool-loading">
        <div className={styles.toolRunningRow}>
          <Spinner label={STAGE_TEXT[stage]} />
          {onStop && (
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={onStop}
              data-testid="companion-stop-btn"
            >
              停止
            </button>
          )}
        </div>
      </div>
    );
  }

  const hasSteps = steps.length > 0;
  const hasFailedTool = steps.some((s) => s.permissionStatus === 'allowed' && !isStepSuccess(s));
  const hasUnauthorizedTool = steps.some((s) => s.permissionStatus !== 'allowed');
  const hasDegraded =
    degraded === 'outbound_denied' ||
    degraded === 'no_tool_calling' ||
    degraded === 'invalid_response' ||
    degraded === 'budget';

  if (!hasSteps && !hasDegraded && !waitingConfirmation) {
    return null;
  }

  const succeededCount = steps.filter(isStepSuccess).length;
  const firstLabel = steps[0] ? toolHumanLabel(steps[0].toolId) : '';

  return (
    <div className={styles.toolBar} data-testid="companion-tool-status">
      {waitingConfirmation && (
        <div className={styles.toolRunningRow} data-testid="companion-waiting-confirm">
          <Pill kind="partial">等待用户确认</Pill>
          <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>
            确认前不会修改任何正式业务记录
          </span>
        </div>
      )}

      {hasDegraded && (
        <div className={styles.degradedNotice} role="status" data-testid="companion-degraded-notice">
          <span>
            {degraded === 'outbound_denied'
              ? '本次请求被服务端出站授权门禁拒绝，未向外部模型发送任何内容（0 字节出站），你的记录未被修改。'
              : degraded === 'no_tool_calling'
                ? '当前模型未按结构化工具协议返回（不支持该能力调用），已诚实降级为直接回应，未伪造任何工具结果。'
                : degraded === 'invalid_response'
                  ? '当前模型未返回符合约定的结构化内容，已安全降级处理；你的记录未被修改。'
                  : '本次请求已达受控工具调用轮次上限，以下基于目前已获取的真实资料作答。'}
          </span>
        </div>
      )}

      {hasFailedTool && !open && (
        <div className={styles.degradedNotice} role="status" data-testid="companion-tool-unavailable">
          <span>部分能力工具当前不可用或执行失败，点击下方详情可查看真实状态。</span>
        </div>
      )}

      {hasUnauthorizedTool && !open && (
        <div className={styles.degradedNotice} role="status" data-testid="companion-tool-auth-wait">
          <span>存在未获授权或当前禁止执行的工具请求，服务端已安全拦截；点击下方详情可查看具体状态。</span>
        </div>
      )}

      {hasSteps && (
        <>
          <button
            type="button"
            className={styles.toolToggle}
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            data-testid="companion-tool-toggle"
          >
            <span className={`${styles.arrow} ${open ? styles.arrowOpen : ''}`} aria-hidden="true">
              ▸
            </span>
            <span>
              {steps.length === 1
                ? `已调用能力：${firstLabel}${succeededCount === 1 ? '（已完成）' : ''}`
                : `已调用 ${steps.length} 项能力（${succeededCount} 项已完成）`}
            </span>
          </button>

          {open && (
            <div className={styles.toolDetails} data-testid="companion-tool-details">
              {steps.map((step, idx) => {
                const meta = stepStatusMeta(step);
                return (
                  <div key={`${step.toolId}-${idx}`} className={styles.toolStepRow}>
                    <span className={styles.toolStepName}>{toolHumanLabel(step.toolId)}</span>
                    <span className={styles.toolStepMeta}>
                      <Pill kind={meta.kind}>{meta.label}</Pill>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
