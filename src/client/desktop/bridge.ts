/**
 * src/client/desktop/bridge.ts —— 桌面桥接探测 + 能力检测 + 错误归一化
 *
 * 归属：`SHINIAN DESKTOP-001BC` · FRONTEND-CONTRACT（契约 §7.1 / §7.2-1 / §7.2-2）
 * 状态：**UNVERIFIED —— 本轮只有源码与静态类型检查；未在真实 Electron 窗口里运行验证。**
 *
 * 三条硬约束（契约 §7.2-1）：
 *   1. Web 模式下必须安全运行：`window.shinianDesktop === undefined` → `isDesktopRuntime() === false`；
 *   2. **绝不抛未捕获异常**：本文件所有探测函数都返回结构化结果，任何抛出都在内部收敛；
 *   3. **绝不 polyfill 假能力、绝不 mock 数据**：桥接缺失或能力不完整时，一律返回明确的
 *      `desktop_unavailable` / `desktop_bridge_incomplete` 错误，不返回任何伪造的 Vault / 状态。
 *
 * 探测方式是**运行时形状探测**（逐个方法 `typeof === 'function'`），不是 `'shinianDesktop' in window`
 * 这种存在性判断 —— 后者会被残留的空对象、被其它脚本污染的全局、或裁剪过的桥接骗过。
 */

import type { ShinianDesktopApi } from './types';

// ---------------------------------------------------------------------------
// 0. 运行模式与统一错误码
// ---------------------------------------------------------------------------

/** 运行模式：Web（浏览器 / 站点构建）或桌面（Electron renderer）。 */
export type RuntimeMode = 'web' | 'desktop';

/** 不是桌面运行时（或根本没有桥接）时的统一错误码。 */
export const DESKTOP_UNAVAILABLE_CODE = 'desktop_unavailable';

/** 在桌面里运行、但桥接被裁剪（缺方法）时的错误码 —— 与「不在桌面」严格区分。 */
export const DESKTOP_BRIDGE_INCOMPLETE_CODE = 'desktop_bridge_incomplete';

/** 未知错误的兜底错误码（绝不吞掉错误，也不猜测原因）。 */
export const DESKTOP_UNEXPECTED_CODE = 'desktop_unexpected';

/**
 * 渲染进程侧统一错误形状。
 *
 * 与 `DesktopIpcError` / `IpcErrorBody`（preload / 主进程侧）**结构兼容**，但不 import 它们：
 * renderer 不依赖 `desktop/**`。`normalizeDesktopError()` 用鸭子类型把两者归一。
 *
 * 两层码（Lead 定案，2026-11-30）：
 *   - `code`：**严格**是契约 §3.6 的 10 个 IPC 码之一（或前端桥接层自身的 3 个码）—— 用于**归类**；
 *   - `detailCode`：可选的**精确原因**，透传 `vault_locked` / `vault_format_unsupported` /
 *     `core_ready_timeout` 这类具体码 —— 用于**精确文案**。
 *   UI 展示时优先用 `detailCode` 给精确文案、`code` 给归类文案；两者都缺失才走「未知错误」兜底。
 */
export interface DesktopErrorLike {
  readonly code: string;
  readonly message: string;
  readonly detailCode?: string;
  /** 可选：VaultError / 后端附加的结构化诊断明细行。 */
  readonly detail?: readonly string[] | null;
  /** 可选：VaultError 底层系统原因码（如 EACCES / EBUSY）。 */
  readonly causeCode?: string | null;
  /** 可选：后端结构化原因分类（不含密钥/令牌）。 */
  readonly reason?: string | null;
  /** 可选：后端显式声明是否可重试。 */
  readonly retryable?: boolean;
}

// ---------------------------------------------------------------------------
// 1. 方法清单（契约 §3.1：11 个 invoke + 1 个事件订阅）
// ---------------------------------------------------------------------------

/** 001A 既有 7 个方法名（桥接「像不像桌面桥」的身份判据）。 */
const V1_METHOD_NAMES = [
  'selectVaultDir',
  'switchVault',
  'getVaultInfo',
  'pickPdfFile',
  'runOfflineBackup',
  'openExternalUrl',
  'getAppMeta',
] as const;

/** 001BC 新增 4 个方法 + 1 个事件订阅。 */
const V2_METHOD_NAMES = [
  'createVault',
  'openVault',
  'getRecentVaults',
  'getDesktopState',
  'onWorkspaceChanged',
] as const;

/** 阶段三新增 4 个方法（停机灾备列表/恢复 + 恢复密钥导出/导入）。 */
const V3_METHOD_NAMES = [
  'listOfflineBackups',
  'restoreOfflineBackup',
  'exportRecoveryKey',
  'importRecoveryKey',
] as const;

/** 全部成员名，供文档 / 诊断 / 缺失项展示。 */
export const DESKTOP_METHOD_NAMES: readonly string[] = [
  ...V1_METHOD_NAMES,
  ...V2_METHOD_NAMES,
  ...V3_METHOD_NAMES,
];

/** 能力报告：UI 可以如实告诉用户「缺什么」，而不是笼统地说「不可用」。 */
export interface DesktopCapabilityReport {
  /** `desktop` = 存在形状正确的桥接；`web` = 浏览器或桥接不可辨认。 */
  readonly runtimeMode: RuntimeMode;
  /** 桥接对象存在且 001A 的 7 个方法都是函数。 */
  readonly bridgePresent: boolean;
  /** 001BC 的 4 个方法 + 1 个事件订阅也齐全（只有此时 `getDesktopBridge()` 才返回桥接）。 */
  readonly capabilityComplete: boolean;
  /** 缺失的成员名（空数组 = 全部具备）。 */
  readonly missing: readonly string[];
}

// ---------------------------------------------------------------------------
// 2. 运行时形状探测
// ---------------------------------------------------------------------------

/**
 * 读取 `window.shinianDesktop` 的原始候选值。
 *
 * - 非浏览器环境（SSR / 单元测试无 DOM）→ `null`；
 * - 不是对象 / 是 `null` / 是函数 / 是字符串 → `null`（**不信任任何非对象值**）。
 */
function readBridgeHost(): Record<string, unknown> | null {
  if (typeof window === 'undefined') return null;
  const candidate: unknown = window.shinianDesktop;
  if (typeof candidate !== 'object' || candidate === null) return null;
  return candidate as Record<string, unknown>;
}

/**
 * 探测桥接形状。**从不抛出**（所有分支都返回值）。
 *
 * 身份判据：001A 的 7 个方法必须都是函数 —— 只有满足时才认为「当前确实在桌面运行时」；
 * 完整能力要求再加上 001BC 的 5 个成员（4 方法 + 1 事件订阅）。
 */
export function probeDesktopCapabilities(): DesktopCapabilityReport {
  const host = readBridgeHost();
  if (host === null) {
    return {
      runtimeMode: 'web',
      bridgePresent: false,
      capabilityComplete: false,
      missing: DESKTOP_METHOD_NAMES,
    };
  }
  const hasV1Shape = V1_METHOD_NAMES.every((name) => typeof host[name] === 'function');
  const missing = DESKTOP_METHOD_NAMES.filter((name) => typeof host[name] !== 'function');
  return {
    runtimeMode: hasV1Shape ? 'desktop' : 'web',
    bridgePresent: hasV1Shape,
    capabilityComplete: missing.length === 0,
    missing,
  };
}

/** 是否在桌面运行时（桥接形状成立）。Web 模式恒为 `false`。 */
export function isDesktopRuntime(): boolean {
  return probeDesktopCapabilities().bridgePresent;
}

/** 当前运行模式：`'web'` | `'desktop'`。 */
export function getRuntimeMode(): RuntimeMode {
  return probeDesktopCapabilities().runtimeMode;
}

/**
 * 取完整可用的桥接；不完整或不存在一律返回 `null`。
 *
 * **不要**用返回值去猜能力：返回 `null` 而 `isDesktopRuntime() === true` 表示
 * 「在桌面里但桥接被裁剪」，此时应展示 `desktop_bridge_incomplete` 而不是假装 Web。
 */
export function getDesktopBridge(): ShinianDesktopApi | null {
  const report = probeDesktopCapabilities();
  if (!report.bridgePresent || !report.capabilityComplete) return null;
  if (typeof window === 'undefined') return null;
  return window.shinianDesktop ?? null;
}

// ---------------------------------------------------------------------------
// 3. 错误归一化（`DesktopIpcError` + 未知错误 → `{ code, message }`）
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 能力缺失时的统一错误（**不是异常**，调用方直接展示即可）。
 *
 * 区分两种情况：
 *   - 不在桌面运行时 → `desktop_unavailable`（例如 Web 模式直接打开了桌面入口页）；
 *   - 在桌面但桥接缺方法 → `desktop_bridge_incomplete`（明确列出缺哪些）。
 */
export function unavailableDesktopError(): DesktopErrorLike {
  const report = probeDesktopCapabilities();
  if (!report.bridgePresent) {
    return {
      code: DESKTOP_UNAVAILABLE_CODE,
      message: '当前不在桌面应用内运行（未检测到 window.shinianDesktop），本地工作空间能力不可用。',
    };
  }
  return {
    code: DESKTOP_BRIDGE_INCOMPLETE_CODE,
    message: `桌面桥接能力不完整，缺少：${report.missing.join('、')}。请更新到匹配的桌面版本。`,
  };
}

/**
 * 把任意抛出物归一化为 `{ code, message, detailCode? }`。
 *
 * 处理顺序：
 *   1. 带 `code` 的对象（`DesktopIpcError` 与主进程错误体都是这种鸭子类型）→ 保留其 code/message，
 *      并**原样保留可选 `detailCode`**（精确原因，见 `DesktopErrorLike` 注释）；
 *   2. 只有 `message` 的 `Error` → 兜底 code + 原始 message；
 *   3. 字符串 → 兜底 code + 原始字符串；
 *   4. 其它 → 兜底 code + 可读文案。
 *
 * 本函数**从不抛出**，因此可以在 `catch` 里无条件使用。
 */
export function normalizeDesktopError(error: unknown): DesktopErrorLike {
  if (isRecord(error)) {
    const rawCode = error['code'];
    const rawMessage = error['message'];
    const rawDetail = error['detailCode'];
    const rawDetailLines = error['detail'];
    const rawCauseCode = error['causeCode'];
    const rawReason = error['reason'];
    const rawRetryable = error['retryable'];
    const code = typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : DESKTOP_UNEXPECTED_CODE;
    const message =
      typeof rawMessage === 'string' && rawMessage.length > 0 ? rawMessage : describeDesktopErrorCode(code);
    const detail = Array.isArray(rawDetailLines)
      ? rawDetailLines.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined;
    const causeCode =
      typeof rawCauseCode === 'string' && rawCauseCode.trim().length > 0 ? rawCauseCode.trim() : undefined;
    const reason =
      typeof rawReason === 'string' && rawReason.trim().length > 0 ? rawReason.trim() : undefined;
    const retryable = typeof rawRetryable === 'boolean' ? rawRetryable : undefined;
    return {
      code,
      message,
      ...(typeof rawDetail === 'string' && rawDetail.length > 0 ? { detailCode: rawDetail } : {}),
      ...(detail && detail.length > 0 ? { detail } : {}),
      ...(causeCode !== undefined ? { causeCode } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(retryable !== undefined ? { retryable } : {}),
    };
  }
  if (typeof error === 'string' && error.length > 0) {
    return { code: DESKTOP_UNEXPECTED_CODE, message: error };
  }
  if (typeof error === 'number' || typeof error === 'boolean') {
    return { code: DESKTOP_UNEXPECTED_CODE, message: describeDesktopErrorCode(DESKTOP_UNEXPECTED_CODE) + `（${String(error)}）` };
  }
  return { code: DESKTOP_UNEXPECTED_CODE, message: describeDesktopErrorCode(DESKTOP_UNEXPECTED_CODE) };
}

/**
 * 两层码的展示合成：精确原因（`detailCode`）优先，同时保留后端原始消息（绝不吞掉真实等待/拒绝原因）。
 *
 * 返回 `{ headline, category, backendDetail }`：
 *   - `headline`：给用户看的主文案（尽量精确）；
 *   - `category`：归类文案（`null` = 没有可用的归类信息）；
 *   - `backendDetail`：当后端返回了与静态文案不同的真实原始消息时原样保留，供界面明确展示。
 */
export function describeDesktopError(error: DesktopErrorLike): {
  readonly headline: string;
  readonly category: string | null;
  readonly backendDetail: string | null;
} {
  const detail = error.detailCode;
  const trimmedMsg = error.message.trim();
  if (typeof detail === 'string' && detail.length > 0) {
    const mapped = describeDesktopErrorCode(detail);
    const backendDetail = trimmedMsg.length > 0 && trimmedMsg !== mapped ? trimmedMsg : null;
    return {
      headline: mapped,
      category: describeDesktopErrorCode(error.code),
      backendDetail,
    };
  }
  return {
    headline: trimmedMsg.length > 0 ? trimmedMsg : describeDesktopErrorCode(error.code),
    category: null,
    backendDetail: null,
  };
}

// ---------------------------------------------------------------------------
// 4. 错误码 → 建议 UI 文案（静态字典，非 mock 数据；权威表见接入文档 §3）
// ---------------------------------------------------------------------------

const DESKTOP_ERROR_TEXT: Readonly<Record<string, string>> = {
  // —— 契约 §3.6：10 个 IPC 错误码（6 既有 + 4 新增）——
  ipc_untrusted_sender: '请求来源未通过桌面校验（不是可信窗口），已拒绝。',
  ipc_frame_origin_rejected: '请求来自不被允许的页面地址，已拒绝。',
  ipc_invalid_input: '请求参数不合法，操作未执行。',
  ipc_vault_not_open: '当前没有打开的工作空间，请先创建或打开一个工作空间。',
  ipc_vault_mismatch: '请求的工作空间与当前打开的并不是同一个，已拒绝。',
  ipc_handler_failed: '桌面主进程处理该操作时失败，请稍后重试。',
  ipc_path_not_granted: '该目录没有经过你用系统对话框授权，拾念不会访问它。',
  ipc_generation_stale: '工作空间刚刚切换过，这次请求已过期，请重试。',
  ipc_vault_busy: '工作空间正在初始化或处理中，请稍候再试。',
  vault_switch_requires_restart: '当前版本（V0.1）不支持运行中切换工作空间：一个应用进程仅对应一个活动工作空间，请先安全关闭拾念后重新启动，再选择目标工作空间。',
  ipc_unsupported_in_state: '当前状态下不能执行这个操作。',
  // —— preload 自身的 fail-closed 码（001A 既有）——
  ipc_malformed_response: '桌面主进程返回了无法识别的响应，已按失败处理。',
  // —— 前端桥接层 ——
  desktop_unavailable: '当前不在桌面应用内运行，本地工作空间能力不可用。',
  desktop_bridge_incomplete: '桌面桥接能力不完整，请更新桌面应用。',
  desktop_unexpected: '操作未完成，原因未知。',
  // —— Vault / Core（主进程可能原样透传，见 desktop/vaultTypes.ts 与契约 §5 / §6）——
  vault_locked: '工作空间暂时不可打开（排他锁保护中），请查看下方结构化原因，切勿强制解锁或绕过安全门禁。',
  vault_lock_grace_period: '工作空间暂时不可打开：检测到排他锁且旧写入者退出尚未获得可靠证明，当前版本不会自动解除锁。',
  vault_lock_heartbeat_grace: '工作空间暂时不可打开：检测到排他锁且旧写入者退出尚未获得可靠证明，当前版本不会自动解除锁。',
  vault_lock_owner_unknown: '工作空间暂时不可打开：排他锁所有权未知，当前版本无法自动确认并恢复。',
  vault_lock_legacy_unknown: '工作空间暂时不可打开：检测到旧格式排他锁且无法确认持有者身份，当前版本无法自动恢复。',
  vault_lock_unreadable: '工作空间暂时不可打开：排他锁文件无法读取，锁所有权与写入者状态未知，当前版本无法自动恢复。',
  vault_lock_unparsable: '工作空间暂时不可打开：排他锁文件内容不可解析，锁所有权未知，当前版本拒绝自动回收。',
  vault_lock_foreign_host: '工作空间暂时不可打开：排他锁由另一台主机持有，当前版本无法在本机自动恢复。',
  vault_lock_wrong_vault: '工作空间暂时不可打开：目录内的排他锁属于另一个工作空间，当前版本已拒绝打开。',
  vault_writer_unknown: '工作空间暂时不可打开：旧写入者进程状态未知，当前版本无法自动确认安全回收。',
  vault_previous_writer_unknown: '工作空间暂时不可打开：旧写入者进程状态未知，当前版本无法自动确认安全回收。',
  vault_lock_ownership_lost: '工作空间排他锁所有权已丢失，主进程已禁止继续初始化本地核心，当前版本无法自动恢复。',
  exiting_in_progress: '应用正在安全退出中，已拒绝新的工作空间操作，请等待完全退出后重新启动拾念。',
  lifecycle_violation: '当前应用进程已绑定活动工作空间（V0.1 单进程单工作空间策略），如需更换请先安全退出后重新启动。',
  vault_format_unsupported: '这个工作空间由更新版本的拾念创建，当前版本无法打开或自动恢复，请升级应用。',
  vault_schema_unsupported: '工作空间数据库结构版本与当前客户端不兼容，当前版本无法自动恢复，请升级应用。',
  vault_migration_required: '该工作空间需要数据迁移，当前桌面版本禁止静默迁移，无法自动恢复。',
  vault_json_missing: '工作空间缺少 vault.json 元数据文件，无法打开，当前版本无法自动恢复。',
  migrations_missing: '缺少数据库迁移资源目录，应用构建不完整，当前版本无法自动恢复。',
  migration_journal_missing: '缺少数据库迁移清单（_journal.json），应用构建不完整，当前版本无法自动恢复。',
  sql_incomplete: '数据库迁移 SQL 资源不完整，为防止损坏数据已拒绝打开，当前版本无法自动恢复。',
  db_migration_history_unknown: '数据库迁移历史缺失或不可识别，当前版本拒绝猜测结构，无法自动恢复。',
  db_upgrade_not_supported: '数据库版本需要升级迁移，当前版本不支持自动迁移，请升级或按迁移指引操作。',
  vault_database_not_supported: '工作空间数据库状态不被当前版本支持，已按安全门禁拒绝打开，当前版本无法自动恢复。',
  db_key_state_unknown: '数据库加密密钥状态未知，无法验证与当前工作空间主密钥的一致性，当前版本无法自动恢复。',
  db_fingerprint_mismatch: '数据库记录的主密钥指纹与当前工作空间密钥不匹配，已拒绝打开，当前版本无法自动恢复。',
  db_unreadable: '本地数据库文件无法读取或已损坏，当前版本无法自动恢复，请先保全原文件。',
  vault_corrupt: '工作空间元数据已损坏，拾念不会把它当作有效工作空间，当前版本无法自动恢复。',
  vault_fingerprint_mismatch: '本机保存的主密钥与该工作空间不匹配（可能来自换机或密钥文件错配），当前版本无法自动恢复。',
  vault_path_unsafe: '该路径包含符号链接 / 目录联接或存在字面歧义，出于安全考虑拒绝使用。',
  vault_not_found: '目标目录不是一个拾念工作空间。',
  vault_already_exists: '该目录已经是拾念工作空间，请直接「打开」而不是「创建」。',
  vault_key_missing: '本机缺少这个工作空间的密钥文件，无法打开（不会自动生成新密钥覆盖旧数据）。',
  vault_key_unavailable: '当前无法解开密钥信封，请确认系统安全存储可用。',
  vault_key_corrupt: '密钥信封损坏或口令不正确，无法解开，当前版本无法自动恢复。',
  vault_key_invalid: '主密钥格式非法，当前版本拒绝继续打开。',
  vault_io_error: '读写工作空间目录失败，请检查权限或磁盘空间后可重试。',
  core_ready_timeout: '本地核心在握手超时内没有就绪，可排查环境负载后重试。',
  core_ready_failed: '本地服务已停止：本地核心未能在就绪握手中启动，工作空间暂时不可打开。',
  core_ready_failed_unreclaimed: '本地服务已停止且旧写入者未确认退出：已保留工作空间锁以防双写，当前版本无法自动恢复。',
  core_ready_identity_mismatch: '本地服务已停止：本地核心就绪身份校验不匹配，已按安全策略拒绝接管。',
  core_ready_rejected: '本地服务已停止：本地核心在初始化阶段拒绝启动。',
  core_fork_failed: '本地服务已停止：本地核心进程启动失败。',
  core_entry_missing: '本地服务已停止：本地核心入口文件缺失，当前安装或构建不完整，无法自动恢复。',
  core_entry_unreadable: '本地服务已停止：本地核心入口路径不可读或不是合法文件，当前版本无法自动恢复。',
  core_build_invalid: '本地服务已停止：本地核心构建产物校验未通过，无法自动恢复，请重新构建或重装。',
  core_manifest_missing: '本地服务已停止：缺少本地核心构建清单，当前构建不完整，无法自动恢复。',
  core_manifest_invalid: '本地服务已停止：本地核心构建清单损坏，无法自动恢复。',
  core_manifest_incompatible: '本地服务已停止：本地核心构建清单版本不兼容，无法自动恢复。',
  core_entry_hash_mismatch: '本地服务已停止：本地核心入口文件校验和不匹配，已按安全策略拒绝启动。',
  core_entry_esm_broken: '本地服务已停止：本地核心模块说明符校验失败，无法自动恢复。',
  core_entry_stale: '本地服务已停止：本地核心构建产物与源码不一致，请重新构建后再启动。',
  core_build_files_extra: '本地服务已停止：本地核心构建目录包含清单外的多余文件，已按严格候选一致性策略拒绝启动。',
  core_build_files_missing: '本地服务已停止：本地核心构建清单中的产物文件缺失，当前版本无法自动恢复。',
  core_build_path_unsafe: '本地服务已停止：本地核心构建清单包含越界或非规范路径，已按安全策略拒绝启动。',
  core_writer_conflict: '旧写入者状态未知：当前存在未释放或未确认停止的写入者冲突，禁止并发启动新写入者。',
  core_reported_error: '本地服务已停止：本地核心在运行期间上报致命错误，本版本不会自动重启或伪造恢复成功。',
  core_stopping: '本地核心正在关闭中，暂不接受新的初始化请求，请等待停机确认完成。',
  core_stop_unconfirmed: '旧写入者状态未知：本地核心未在兜底窗口内确认退出（未完成安全关闭），已保留工作空间锁，当前版本无法自动恢复。',
  core_stop_identity_mismatch: '停机证据与当前本地核心实例身份不符，主进程已保留工作空间排他锁，当前版本无法自动恢复。',
  core_shutdown_not_clean: '本地核心进程虽已退出，但数据库未确认干净关闭（请分别核查 Core 退出、数据库关闭与锁释放三项记录）。',
  core_stopped_unconfirmed: '旧写入者状态未知：本地核心未在兜底窗口内确认退出（未完成安全关闭），已保留工作空间锁，当前版本无法自动恢复。',
  core_stop_not_confirmed: '旧写入者状态未知：尚未收到可信退出确认，未完成安全关闭，工作空间暂时不可打开。',
  core_stop_failed: '旧写入者状态未知：本地核心停机编排异常，无法确认旧进程已安全退出，当前版本无法自动恢复。',
  core_start_aborted: '旧写入者状态未知：启动阶段停机未能确认旧进程退出，为避免同时写入，当前版本无法自动恢复。',
  core_previous_not_stopped: '旧写入者状态未知：上一次的本地核心尚未确认停止，为避免同时写入已拒绝启动。',
  core_exited_before_ready: '本地服务已停止：本地核心在就绪前异常退出，不会伪造恢复成功。',
  core_exited_unexpectedly: '本地服务已停止：本地核心进程异常退出，当前工作空间不可继续写入，不会伪造恢复成功。',
  core_error_requires_reset: '本地服务已停止：本地核心处于错误锁定状态，当前版本无法自动恢复，请返回工作空间选择或重启应用。',
  workspace_switch_failed: '切换工作空间未完成，请核查本地核心与工作空间状态后处理。',
  startup_failed: '工作空间启动装配失败，请核查目录与日志后处理。',
  inherited_env_rejected: '检测到不安全的继承环境变量，桌面模式已按安全边界拒绝启动（无法自动恢复，请清空环境后重启）。',
  recovery_not_implemented: '恢复密钥向导本轮尚未实现（接口契约已定义），当前版本无法自动恢复。',
};

/**
 * 错误码 → 建议的用户可读文案。
 *
 * 只做字典查询与兜底拼接，**不猜测原因**：未收录的错误码会保留原始 code，便于排查与反馈。
 */
export function describeDesktopErrorCode(code: string): string {
  const text = DESKTOP_ERROR_TEXT[code];
  if (typeof text === 'string') return text;
  return `操作未完成（错误码：${code}）。`;
}
