/**
 * src/client/desktop/status.ts —— 桌面核心运行态归一分类与 Vault 异常/锁错误收敛真源
 *
 * 职责边界（SHINIAN DESKTOP-BOOT-003C-UI）：
 *  - 纯函数模块：不 import electron / node、不读磁盘、不触碰 Core 生命周期规则、不删任何锁文件；
 *  - 作为 Topbar / Rail / DesktopContext / WorkspaceV2Page / WorkspaceEntryPage / SettingsV2Page
 *    唯一权威状态判定真源，消除各处手写判定导致的误报与漂移；
 *  - 严格对齐 DeepSeek 实际交付的 `DesktopState` / `VaultError` / `CoreLifecycleState` 契约：
 *      1. 移除未经可靠退出证明支持的自动恢复倒计时（严禁展示“宽限期剩余 N 秒 / 自动恢复”误导提示）；
 *      2. 对旧写入者状态未知、锁所有权未知、Core 异常退出等情况提供真实错误提示；
 *      3. 明确区分「可重试错误（retryable）」与「当前版本无法自动恢复的错误（non_recoverable）」；
 *      4. 完整保留 `VaultError` 的结构化原因（`code`、`detailCode`、`message`、`detail[]`、`causeCode`、`reason`、`recoveryPath`）；
 *      5. Core 异常退出或停机脱联后明确显示「本地服务已停止」，绝不伪造恢复成功；
 *      6. 已恢复的历史诊断（`lastRecoveredError`）与当前活跃故障（`lastError`）严格隔离，绝不互相混淆。
 */

import type { DesktopErrorLike } from './bridge';
import type {
  CoreLifecycleState,
  DesktopCoreExitStatus,
  DesktopCoreStopRecord,
  DesktopErrorState,
  DesktopLockOwnerView,
  DesktopWorkspaceRejection,
  KeyProtectionStatus,
} from './types';
import type { WorkspaceLifecycleView } from './workspace';

/* ==========================================================================
 * 0. FIX-C08 结构化状态保守归一（与 desktop/ipcValidators.ts 语义逐字对齐）
 * ========================================================================== */

export interface NormalizedCoreExitStatus {
  readonly code: number | null;
  readonly at: string | null;
  readonly confirmed: boolean;
  readonly evidence: string | null;
  readonly layer: string | null;
}

export interface NormalizedCoreStopRecord {
  readonly at: string | null;
  readonly reason: string | null;
  readonly processExited: boolean;
  readonly exitCode: number | null;
  readonly evidence: string | null;
  readonly dbClose: string | null;
  readonly walCheckpoint: string | null;
  readonly receiptGraceful: boolean | null;
  readonly lockReleased: boolean;
  readonly lockReleaseDetail: string | null;
}

export interface NormalizedLockOwnerView {
  readonly known: boolean;
  readonly lockOwnerId: string | null;
  readonly mainInstanceId: string | null;
  readonly generation: number | null;
  readonly heartbeatAt: string | null;
}

export interface NormalizedWorkspaceRejection {
  readonly code: string;
  readonly message: string;
  readonly detail: readonly string[] | null;
  readonly causeCode: string | null;
  readonly recoveryPath: string | null;
  readonly retryable: boolean;
}

const STOP_EVIDENCE_ALLOWED: ReadonlySet<string> = new Set([
  'exit-event',
  'no-child-handle',
  'already-stopped',
  'unconfirmed',
]);
const STOP_LAYER_ALLOWED: ReadonlySet<string> = new Set(['graceful', 'terminate', 'forced', 'zombie']);
const CLOSE_STATE_ALLOWED: ReadonlySet<string> = new Set(['ok', 'failed', 'skipped', 'not-initialized', 'unknown']);

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function intOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

function enumOrNull(v: unknown, allowed: ReadonlySet<string>): string | null {
  return typeof v === 'string' && allowed.has(v) ? v : null;
}

/** 归一 FIX-C08 `core.exitStatus`：缺失返回 `null`，不把缺失当作已确认退出。 */
export function normalizeDesktopCoreExitStatus(
  raw: DesktopCoreExitStatus | unknown
): NormalizedCoreExitStatus | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    code: intOrNull(r['code']),
    at: strOrNull(r['at']),
    confirmed: r['confirmed'] === true,
    evidence: enumOrNull(r['evidence'], STOP_EVIDENCE_ALLOWED),
    layer: enumOrNull(r['layer'], STOP_LAYER_ALLOWED),
  };
}

/** 归一 FIX-C08 `core.lastStop`：进程退出、退出码、数据库关闭、WAL checkpoint、锁释放独立解析。 */
export function normalizeDesktopCoreStopRecord(
  raw: DesktopCoreStopRecord | unknown
): NormalizedCoreStopRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    at: strOrNull(r['at']),
    reason: strOrNull(r['reason']),
    processExited: r['processExited'] === true,
    exitCode: intOrNull(r['exitCode']),
    evidence: enumOrNull(r['evidence'], STOP_EVIDENCE_ALLOWED),
    dbClose: enumOrNull(r['dbClose'], CLOSE_STATE_ALLOWED),
    walCheckpoint: enumOrNull(r['walCheckpoint'], CLOSE_STATE_ALLOWED),
    receiptGraceful: typeof r['receiptGraceful'] === 'boolean' ? r['receiptGraceful'] : null,
    lockReleased: r['lockReleased'] === true,
    lockReleaseDetail: strOrNull(r['lockReleaseDetail']),
  };
}

/** 归一 FIX-C08 `core.lockOwner`：`known` 非真时一律按未知处理，绝不默认为已知。 */
export function normalizeDesktopLockOwnerView(
  raw: DesktopLockOwnerView | unknown
): NormalizedLockOwnerView | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const lockOwnerId = strOrNull(r['lockOwnerId']);
  const mainInstanceId = strOrNull(r['mainInstanceId']);
  return {
    known: typeof r['known'] === 'boolean' ? r['known'] : false,
    lockOwnerId,
    mainInstanceId,
    generation: intOrNull(r['generation']),
    heartbeatAt: strOrNull(r['heartbeatAt']),
  };
}

/** 归一 FIX-C08 `workspace.rejection`：保留 `VaultError.detail[]`、`causeCode`、`retryable`（缺省保守 false）。 */
export function normalizeDesktopWorkspaceRejection(
  raw: DesktopWorkspaceRejection | unknown
): NormalizedWorkspaceRejection | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const code = strOrNull(r['code']);
  if (code === null) return null;
  const detailRaw = r['detail'];
  const detail = Array.isArray(detailRaw)
    ? detailRaw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : null;
  return {
    code,
    message: strOrNull(r['message']) ?? code,
    detail: detail && detail.length > 0 ? detail : null,
    causeCode: strOrNull(r['causeCode']),
    recoveryPath: strOrNull(r['recoveryPath']),
    retryable: r['retryable'] === true,
  };
}

/* ==========================================================================
 * 1. 防御性错误结构归一化（保留 VaultError 结构化诊断，根治 undefined 误报）
 * ========================================================================== */

/**
 * 把任意来自 IPC 的未知错误字段严格归一化为 `DesktopErrorState | null`。
 *
 * - 将 `undefined` / `null` / 非对象 / 缺少有效 `code` 的载荷一律收敛为 `null`；
 * - 完整保留 `VaultError` / 主进程透传的脱敏结构化字段：`detail`、`causeCode`、`reason`、`retryable`；
 * - 不提取或构造未经可靠退出证明支持的倒计时字段。
 */
export function normalizeDesktopErrorState(raw: unknown): DesktopErrorState | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const code = rec['code'];
  if (typeof code !== 'string' || code.trim().length === 0) return null;
  const message = typeof rec['message'] === 'string' ? rec['message'] : '';
  const recoveryPath = typeof rec['recoveryPath'] === 'string' ? rec['recoveryPath'] : null;
  const detailRaw = rec['detail'];
  const detail = Array.isArray(detailRaw)
    ? detailRaw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  const causeCodeRaw = rec['causeCode'];
  const causeCode =
    typeof causeCodeRaw === 'string' && causeCodeRaw.trim().length > 0 ? causeCodeRaw.trim() : undefined;
  const reasonRaw = rec['reason'];
  const reason =
    typeof reasonRaw === 'string' && reasonRaw.trim().length > 0 ? reasonRaw.trim() : undefined;
  const retryable = typeof rec['retryable'] === 'boolean' ? rec['retryable'] : undefined;

  return {
    code: code.trim(),
    message,
    recoveryPath,
    ...(detail && detail.length > 0 ? { detail } : {}),
    ...(causeCode !== undefined ? { causeCode } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
  };
}

/** 提取错误的有效精确码（`detailCode` 优先于归类 `code`）。 */
export function effectiveErrorCode(
  error: DesktopErrorLike | DesktopErrorState | null | undefined
): string | null {
  if (!error) return null;
  const detailCode = 'detailCode' in error ? error.detailCode : undefined;
  if (typeof detailCode === 'string' && detailCode.trim().length > 0) return detailCode.trim();
  return error.code.trim().length > 0 ? error.code.trim() : null;
}

/** 提取错误附带的脱敏明细行（来自 `VaultError.detail` 等）。 */
export function extractErrorDetailLines(
  error: DesktopErrorLike | DesktopErrorState | null | undefined
): readonly string[] {
  if (!error) return [];
  const raw = (error as { readonly detail?: unknown }).detail;
  if (!Array.isArray(raw)) return [];
  return raw.filter((line): line is string => typeof line === 'string' && line.trim().length > 0);
}

/** 提取错误附带的底层系统原因码（`VaultError.causeCode`）。 */
export function extractErrorCauseCode(
  error: DesktopErrorLike | DesktopErrorState | null | undefined
): string | null {
  if (!error) return null;
  const raw = (error as { readonly causeCode?: unknown }).causeCode;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

/** 提取错误附带的结构化原因标识（`reason`）。 */
export function extractErrorReason(
  error: DesktopErrorLike | DesktopErrorState | null | undefined
): string | null {
  if (!error) return null;
  const raw = (error as { readonly reason?: unknown }).reason;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

/* ==========================================================================
 * 2. 错误分类常量：旧写入者状态未知 / Core 异常退出 / 可重试 vs 不可自动恢复
 * ========================================================================== */

/** 旧写入者状态未知 / 停机未确认 / 锁所有权丢失错误码集合（与 DeepSeek Main/CoreRunner/CoreLifecycle 对齐）。 */
export const WAITING_PREVIOUS_EXIT_CODES: ReadonlySet<string> = new Set([
  'core_stop_unconfirmed',
  'core_stop_identity_mismatch',
  'core_stopped_unconfirmed',
  'core_stop_not_confirmed',
  'core_previous_not_stopped',
  'core_writer_conflict',
  'core_start_aborted',
  'core_stop_failed',
  'core_ready_failed_unreclaimed',
  'vault_writer_unknown',
  'vault_previous_writer_unknown',
  'vault_lock_ownership_lost',
]);

/** 表明 Core 异常退出 / 本地服务已停止 / 未干净关闭的错误码集合。 */
export const CORE_UNEXPECTED_EXIT_CODES: ReadonlySet<string> = new Set([
  'core_exited_unexpectedly',
  'core_exited_before_ready',
  'core_shutdown_not_clean',
  'core_reported_error',
  'core_ready_failed',
  'core_ready_failed_unreclaimed',
  'core_ready_rejected',
  'core_ready_identity_mismatch',
  'core_fork_failed',
  'core_entry_missing',
  'core_entry_unreadable',
  'core_error_requires_reset',
]);

/** DESKTOP-BOOT-003D：V0.1 取消运行中工作空间热切换，必须安全退出后重启。 */
export const SWITCH_REQUIRES_RESTART_CODES: ReadonlySet<string> = new Set([
  'vault_switch_requires_restart',
  'lifecycle_violation',
]);

/** 排他锁相关错误码集合。 */
const VAULT_LOCK_ERROR_CODES: ReadonlySet<string> = new Set([
  'vault_locked',
  'vault_lock_grace_period',
  'vault_lock_heartbeat_grace',
  'vault_lock_owner_unknown',
  'vault_lock_legacy_unknown',
  'vault_lock_unreadable',
  'vault_lock_unparsable',
  'vault_lock_foreign_host',
  'vault_lock_wrong_vault',
]);

/** 明确属于「当前版本无法自动恢复」的结构化错误码集合。 */
const NON_RECOVERABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  // 旧写入者状态未知 / 未确认退出 / 写入者冲突
  ...WAITING_PREVIOUS_EXIT_CODES,
  // 锁所有权未知 / 跨机 / 异 Vault / 不可读 / 无退出证明宽限期锁
  'vault_lock_grace_period',
  'vault_lock_heartbeat_grace',
  'vault_lock_owner_unknown',
  'vault_lock_legacy_unknown',
  'vault_lock_unreadable',
  'vault_lock_unparsable',
  'vault_lock_foreign_host',
  'vault_lock_wrong_vault',
  // 数据版本 / 迁移 / 打开门禁 / 元数据损坏 / 路径不安全
  'vault_json_missing',
  'vault_format_unsupported',
  'vault_schema_unsupported',
  'vault_migration_required',
  'migrations_missing',
  'migration_journal_missing',
  'sql_incomplete',
  'db_migration_history_unknown',
  'db_upgrade_not_supported',
  'vault_database_not_supported',
  'db_key_state_unknown',
  'db_fingerprint_mismatch',
  'db_unreadable',
  'vault_corrupt',
  'vault_path_unsafe',
  'vault_not_found',
  'vault_already_exists',
  // 主密钥缺失 / 错配 / 损坏 / 恢复未实现
  'vault_key_missing',
  'vault_key_unavailable',
  'vault_key_corrupt',
  'vault_key_invalid',
  'vault_fingerprint_mismatch',
  'recovery_not_implemented',
  // V0.1 单进程单工作空间策略：禁止热切换与退出中重入
  ...SWITCH_REQUIRES_RESTART_CODES,
  'exiting_in_progress',
  // 构建与入口严格校验失败 / 安全环境拒绝 / Core 异常退出 / 未干净关闭 / 桥接不完整
  'core_entry_missing',
  'core_entry_unreadable',
  'core_build_invalid',
  'core_manifest_missing',
  'core_manifest_invalid',
  'core_manifest_incompatible',
  'core_entry_hash_mismatch',
  'core_entry_esm_broken',
  'core_entry_stale',
  'core_build_files_extra',
  'core_build_files_missing',
  'core_build_path_unsafe',
  'core_ready_identity_mismatch',
  'core_error_requires_reset',
  'core_reported_error',
  'core_shutdown_not_clean',
  'core_exited_unexpectedly',
  'core_exited_before_ready',
  'inherited_env_rejected',
  'desktop_unavailable',
  'desktop_bridge_incomplete',
  'ipc_untrusted_sender',
  'ipc_frame_origin_rejected',
  'ipc_path_not_granted',
]);

/** 明确属于「可重试」的结构化错误码集合（重走完整安全校验，绝不绕过门禁）。 */
const RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'ipc_vault_busy',
  'ipc_generation_stale',
  'vault_io_error',
  'core_ready_timeout',
  'core_stopping',
]);

export type ErrorRecoverability = 'retryable' | 'non_recoverable';

export interface ErrorRecoverabilityClassification {
  readonly recoverability: ErrorRecoverability;
  readonly badgeLabel: string;
  readonly summary: string;
}

/** 判断错误是否属于「旧写入者状态未知 / 未确认退出」。 */
export function isWaitingPreviousExitError(
  error: DesktopErrorLike | DesktopErrorState | null | undefined
): boolean {
  if (!error) return false;
  const code = effectiveErrorCode(error);
  if (code !== null && WAITING_PREVIOUS_EXIT_CODES.has(code)) return true;
  if (WAITING_PREVIOUS_EXIT_CODES.has(error.code)) return true;
  const reason = extractErrorReason(error);
  if (reason === 'writer_unknown' || reason === 'previous_writer_unknown' || reason === 'stop_unconfirmed') {
    return true;
  }
  return false;
}

/** 判断错误是否属于「Core 异常退出 / 本地服务已停止」。 */
export function isCoreUnexpectedExitError(
  error: DesktopErrorLike | DesktopErrorState | null | undefined
): boolean {
  if (!error) return false;
  const code = effectiveErrorCode(error);
  if (code !== null && CORE_UNEXPECTED_EXIT_CODES.has(code)) return true;
  if (CORE_UNEXPECTED_EXIT_CODES.has(error.code)) return true;
  return false;
}

/** 判断错误是否属于 DESKTOP-BOOT-003D「V0.1 取消运行中工作空间热切换，必须安全退出后重启」。 */
export function isSwitchRequiresRestartError(
  error: DesktopErrorLike | DesktopErrorState | null | undefined
): boolean {
  if (!error) return false;
  const code = effectiveErrorCode(error);
  if (code !== null && SWITCH_REQUIRES_RESTART_CODES.has(code)) return true;
  if (SWITCH_REQUIRES_RESTART_CODES.has(error.code)) return true;
  return false;
}

/**
 * 桌面模式已支持在运行中安全切换数据目录（先确认旧 Core 退出并释放锁，再激活新目录），
 * 不再强制禁用切换入口。
 */
export function isHotSwitchDisabledInRuntime(_mode: 'web' | 'desktop', _hasVault: boolean): boolean {
  return false;
}

/**
 * DESKTOP-BOOT-003D 任务 4：将停机事实严格拆分为「数据库关闭」「Core 退出」「锁释放」三项独立结论。
 * 严禁把进程退出等同于数据库正常关闭，也不得把数据库回执等同于进程已退出或锁已释放。
 */
export interface StopFactItem {
  readonly label: string;
  readonly statusLabel: string;
  readonly tone: 'ok' | 'warn' | 'fail' | 'neutral';
  readonly detail: string;
}

export interface StopFactsTriad {
  readonly databaseClose: StopFactItem;
  readonly coreExit: StopFactItem;
  readonly lockRelease: StopFactItem;
}

function describeCloseState(state: string | null): string {
  switch (state) {
    case 'ok':
      return '正常完成 (ok)';
    case 'failed':
      return '失败 (failed)';
    case 'skipped':
      return '已跳过 (skipped)';
    case 'not-initialized':
      return '尚未初始化 (not-initialized)';
    case 'unknown':
      return '未知 (unknown)';
    default:
      return '未回报';
  }
}

export function formatStopFactsTriad(
  exitStatus: NormalizedCoreExitStatus | null,
  lastStop: NormalizedCoreStopRecord | null
): StopFactsTriad | null {
  if (exitStatus === null && lastStop === null) return null;

  // 1) 数据库关闭与 WAL checkpoint（来自子进程回执，独立于进程是否退出）
  const dbClose = lastStop?.dbClose ?? null;
  const wal = lastStop?.walCheckpoint ?? null;
  const graceful = lastStop?.receiptGraceful ?? null;
  const dbTone: StopFactItem['tone'] =
    dbClose === 'ok' && (wal === 'ok' || wal === 'skipped')
      ? 'ok'
      : dbClose === 'failed' || wal === 'failed'
        ? 'fail'
        : dbClose === null && wal === null
          ? 'neutral'
          : 'warn';
  const dbStatusLabel =
    dbClose === 'ok'
      ? wal === 'ok'
        ? '已确认关闭且 WAL 已同步'
        : `数据库已关闭 · WAL ${describeCloseState(wal)}`
      : dbClose === 'failed'
        ? '数据库关闭失败'
        : dbClose === 'not-initialized'
          ? '未初始化数据库'
          : '未确认干净关闭';
  const dbDetail = `dbClose=${dbClose ?? 'null'} · walCheckpoint=${wal ?? 'null'} · receiptGraceful=${graceful === null ? 'null' : String(graceful)}`;

  // 2) Core 进程退出（以本次 attempt 的可信 exit 事件为唯一依据，kill() 返回成功不算证据）
  const confirmed = exitStatus ? exitStatus.confirmed : lastStop?.processExited === true;
  const evidence = exitStatus?.evidence ?? lastStop?.evidence ?? null;
  const exitCode = exitStatus?.code ?? lastStop?.exitCode ?? null;
  const layer = exitStatus?.layer ?? null;
  const coreTone: StopFactItem['tone'] = confirmed
    ? 'ok'
    : evidence === 'unconfirmed' || layer === 'zombie'
      ? 'fail'
      : 'warn';
  const coreStatusLabel = confirmed
    ? `进程已确认退出（${evidence ?? 'exit-event'}）`
    : evidence === 'unconfirmed' || layer === 'zombie'
      ? '未确认退出（可能存在残留进程）'
      : '尚未确认退出';
  const coreDetail = `confirmed=${String(confirmed)} · evidence=${evidence ?? 'null'} · exitCode=${exitCode === null ? 'null' : String(exitCode)}${layer ? ` · layer=${layer}` : ''}`;

  // 3) 排他锁释放（独立于进程退出和数据库关闭，须同时满足可信退出与 owner 复核）
  const hasStop = lastStop !== null;
  const released = lastStop?.lockReleased === true;
  const lockDetailRaw = lastStop?.lockReleaseDetail ?? null;
  const lockTone: StopFactItem['tone'] = !hasStop ? 'neutral' : released ? 'ok' : 'fail';
  const lockStatusLabel = !hasStop ? '尚无释放记录' : released ? '已确认释放' : '未释放 / 已保留锁';
  const lockDetail = lockDetailRaw ?? (released ? '已按 lockOwnerId 复核并释放 vault.lock' : '未收到锁释放确认，V0.1 不自动回收');

  return {
    databaseClose: { label: '数据库关闭', statusLabel: dbStatusLabel, tone: dbTone, detail: dbDetail },
    coreExit: { label: 'Core 进程退出', statusLabel: coreStatusLabel, tone: coreTone, detail: coreDetail },
    lockRelease: { label: '排他锁释放', statusLabel: lockStatusLabel, tone: lockTone, detail: lockDetail },
  };
}

/**
 * 明确区分「可重试错误」与「当前版本无法自动恢复的错误」（DESKTOP-BOOT-003C 任务 5）。
 *
 * 保守原则（fail-closed）：
 *  - 命中任何不可自动恢复错误码、旧写入者状态未知、锁所有权未知、或后端明确标注 `retryable === false`
 *    → 一律归类为 `non_recoverable`（不误导用户原地盲目重试，也不暗示自动恢复）；
 *  - 仅在明确属于瞬态竞争、已知本机存活窗口占用（关闭后重试）或 I/O 临时失败等场景归类为 `retryable`。
 */
export interface RecoverabilityOptions {
  readonly rejection?: NormalizedWorkspaceRejection | null;
  readonly workspaceCanRetry?: boolean | null;
}

export function classifyErrorRecoverability(
  error: DesktopErrorLike | DesktopErrorState | null | undefined,
  coreState: CoreLifecycleState | null,
  options?: RecoverabilityOptions
): ErrorRecoverabilityClassification {
  const code = effectiveErrorCode(error) ?? options?.rejection?.code ?? null;

  // 1) 硬性不可恢复码优先（即使外部误标 retryable 也不放松）
  if (code !== null && NON_RECOVERABLE_ERROR_CODES.has(code)) {
    return {
      recoverability: 'non_recoverable',
      badgeLabel: '当前版本无法自动恢复',
      summary: '该错误涉及写入者退出证明、锁所有权、数据版本、密钥或运行环境边界，当前版本无法自动恢复。',
    };
  }

  // 2) 主进程 FIX-C08 显式否决重试（rejection.retryable === false 或 workspace.canRetry === false）
  const explicitRetryable = error ? (error as { readonly retryable?: unknown }).retryable : undefined;
  if (
    explicitRetryable === false ||
    options?.rejection?.retryable === false ||
    options?.workspaceCanRetry === false
  ) {
    return {
      recoverability: 'non_recoverable',
      badgeLabel: '当前版本无法自动恢复',
      summary: '主进程已明确标记该错误当前不可自动恢复或不允许在原路径直接重试，请查看下方结构化诊断或返回工作空间选择。',
    };
  }

  // 3) 锁错误进一步按所有权与写入者状态细分
  const lockPres = parseVaultLockPresentation(error ?? null, {
    rejection: options?.rejection,
    workspaceCanRetry: options?.workspaceCanRetry,
  });
  if (lockPres !== null) {
    if (lockPres.recoverability === 'retryable') {
      return {
        recoverability: 'retryable',
        badgeLabel: '可重试错误',
        summary: '请在确认占用进程已正常关闭后点击「重新尝试」，由主进程重新执行完整安全校验。',
      };
    }
    return {
      recoverability: 'non_recoverable',
      badgeLabel: '当前版本无法自动恢复',
      summary: '锁所有权未知或旧写入者退出未获可靠证明，当前版本不会自动解除锁，请先核实并保全数据。',
    };
  }

  // 4) 明确可重试的瞬态错误
  if (
    explicitRetryable === true ||
    options?.rejection?.retryable === true ||
    (code !== null && RETRYABLE_ERROR_CODES.has(code))
  ) {
    return {
      recoverability: 'retryable',
      badgeLabel: '可重试错误',
      summary: '该错误可能由瞬态切换冲突、临时 I/O 占用或握手超时引起，排查后可点击「重新尝试」。',
    };
  }

  // 5) Core 已异常停止或错误态时保守判为当前版本无法自动恢复（不伪造可原地自动恢复）
  if (coreState === 'error' || coreState === 'stopped' || isCoreUnexpectedExitError(error)) {
    return {
      recoverability: 'non_recoverable',
      badgeLabel: '当前版本无法自动恢复',
      summary: '本地核心服务已停止或进入错误锁定态，当前版本无法自动恢复，请查看诊断信息或返回工作空间选择。',
    };
  }

  // 6) 泛化 IPC 处理器失败（无不可恢复子码）允许有限重试
  if (code === 'ipc_handler_failed') {
    return {
      recoverability: 'retryable',
      badgeLabel: '可重试错误',
      summary: '主进程操作未能完成，请核查下方错误详情后决定是否重新尝试或返回工作空间选择。',
    };
  }

  return {
    recoverability: 'non_recoverable',
    badgeLabel: '当前版本无法自动恢复',
    summary: '当前版本无法确认该错误可自动恢复，请核查下方结构化诊断信息或返回工作空间选择。',
  };
}

/* ==========================================================================
 * 3. D1 / 003C · 桌面核心运行态统一投影（唯一权威判定真源）
 * ========================================================================== */

export type DesktopCoreStatusKind =
  | 'web'
  | 'no_vault'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'start_failed'
  | 'disconnected'
  | 'recovered';

export type RuntimeStatusTone = 'ok' | 'warn' | 'error' | 'neutral';

export interface DesktopRuntimeStatusInput {
  readonly mode: 'web' | 'desktop';
  readonly lifecycle: WorkspaceLifecycleView;
  readonly hasVault: boolean;
  readonly coreState: CoreLifecycleState | null;
  readonly activeError: DesktopErrorLike | null;
  /** 当前核心错误；调用方传入前已归一化为 `DesktopErrorState | null`。 */
  readonly coreLastError: DesktopErrorState | null;
  /** 可选：来自主进程 FIX-05 的已恢复历史故障（绝不参与当前是否故障判定）。 */
  readonly coreRecoveredError?: DesktopErrorState | null;
  /** 用户是否已在当前代次内确认收起「历史已恢复诊断」提示（绝不影响活跃错误）。 */
  readonly recoveredDismissed?: boolean;
  readonly keyProtection: KeyProtectionStatus | null;
  readonly isOnline: boolean;
  readonly offlineOnly: boolean;
}

export interface DesktopRuntimeStatus {
  readonly kind: DesktopCoreStatusKind;
  readonly tone: RuntimeStatusTone;
  /** 是否存在**当前活跃**的失败、异常退出或服务停止（历史已恢复诊断不计入）。 */
  readonly hasActiveError: boolean;
  /** 是否处于「当前已正常运行，且存在已恢复历史诊断」状态。 */
  readonly hasRecoveredError: boolean;
  /** 密钥保护是否处于降级或不可用态。 */
  readonly keyDegraded: boolean;
  /** 本地核心服务是否已异常退出或停止（工作空间已打开但 Core 不再运行）。 */
  readonly localServiceStopped: boolean;
  /** 顶栏状态药丸简短文案。 */
  readonly topbarLabel: string;
  /** 顶栏悬停完整状态说明。 */
  readonly topbarTitle: string;
  /** 工作空间 / 设置页的状态徽章文案。 */
  readonly badgeLabel: string;
  readonly badgeKind: 'done' | 'active' | 'partial' | 'fail' | 'idle';
  /** 是否在左侧导航底部显示醒目异常/降级直达入口。 */
  readonly showRailAlert: boolean;
  readonly railAlertLabel: string;
}

/**
 * 统一推导桌面运行时状态（唯一权威判定函数）。
 *
 * 硬约束（DESKTOP-BOOT-003C）：
 *  - 只要 `coreState === 'error'`、`coreState === 'stopped'`（在已打开工作空间时）或存在未恢复的活跃错误，
 *    **绝不**进入 `running` / `recovered`，绝不伪造恢复成功；
 *  - Core 异常退出或停止后明确展示「本地服务已停止」；
 *  - 正在关闭（`stopping`）时绝不显示安全关闭成功。
 */
export function deriveDesktopRuntimeStatus(input: DesktopRuntimeStatusInput): DesktopRuntimeStatus {
  if (input.mode === 'web') {
    return {
      kind: 'web',
      tone: input.isOnline ? 'neutral' : 'warn',
      hasActiveError: false,
      hasRecoveredError: false,
      keyDegraded: false,
      localServiceStopped: false,
      topbarLabel: input.isOnline ? 'Web 兼容模式' : '网络离线 · 本地受限',
      topbarTitle: input.isOnline
        ? '当前运行在 Web 兼容模式，点击查看设置与运行状态'
        : '网络连接已断开，部分功能受限',
      badgeLabel: 'Web 兼容模式',
      badgeKind: 'idle',
      showRailAlert: false,
      railAlertLabel: '',
    };
  }

  const keyDegraded =
    input.keyProtection !== null &&
    (input.keyProtection.degraded || input.keyProtection.backend === 'none');
  const keyUnusable = input.keyProtection?.backend === 'none';

  // ① 正在关闭（未收到可信退出确认前绝不显示安全关闭成功）
  if (input.coreState === 'stopping') {
    return {
      kind: 'stopping',
      tone: 'warn',
      hasActiveError: false,
      hasRecoveredError: false,
      keyDegraded,
      localServiceStopped: false,
      topbarLabel: '正在关闭…',
      topbarTitle: '正在关闭本地核心并等待旧进程退出确认；未确认退出前不会显示安全关闭成功',
      badgeLabel: '正在关闭 · 等待退出',
      badgeKind: 'partial',
      showRailAlert: keyDegraded,
      railAlertLabel: keyUnusable ? '密钥不可用' : '密钥保护降级',
    };
  }

  // ② 本地服务已停止 / 连接中断（桥不可达、或已有工作空间但 Core 为 stopped / idle）
  const coreStoppedWithVault =
    input.hasVault &&
    (input.coreState === 'stopped' || (input.lifecycle === 'ready' && input.coreState === 'idle'));
  const isDisconnected = input.lifecycle === 'unavailable' || coreStoppedWithVault;

  if (isDisconnected) {
    const label = coreStoppedWithVault ? '本地服务已停止' : '本地核心连接中断';
    return {
      kind: 'disconnected',
      tone: 'error',
      hasActiveError: true,
      hasRecoveredError: false,
      keyDegraded,
      localServiceStopped: true,
      topbarLabel: label,
      topbarTitle:
        input.activeError?.message ||
        input.coreLastError?.message ||
        '本地核心服务已停止运行或无法连接，当前不伪造恢复成功，请前往工作空间查看诊断信息',
      badgeLabel: label,
      badgeKind: 'fail',
      showRailAlert: true,
      railAlertLabel: label,
    };
  }

  // ③ 正在启动（仅在尚未出现活跃错误时作为过渡态展示）
  if (
    input.lifecycle === 'loading' ||
    input.lifecycle === 'opening' ||
    input.coreState === 'starting'
  ) {
    return {
      kind: 'starting',
      tone: 'warn',
      hasActiveError: false,
      hasRecoveredError: false,
      keyDegraded,
      localServiceStopped: false,
      topbarLabel: '正在启动核心…',
      topbarTitle: '正在校验工作空间并等待本地核心就绪握手',
      badgeLabel: '正在启动',
      badgeKind: 'active',
      showRailAlert: keyDegraded,
      railAlertLabel: keyUnusable ? '密钥不可用' : '密钥保护降级',
    };
  }

  // ④ 活跃错误态（旧写入者状态未知 / 锁所有权未知 / 锁保护 / Core 异常退出 / 工作空间错误）
  const hasStartFailure =
    input.lifecycle === 'error' ||
    input.coreState === 'error' ||
    input.activeError !== null ||
    input.coreLastError !== null;

  if (hasStartFailure) {
    const primaryErr = input.activeError ?? input.coreLastError;
    const switchRequiresRestart =
      isSwitchRequiresRestartError(input.activeError) ||
      isSwitchRequiresRestartError(input.coreLastError);
    const waitingExit =
      isWaitingPreviousExitError(input.activeError) ||
      isWaitingPreviousExitError(input.coreLastError);
    const lockPres =
      parseVaultLockPresentation(input.activeError) ??
      parseVaultLockPresentation(input.coreLastError);
    const coreUnexpectedExit =
      input.coreState === 'error' ||
      isCoreUnexpectedExitError(input.activeError) ||
      isCoreUnexpectedExitError(input.coreLastError);
    const reason = primaryErr?.message;

    if (switchRequiresRestart && input.coreState === 'ready') {
      return {
        kind: 'start_failed',
        tone: 'warn',
        hasActiveError: true,
        hasRecoveredError: false,
        keyDegraded,
        localServiceStopped: false,
        topbarLabel: '需退出后切换工作空间',
        topbarTitle:
          reason ||
          '当前版本（V0.1）仅支持单进程单活动工作空间；请先安全关闭拾念，再重新启动选择目标工作空间',
        badgeLabel: '需退出后切换',
        badgeKind: 'partial',
        showRailAlert: keyDegraded,
        railAlertLabel: keyUnusable ? '密钥不可用' : '密钥保护降级',
      };
    }

    if (waitingExit) {
      return {
        kind: 'start_failed',
        tone: 'error',
        hasActiveError: true,
        hasRecoveredError: false,
        keyDegraded,
        localServiceStopped: true,
        topbarLabel: '旧写入者状态未知',
        topbarTitle: reason
          ? `本地服务已停止且旧写入者未确认退出：${reason}`
          : '旧写入者状态未知（未完成安全关闭），当前版本无法自动恢复，点击查看详情',
        badgeLabel: '旧写入者状态未知',
        badgeKind: 'fail',
        showRailAlert: true,
        railAlertLabel: '旧写入者状态未知',
      };
    }

    if (lockPres !== null) {
      const label =
        lockPres.lockKind === 'owner_unknown'
          ? '锁所有权未知'
          : lockPres.lockKind === 'writer_status_unknown'
            ? '工作空间锁保护中'
            : lockPres.lockKind === 'live_process'
              ? '工作空间已被占用'
              : '工作空间暂不可打开';
      return {
        kind: 'start_failed',
        tone: 'error',
        hasActiveError: true,
        hasRecoveredError: false,
        keyDegraded,
        localServiceStopped: input.coreState !== 'ready',
        topbarLabel: label,
        topbarTitle: `${lockPres.backendReason}（点击前往工作空间查看结构化诊断）`,
        badgeLabel: label,
        badgeKind: 'fail',
        showRailAlert: true,
        railAlertLabel: label,
      };
    }

    if (coreUnexpectedExit) {
      return {
        kind: 'start_failed',
        tone: 'error',
        hasActiveError: true,
        hasRecoveredError: false,
        keyDegraded,
        localServiceStopped: true,
        topbarLabel: '本地服务已停止',
        topbarTitle: reason
          ? `本地核心异常退出（本地服务已停止，不伪造恢复成功）：${reason}`
          : '本地核心异常退出，本地服务已停止运行，点击查看诊断与恢复指引',
        badgeLabel: '本地服务已停止',
        badgeKind: 'fail',
        showRailAlert: true,
        railAlertLabel: '本地服务已停止',
      };
    }

    return {
      kind: 'start_failed',
      tone: 'error',
      hasActiveError: true,
      hasRecoveredError: false,
      keyDegraded,
      localServiceStopped: input.coreState !== 'ready',
      topbarLabel: '工作空间操作失败',
      topbarTitle: reason ? `${reason}（点击前往工作空间处理）` : '工作空间操作失败，点击查看详情',
      badgeLabel: '打开失败',
      badgeKind: 'fail',
      showRailAlert: true,
      railAlertLabel: '工作空间异常',
    };
  }

  // ⑤ 尚未选择工作空间
  if (input.lifecycle === 'no-vault') {
    return {
      kind: 'no_vault',
      tone: keyUnusable ? 'error' : keyDegraded ? 'warn' : 'neutral',
      hasActiveError: false,
      hasRecoveredError: false,
      keyDegraded,
      localServiceStopped: false,
      topbarLabel: keyUnusable ? '密钥不可用' : keyDegraded ? '密钥保护降级' : '未选择工作空间',
      topbarTitle: '请创建或打开一个本地工作空间',
      badgeLabel: '未打开',
      badgeKind: 'idle',
      showRailAlert: keyDegraded,
      railAlertLabel: keyUnusable ? '密钥不可用' : '密钥保护降级',
    };
  }

  // ⑥ 已恢复的历史诊断：仅当 Core 明确 ready 且无任何当前错误时成立，绝不显示为当前故障
  const recoveredDiagnostic = input.coreRecoveredError ?? null;
  if (
    input.lifecycle === 'ready' &&
    input.coreState === 'ready' &&
    input.activeError === null &&
    input.coreLastError === null &&
    recoveredDiagnostic !== null
  ) {
    const showRecoveredBadge = !input.recoveredDismissed;
    const recoveredTone: RuntimeStatusTone = keyUnusable
      ? 'error'
      : keyDegraded
        ? 'warn'
        : !input.isOnline && !input.offlineOnly
          ? 'warn'
          : 'ok';
    return {
      kind: 'recovered',
      tone: recoveredTone,
      hasActiveError: false,
      hasRecoveredError: true,
      keyDegraded,
      localServiceStopped: false,
      topbarLabel: keyUnusable
        ? '密钥不可用'
        : keyDegraded
          ? '密钥保护降级'
          : !input.isOnline && !input.offlineOnly
            ? '离线 · 本地数据可用'
            : input.offlineOnly
              ? '本地离线模式'
              : '正常运行',
      topbarTitle: `本地核心当前正常运行；此前曾记录一次已恢复的历史诊断（${recoveredDiagnostic.code}），点击前往工作空间查看`,
      badgeLabel: showRecoveredBadge ? '正常运行（含历史诊断）' : '正常运行',
      badgeKind: 'done',
      showRailAlert: keyDegraded,
      railAlertLabel: keyUnusable ? '密钥不可用' : '密钥保护降级',
    };
  }

  // ⑦ 正常运行（仅当 coreState === 'ready' 才允许绿色 ok，绝不伪造就绪）
  const normalTone: RuntimeStatusTone = keyUnusable
    ? 'error'
    : keyDegraded
      ? 'warn'
      : !input.isOnline && !input.offlineOnly
        ? 'warn'
        : input.coreState === 'ready'
          ? 'ok'
          : 'neutral';

  const normalLabel = keyDegraded
    ? keyUnusable
      ? '密钥不可用'
      : '密钥保护降级'
    : !input.isOnline && !input.offlineOnly
      ? '离线 · 本地数据可用'
      : input.coreState !== 'ready'
        ? '核心待启动'
        : input.offlineOnly
          ? '本地离线模式'
          : '正常运行';

  return {
    kind: 'running',
    tone: normalTone,
    hasActiveError: false,
    hasRecoveredError: false,
    keyDegraded,
    localServiceStopped: false,
    topbarLabel: normalLabel,
    topbarTitle: keyDegraded
      ? `本地核心正常运行，但主密钥保护处于降级状态（${input.keyProtection?.reason ?? '见工作空间说明'}）`
      : input.offlineOnly
        ? '本地核心正常运行（当前为本地离线模式，所有本地功能完整可用）'
        : '本地核心正常运行，点击查看工作空间与安全状态',
    badgeLabel: input.coreState === 'ready' ? '正常运行' : '待启动',
    badgeKind: input.coreState === 'ready' ? 'done' : 'idle',
    showRailAlert: keyDegraded,
    railAlertLabel: keyUnusable ? '密钥不可用' : '密钥保护降级',
  };
}

/* ==========================================================================
 * 4. Vault 异常退出 / 旧写入者状态未知 / Core 停止提示模型
 * ========================================================================== */

export type VaultExitNoticeKind = 'closing' | 'waiting_previous_exit' | 'core_stopped_unexpectedly';

export interface VaultExitNoticePresentation {
  readonly kind: VaultExitNoticeKind;
  readonly title: string;
  readonly badgeLabel: string;
  readonly description: string;
  readonly guidance: string;
  readonly recoverability: ErrorRecoverability;
  readonly recoverabilityLabel: string;
  readonly errorCode: string | null;
  readonly causeCode: string | null;
  readonly structuredReason: string | null;
  readonly backendReason: string | null;
  readonly detailLines: readonly string[];
  readonly recoveryPath: string | null;
  readonly allowRetry: boolean;
  readonly allowBackToSelect: boolean;
  /** FIX-C08：独立记录的进程侧退出结论（仅当存在真实证据/事件时非 null）。 */
  readonly exitStatus: NormalizedCoreExitStatus | null;
  /** FIX-C08：独立记录的最近一次停机五项结论（进程/退出码/数据库关闭/WAL/锁释放）。 */
  readonly lastStop: NormalizedCoreStopRecord | null;
}

export interface VaultExitNoticeOptions {
  readonly exitStatus?: NormalizedCoreExitStatus | null;
  readonly lastStop?: NormalizedCoreStopRecord | null;
  readonly rejection?: NormalizedWorkspaceRejection | null;
  readonly workspaceCanRetry?: boolean | null;
}

/**
 * 依据真实 Core 生命周期与错误状态生成异常退出/停机提示（DESKTOP-BOOT-003C 任务 2、5、6、7 / FIX-C08）。
 *
 * 硬约束：
 *  - 未确认旧进程退出前，**绝不**显示安全关闭成功；
 *  - Core 异常退出后明确展示「本地服务已停止」，**绝不**伪造恢复成功；
 *  - 进程退出与数据库关闭、WAL checkpoint、锁释放分开展示，绝不混淆；
 *  - 不提供强制解锁或绕过安全门禁的操作。
 */
export function parseVaultExitNotice(
  coreState: CoreLifecycleState | null,
  hasVault: boolean,
  activeError: DesktopErrorLike | null,
  coreLastError: DesktopErrorState | null,
  options?: VaultExitNoticeOptions
): VaultExitNoticePresentation | null {
  const meaningfulExitStatus =
    options?.exitStatus &&
    (options.exitStatus.evidence !== null ||
      options.exitStatus.layer !== null ||
      options.exitStatus.code !== null ||
      options.exitStatus.at !== null)
      ? options.exitStatus
      : null;
  const meaningfulLastStop =
    options?.lastStop &&
    (options.lastStop.at !== null ||
      options.lastStop.evidence !== null ||
      options.lastStop.dbClose !== null ||
      options.lastStop.walCheckpoint !== null ||
      options.lastStop.lockReleaseDetail !== null)
      ? options.lastStop
      : null;

  if (coreState === 'stopping') {
    return {
      kind: 'closing',
      title: '正在关闭，正在等待旧进程退出',
      badgeLabel: '正在关闭',
      description:
        '主进程正在请求当前工作空间的本地核心完成停机并等待可信退出事件，当前尚未完成安全关闭。',
      guidance:
        '请稍候直至主进程确认旧进程已完全退出；在此之前不会显示安全关闭成功，也不会启动新的工作空间写入者。',
      recoverability: 'non_recoverable',
      recoverabilityLabel: '等待停机确认',
      errorCode: null,
      causeCode: null,
      structuredReason: null,
      backendReason: null,
      detailLines: [],
      recoveryPath: null,
      allowRetry: false,
      allowBackToSelect: false,
      exitStatus: meaningfulExitStatus,
      lastStop: meaningfulLastStop,
    };
  }

  const exitErr = isWaitingPreviousExitError(activeError)
    ? activeError
    : isWaitingPreviousExitError(coreLastError)
      ? coreLastError
      : null;

  const stopEvidenceUnconfirmed =
    coreState !== 'ready' &&
    meaningfulExitStatus !== null &&
    meaningfulExitStatus.evidence === 'unconfirmed' &&
    !meaningfulExitStatus.confirmed;

  if (exitErr !== null || stopEvidenceUnconfirmed) {
    const primary = exitErr ?? coreLastError ?? activeError;
    const code = effectiveErrorCode(primary) ?? (stopEvidenceUnconfirmed ? 'core_stop_unconfirmed' : null);
    const recoveryPath =
      (primary && 'recoveryPath' in primary ? primary.recoveryPath : null) ??
      options?.rejection?.recoveryPath ??
      null;
    const detailLines = extractErrorDetailLines(primary);
    const fallbackDetails =
      detailLines.length > 0
        ? detailLines
        : options?.rejection && (code === null || options.rejection.code === code) && options.rejection.detail
          ? options.rejection.detail
          : [];
    return {
      kind: 'waiting_previous_exit',
      title: '旧写入者状态未知 · 本地服务已停止',
      badgeLabel: '当前版本无法自动恢复',
      description:
        '上一次的本地核心进程未收到可信退出确认，旧写入者状态未知且未完成安全关闭。为防止多进程同时写入同一个 SQLite 数据库导致损坏，工作空间暂时不可打开，且当前版本不会自动解除锁。',
      guidance:
        '请先在系统任务管理器确认没有残留的拾念 / shinian-core 进程并保全原数据；前端不提供强制解锁或自动恢复倒计时。你可以先「返回工作空间选择」改用其他工作空间，或完成排查后「重新检查状态」。',
      recoverability: 'non_recoverable',
      recoverabilityLabel: '当前版本无法自动恢复',
      errorCode: code,
      causeCode: extractErrorCauseCode(primary) ?? options?.rejection?.causeCode ?? null,
      structuredReason: extractErrorReason(primary),
      backendReason: primary && primary.message.trim().length > 0 ? primary.message.trim() : null,
      detailLines: fallbackDetails,
      recoveryPath,
      allowRetry: false,
      allowBackToSelect: true,
      exitStatus: meaningfulExitStatus,
      lastStop: meaningfulLastStop,
    };
  }

  // Core 异常退出或已停止（排除已由专用锁/版本/密钥卡片承接的打开前失败）
  const lockPres =
    parseVaultLockPresentation(activeError, { rejection: options?.rejection }) ??
    parseVaultLockPresentation(coreLastError, { rejection: options?.rejection });
  if (lockPres !== null) return null;

  const coreErr = isCoreUnexpectedExitError(activeError)
    ? activeError
    : isCoreUnexpectedExitError(coreLastError)
      ? coreLastError
      : coreState === 'error'
        ? (coreLastError ?? activeError)
        : null;

  const coreStoppedUnintended = hasVault && coreState === 'stopped';
  if (coreErr !== null || coreStoppedUnintended) {
    const code = effectiveErrorCode(coreErr);
    // V0.1 禁止热切换错误交由工作空间专属重启引导卡处理，不误归类为 Core 崩溃
    if (
      code === 'vault_switch_requires_restart' ||
      code === 'lifecycle_violation' ||
      code === 'vault_json_missing' ||
      code === 'vault_format_unsupported' ||
      code === 'vault_schema_unsupported' ||
      code === 'vault_migration_required' ||
      code === 'vault_database_not_supported' ||
      code === 'migrations_missing' ||
      code === 'migration_journal_missing' ||
      code === 'sql_incomplete' ||
      code === 'db_migration_history_unknown' ||
      code === 'db_upgrade_not_supported' ||
      code === 'db_key_state_unknown' ||
      code === 'db_fingerprint_mismatch' ||
      code === 'db_unreadable' ||
      code === 'vault_key_missing' ||
      code === 'vault_key_unavailable' ||
      code === 'vault_key_corrupt' ||
      code === 'vault_key_invalid' ||
      code === 'vault_fingerprint_mismatch' ||
      code === 'recovery_not_implemented'
    ) {
      return null;
    }

    const cls = classifyErrorRecoverability(coreErr, coreState, {
      rejection: options?.rejection,
      workspaceCanRetry: options?.workspaceCanRetry,
    });
    const recoveryPath =
      (coreErr && 'recoveryPath' in coreErr ? coreErr.recoveryPath : null) ??
      options?.rejection?.recoveryPath ??
      null;
    const detailLines = extractErrorDetailLines(coreErr);
    const mergedDetails =
      detailLines.length > 0
        ? detailLines
        : options?.rejection && code !== null && options.rejection.code === code && options.rejection.detail
          ? options.rejection.detail
          : [];
    return {
      kind: 'core_stopped_unexpectedly',
      title: '本地服务已停止（Core 异常退出）',
      badgeLabel: '本地服务已停止',
      description: coreStoppedUnintended
        ? '当前工作空间关联的本地核心服务已停止运行，无法继续读写本地数据库。拾念不会伪造恢复成功。'
        : '本地核心服务异常退出或未能完成启动，当前本地服务已停止运行，不会伪造恢复成功。',
      guidance:
        cls.recoverability === 'retryable'
          ? '该错误属于可重试类型，请在确认本地资源与权限正常后点击「重新尝试」，或点击「返回工作空间选择」。'
          : '该错误在当前版本中无法自动恢复。请查看下方结构化错误码与停机诊断事实，确认原进程状态后重启应用或点击「返回工作空间选择」。',
      recoverability: cls.recoverability,
      recoverabilityLabel: cls.badgeLabel,
      errorCode: code,
      causeCode: extractErrorCauseCode(coreErr) ?? options?.rejection?.causeCode ?? null,
      structuredReason: extractErrorReason(coreErr),
      backendReason: coreErr && coreErr.message.trim().length > 0 ? coreErr.message.trim() : null,
      detailLines: mergedDetails,
      recoveryPath,
      allowRetry: cls.recoverability === 'retryable',
      allowBackToSelect: true,
      exitStatus: meaningfulExitStatus,
      lastStop: meaningfulLastStop,
    };
  }

  return null;
}

/* ==========================================================================
 * 5. VaultError 锁冲突与锁所有权未知解析（零自动恢复倒计时）
 * ========================================================================== */

export type VaultLockReasonKind =
  | 'concurrent_release'
  | 'writer_status_unknown'
  | 'owner_unknown'
  | 'live_process'
  | 'creating'
  | 'other_host'
  | 'other_vault'
  | 'unknown';

export interface VaultLockPresentation {
  readonly isLocked: boolean;
  readonly lockKind: VaultLockReasonKind;
  /** 明确区分「可重试错误」与「当前版本无法自动恢复」 */
  readonly recoverability: ErrorRecoverability;
  readonly recoverabilityLabel: string;
  /** 主标题：如实描述锁阻断或所有权未知状态 */
  readonly title: string;
  /** 状态徽章文案 */
  readonly badgeLabel: string;
  /** 结构化错误码（保留 VaultError.code / detailCode） */
  readonly errorCode: string;
  /** 可选：VaultError.causeCode 底层系统码 */
  readonly causeCode: string | null;
  /** 可选：后端结构化原因标识 */
  readonly structuredReason: string | null;
  /** 后端实际返回的错误原文（绝不丢弃、不被泛化文案覆盖）。 */
  readonly backendReason: string;
  /** 后端返回的附加结构化诊断明细行（VaultError.detail[]）。 */
  readonly detailLines: readonly string[];
  /** 面向用户的安全说明（绝不提供强制解锁、绝不展示未经证实的倒计时）。 */
  readonly guidance: string;
  /** FIX-C08：主进程上报的当前锁所有权只读视图（可选）。 */
  readonly lockOwner: NormalizedLockOwnerView | null;
}

export interface VaultLockPresentationOptions {
  readonly rejection?: NormalizedWorkspaceRejection | null;
  readonly lockOwner?: NormalizedLockOwnerView | null;
  readonly workspaceCanRetry?: boolean | null;
}

/** 判断错误是否命中排他锁保护，并返回不含倒计时的结构化展示模型（融合 FIX-C08 rejection/lockOwner）。 */
export function parseVaultLockPresentation(
  error: DesktopErrorLike | DesktopErrorState | null,
  options?: VaultLockPresentationOptions
): VaultLockPresentation | null {
  const rejection = options?.rejection ?? null;
  const fallbackLockErr: DesktopErrorState | null =
    error === null && rejection !== null && VAULT_LOCK_ERROR_CODES.has(rejection.code)
      ? {
          code: rejection.code,
          message: rejection.message,
          recoveryPath: rejection.recoveryPath,
          detail: rejection.detail,
          causeCode: rejection.causeCode,
          retryable: rejection.retryable,
        }
      : null;
  const target = error ?? fallbackLockErr;
  if (!target) return null;

  const detailCode = 'detailCode' in target ? target.detailCode : undefined;
  const matchedCode =
    typeof detailCode === 'string' && VAULT_LOCK_ERROR_CODES.has(detailCode)
      ? detailCode
      : VAULT_LOCK_ERROR_CODES.has(target.code)
        ? target.code
        : null;
  if (matchedCode === null) return null;

  const matchingRejection = rejection !== null && rejection.code === matchedCode ? rejection : null;
  const directDetails = extractErrorDetailLines(target);
  const detailLines =
    directDetails.length > 0
      ? directDetails
      : matchingRejection?.detail && matchingRejection.detail.length > 0
        ? matchingRejection.detail
        : [];
  const causeCode = extractErrorCauseCode(target) ?? matchingRejection?.causeCode ?? null;
  const structuredReason = extractErrorReason(target);
  const backendReason =
    target.message && target.message.trim().length > 0
      ? target.message.trim()
      : matchingRejection?.message || '工作空间排他锁（vault.lock）当前处于保护状态，暂时不可打开。';
  const combined = `${backendReason}\n${detailLines.join('\n')}\n${structuredReason ?? ''}`;

  let lockKind: VaultLockReasonKind = 'unknown';
  let recoverability: ErrorRecoverability = 'non_recoverable';
  let title = '工作空间暂时不可打开 · 排他锁保护中';
  let badgeLabel = '排他锁保护中';
  let guidance =
    '为防止多进程同时写入同一 SQLite 数据库导致损坏，主进程已按安全门禁拒绝打开。当前版本无法自动确认锁可安全解除，前端不提供强制解锁，请核实写入进程状态或返回工作空间选择。';

  if (/在检查期间消失|并发释放|本次取锁未成功，请重试/.test(combined)) {
    lockKind = 'concurrent_release';
    recoverability = 'retryable';
    title = '工作空间锁状态已变化 · 本次取锁未完成';
    badgeLabel = '并发释放竞争';
    guidance =
      '检查排他锁期间原锁已被释放，本次取锁按安全策略中止。你可以直接点击「重新尝试」重新执行完整取锁与安全校验，或点击「返回工作空间选择」。';
  } else if (
    matchedCode === 'vault_lock_owner_unknown' ||
    matchedCode === 'vault_lock_legacy_unknown' ||
    matchedCode === 'vault_lock_unreadable' ||
    matchedCode === 'vault_lock_unparsable' ||
    /无法读取|不可解析|所有权未知|旧格式|缺少\s*lockOwnerId|无法确认持有者|无法确认写入者|无法证明其写入者已停止|owner_unknown|legacy_lock/.test(
      combined
    )
  ) {
    lockKind = 'owner_unknown';
    recoverability = 'non_recoverable';
    title = '工作空间暂时不可打开 · 锁所有权未知';
    badgeLabel = '锁所有权未知';
    guidance =
      '当前无法确认排他锁的真实所有者，或锁文件无法读取/不可解析/属于旧格式锁（缺少 lockOwnerId）。当前版本（V0.1）不会自动回收该锁，也不提供强制解锁。请先确认没有残留拾念 / shinian-core 进程及同步设备占用，保全原数据后返回工作空间选择。';
  } else if (
    matchedCode === 'vault_lock_grace_period' ||
    matchedCode === 'vault_lock_heartbeat_grace' ||
    /心跳宽限期|宽限期|不存活|异常退出|writer_unknown/.test(combined)
  ) {
    lockKind = 'writer_status_unknown';
    recoverability = 'non_recoverable';
    title = '工作空间暂时不可打开 · 旧写入者状态未知';
    badgeLabel = '旧写入者状态未知';
    guidance =
      '检测到工作空间存在残留排他锁，且主进程无法获得旧写入者（Core）已完全退出的可靠证明。为防止双写损坏数据库，当前版本不会展示自动恢复倒计时，也不会自动或强制解锁。请确认本机无残留拾念 / shinian-core 进程并保全原数据，或先返回工作空间选择。';
  } else if (matchedCode === 'vault_lock_foreign_host' || /另一台主机|跨机/.test(combined)) {
    lockKind = 'other_host';
    recoverability = 'non_recoverable';
    title = '工作空间暂时不可打开 · 锁由另一台主机持有';
    badgeLabel = '跨主机锁保护';
    guidance =
      '排他锁记录的持有者位于另一台主机（常见于同步盘目录）。当前版本无法在本机自动恢复跨主机锁，请先在原设备正常关闭拾念并等待同步完成，避免多端并发写入损坏数据库。';
  } else if (matchedCode === 'vault_lock_wrong_vault' || /属于另一个\s*Vault|归属/.test(combined)) {
    lockKind = 'other_vault';
    recoverability = 'non_recoverable';
    title = '工作空间暂时不可打开 · 锁归属与当前工作空间不符';
    badgeLabel = '锁归属不符';
    guidance =
      '该目录下的锁文件归属于另一个工作空间，可能发生过目录替换或拷贝。当前版本无法自动恢复，已按安全门禁拒绝打开，请核对目录来源或返回工作空间选择。';
  } else if (/尚未写完|正在创建锁/.test(combined)) {
    lockKind = 'creating';
    recoverability = 'retryable';
    title = '工作空间暂时不可打开 · 另一进程正在初始化锁';
    badgeLabel = '锁初始化中';
    guidance =
      '检测到另一进程正在创建该工作空间的排他锁。请稍候确认另一进程状态后点击「重新尝试」（重走完整安全校验），或返回工作空间选择。';
  } else if (/另一个拾念实例|受管写入者|存活|另一个拾念进程|本进程已持有/.test(combined)) {
    lockKind = 'live_process';
    recoverability = 'retryable';
    title = '工作空间暂时不可打开 · 正被另一拾念实例持有';
    badgeLabel = '已被另一实例持有';
    guidance =
      '数据目录正被另一个存活的拾念窗口占用。请先关闭另一个正在运行的拾念窗口后点击「重新尝试」；若原进程已异常退出，下次打开时软件会自动安全清理残留锁。';
  }

  // 若后端显式标注 retryable === false（含 FIX-C08 rejection.retryable / workspace.canRetry），强制收紧为不可自动恢复
  const explicitRetryable = (target as { readonly retryable?: unknown }).retryable;
  if (
    explicitRetryable === false ||
    matchingRejection?.retryable === false ||
    options?.workspaceCanRetry === false
  ) {
    recoverability = 'non_recoverable';
  }

  return {
    isLocked: true,
    lockKind,
    recoverability,
    recoverabilityLabel: recoverability === 'retryable' ? '可重试错误' : '当前版本无法自动恢复',
    title,
    badgeLabel,
    errorCode: matchedCode,
    causeCode,
    structuredReason,
    backendReason,
    detailLines,
    guidance,
    lockOwner: options?.lockOwner ?? null,
  };
}
