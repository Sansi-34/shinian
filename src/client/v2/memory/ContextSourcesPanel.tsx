// 拾念 · 对话上下文透明化组件（FRONTEND-006 / 009A / 009C-01 / 01B / 01C）
// 严格依据服务端真实 OutboundLedger 与 ContextDisclosure：
// 1. 准确区分：检索候选 / 已授权来源 / 实际发送来源 / 未发送 / 发送结果不确定 / 部分轮次已发送 / 已引用 / 已扣留；
// 2. 禁止根据单个错误码推断整个请求 0 字节出站：Agent 首轮已发、后续轮次被拒必须诚实标注「部分轮次已发送」；
// 3. 连接失败/超时/中断诚实标注「发送结果不确定」，既不谎称已发送也不谎称零外发；
// 4. 上游回包无效但确实已发送（outboundStatus='upstream_error'）时，如实保留真实已发送来源；
// 5. 明确区分 5 类信息范围：长期记忆、当前会话上下文、当前主题信息、历史记录检索、用户主动选中的资料；
// 6. 严禁展示模型私有推理过程（CoT），严禁展示虚假的 AI 理解度或匹配百分比。
import { useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type {
  AgentOutboundRound,
  AgentWithheldContext,
  CitationState,
  CompanionSentItem,
  ContextDisclosureCandidate,
  OutboundWithheld,
  WorkspaceAiReference,
} from '../../types';
import { withReturnTo } from '../ui/ReturnBar';
import styles from './ContextSourcesPanel.module.css';

export type ContextDeliveryState =
  | 'sent'
  | 'denied_not_sent'
  | 'partial_sent'
  | 'uncertain_agent'
  | 'uncertain_transport'
  | 'upstream_error_sent';

export type ContextAuthorizationSummary = {
  /** 1. 长期记忆（memory:* 与主题已确认决定） */
  longTermMemory: 'authorized' | 'disabled_by_user' | 'disabled_by_scene' | 'disabled_global';
  /** 2. 当前会话上下文 */
  sessionContext: 'included';
  /** 3. 当前主题信息（业务状态：计划/实践/未解问题；关闭记忆时不含已确认决定） */
  topicInfo: { attached: boolean; title?: string | null; basicOnly?: boolean };
  /** 4. 历史记录检索 */
  historySearch: 'enabled' | 'not_enabled_for_scene' | 'explicit_only';
  /** 5. 用户主动选中的资料 */
  selectedResourcesCount: number;
  /** 服务端真实场景标识（如 discussion / general / recall / topic_continue） */
  scene?: string | null;
};

export type DroppedCandidateItem = {
  ref: string;
  section: string;
  reason: string;
  title?: string;
};

export function refToHref(
  ref: string | null | undefined,
  explicitHref?: string | null,
  excerptHint?: string | null
): string | null {
  if (!ref && explicitHref) return explicitHref;
  if (!ref) return null;
  const idx = ref.indexOf(':');
  if (idx <= 0) return explicitHref || null;
  const type = ref.slice(0, idx);
  const id = ref.slice(idx + 1);
  if (!id) return explicitHref || null;
  switch (type) {
    case 'capture':
      return `/capture/${id}`;
    case 'experience':
      return `/experience/${id}`;
    case 'attempt':
      return `/attempt/${id}`;
    case 'topic':
      return `/topics/${id}`;
    case 'plan':
      return `/plans/${id}`;
    case 'schedule':
      return `/schedule`;
    case 'conversation':
      return `/?conversation=${encodeURIComponent(id)}`;
    case 'memory':
      return `/memories?focus=${encodeURIComponent(id)}`;
    case 'resource': {
      const snippet = (excerptHint ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 28);
      return snippet
        ? `/resource/${encodeURIComponent(id)}?locate=${encodeURIComponent(snippet)}`
        : `/resource/${encodeURIComponent(id)}`;
    }
    default:
      return explicitHref || null;
  }
}

export function refTypeLabel(ref: string): string {
  const type = ref.split(':')[0];
  switch (type) {
    case 'memory':
      return '相关记忆';
    case 'resource':
      return '外部资料';
    case 'topic':
    case 'topic_state':
      return '当前主题状态';
    case 'plan':
      return '关联计划';
    case 'attempt':
      return '历史实践';
    case 'experience':
      return '历史经验';
    case 'capture':
      return '原始念头';
    case 'schedule':
      return '日程安排';
    case 'conversation':
      return '历史对话';
    default:
      return '个人记录';
  }
}

function basisLabel(basis: WorkspaceAiReference['basis']): string {
  switch (basis) {
    case 'user_confirmed':
      return '已确认保存';
    case 'external':
      return '外部参考原文（非个人经历）';
    case 'model_inference':
      return '模型整理推断（非原始事实）';
    case 'model_observation':
      return '模型整理观察（需核对原文）';
    default:
      return '原始记录';
  }
}

function sectionHumanLabel(section?: string): string {
  switch (section) {
    case 'memory':
      return '长期记忆';
    case 'explicit':
      return '主动选中资料';
    case 'resource':
      return '外部资料';
    case 'topic':
    case 'topic_state':
      return '当前主题状态';
    case 'graph':
      return '知识网络关联';
    case 'record':
      return '历史记录检索';
    default:
      return section ? section : '上下文来源';
  }
}

function ReferenceItem({
  item,
  role = 'cited',
  extraNote,
  onLocateResource,
}: {
  item: WorkspaceAiReference;
  role?: 'cited' | 'sent' | 'candidate';
  extraNote?: string;
  onLocateResource?: (resourceId: string, excerpt: string) => void;
}) {
  const location = useLocation();
  const currentLoc = `${location.pathname}${location.search}`;
  const isMemory = item.ref.startsWith('memory:');
  const isResource = item.ref.startsWith('resource:');
  const isInference = item.basis === 'model_inference';
  const resourceId = isResource ? item.ref.slice('resource:'.length) : null;
  const rawMemoryHref = isMemory ? `/memories?focus=${encodeURIComponent(item.ref.slice(7))}` : null;
  const rawOriginHref = isMemory
    ? refToHref(item.sourceRef ?? null, item.href)
    : refToHref(item.ref, item.href, item.excerpt);
  const memoryEntryHref = rawMemoryHref ? withReturnTo(rawMemoryHref, currentLoc) : null;
  const originRecordHref = rawOriginHref ? withReturnTo(rawOriginHref, currentLoc) : null;
  const primaryHref = originRecordHref || memoryEntryHref;

  const testId =
    role === 'cited'
      ? 'ai-context-source-item'
      : role === 'sent'
        ? 'ai-context-sent-item'
        : 'ai-context-candidate-item';

  const statusText =
    role === 'cited'
      ? basisLabel(item.basis)
      : role === 'sent'
        ? `已发送给模型（未直接引用）${item.section ? ` · ${sectionHumanLabel(item.section)}` : ''}`
        : extraNote || '检索候选（未发送给模型）';

  return (
    <li className={styles.item} data-testid={testId}>
      <div className={styles.itemHead}>
        <span
          className={[
            styles.kindBadge,
            isMemory ? styles.kindMemory : '',
            isResource ? styles.kindResource : '',
            isInference ? styles.kindInference : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {refTypeLabel(item.ref)}
        </span>
        {isResource && resourceId && onLocateResource ? (
          <button
            type="button"
            className={styles.titleLink}
            style={{
              border: 0,
              background: 'transparent',
              padding: 0,
              cursor: 'pointer',
              textAlign: 'left',
            }}
            onClick={() => onLocateResource(resourceId, item.excerpt || '')}
            data-testid="ai-context-source-link"
          >
            {item.title || item.ref}
          </button>
        ) : primaryHref ? (
          <Link to={primaryHref} className={styles.titleLink} data-testid="ai-context-source-link">
            {item.title || item.ref}
          </Link>
        ) : (
          <span className={styles.titlePlain}>{item.title || item.ref}</span>
        )}
        <span className={styles.basisNote}>{statusText}</span>
      </div>
      {item.excerpt && (
        <p className={styles.excerpt}>
          {item.excerpt.length > 220 ? `${item.excerpt.slice(0, 220)}…` : item.excerpt}
        </p>
      )}
      <div className={styles.jumpRow}>
        {isResource && resourceId && onLocateResource ? (
          <button
            type="button"
            className={styles.sourceJump}
            style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer' }}
            onClick={() => onLocateResource(resourceId, item.excerpt || '')}
            data-testid="ai-context-origin-jump"
          >
            定位原文位置 →
          </button>
        ) : (
          originRecordHref && (
            <Link to={originRecordHref} className={styles.sourceJump} data-testid="ai-context-origin-jump">
              {isResource ? '查看资料原文 →' : '打开原始记录 →'}
            </Link>
          )
        )}
        {isMemory && memoryEntryHref && (
          <Link to={memoryEntryHref} className={styles.sourceJumpMuted}>
            在个人记忆中查看
          </Link>
        )}
      </div>
    </li>
  );
}

function roundStatusLabel(status: string): string {
  switch (status) {
    case 'sent':
      return '已发送';
    case 'denied':
      return '门禁拦截（未发送）';
    case 'uncertain':
      return '发送结果不确定';
    case 'upstream_error':
      return '已发送（上游回包无效）';
    case 'not_attempted':
      return '未尝试发送';
    default:
      return status;
  }
}

export default function ContextSourcesPanel({
  citations,
  citationState = null,
  sentSources,
  disclosureCandidates = [],
  rejectedCitations = [],
  candidateSources = [],
  droppedCandidates = [],
  withheldNotes = [],
  agentWithheld = [],
  outboundRounds = [],
  agentMemoryRevoked = false,
  agentTermination = null,
  historyWithheldCount = 0,
  deliveryState = 'sent',
  deliveryNote = null,
  partialSentRounds = null,
  deniedRound = null,
  agentToolCount = 0,
  authorizationSummary = null,
  activeTopic = null,
  memoryUsed,
  scopeNote,
  contextFailed = false,
  hideWhenEmpty = false,
  defaultOpen = false,
  onLocateResource,
}: {
  citations: WorkspaceAiReference[];
  /** MEMORY-001 §09 第 3 态：由后端或调用方提供的引用确定性状态（none / unknown / cited / partially_cited） */
  citationState?: CitationState | null;
  /** 服务端真实允许并序列化进入模型请求的来源清单（仅当 deliveryState='sent' 或 'upstream_error_sent' 时视为实际已发送） */
  sentSources?: CompanionSentItem[];
  /** 后端 disclosure.candidates 原始候选明细（含 sent / dropped / withheld / excluded） */
  disclosureCandidates?: ContextDisclosureCandidate[];
  /** 模型声称引用但未实际发送而被服务端丢弃的引用 ref */
  rejectedCitations?: string[];
  /** 预览或检索到的候选来源（未出现在 sentSources 时绝不冒充已发送） */
  candidateSources?: WorkspaceAiReference[];
  /** 后端因预算或场景未发送的候选条目（含真实原因） */
  droppedCandidates?: DroppedCandidateItem[];
  /** 后端因授权未开启而扣留的条目（如关闭长期记忆时的记忆与主题已确认决定） */
  withheldNotes?: OutboundWithheld[];
  /** Agent 多轮执行期间被撤权或超范围扣留的类别与原因（不含敏感正文） */
  agentWithheld?: AgentWithheldContext[];
  /** Agent 跨轮真实出站账本明细 */
  outboundRounds?: AgentOutboundRound[];
  /** Agent 多轮执行期间是否检测到长期记忆撤权 */
  agentMemoryRevoked?: boolean;
  /** Agent 因撤权或门禁终止的真实码与轮次 */
  agentTermination?: { code: string; round: number } | null;
  /** P0-01A：本次因含记忆派生或缺少服务端来源令牌而被服务端扣留未回传的历史消息条数 */
  historyWithheldCount?: number;
  /** 本次真实传输状态：已发送 / 本轮未发送 / 部分轮次已发送 / 发送结果不确定 / 上游回包无效但已发送 */
  deliveryState?: ContextDeliveryState;
  /** 传输异常、部分发送或门禁拒发的真实说明 */
  deliveryNote?: string | null;
  /** Agent 多轮中在后续拒发前已经发往外部模型的轮次数（如第 2 轮被拒时为 1） */
  partialSentRounds?: number | null;
  /** Agent 多轮中被出站门禁拒绝的轮次号（1-based） */
  deniedRound?: number | null;
  /** Agent 工具路径实际执行的工具次数 */
  agentToolCount?: number;
  /** 5 类信息真实授权与发送范围摘要 */
  authorizationSummary?: ContextAuthorizationSummary | null;
  /** 当前关联的主题上下文 */
  activeTopic?: { id: string; title: string; summary?: string | null } | null;
  memoryUsed?: boolean;
  scopeNote?: string | null;
  contextFailed?: boolean;
  hideWhenEmpty?: boolean;
  defaultOpen?: boolean;
  onLocateResource?: (resourceId: string, excerpt: string) => void;
}) {
  const [open, setOpen] = useState(
    defaultOpen ||
      agentMemoryRevoked ||
      deliveryState === 'denied_not_sent' ||
      deliveryState === 'partial_sent' ||
      deliveryState === 'uncertain_transport' ||
      deliveryState === 'upstream_error_sent'
  );

  const isDenied = deliveryState === 'denied_not_sent';
  const isPartialSent = deliveryState === 'partial_sent';
  const isUpstreamErrorSent = deliveryState === 'upstream_error_sent';
  const isUncertain =
    deliveryState === 'uncertain_agent' || deliveryState === 'uncertain_transport';
  const isConfirmedSent = deliveryState === 'sent' || isUpstreamErrorSent;
  const hasExplicitSentContract = Array.isArray(sentSources);

  // 1) 回答实际引用：只有正常已发送且通过引用核验才展示为已引用
  const verifiedCitations = useMemo(
    () => (deliveryState === 'sent' ? citations : []),
    [deliveryState, citations]
  );

  // 2) 允许发送且实际发送给模型（未直接引用）：门禁拒发或不确定时严格为空，绝不谎报已发送
  const sentNotCited = useMemo<WorkspaceAiReference[]>(() => {
    if (!isConfirmedSent || !sentSources || sentSources.length === 0) return [];
    const citedRefs = new Set(verifiedCitations.map((c) => c.ref));
    const candMap = new Map(candidateSources.map((c) => [c.ref, c]));
    const result: WorkspaceAiReference[] = [];
    const seen = new Set<string>();
    for (const s of sentSources) {
      if (citedRefs.has(s.ref) || seen.has(s.ref)) continue;
      seen.add(s.ref);
      const rich = candMap.get(s.ref);
      result.push({
        ref: s.ref,
        title: s.title || rich?.title || s.ref,
        excerpt: rich?.excerpt || '',
        revision: rich?.revision ?? 0,
        href: rich?.href ?? null,
        basis: (s.basis as WorkspaceAiReference['basis']) || rich?.basis || 'record',
        sourceRef: rich?.sourceRef,
        section: s.section || rich?.section,
      });
    }
    return result;
  }, [isConfirmedSent, sentSources, verifiedCitations, candidateSources]);

  // 3) 未发送 / 仅检索候选（合并 dropped、excluded、拒发拦截项与未发送预览候选）
  const unsentCandidates = useMemo<Array<{ item: WorkspaceAiReference; reason: string }>>(() => {
    const citedRefs = new Set(verifiedCitations.map((c) => c.ref));
    const sentRefs = new Set(isConfirmedSent ? (sentSources ?? []).map((s) => s.ref) : []);
    const candMap = new Map(candidateSources.map((c) => [c.ref, c]));
    const list: Array<{ item: WorkspaceAiReference; reason: string }> = [];
    const seen = new Set<string>();

    // 来自后端 disclosure.candidates 中的 excluded / dropped
    for (const entry of disclosureCandidates) {
      if (entry.status !== 'dropped' && entry.status !== 'excluded') continue;
      if (citedRefs.has(entry.ref) || sentRefs.has(entry.ref) || seen.has(entry.ref)) continue;
      seen.add(entry.ref);
      const rich = candMap.get(entry.ref);
      list.push({
        item: {
          ref: entry.ref,
          title: rich?.title || entry.ref,
          excerpt: rich?.excerpt || '',
          revision: rich?.revision ?? 0,
          href: rich?.href ?? null,
          basis: rich?.basis ?? 'record',
          sourceRef: rich?.sourceRef,
          section: entry.section || rich?.section,
        },
        reason:
          entry.status === 'excluded'
            ? `未发送（已排除：${entry.reason || '不可引用'}）`
            : `未发送（检索候选未入选：${entry.reason || '预算或场景限制'}）`,
      });
    }

    for (const d of droppedCandidates) {
      if (citedRefs.has(d.ref) || sentRefs.has(d.ref) || seen.has(d.ref)) continue;
      seen.add(d.ref);
      const rich = candMap.get(d.ref);
      list.push({
        item: {
          ref: d.ref,
          title: d.title || rich?.title || d.ref,
          excerpt: rich?.excerpt || '',
          revision: rich?.revision ?? 0,
          href: rich?.href ?? null,
          basis: rich?.basis ?? 'record',
          sourceRef: rich?.sourceRef,
          section: d.section || rich?.section,
        },
        reason: `未发送（检索候选：${d.reason || '未入选最终上下文'}）`,
      });
    }

    for (const c of candidateSources) {
      if (citedRefs.has(c.ref) || sentRefs.has(c.ref) || seen.has(c.ref)) continue;
      if (isConfirmedSent && activeTopic && c.ref === `topic:${activeTopic.id}`) continue;
      seen.add(c.ref);
      list.push({
        item: c,
        reason: isDenied
          ? '未发送（本轮在发送前被出站门禁拦截）'
          : isPartialSent
            ? '部分轮次已发送（后续轮次被拒，具体跨轮明细暂缺）'
            : isUncertain
              ? '本地参考候选（发送结果不确定，不代表已发送清单）'
              : hasExplicitSentContract
                ? '未发送（仅预览检索候选）'
                : '检索候选（本次回答未直接引用）',
      });
    }
    return list;
  }, [
    verifiedCitations,
    isConfirmedSent,
    isDenied,
    isPartialSent,
    isUncertain,
    sentSources,
    disclosureCandidates,
    droppedCandidates,
    candidateSources,
    activeTopic,
    hasExplicitSentContract,
  ]);

  // 统计实际发送给模型的各类来源数量（仅在服务端确认已发送时计数，不确定或未发送时不虚报）
  const actualSentAll = useMemo(() => {
    if (!isConfirmedSent) return [];
    const map = new Map<string, { ref: string; section?: string }>();
    if (sentSources && sentSources.length > 0) {
      for (const s of sentSources) map.set(s.ref, { ref: s.ref, section: s.section });
    }
    for (const c of verifiedCitations) {
      if (!map.has(c.ref)) map.set(c.ref, { ref: c.ref, section: c.section });
    }
    return Array.from(map.values());
  }, [isConfirmedSent, sentSources, verifiedCitations]);

  const sentMemoryCount = actualSentAll.filter((x) => x.ref.startsWith('memory:')).length;
  const sentResourceCount = actualSentAll.filter((x) => x.ref.startsWith('resource:')).length;
  const sentHistoryCount = actualSentAll.filter(
    (x) => !x.ref.startsWith('memory:') && !x.ref.startsWith('resource:') && !x.ref.startsWith('topic:')
  ).length;

  // 八态精确计数（全部源自服务端 OutboundLedger / ContextDisclosure 与真实传输状态）
  const sevenStates = useMemo(() => {
    const withheldCount =
      withheldNotes.length +
      agentWithheld.length +
      (historyWithheldCount > 0 ? historyWithheldCount : 0);
    const unsentCount = unsentCandidates.length;
    const authorizedFromCandidates = disclosureCandidates.filter((c) => c.status === 'sent').length;
    const allowedCount = isDenied
      ? 0
      : disclosureCandidates.length > 0
        ? authorizedFromCandidates
        : isConfirmedSent
          ? actualSentAll.length
          : null;
    const actualSentCount = isDenied
      ? 0
      : isConfirmedSent
        ? actualSentAll.length
        : null;
    const citedCount = deliveryState === 'sent' ? verifiedCitations.length : 0;
    const candidateCount =
      disclosureCandidates.length > 0
        ? disclosureCandidates.length + agentWithheld.length
        : new Set([
            ...actualSentAll.map((x) => x.ref),
            ...unsentCandidates.map((x) => x.item.ref),
            ...withheldNotes.map((w) => w.ref),
          ]).size + agentWithheld.length;
    return {
      candidateCount,
      allowedCount,
      actualSentCount,
      citedCount,
      withheldCount,
      unsentCount,
    };
  }, [
    withheldNotes,
    agentWithheld,
    historyWithheldCount,
    unsentCandidates,
    isDenied,
    isConfirmedSent,
    deliveryState,
    actualSentAll,
    verifiedCitations.length,
    disclosureCandidates,
  ]);

  // §07 / MEMORY-001 §09：严格区分「明确引用 / 明确未引用 / 未知（无法确定模型是否实际使用）」
  const resolvedCitationState = useMemo<CitationState>(() => {
    if (isDenied) return 'none';
    if (deliveryState !== 'sent') return 'unknown';
    if (citationState) return citationState;
    if (verifiedCitations.length > 0) {
      return sentNotCited.length > 0 ? 'partially_cited' : 'cited';
    }
    if (actualSentAll.length === 0) return 'none';
    // 模型发送了来源但未返回任何有效引用：
    // 若模型曾声称未发送来源而被服务端拦截，则确认有效引用为 0；
    // 否则无法区分「模型确实未用」与「模型未报告 sourceRefs」，必须标记为 unknown。
    if (rejectedCitations.length > 0) return 'none';
    return 'unknown';
  }, [
    isDenied,
    deliveryState,
    citationState,
    verifiedCitations.length,
    sentNotCited.length,
    actualSentAll.length,
    rejectedCitations.length,
  ]);

  const citationBadgeText = useMemo(() => {
    if (resolvedCitationState === 'unknown') return '未知';
    if (resolvedCitationState === 'none') {
      if (isDenied) return '0（未发送）';
      if (actualSentAll.length === 0) return '0（未发送来源）';
      return '0（确认未引用）';
    }
    return String(sevenStates.citedCount);
  }, [resolvedCitationState, isDenied, actualSentAll.length, sevenStates.citedCount]);

  // 推导 5 类授权范围摘要
  const effectiveAuth = useMemo<ContextAuthorizationSummary | null>(() => {
    if (authorizationSummary) return authorizationSummary;
    if (
      memoryUsed === undefined &&
      !activeTopic &&
      actualSentAll.length === 0 &&
      withheldNotes.length === 0 &&
      historyWithheldCount === 0 &&
      !isDenied &&
      !isPartialSent &&
      !isUncertain &&
      !isUpstreamErrorSent
    ) {
      return null;
    }
    return {
      longTermMemory: memoryUsed === false ? 'disabled_by_user' : 'authorized',
      sessionContext: 'included',
      topicInfo: { attached: Boolean(activeTopic), title: activeTopic?.title ?? null },
      historySearch: sentHistoryCount > 0 ? 'enabled' : 'not_enabled_for_scene',
      selectedResourcesCount: sentResourceCount,
      scene: null,
    };
  }, [
    authorizationSummary,
    memoryUsed,
    activeTopic,
    actualSentAll.length,
    withheldNotes.length,
    historyWithheldCount,
    isDenied,
    isPartialSent,
    isUncertain,
    isUpstreamErrorSent,
    sentHistoryCount,
    sentResourceCount,
  ]);

  const summary = useMemo(() => {
    if (isDenied) {
      return `本轮出站被门禁拦截 · 实际发送 0 项（${sevenStates.unsentCount > 0 ? `${sevenStates.unsentCount} 项候选均未发送` : '该轮未向模型发送'}）`;
    }
    if (isPartialSent) {
      const sentR = partialSentRounds && partialSentRounds > 0 ? partialSentRounds : 1;
      const denyR = deniedRound && deniedRound > sentR ? deniedRound : sentR + 1;
      return `部分轮次已发送 · 前 ${sentR} 轮已向模型发出请求，第 ${denyR} 轮被出站门禁拦截`;
    }
    if (deliveryState === 'uncertain_agent') {
      return `工具多轮调用（已执行 ${agentToolCount} 项）· 发送结果不确定（待服务端聚合来源披露）`;
    }
    if (deliveryState === 'uncertain_transport') {
      return '连接失败或传输中断 · 发送结果不确定（既不宣称已接收，也不承诺零外发）';
    }
    if (isUpstreamErrorSent) {
      return `请求已发送（实际发送 ${actualSentAll.length} 项）· 上游响应格式无效`;
    }
    if (verifiedCitations.length > 0) {
      const memoryCount = verifiedCitations.filter((c) => c.ref.startsWith('memory:')).length;
      const resourceCount = verifiedCitations.filter((c) => c.ref.startsWith('resource:')).length;
      const recordCount = verifiedCitations.length - memoryCount - resourceCount;
      const parts: string[] = [];
      if (resourceCount > 0) parts.push(`${resourceCount} 份外部资料`);
      if (memoryCount > 0) parts.push(`${memoryCount} 条个人记忆`);
      if (recordCount > 0) parts.push(`${recordCount} 条个人记录`);
      const extras: string[] = [];
      if (sentNotCited.length > 0) extras.push(`另实际发送 ${sentNotCited.length} 项未直接引用`);
      if (sevenStates.withheldCount > 0) extras.push(`扣留 ${sevenStates.withheldCount} 项`);
      if (unsentCandidates.length > 0) extras.push(`未发送 ${unsentCandidates.length} 项`);
      return `实际引用 ${parts.join('、')}${extras.length > 0 ? `（${extras.join('；')}）` : ''}`;
    }
    if (sentNotCited.length > 0) {
      const extras: string[] = [];
      if (sevenStates.withheldCount > 0) extras.push(`扣留 ${sevenStates.withheldCount} 项`);
      if (unsentCandidates.length > 0) extras.push(`未发送 ${unsentCandidates.length} 项`);
      const citePart =
        resolvedCitationState === 'unknown'
          ? '回答引用未知'
          : '回答未直接引用';
      return `实际发送 ${sentNotCited.length} 项来源给模型（${citePart}）${extras.length > 0 ? ` · ${extras.join('；')}` : ''}`;
    }
    if (
      unsentCandidates.length > 0 ||
      activeTopic ||
      withheldNotes.length > 0 ||
      agentWithheld.length > 0 ||
      historyWithheldCount > 0 ||
      outboundRounds.length > 0 ||
      agentMemoryRevoked
    ) {
      const parts: string[] = [];
      if (agentMemoryRevoked) parts.push('执行期间检测到长期记忆撤权');
      if (activeTopic) parts.push(`当前主题「${activeTopic.title}」`);
      if (sevenStates.withheldCount > 0) parts.push(`已扣留 ${sevenStates.withheldCount} 项`);
      if (unsentCandidates.length > 0) parts.push(`未发送候选 ${unsentCandidates.length} 项`);
      if (parts.length === 0) {
        parts.push('本次未发送个人记录与长期记忆（查看授权与扣留范围）');
      }
      return parts.join(' · ');
    }
    if (memoryUsed === false && !hideWhenEmpty) {
      return '本次未发送个人记录与长期记忆（长期记忆已关闭 · 查看授权范围）';
    }
    return null;
  }, [
    isDenied,
    isPartialSent,
    isUpstreamErrorSent,
    partialSentRounds,
    deniedRound,
    deliveryState,
    agentToolCount,
    actualSentAll.length,
    verifiedCitations,
    sentNotCited.length,
    resolvedCitationState,
    sevenStates.withheldCount,
    sevenStates.unsentCount,
    unsentCandidates.length,
    activeTopic,
    withheldNotes.length,
    agentWithheld.length,
    historyWithheldCount,
    outboundRounds.length,
    agentMemoryRevoked,
    memoryUsed,
    hideWhenEmpty,
  ]);

  if (contextFailed && !isDenied && !isPartialSent && !isUncertain && !isUpstreamErrorSent) {
    return (
      <div className={styles.wrapQuiet} data-testid="ai-context-sources">
        <span className={styles.errorNote} role="status" data-testid="ai-context-failed">
          上下文检索暂时不可用，本次未附加个人历史记录（未编造任何引用来源）。
        </span>
      </div>
    );
  }

  if (!summary) {
    if (hideWhenEmpty) return null;
    return (
      <div className={styles.wrapQuiet} data-testid="ai-context-sources">
        <span className={styles.quietNote}>
          {memoryUsed === false
            ? '本次未发送个人记忆、历史记录或外部资料（长期记忆已关闭）'
            : '本次未引用个人记忆、历史记录或外部资料'}
          {scopeNote ? ` · ${scopeNote}` : ''}
        </span>
      </div>
    );
  }

  const memoryOff =
    effectiveAuth?.longTermMemory === 'disabled_by_user' ||
    effectiveAuth?.longTermMemory === 'disabled_by_scene' ||
    effectiveAuth?.longTermMemory === 'disabled_global' ||
    memoryUsed === false;

  const partialSentLabel = `部分轮次已发送（前 ${partialSentRounds && partialSentRounds > 0 ? partialSentRounds : 1} 轮已发，第 ${deniedRound && deniedRound > 1 ? deniedRound : 2} 轮被拒）`;

  return (
    <div
      className={styles.wrap}
      data-testid="ai-context-sources"
      data-delivery-state={deliveryState}
      data-citation-state={resolvedCitationState}
    >
      <button
        type="button"
        className={styles.toggle}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="ai-context-sources-toggle"
      >
        <span className={`${styles.arrow} ${open ? styles.arrowOpen : ''}`} aria-hidden="true">
          ▸
        </span>
        <span>{summary}</span>
      </button>

      {open && (
        <div className={styles.body} data-testid="ai-context-sources-list">
          {/* §07 核心三态对比卡片：1. 检索候选 · 2. 实际发送给模型 · 3. 回答中实际引用（含未知态） */}
          <div className={styles.triStateGrid} data-testid="ai-context-tri-state">
            <div className={styles.triStateCard} data-testid="ai-tristate-candidates">
              <span className={styles.triStateStep}>1. 检索候选</span>
              <span className={styles.triStateValue}>{sevenStates.candidateCount} 项</span>
              <span className={styles.triStateHint}>
                {sevenStates.withheldCount > 0 || sevenStates.unsentCount > 0
                  ? `含扣留 ${sevenStates.withheldCount} · 未发送 ${sevenStates.unsentCount}（候选不等于已发送）`
                  : '仅代表检索或点选命中，不代表已发送'}
              </span>
            </div>
            <div
              className={`${styles.triStateCard} ${isUncertain || isPartialSent ? styles.triStateCardWarn : ''}`}
              data-testid="ai-tristate-sent"
            >
              <span className={styles.triStateStep}>2. 实际发送给模型</span>
              <span
                className={`${styles.triStateValue} ${
                  isUncertain || isPartialSent ? styles.triStateValueWarn : ''
                }`}
              >
                {isDenied
                  ? '0 项（已拦截）'
                  : isPartialSent
                    ? `部分轮次已发（前 ${partialSentRounds && partialSentRounds > 0 ? partialSentRounds : 1} 轮）`
                    : sevenStates.actualSentCount === null
                      ? '未知（不确定）'
                      : `${sevenStates.actualSentCount} 项`}
              </span>
              <span className={styles.triStateHint}>
                {isDenied
                  ? '门禁在发送前阻断，本轮零外发'
                  : isPartialSent
                    ? '前序轮次已发往模型且不可撤回，后续轮次被拦截'
                    : isUncertain
                      ? '传输或聚合未确认，既不宣称已收也不承诺零外发'
                      : '仅统计服务端真实出站账本确认发出的来源'}
              </span>
            </div>
            <div
              className={`${styles.triStateCard} ${
                resolvedCitationState === 'unknown' ? styles.triStateCardWarn : ''
              }`}
              data-testid="ai-tristate-cited"
            >
              <span className={styles.triStateStep}>3. 回答中实际引用</span>
              <span
                className={`${styles.triStateValue} ${
                  resolvedCitationState === 'unknown' ? styles.triStateValueWarn : ''
                }`}
              >
                {resolvedCitationState === 'unknown'
                  ? '未知'
                  : resolvedCitationState === 'none'
                    ? '0 项'
                    : `${sevenStates.citedCount} 项`}
              </span>
              <span className={styles.triStateHint}>
                {resolvedCitationState === 'unknown'
                  ? '模型未报告引用明细或发送未确认，不将已发送冒充为已使用'
                  : resolvedCitationState === 'none'
                    ? actualSentAll.length === 0
                      ? '本次未发送任何来源'
                      : '已确认本次回答未有效引用已发送来源'
                    : '仅统计本次实际发送且经核验的引用'}
              </span>
            </div>
          </div>

          {/* 真实出站明细状态栏（保留全部既有 data-testid 契约） */}
          <div
            className={[
              styles.deliveryBar,
              isDenied ? styles.deliveryBarDenied : '',
              isPartialSent ? styles.deliveryBarPartial : '',
              isUncertain ? styles.deliveryBarUncertain : '',
            ]
              .filter(Boolean)
              .join(' ')}
            data-testid="ai-context-seven-states"
          >
            <span
              className={[
                styles.statePill,
                isDenied ? styles.statePillDenied : '',
                isPartialSent ? styles.statePillPartial : '',
                isUncertain ? styles.statePillUncertain : '',
              ]
                .filter(Boolean)
                .join(' ')}
              data-testid="ai-delivery-status-badge"
            >
              {isDenied
                ? '本轮未发送（出站门禁拦截）'
                : isPartialSent
                  ? partialSentLabel
                  : deliveryState === 'uncertain_agent'
                    ? '发送结果不确定（Agent 多轮暂缺聚合账本）'
                    : deliveryState === 'uncertain_transport'
                      ? '发送结果不确定（连接失败或传输中断）'
                      : isUpstreamErrorSent
                        ? '已发送（上游回包无效）'
                        : '服务端已核验真实出站'}
            </span>
            <span className={styles.statePill} data-testid="ai-state-candidates">
              检索候选：{sevenStates.candidateCount}
            </span>
            <span className={styles.statePill} data-testid="ai-state-allowed">
              已授权来源：{sevenStates.allowedCount === null ? '未知' : sevenStates.allowedCount}
            </span>
            <span className={styles.statePill} data-testid="ai-state-sent">
              实际发送：
              {isPartialSent
                ? `部分轮次已发送（前 ${partialSentRounds && partialSentRounds > 0 ? partialSentRounds : 1} 轮）`
                : sevenStates.actualSentCount === null
                  ? '未知'
                  : sevenStates.actualSentCount}
            </span>
            <span
              className={`${styles.statePill} ${
                resolvedCitationState === 'unknown' ? styles.statePillUncertain : ''
              }`}
              data-testid="ai-state-cited"
            >
              已引用：{citationBadgeText}
            </span>
            <span className={styles.statePill} data-testid="ai-state-withheld">
              已扣留：{sevenStates.withheldCount}
            </span>
            <span className={styles.statePill} data-testid="ai-state-unsent">
              未发送：{sevenStates.unsentCount}
            </span>
          </div>

          {deliveryNote && (
            <p className={styles.disclaimer} data-testid="ai-context-delivery-note">
              {deliveryNote}
            </p>
          )}

          {isPartialSent && !deliveryNote && (
            <p className={styles.disclaimer} data-testid="ai-context-delivery-note">
              本次 Agent 对话中，前 {partialSentRounds && partialSentRounds > 0 ? partialSentRounds : 1} 轮模型请求已经实际发往外部模型（已发送数据无法撤回）；第 {deniedRound && deniedRound > 1 ? deniedRound : 2} 轮因出站授权检查未通过被服务端拦截（仅被拒轮次未发送，整个请求并非零出站）。
            </p>
          )}

          {deliveryState === 'uncertain_transport' && !deliveryNote && (
            <p className={styles.disclaimer} data-testid="ai-context-delivery-note">
              本次请求因连接失败、超时或传输中断未能收到上游响应，无法确认外部服务是否已收到本次请求——因此「实际发送」与「回答引用」均标为未知，既不宣称已发送，也不承诺零外发。
            </p>
          )}

          {deliveryState === 'uncertain_agent' && !deliveryNote && (
            <p className={styles.disclaimer} data-testid="ai-context-delivery-note">
              本次对话由受控 Agent 执行了 {agentToolCount} 项工具并将工具结果结构化回灌模型（服务端每轮均已执行出站门禁与审计记账），但当前接口暂未返回跨轮聚合来源清单，因此具体逐条实际发送与引用明细标记为「未知」；下方若有预览候选仅作本地参考，不代表实际发送列表。
            </p>
          )}

          {/* §08 Agent 多轮真实出站与撤权审计记录（来自后端 outboundRounds / agentMemoryRevoked） */}
          {(outboundRounds.length > 0 || agentMemoryRevoked || agentTermination) && (
            <div className={styles.roundsBox} data-testid="ai-context-agent-rounds">
              <div className={styles.sectionTitle} style={{ marginTop: 0 }}>
                多轮 Agent 服务端处理状态
                {agentMemoryRevoked ? ' · 已检测到长期记忆撤权' : ''}
                {agentTermination ? ` · 终止于第 ${agentTermination.round} 轮（${agentTermination.code}）` : ''}
              </div>
              {agentMemoryRevoked && (
                <p className={styles.disclaimer}>
                  执行期间长期记忆授权被撤销：服务端已在后续轮次发送前重新复检并阻断未授权数据；前序已发往模型的轮次数据无法撤回，下方逐轮账本按服务端真实记录展示。
                </p>
              )}
              {outboundRounds.length > 0 && (
                <ul className={styles.roundsList}>
                  {outboundRounds.map((r) => (
                    <li key={`${r.round}-${r.channel}`} className={styles.roundItem}>
                      <span>第 {r.round} 轮</span>
                      <span
                        className={`${styles.roundBadge} ${
                          r.status === 'denied'
                            ? styles.roundBadgeDenied
                            : r.status === 'uncertain'
                              ? styles.roundBadgeUncertain
                              : ''
                        }`}
                      >
                        {roundStatusLabel(r.status)}
                      </span>
                      <span>
                        {r.status === 'sent' || r.status === 'upstream_error'
                          ? `发送引用 ${r.sentRefs.length} 项${r.memorySent || r.memoryDerivedSent ? '（含记忆）' : '（无记忆）'}`
                          : r.deniedCode
                            ? `拦截原因：${r.deniedCode}`
                            : '未确认发送明细'}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* 5 类信息授权与真实发送范围矩阵 */}
          {effectiveAuth && (
            <div className={styles.authMatrix} data-testid="ai-context-auth-matrix">
              <span
                className={`${styles.authChip} ${memoryOff || isDenied ? styles.authChipOff : styles.authChipOn}`}
                data-testid="ai-auth-scope-memory"
              >
                <span className={styles.authChipLabel}>长期记忆：</span>
                <strong>
                  {isDenied
                    ? '本轮门禁拦截 · 未发送'
                    : isPartialSent
                      ? memoryOff || agentMemoryRevoked
                        ? '已撤权 · 后续轮次已阻断（前序轮次不可撤回）'
                        : '已授权 · 部分轮次已发送'
                      : effectiveAuth.longTermMemory === 'disabled_global'
                        ? '账户级全局关闭 · 未发送（含主题已确认决定）'
                        : effectiveAuth.longTermMemory === 'disabled_by_user'
                          ? '本轮已关闭 · 未发送（含主题已确认决定）'
                          : effectiveAuth.longTermMemory === 'disabled_by_scene'
                            ? '本场景未读取 · 未发送'
                            : isUncertain
                              ? '已授权 · 发送结果未知'
                              : sentMemoryCount > 0
                                ? `已授权 · 实际发送 ${sentMemoryCount} 条`
                                : '已授权 · 本次未命中'}
                </strong>
              </span>

              <span
                className={`${styles.authChip} ${isDenied ? styles.authChipOff : styles.authChipOn}`}
                data-testid="ai-auth-scope-session"
              >
                <span className={styles.authChipLabel}>当前会话：</span>
                <strong>
                  {isDenied
                    ? '本轮门禁拦截 · 未发送'
                    : isPartialSent
                      ? `前 ${partialSentRounds && partialSentRounds > 0 ? partialSentRounds : 1} 轮已发 · 第 ${deniedRound && deniedRound > 1 ? deniedRound : 2} 轮被拒`
                      : deliveryState === 'uncertain_transport'
                        ? '发送结果未知（传输中断）'
                        : deliveryState === 'uncertain_agent'
                          ? '参与本轮（见工具步骤）'
                          : '已发送（本轮对话）'}
                </strong>
              </span>

              <span
                className={`${styles.authChip} ${
                  effectiveAuth.topicInfo.attached && !isDenied ? styles.authChipOn : styles.authChipOff
                }`}
                data-testid="ai-auth-scope-topic"
              >
                <span className={styles.authChipLabel}>当前主题信息：</span>
                <strong>
                  {!effectiveAuth.topicInfo.attached
                    ? '未关联'
                    : isDenied
                      ? `已关联「${effectiveAuth.topicInfo.title || activeTopic?.title || '当前主题'}」（本轮未发送）`
                      : deliveryState === 'uncertain_transport'
                        ? `已关联「${effectiveAuth.topicInfo.title || activeTopic?.title || '当前主题'}」（发送结果未知）`
                        : effectiveAuth.topicInfo.basicOnly
                          ? `仅主题基本信息「${effectiveAuth.topicInfo.title || activeTopic?.title || '当前主题'}」（普通聊天不含计划/实践与决定）`
                          : `已关联「${effectiveAuth.topicInfo.title || activeTopic?.title || '当前主题'}」（业务状态${memoryOff ? '，不含已确认决定' : ''}）`}
                </strong>
              </span>

              <span
                className={`${styles.authChip} ${sentHistoryCount > 0 && !isDenied ? styles.authChipOn : styles.authChipOff}`}
                data-testid="ai-auth-scope-history"
              >
                <span className={styles.authChipLabel}>历史记录检索：</span>
                <strong>
                  {isDenied
                    ? '本轮门禁拦截 · 未发送'
                    : isPartialSent
                      ? '部分轮次已参与（后续轮次被拒）'
                      : deliveryState === 'uncertain_transport'
                        ? '发送结果未知'
                        : deliveryState === 'uncertain_agent'
                          ? '由受控工具按需检索（发送结果未知）'
                          : sentHistoryCount > 0
                            ? `实际发送 ${sentHistoryCount} 条`
                            : effectiveAuth.historySearch === 'not_enabled_for_scene'
                              ? '本场景未启用'
                              : effectiveAuth.historySearch === 'explicit_only'
                                ? '仅限手动点选'
                                : '本次未命中'}
                </strong>
              </span>

              <span
                className={`${styles.authChip} ${
                  (sentResourceCount > 0 || effectiveAuth.selectedResourcesCount > 0) && !isDenied
                    ? styles.authChipOn
                    : styles.authChipOff
                }`}
                data-testid="ai-auth-scope-resources"
              >
                <span className={styles.authChipLabel}>主动选中资料：</span>
                <strong>
                  {isDenied
                    ? effectiveAuth.selectedResourcesCount > 0
                      ? `已选 ${effectiveAuth.selectedResourcesCount} 份（本轮未发送）`
                      : '未选择'
                    : deliveryState === 'uncertain_transport'
                      ? effectiveAuth.selectedResourcesCount > 0
                        ? `已选 ${effectiveAuth.selectedResourcesCount} 份（发送结果未知）`
                        : '未选择'
                      : sentResourceCount > 0
                        ? `实际发送 ${sentResourceCount} 份`
                        : effectiveAuth.selectedResourcesCount > 0
                          ? `已选 ${effectiveAuth.selectedResourcesCount} 份`
                          : '未选择'}
                </strong>
              </span>
            </div>
          )}

          {scopeNote && <p className={styles.disclaimer}>{scopeNote}</p>}

          {/* 被授权策略阻断的来源安全披露（仅披露类别与阻断原因，绝不泄露敏感正文） */}
          {(withheldNotes.length > 0 || agentWithheld.length > 0 || historyWithheldCount > 0) && (
            <ul className={styles.withheldList} data-testid="ai-context-withheld-list">
              {withheldNotes.map((w, idx) => (
                <li key={`${w.ref}-${idx}`}>
                  <strong>授权策略阻断（未发送 · {sectionHumanLabel(w.section)}）</strong> · {w.reason}
                </li>
              ))}
              {agentWithheld.map((aw, idx) => (
                <li key={`agent-wh-${aw.round}-${idx}`} data-testid="ai-context-agent-withheld-item">
                  <strong>
                    多轮执行扣留（第 {aw.round} 轮{aw.toolId ? ` · ${aw.toolId}` : ''} · 类别：
                    {aw.categories.join('、') || '未分类'}）
                  </strong>{' '}
                  · {aw.reason}
                </li>
              ))}
              {historyWithheldCount > 0 && (
                <li data-testid="ai-context-history-withheld-item">
                  <strong>服务端扣留历史回传（{historyWithheldCount} 条）</strong> · 含记忆派生内容或缺少服务端可信来源令牌，关闭记忆时已由服务端拦截不回传（界面历史记录仍完整保留）。
                </li>
              )}
            </ul>
          )}

          {rejectedCitations.length > 0 && (
            <p className={styles.disclaimer} data-testid="ai-context-rejected-citations">
              已拦截 {rejectedCitations.length} 条未发送来源的虚假引用声称（不会作为真实引用展示）。
            </p>
          )}

          {activeTopic && (
            <div className={styles.topicBanner} data-testid="ai-context-active-topic">
              <span>
                <span className={styles.kindBadge}>当前主题</span>{' '}
                <strong>{activeTopic.title}</strong>
                {activeTopic.summary ? ` · ${activeTopic.summary}` : ''}
              </span>
              <Link to={`/topics/${encodeURIComponent(activeTopic.id)}`} className={styles.sourceJump}>
                打开主题 →
              </Link>
            </div>
          )}

          {/* 状态 3：回答中实际引用 */}
          {deliveryState === 'sent' && verifiedCitations.length > 0 && (
            <div data-testid="ai-context-cited-section">
              <div className={styles.sectionTitle}>
                状态 3 · 回答中实际引用（已发往模型并经核验被回答引用 · {verifiedCitations.length}）
              </div>
              <ul className={styles.list}>
                {verifiedCitations.map((item) => (
                  <ReferenceItem
                    key={`cite-${item.ref}-${item.revision}`}
                    item={item}
                    role="cited"
                    onLocateResource={onLocateResource}
                  />
                ))}
              </ul>
            </div>
          )}

          {resolvedCitationState === 'unknown' && isConfirmedSent && sentNotCited.length > 0 && (
            <p className={styles.citationUnknownNote} data-testid="ai-context-citation-unknown-note">
              <strong>回答中实际引用：未知</strong> · 上述 {sentNotCited.length} 项来源确认已发送给模型，但本轮模型未返回引用明细（或后端尚未下发 <code>citationState</code>），无法确定模型回答中是否实际使用了这些内容。
            </p>
          )}

          {/* 状态 2：实际发送给模型（未直接引用或引用状态未知） */}
          {isConfirmedSent && sentNotCited.length > 0 && (
            <div className={styles.sentSection} data-testid="ai-context-sent-section">
              <div className={styles.sectionTitle}>
                {isUpstreamErrorSent
                  ? `状态 2 · 实际发送给模型（请求已发出但上游回包无效，引用状态未知 · ${sentNotCited.length}）`
                  : resolvedCitationState === 'unknown'
                    ? `状态 2 · 实际发送给模型（已发送，回答是否实际引用：未知 · ${sentNotCited.length}）`
                    : `状态 2 · 实际发送给模型（已发送，本次回答未直接引用 · ${sentNotCited.length}）`}
              </div>
              <ul className={styles.list}>
                {sentNotCited.map((item) => (
                  <ReferenceItem
                    key={`sent-${item.ref}-${item.revision}`}
                    item={item}
                    role="sent"
                    onLocateResource={onLocateResource}
                  />
                ))}
              </ul>
            </div>
          )}

          {/* 状态 1：检索候选（未发往模型，包含预算裁剪 / 排除 / 拦截候选项） */}
          {unsentCandidates.length > 0 && (
            <div className={styles.candidateSection} data-testid="ai-context-candidates-section">
              <div className={styles.sectionTitle}>
                {isDenied
                  ? `状态 1 · 检索候选（未发送：本轮出站被门禁拦截 · ${unsentCandidates.length}）`
                  : isPartialSent
                    ? `状态 1 · 检索候选参考（部分轮次已发，跨轮逐条明细不冒充为已发 · ${unsentCandidates.length}）`
                    : isUncertain
                      ? `状态 1 · 本地检索候选（发送结果未知，不代表实际发送清单 · ${unsentCandidates.length}）`
                      : `状态 1 · 检索候选（${hasExplicitSentContract ? '未发往模型' : '本次未确认引用'} · ${unsentCandidates.length}）`}
              </div>
              <ul className={styles.list}>
                {unsentCandidates.map(({ item, reason }) => (
                  <ReferenceItem
                    key={`cand-${item.ref}-${item.revision}`}
                    item={item}
                    role="candidate"
                    extraNote={reason}
                    onLocateResource={onLocateResource}
                  />
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
