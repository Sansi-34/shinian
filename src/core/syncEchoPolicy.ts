/**
 * SHINIAN-ARCH-001I.1 · 同步回声/并发/隐私裁决纯策略模块（core 层，零 DB 依赖）。
 *
 * 严格区分四个概念：
 *  1. 本地基准版本（Local Base Revision）：本地开始未推编辑前所基于的已确认版本；
 *  2. 最后确认的远端版本（Last Confirmed Remote State）：上次 Pull 落库或 Push 确认的 (op, revision, sha256)；
 *  3. 自己回声（Self-Echo）：远端快照与持久化确认基线（acked）或在途推送凭证（pending_push）的
 *     (op, revision, sha256) 逐项精确匹配；
 *  4. 真实并发（True Concurrency）与证据不足（Insufficient Evidence）：
 *     既不等于本地当前行、又无法以持久化哈希确证为自己回声 → 严禁凭时间戳或更大 revision 判胜，
 *     必须保全两端版本并产生用户可追踪记录，同时遵守 B2 隐私清洗红线。
 */

import { createHash } from 'node:crypto';

export type SyncEntityKind =
  | 'capture'
  | 'experience_note'
  | 'topic'
  | 'topic_member'
  | 'attempt'
  | 'schedule'
  | 'diary'
  | 'memory';

export const SYNC_ENTITY_KINDS: readonly SyncEntityKind[] = [
  'capture',
  'experience_note',
  'topic',
  'topic_member',
  'attempt',
  'schedule',
  'diary',
  'memory',
] as const;

export interface EntityBaselineSnapshot {
  readonly serverUrl: string;
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly ackedOp: 'upsert' | 'delete' | null;
  readonly ackedRevision: number | null;
  readonly ackedHash: string | null;
  readonly ackedLocalSeq: number | null;
  readonly ackedAt: number | null;
  readonly pendingPushOp: 'upsert' | 'delete' | null;
  readonly pendingPushRevision: number | null;
  readonly pendingPushHash: string | null;
  readonly pendingPushSeq: number | null;
  readonly pendingPushAt: number | null;
}

export interface DirtyLocalSnapshot {
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly latestOp: 'upsert' | 'delete';
  readonly maxSeq: number;
  readonly firstRevision: number;
  readonly latestRevision: number;
}

function normalizeSyncValue(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

/** 按白名单固定列序计算单向 SHA-256 摘要（与对象键顺序无关，已排除敏感列与 diary.ai_draft_json）。 */
export function hashSyncRow(columns: readonly string[], data: Record<string, unknown>): string {
  const ordered = columns.map((col) => normalizeSyncValue(data[col]));
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

/** 逐列比较两份同步实体行是否完全等价。 */
export function isSameSyncRow(
  columns: readonly string[],
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  for (const col of columns) {
    if (normalizeSyncValue(a[col]) !== normalizeSyncValue(b[col])) return false;
  }
  return true;
}

// 旧端可能把未确认 AI 草稿误写入正文。它与用户单独书写的反思必须分开处理。
export function isGeneratedDiary(row: Record<string, unknown>): boolean {
  return row.origin === 'ai_draft' && row.status === 'draft_generated';
}

export function hasDiaryWriting(row: Record<string, unknown>): boolean {
  return String(row.user_reflection ?? '').trim().length > 0
    || (!isGeneratedDiary(row) && row.status !== 'dismissed' && String(row.body_markdown ?? '').trim().length > 0);
}

/** B2 隐私清洗状态：已被 0032 触发器清洗的未确认纯 AI 日记草稿（正文与反思均空且来源失效）。 */
export function isScrubbedAiDiaryRow(row: Record<string, unknown> | null | undefined): boolean {
  if (!row) return false;
  return (
    isGeneratedDiary(row)
    && Number(row.has_stale_sources ?? 0) === 1
    && String(row.body_markdown ?? '').trim() === ''
    && String(row.user_reflection ?? '').trim() === ''
  );
}

// 对端可能已把未确认的正文投影为空串。仍需识别未清洗的草稿，避免其覆盖已清洗版本。
// 含手写反思时保留独立的用户内容，不应按纯草稿忽略。
export function isUnconfirmedAiDiary(row: Record<string, unknown> | null | undefined): boolean {
  return Boolean(row && isGeneratedDiary(row) && !isScrubbedAiDiaryRow(row)
    && String(row.user_reflection ?? '').trim() === '');
}

export type DirtyPullUpsertDecision =
  | { readonly kind: 'privacy-preserve-scrubbed' }
  | { readonly kind: 'converged'; readonly promotedFromPending: boolean }
  | { readonly kind: 'self-echo'; readonly promotedFromPending: boolean }
  | { readonly kind: 'remote-over-local-delete'; readonly reason: string }
  | { readonly kind: 'conflict-insufficient-evidence'; readonly reason: string }
  | { readonly kind: 'conflict-true-concurrent'; readonly reason: string };

/** 边界二核心裁决：Pull 收到 `op='upsert'` 且本地该实体有未推修改（dirty）时的确定性分类。 */
export function classifyDirtyPullUpsert(params: {
  entityType: SyncEntityKind;
  localRow: Record<string, unknown> | null;
  localHash: string | null;
  remoteData: Record<string, unknown>;
  remoteRevision: number;
  remoteHash: string;
  dirty: DirtyLocalSnapshot;
  baseline: EntityBaselineSnapshot | null;
}): DirtyPullUpsertDecision {
  const { entityType, localRow, localHash, remoteData, remoteRevision, remoteHash, dirty, baseline } = params;

  if (entityType === 'diary' && isScrubbedAiDiaryRow(localRow) && isUnconfirmedAiDiary(remoteData)) {
    return { kind: 'privacy-preserve-scrubbed' };
  }

  const matchAcked =
    baseline?.ackedOp === 'upsert'
    && baseline.ackedRevision === remoteRevision
    && baseline.ackedHash === remoteHash;
  const matchPending =
    baseline?.pendingPushOp === 'upsert'
    && baseline.pendingPushRevision === remoteRevision
    && baseline.pendingPushHash === remoteHash;

  if (localRow !== null && localHash === remoteHash) {
    return { kind: 'converged', promotedFromPending: !matchAcked && matchPending };
  }
  if (matchAcked || matchPending) {
    return { kind: 'self-echo', promotedFromPending: !matchAcked && matchPending };
  }
  if (dirty.latestOp === 'delete' || localRow === null) {
    return {
      kind: 'remote-over-local-delete',
      reason:
        `本机已删除该记录，但远端存在并发新版本（v${remoteRevision}，与本机上次同步基线不符），`
        + '已保留远端新版并登记冲突，避免销毁另一设备的修改；如需删除请在核对后再次删除。',
    };
  }

  const hasBaselineEvidence =
    (baseline?.ackedOp !== null && baseline?.ackedOp !== undefined)
    || (baseline?.pendingPushOp !== null && baseline?.pendingPushOp !== undefined);
  if (!hasBaselineEvidence) {
    return {
      kind: 'conflict-insufficient-evidence',
      reason:
        '拉取云端快照时本机存在未推送修改，但缺少已确认远端基线（无法证明远端快照是自己回声还是并发修改），'
        + '已保全两端版本并另存冲突副本，避免静默覆盖。',
    };
  }

  return {
    kind: 'conflict-true-concurrent',
    reason:
      '拉取云端更新时检测到双端真实并发修改（远端快照已偏离上次确认基线且与本机未推修改不同），'
      + '已保留云端版并将本机版本完整另存为冲突副本。',
  };
}

/** 边界三服务端判定：`applyClientPush` 的并发冲突与隐私清洗冲突校验。 */
export function isRealPushContentConflict(params: {
  entityType: SyncEntityKind;
  columns: readonly string[];
  revCol: string | null;
  remoteRow: Record<string, unknown>;
  incomingOp: 'upsert' | 'delete';
  incomingRow: Record<string, unknown> | null;
  incomingBaseRevision: number | null;
  incomingBaseHash: string | null;
}): { conflict: boolean; reason?: string } {
  const { entityType, columns, revCol, remoteRow, incomingOp, incomingRow, incomingBaseRevision, incomingBaseHash } = params;
  const remoteRev = revCol ? (Number(remoteRow[revCol]) || 1) : 1;

  if (incomingOp === 'delete') {
    if (incomingBaseRevision === null && incomingBaseHash === null) return { conflict: false };
    if (revCol && incomingBaseRevision !== null && incomingBaseRevision < remoteRev) {
      return {
        conflict: true,
        reason: '云端记录已被其他设备更新，本机旧删除未直接覆盖远端新版，请核对后决定是否删除。',
      };
    }
    if (incomingBaseHash !== null && incomingBaseHash !== hashSyncRow(columns, remoteRow)) {
      return {
        conflict: true,
        reason: '云端记录内容已偏离本机删除前所见基线，已保留云端新版避免误删并发修改。',
      };
    }
    return { conflict: false };
  }

  if (!incomingRow) return { conflict: false };
  if (isSameSyncRow(columns, remoteRow, incomingRow)) return { conflict: false };

  if (entityType === 'diary' && isScrubbedAiDiaryRow(remoteRow) && isUnconfirmedAiDiary(incomingRow)) {
    return {
      conflict: true,
      reason: '云端日记草稿因原始来源已删除而完成隐私清洗，已保留清洗状态并拒绝恢复旧 AI 草稿正文。',
    };
  }

  if (revCol && incomingBaseRevision !== null && incomingBaseRevision < remoteRev) {
    return {
      conflict: true,
      reason: '云端记录已被其他设备更新，为防覆盖已返回云端最新版并请本机保留冲突副本。',
    };
  }
  if (incomingBaseHash !== null && incomingBaseHash !== hashSyncRow(columns, remoteRow)) {
    return {
      conflict: true,
      reason: '云端记录内容已偏离本机编辑前的确认基线（同版本并发或内容变化），已保留云端最新版并请本机保留冲突副本。',
    };
  }
  return { conflict: false };
}

export interface RemoteChangelogSummary {
  readonly seq: number;
  readonly op: 'upsert' | 'delete';
  readonly revision: number;
  readonly updatedAt: number;
}

export type MissingRemotePushDecision =
  | { readonly kind: 'allow-create' }
  | { readonly kind: 'conflict-remote-deleted'; readonly remoteRevision: number; readonly reason: string }
  | { readonly kind: 'conflict-insufficient-evidence'; readonly remoteRevision: number; readonly reason: string };

/**
 * 边界三（ARCH-001I.1.1）：服务端事务内判定 `remoteExisting === null && op === 'upsert'`。
 *
 * 严格区分四类情形（禁止仅凭 `baseRevision > 0` 判为已删）：
 *  1. 服务端有确凿 `delete` 墓碑 + 客户端带有旧版本基线信号（`baseHash`、`baseRevision > 0` 或旧客户端 `revision > 1`）
 *     → `conflict-remote-deleted`（拒绝复活原 ID，保留远端删除并以可追踪冲突收敛）；
 *  2. 服务端无现行行且无 `delete` 墓碑，但存在强反证：
 *     - 客户端持有针对当前服务器持久化确认的 `baseHash`（证明远端曾存在该行，现已消失且日志已压缩或被重置），或
 *     - 服务端变更日志曾存在该实体的历史记录，或服务端变更日志已压缩且省略 `baseHash` 的客户端声明 `baseRevision > 0`
 *     → `conflict-insufficient-evidence`（拒绝静默复活，安全保留本地版本并明确报告）；
 *  3. 合法首次创建（新记录 `baseRevision=0/null, baseHash=null`）或空库首次同步（服务端无压缩历史且客户端无 `baseHash`）
 *     → `allow-create`。
 */
export function classifyPushUpsertAgainstMissingRemote(params: {
  latestLog: RemoteChangelogSummary | null;
  changelogCompacted: boolean;
  incomingBaseRevision: number | null;
  incomingBaseHash: string | null;
  incomingRevision: number | null;
}): MissingRemotePushDecision {
  const { latestLog, changelogCompacted, incomingBaseRevision, incomingBaseHash, incomingRevision } = params;
  const hasBaseHash = incomingBaseHash !== null;
  const hasPositiveBaseRev = incomingBaseRevision !== null && incomingBaseRevision > 0;
  const hasLegacyRevisionEdit =
    incomingBaseRevision === null
    && incomingBaseHash === null
    && incomingRevision !== null
    && incomingRevision > 1;
  const hasPriorVersionSignal = hasBaseHash || hasPositiveBaseRev || hasLegacyRevisionEdit;

  if (latestLog?.op === 'delete') {
    if (hasPriorVersionSignal) {
      return {
        kind: 'conflict-remote-deleted',
        remoteRevision: latestLog.revision,
        reason:
          `云端已删除该记录（删除墓碑版本 v${latestLog.revision}），`
          + '为避免旧基线更新静默复活已删除内容，已保留云端删除并请本机保全冲突副本。',
      };
    }
    return { kind: 'allow-create' };
  }

  if (latestLog !== null && hasPriorVersionSignal) {
    return {
      kind: 'conflict-insufficient-evidence',
      remoteRevision: latestLog.revision,
      reason:
        '云端主表不存在该记录，但变更历史曾出现过该实体且缺少明确删除墓碑（证据不足），'
        + '已拒绝静默复活原记录并请本机安全保留本地版本与冲突记录。',
    };
  }

  if (hasBaseHash) {
    return {
      kind: 'conflict-insufficient-evidence',
      remoteRevision: 0,
      reason:
        '云端不存在该记录且缺少删除历史（可能已删除且变更日志已压缩，或远端数据已重置），'
        + '证据不足无法直接写入，已拒绝静默复活并请本机安全保留本地版本与冲突记录。',
    };
  }

  if (changelogCompacted && hasPositiveBaseRev) {
    return {
      kind: 'conflict-insufficient-evidence',
      remoteRevision: 0,
      reason:
        '云端不存在该记录且远端变更日志已压缩（无法核实是否已被删除），'
        + '证据不足无法直接写入旧版本编辑，已拒绝静默复活并请本机安全保留本地版本与冲突记录。',
    };
  }

  return { kind: 'allow-create' };
}

export type ConflictCopyKind = 'content' | 'remote-deleted' | 'remote-missing';

function decorateConflictSummary(baseSummary: string, kind: ConflictCopyKind | undefined, reason: string): string {
  if (kind === 'remote-missing') {
    return `${baseSummary}（远端缺失且缺少删除历史，证据不足已拒绝复活：${reason}）`;
  }
  if (kind === 'remote-deleted') {
    return `${baseSummary}（远端已删除，已保留删除并保全本地未推内容）`;
  }
  return baseSummary;
}

/** 构造用户可追踪的冲突副本正文与摘要；对未确认纯 AI 日记草稿严禁产出含正文副本。 */
export function buildConflictCopyDocument(params: {
  entityType: SyncEntityKind;
  entityId: string;
  localData: Record<string, unknown>;
  localRevision: number;
  remoteRevision: number;
  reason: string;
  skipCopy?: boolean;
  conflictKind?: ConflictCopyKind;
}): { copyBody: string | null; summary: string } {
  if (params.skipCopy) {
    return { copyBody: null, summary: decorateConflictSummary(params.reason, params.conflictKind, params.reason) };
  }

  const wrap = (copyBody: string | null, baseSummary: string) => ({
    copyBody,
    summary: decorateConflictSummary(baseSummary, params.conflictKind, params.reason),
  });

  if (params.entityType === 'capture') {
    const rawText = String(params.localData.raw_text ?? '').trim();
    if (!rawText) return wrap(null, params.reason);
    const title = rawText.split(/\r?\n/)[0]?.replace(/^#+\s*/, '').slice(0, 48) || params.entityId;
    return wrap(
      `# [同步冲突副本] ${title}\n\n`
        + `> 说明：本机在离线或并发状态下修改了笔记 \`${params.entityId}\`（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}）。`
        + `原因：${params.reason}\n\n---\n\n${rawText}`,
      `笔记「${title}」双端冲突，已将本地改动保全为独立副本`,
    );
  }

  if (params.entityType === 'diary') {
    const body = isGeneratedDiary(params.localData) ? '' : String(params.localData.body_markdown ?? '').trim();
    const reflection = String(params.localData.user_reflection ?? '').trim();
    const periodKey = String(params.localData.period_key ?? params.entityId);
    if (!body && !reflection) return wrap(null, params.reason);
    return wrap(
      `# [同步冲突副本] 成长日记 ${periodKey}\n\n`
        + `> 说明：日记 ${periodKey} 双端冲突（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}）：${params.reason}\n\n---\n\n${body}`
        + (reflection ? `\n\n## 本机个人反思\n\n${reflection}` : ''),
      `成长日记 ${periodKey} 双端冲突，本地版本已另存为副本`,
    );
  }

  if (params.entityType === 'attempt') {
    const step = String(params.localData.step ?? '').trim() || params.entityId;
    const state = String(params.localData.state ?? 'unknown');
    const outcome = params.localData.outcome ? String(params.localData.outcome) : '（未填）';
    const resultText = String(params.localData.result_text ?? '').trim();
    const actionDesc = String(params.localData.action_description ?? '').trim();
    const problems = String(params.localData.problems ?? '').trim();
    const openQuestions = String(params.localData.open_questions ?? '').trim();
    const followUp = String(params.localData.follow_up ?? '').trim();
    const sourceUrl = String(params.localData.source_url ?? '').trim();
    const title = step.split(/\r?\n/)[0]?.slice(0, 48) || params.entityId;
    const sections = [
      `# [同步冲突副本] 实践：${title}`,
      '',
      `> 说明：实践记录 \`${params.entityId}\`（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}）：${params.reason}`,
      '',
      `- 实践步骤：${step}`,
      `- 本地状态：${state}`,
      `- 实践结论：${outcome}`,
    ];
    if (sourceUrl) sections.push(`- 来源链接：${sourceUrl}`);
    sections.push('', '---', '', '## 本机结果备注', '', resultText || '（本机未填写结果备注）');
    if (actionDesc) sections.push('', '## 行动描述', '', actionDesc);
    if (problems) sections.push('', '## 遇到的问题', '', problems);
    if (openQuestions) sections.push('', '## 开放问题', '', openQuestions);
    if (followUp) sections.push('', '## 后续跟进', '', followUp);
    return wrap(
      sections.join('\n'),
      `实践「${title}」同步冲突（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}），本地修改已保全为副本`,
    );
  }

  if (params.entityType === 'topic') {
    const title = String(params.localData.title ?? params.entityId).trim();
    const lines = [
      `# [同步冲突副本] 主题：${title.slice(0, 48)}`,
      '',
      `> 说明：主题 \`${params.entityId}\`（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}）：${params.reason}`,
      '',
      '---',
      '',
      `标题：${title}`,
    ];
    if (params.localData.description) lines.push('', `描述：${String(params.localData.description)}`);
    if (params.localData.exploring_question) lines.push('', `探索问题：${String(params.localData.exploring_question)}`);
    if (params.localData.continue_note) lines.push('', `继续备注：${String(params.localData.continue_note)}`);
    return wrap(lines.join('\n'), `主题「${title.slice(0, 48)}」同步冲突，本地版本已保全为副本`);
  }

  if (params.entityType === 'memory') {
    const content = String(params.localData.content ?? '').trim();
    if (!content) return wrap(null, params.reason);
    const title = String(params.localData.title ?? content.slice(0, 40)).trim().slice(0, 48);
    return wrap(
      `# [同步冲突副本] 记忆：${title}\n\n`
        + `> 说明：记忆 \`${params.entityId}\`（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}）：${params.reason}\n\n---\n\n${content}`,
      `记忆「${title}」同步冲突，本地版本已保全为副本`,
    );
  }

  if (params.entityType === 'schedule') {
    const title = String(params.localData.title ?? params.entityId).trim().slice(0, 48);
    const note = String(params.localData.note ?? '').trim();
    const desc = String(params.localData.description ?? '').trim();
    return wrap(
      `# [同步冲突副本] 日程：${title}\n\n`
        + `> 说明：日程 \`${params.entityId}\`（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}）：${params.reason}\n\n---\n\n`
        + `标题：${title}\n状态：${String(params.localData.status ?? '')}`
        + (desc ? `\n说明：${desc}` : '')
        + (note ? `\n备注：${note}` : ''),
      `日程「${title}」同步冲突，本地版本已保全为副本`,
    );
  }

  if (params.entityType === 'experience_note') {
    const title = String(params.localData.title ?? params.entityId).trim().slice(0, 48);
    const cond = String(params.localData.conditions_text ?? '').trim();
    const lim = String(params.localData.limitations_text ?? '').trim();
    return wrap(
      `# [同步冲突副本] 经验：${title}\n\n`
        + `> 说明：经验笔记 \`${params.entityId}\`：${params.reason}\n\n---\n\n标题：${title}`
        + (cond ? `\n适用条件：${cond}` : '')
        + (lim ? `\n局限性：${lim}` : ''),
      `经验「${title}」同步冲突，本地版本已保全为副本`,
    );
  }

  return wrap(null, params.reason);
}

/** 构造带实体定位与错误码的可诊断被拒摘要（保留原主句兼容既有门禁）。 */
export function formatRejectedPushError(
  rejected: ReadonlyArray<{ entityType: string; entityId: string; code: string; message: string }>,
): string {
  const diag = rejected
    .slice(0, 3)
    .map((rej) => `${rej.entityType}:${rej.entityId} [${rej.code}] ${rej.message}`)
    .join('；');
  return `同步端拒绝了 ${rejected.length} 条记录，保留推送游标等待重试（${diag}）。`;
}
