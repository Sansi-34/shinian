/**
 * src/client/desktop/workspace.ts —— 工作空间操作封装 + `useWorkspaceState()` hook
 *
 * 归属：`SHINIAN DESKTOP-001BC` · FRONTEND-CONTRACT（契约 §7.1 / §7.2-1 / §7.2-5）
 * 状态：**UNVERIFIED —— 本轮只有源码与静态类型检查；未在真实 Electron 窗口里运行验证。**
 *
 * 约定（给 Antigravity / 后续页面用）：
 *   1. **页面不得直接摸 `window.shinianDesktop`**：一律经过本文件；本文件内部只走 `bridge.ts`。
 *   2. Web 模式下每个方法都返回结构化失败 `{ ok:false, error:{ code:'desktop_unavailable' } }`，
 *      **不抛异常、不返回假数据、不假装成功**。
 *   3. 结果类型是显式联合：调用方必须 `if (!result.ok)` 处理失败，避免「静默空值」。
 *   4. `createVault` / `openVault` 的 `dirPath` 必须是**用户经系统对话框选定的目录**
 *      （契约 §3.4：主进程只接受 `vaultSelectDir` 返回的路径或 app-config 里记录的路径，
 *      其它来源一律 `ipc_path_not_granted`）。因此本文件提供 `selectVaultDir()` 作为前置步骤 ——
 *      这是「创建工作空间 / 打开已有」唯一的合法入口，页面**不要**自行拼路径。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getDesktopBridge,
  getRuntimeMode,
  normalizeDesktopError,
  unavailableDesktopError,
  type DesktopErrorLike,
  type RuntimeMode,
} from './bridge';
import {
  classifyErrorRecoverability,
  effectiveErrorCode,
  isHotSwitchDisabledInRuntime,
  isSwitchRequiresRestartError,
  normalizeDesktopCoreExitStatus,
  normalizeDesktopCoreStopRecord,
  normalizeDesktopErrorState,
  normalizeDesktopLockOwnerView,
  normalizeDesktopWorkspaceRejection,
  type NormalizedCoreExitStatus,
  type NormalizedCoreStopRecord,
  type NormalizedLockOwnerView,
  type NormalizedWorkspaceRejection,
} from './status';
import type {
  CoreLifecycleState,
  DesktopErrorState,
  DesktopState,
  KeyProtectionStatus,
  RecentVaultEntry,
  ShinianDesktopApi,
  VaultInfo,
  WorkspaceChangedEvent,
  WorkspaceInitState,
} from './types';

// ---------------------------------------------------------------------------
// 1. 统一结果类型
// ---------------------------------------------------------------------------

/** 桌面操作结果：要么带值，要么带结构化错误。**没有第三种状态**。 */
export type DesktopResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DesktopErrorLike };

/** 内部：把一次桥接调用收敛成 `DesktopResult`（能力缺失 / 抛出 全部归一，从不抛）。 */
async function callBridge<T>(run: (api: ShinianDesktopApi) => Promise<T>): Promise<DesktopResult<T>> {
  const api = getDesktopBridge();
  if (api === null) {
    return { ok: false, error: unavailableDesktopError() };
  }
  try {
    const value = await run(api);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: normalizeDesktopError(error) };
  }
}

// ---------------------------------------------------------------------------
// 2. 工作空间操作（契约 §3.1 的 11 个方法里与本工作流相关的部分）
// ---------------------------------------------------------------------------

/**
 * 打开系统原生目录选择对话框（契约 §3.1 方法 1）。
 *
 * 返回 `null` = 用户取消；返回字符串 = 该目录已进入主进程的路径授予表，
 * 随后可以安全地传给 `createVault()` / `openVault()`。
 */
export function selectVaultDir(): Promise<DesktopResult<string | null>> {
  return callBridge((api) => api.selectVaultDir());
}

/** 在「已经通过原生对话框选择过」的目录上创建新 Vault。 */
export function createVault(options: { dirPath: string; label?: string }): Promise<DesktopResult<VaultInfo>> {
  const dirPath = options.dirPath;
  const label = options.label;
  return callBridge((api) =>
    label === undefined || label.length === 0 ? api.createVault({ dirPath }) : api.createVault({ dirPath, label })
  );
}

/** 打开既有 Vault（同一目录已被本应用打开 → 返回同一会话，不重复启动写入者）。 */
export function openVault(options: { dirPath: string }): Promise<DesktopResult<VaultInfo>> {
  const dirPath = options.dirPath;
  return callBridge((api) => api.openVault({ dirPath }));
}

/** 切换到某个已知 vaultId 的工作空间（不改写路径授予表）。 */
export function switchVault(vaultId: string): Promise<DesktopResult<VaultInfo>> {
  return callBridge((api) => api.switchVault(vaultId));
}

/** 最近工作空间列表（来自 `userData/app-config.json`，不含任何路径扫描）。 */
export function getRecentVaults(): Promise<DesktopResult<readonly RecentVaultEntry[]>> {
  return callBridge((api) => api.getRecentVaults());
}

/** 当前活跃 Vault 的元信息；未打开任何工作空间时为 `null`（不是错误）。 */
export function getVaultInfo(): Promise<DesktopResult<VaultInfo | null>> {
  return callBridge((api) => api.getVaultInfo());
}

/** 一次性拉取完整桌面状态（初始化状态 + Vault + Core + 错误）。 */
export function getDesktopState(): Promise<DesktopResult<DesktopState>> {
  return callBridge((api) => api.getDesktopState());
}

// ---------------------------------------------------------------------------
// 3. 事件订阅（必须可靠取消）
// ---------------------------------------------------------------------------

/** 订阅句柄：`unsubscribe()` 幂等，可安全放进 `useEffect` 的 cleanup。 */
export interface WorkspaceSubscription {
  readonly subscribed: boolean;
  readonly error: DesktopErrorLike | null;
  unsubscribe(): void;
}

/**
 * 订阅工作空间 / Core 变化事件。
 *
 * - Web 模式 / 桥接不完整：返回 `subscribed:false` + 结构化错误，`unsubscribe()` 是空操作；
 * - 桌面模式：转调 preload 的 `onWorkspaceChanged`，并在 `unsubscribe()` 里调用它返回的
 *   `removeListener` 包装（契约 §3.3）。
 * - 取消订阅失败**不向 UI 抛错**：泄漏一个 listener 也不能让页面崩掉。
 */
export function subscribeWorkspaceChanged(
  listener: (event: WorkspaceChangedEvent) => void
): WorkspaceSubscription {
  const api = getDesktopBridge();
  if (api === null) {
    return {
      subscribed: false,
      error: unavailableDesktopError(),
      unsubscribe(): void {
        /* 未订阅成功，无事可做 */
      },
    };
  }
  try {
    const off = api.onWorkspaceChanged(listener);
    let active = true;
    return {
      subscribed: true,
      error: null,
      unsubscribe(): void {
        if (!active) return;
        active = false;
        try {
          off();
        } catch {
          /* 取消订阅失败只影响资源回收，不上报为业务错误 */
        }
      },
    };
  } catch (error) {
    return {
      subscribed: false,
      error: normalizeDesktopError(error),
      unsubscribe(): void {
        /* 未订阅成功，无事可做 */
      },
    };
  }
}

// ---------------------------------------------------------------------------
// 4. `useWorkspaceState()` —— 入口页/外壳共用的最小状态机
// ---------------------------------------------------------------------------

/** 入口界面生命周期：`loading → no-vault → opening → ready | error`（另有 web / unavailable）。 */
export type WorkspaceLifecycleView = 'web' | 'loading' | 'unavailable' | WorkspaceInitState;

/** 最近一次由用户触发的工作空间打开/创建/切换意图（用于 D3 锁等待后原路径安全重试）。 */
export type AttemptedVaultAction =
  | { readonly kind: 'open'; readonly dirPath: string }
  | { readonly kind: 'create'; readonly dirPath: string; readonly label?: string }
  | { readonly kind: 'switch'; readonly vaultId: string };

/** hook 暴露给界面的视图模型（只读 + 少量触发动作）。 */
export interface WorkspaceView {
  readonly lastMaintenance?: DesktopState['lastMaintenance'];
  readonly mode: RuntimeMode;
  readonly lifecycle: WorkspaceLifecycleView;
  readonly vault: VaultInfo | null;
  readonly recent: readonly RecentVaultEntry[];
  readonly coreState: CoreLifecycleState | null;
  /**
   * Core 最近一次当前错误（修订 R4 / FIX-05，已防御归一化，绝不出现 `undefined`）。
   * 仅当 Core 当前处于故障态时为活跃错误；若旧主进程未清空而当前已 `ready`，由状态分类器按已恢复历史处理。
   */
  readonly coreLastError: DesktopErrorState | null;
  /**
   * 已恢复的历史核心错误（DESKTOP-BOOT-003B FIX-05 `core.lastRecoveredError`）。
   * 仅用于诊断参考，绝不显示为当前故障。
   */
  readonly coreRecoveredError: DesktopErrorState | null;
  /** 当前 Core 实例 UUID（非敏感标识，不含端口与令牌；未就绪或旧主进程时为 `null`）。 */
  readonly coreInstanceId: string | null;
  /** FIX-C08：Core 实例绑定的生命周期代次（与顶层 Vault `generation` 区分；旧主进程或未建实例为 `null`）。 */
  readonly coreGeneration: number | null;
  /** FIX-C08：最近一次停机的进程侧退出结论（独立于数据库关闭状态；旧主进程未下发时为 `null`）。 */
  readonly coreExitStatus: NormalizedCoreExitStatus | null;
  /** FIX-C08：最近一次停机的五项独立记录（进程退出/退出码/数据库关闭/WAL checkpoint/锁释放）。 */
  readonly coreLastStop: NormalizedCoreStopRecord | null;
  /** FIX-C08：当前 Vault 锁的所有权视图（`known: false` 表示旧格式/不可解析/无法确认）。 */
  readonly lockOwner: NormalizedLockOwnerView | null;
  /** FIX-C08：上一次工作空间拒绝的结构化原因（含 `VaultError.detail[]`、`causeCode`、`retryable`）。 */
  readonly workspaceRejection: NormalizedWorkspaceRejection | null;
  /** FIX-C08：主进程权威声明是否允许在原路径重新尝试（旧主进程未下发时为 `null`）。 */
  readonly workspaceCanRetry: boolean | null;
  /** 当前代次内用户是否已确认收起「历史错误已恢复」提示。 */
  readonly recoveredErrorDismissed: boolean;
  /** 仅确认收起历史已恢复提示（绝不影响当前活跃错误）。 */
  readonly dismissRecoveredError: () => void;
  /** 权威离线限制标志（直接来自 `getDesktopState()`，不等二次异步 `getAppMeta()`）。 */
  readonly offlineOnly: boolean;
  /** 当前 Vault 生命周期代次（用于隔离过期提示）。 */
  readonly generation: number | null;
  /** 主密钥保护强度真实状态（修订 R2）。`null` = 还没拿到桌面状态。 */
  readonly keyProtection: KeyProtectionStatus | null;
  readonly error: DesktopErrorLike | null;
  /** 主进程给出的恢复路径 / 恢复说明（例如备份目录或日志路径）；无则为 `null`。 */
  readonly recoveryPath: string | null;
  /** 最近一次在原生目录对话框中主动取消的操作（仅用于温和状态反馈，绝不视为错误）。 */
  readonly lastCancelledAction: 'create' | 'open' | null;
  /** 有动作在进行中（原生对话框打开、创建/打开/切换请求在飞）→ 按钮应禁用。 */
  readonly busy: boolean;
  /** DESKTOP-BOOT-003D：V0.1 单进程单活动 Vault 策略 —— 已有活动工作空间时运行中禁用热切换，改为安全退出重启引导。 */
  readonly hotSwitchDisabled: boolean;
  /** 是否存在可按原路径安全重试的最近一次打开/创建/切换操作。 */
  readonly canRetryLastAction: boolean;
  readonly reload: () => void;
  /** 按原路径重新触发最近一次打开/创建/切换（走完整安全校验，绝不绕过锁）；无记录时回落 `reload()`。 */
  readonly retryLastAction: () => void;
  /** 清除本次操作产生的临时错误提示（供「返回工作空间选择」使用，绝不隐藏主进程持续错误态）。 */
  readonly clearActionError: () => void;
  /** 「创建工作空间…」：先原生选目录，再 createVault。 */
  readonly createNewVault: (label?: string) => void;
  /** 「打开已有工作空间…」：先原生选目录，再 openVault。 */
  readonly openExistingVault: () => void;
  /** 「切换」某个最近记录：按 vaultId 切换，不重新授权路径。 */
  readonly switchToVault: (vaultId: string) => void;
}

const NO_RECENT: readonly RecentVaultEntry[] = [];

/**
 * 订阅桌面状态并给出入口界面需要的视图模型。
 *
 * 设计要点：
 *   - **权威数据只有一个来源**：`getDesktopState()`；事件只用来「立即提示 + 触发一次重取」，
 *     不在本地拼装第二份状态（避免与主进程状态机漂移）。
 *   - 对 `core.lastError` 与 `workspace.error` 均经 `normalizeDesktopErrorState()` 归一，
 *     彻底杜绝主进程未下发 `lastError` 时 `undefined !== null` 触发永久报错（BOOT-003 D1）。
 *   - 卸载时**可靠取消订阅**（`WorkspaceSubscription.unsubscribe()` 幂等）。
 *   - Web 模式不发起任何调用，`lifecycle === 'web'`。
 *   - 所有失败都落到 `error`，不会让组件抛异常。
 */
export function useWorkspaceState(): WorkspaceView {
  const mode = getRuntimeMode();
  const [desktopState, setDesktopState] = useState<DesktopState | null>(null);
  const [error, setError] = useState<DesktopErrorLike | null>(null);
  const [eventCoreError, setEventCoreError] = useState<{
    readonly generation: number;
    readonly error: DesktopErrorState;
  } | null>(null);
  const [recoveredDismissedGen, setRecoveredDismissedGen] = useState<number | null>(null);
  const [lastCancelledAction, setLastCancelledAction] = useState<'create' | 'open' | null>(null);
  const [lastAttemptedAction, setLastAttemptedAction] = useState<AttemptedVaultAction | null>(null);
  const [loading, setLoading] = useState<boolean>(mode === 'desktop');
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const latestGenerationRef = useRef<number | null>(null);
  const reloadSeqRef = useRef(0);

  const reload = useCallback((options?: { readonly preserveActionError?: boolean }): void => {
    const seq = (reloadSeqRef.current += 1);
    const preserveActionError = options?.preserveActionError === true;
    void (async () => {
      if (getRuntimeMode() !== 'desktop') {
        if (mounted.current && seq === reloadSeqRef.current) setLoading(false);
        return;
      }
      const result = await getDesktopState();
      if (!mounted.current || seq !== reloadSeqRef.current) return;
      if (result.ok) {
        const nextGen = result.value.generation;
        const genChanged = latestGenerationRef.current !== null && latestGenerationRef.current !== nextGen;
        latestGenerationRef.current = nextGen;
        setDesktopState(result.value);
        const stateErr = normalizeDesktopErrorState(result.value.workspace.error);
        const authCoreErr = normalizeDesktopErrorState(result.value.core.lastError);
        if (stateErr !== null || !preserveActionError) {
          setError(stateErr);
        }
        setUnavailable(false);
        // 若代次切换，或权威状态确认 Core 已非 error 且已清空 lastError，清除过期事件错误（防止历史旧错复活）
        if (genChanged || (result.value.core.state !== 'error' && authCoreErr === null)) {
          setEventCoreError(null);
          if (genChanged) setRecoveredDismissedGen(null);
        }
        // 工作空间已就绪且无错误时清除过期重试意图
        if (result.value.workspace.initState === 'ready' && stateErr === null && !preserveActionError) {
          setLastAttemptedAction(null);
        }
      } else if (!preserveActionError) {
        setError(result.error);
        setUnavailable(true);
      }
      setLoading(false);
    })();
  }, []);

  useEffect(() => {
    mounted.current = true;
    const subscription = subscribeWorkspaceChanged((event) => {
      // 丢弃旧代次的迟到事件，避免历史故障污染当前工作空间代次
      if (latestGenerationRef.current !== null && event.generation < latestGenerationRef.current) {
        return;
      }
      if (event.type === 'workspace:opening') {
        setLastCancelledAction(null);
        setError(null);
        setEventCoreError(null);
      } else if (event.type === 'workspace:error') {
        const normalized = normalizeDesktopErrorState(event.error);
        if (normalized) {
          setError(normalized);
        }
      } else if (event.type === 'core:error') {
        const normalized = normalizeDesktopErrorState(event.error);
        if (normalized) {
          setEventCoreError({ generation: event.generation, error: normalized });
          setRecoveredDismissedGen(null);
          setError(normalized);
        }
      } else if (event.type === 'core:state') {
        if (event.state === 'ready') {
          setEventCoreError(null);
        }
      } else if (event.type === 'workspace:ready') {
        setError(null);
        setEventCoreError(null);
        setLastAttemptedAction(null);
      }
      reload();
    });
    reload();
    return () => {
      mounted.current = false;
      subscription.unsubscribe();
    };
  }, [reload]);

  /** 统一包装「请求 → 成功则重取 / 失败则落错误」，不抛异常。 */
  const settle = useCallback(
    async (run: () => Promise<DesktopResult<unknown>>): Promise<void> => {
      const result = await run();
      if (!mounted.current) return;
      setBusy(false);
      if (!result.ok) {
        setError(result.error);
        // 同步拉取最新 DesktopState 以补齐 FIX-C08 的 workspace.rejection / core.lockOwner / core.lastStop 结构化诊断，不冲掉本次操作错误
        reload({ preserveActionError: true });
        return;
      }
      setLastAttemptedAction(null);
      setLastCancelledAction(null);
      reload();
    },
    [reload]
  );

  const createNewVault = useCallback(
    (label?: string): void => {
      void (async () => {
        setBusy(true);
        setError(null);
        setLastCancelledAction(null);
        const picked = await selectVaultDir();
        if (!mounted.current) return;
        if (!picked.ok) {
          setError(picked.error);
          setBusy(false);
          return;
        }
        if (picked.value === null) {
          // 用户取消：不产生错误，也不产生任何写入。
          setLastCancelledAction('create');
          setBusy(false);
          return;
        }
        const dirPath = picked.value;
        setLastAttemptedAction(label === undefined ? { kind: 'create', dirPath } : { kind: 'create', dirPath, label });
        await settle(() => createVault(label === undefined ? { dirPath } : { dirPath, label }));
      })();
    },
    [settle]
  );

  const openExistingVault = useCallback((): void => {
    void (async () => {
      setBusy(true);
      setError(null);
      setLastCancelledAction(null);
      const picked = await selectVaultDir();
      if (!mounted.current) return;
      if (!picked.ok) {
        setError(picked.error);
        setBusy(false);
        return;
      }
      if (picked.value === null) {
        setLastCancelledAction('open');
        setBusy(false);
        return;
      }
      const dirPath = picked.value;
      setLastAttemptedAction({ kind: 'open', dirPath });
      await settle(() => openVault({ dirPath }));
    })();
  }, [settle]);

  const switchToVault = useCallback(
    (vaultId: string): void => {
      setBusy(true);
      setError(null);
      setLastCancelledAction(null);
      setLastAttemptedAction({ kind: 'switch', vaultId });
      void settle(() => switchVault(vaultId));
    },
    [settle]
  );

  const retryLastAction = useCallback((): void => {
    if (busy) return;
    const action = lastAttemptedAction;
    const hasActiveVault = desktopState !== null && desktopState.workspace.vault !== null;
    if (
      action === null ||
      isHotSwitchDisabledInRuntime(mode, hasActiveVault) ||
      isSwitchRequiresRestartError(error) ||
      classifyErrorRecoverability(error, desktopState?.core.state ?? null, {
        rejection:
          desktopState === null ? null : normalizeDesktopWorkspaceRejection(desktopState.workspace.rejection),
        workspaceCanRetry:
          desktopState !== null &&
          desktopState.workspace.initState === 'error' &&
          typeof desktopState.workspace.canRetry === 'boolean'
            ? desktopState.workspace.canRetry
            : null,
      }).recoverability === 'non_recoverable'
    ) {
      reload();
      return;
    }
    setBusy(true);
    setError(null);
    setLastCancelledAction(null);
    if (action.kind === 'open') {
      void settle(() => openVault({ dirPath: action.dirPath }));
      return;
    }
    if (action.kind === 'create') {
      void settle(() =>
        createVault(
          action.label === undefined
            ? { dirPath: action.dirPath }
            : { dirPath: action.dirPath, label: action.label }
        )
      );
      return;
    }
    void settle(() => switchVault(action.vaultId));
  }, [busy, desktopState, error, lastAttemptedAction, mode, reload, settle]);

  const clearActionError = useCallback((): void => {
    setError(null);
    setLastAttemptedAction(null);
    setLastCancelledAction(null);
  }, []);

  const currentGeneration = desktopState === null ? null : desktopState.generation;

  const dismissRecoveredError = useCallback((): void => {
    if (currentGeneration !== null) {
      setRecoveredDismissedGen(currentGeneration);
    }
  }, [currentGeneration]);

  const initState: WorkspaceInitState | null = desktopState === null ? null : desktopState.workspace.initState;
  const stateError = desktopState === null ? null : normalizeDesktopErrorState(desktopState.workspace.error);

  // D1 / FIX-05 核心修复：严格归一化 core.lastError / core.lastRecoveredError（缺失/undefined 归 null）
  const authoritativeCoreLastError =
    desktopState === null ? null : normalizeDesktopErrorState(desktopState.core.lastError);
  const authoritativeCoreRecoveredError =
    desktopState === null ? null : normalizeDesktopErrorState(desktopState.core.lastRecoveredError);
  const coreInstanceId =
    desktopState !== null &&
    typeof desktopState.core.instanceId === 'string' &&
    desktopState.core.instanceId.trim().length > 0
      ? desktopState.core.instanceId.trim()
      : null;
  const scopedEventCoreError =
    eventCoreError !== null &&
    (currentGeneration === null || eventCoreError.generation === currentGeneration)
      ? eventCoreError.error
      : null;
  const coreLastError = authoritativeCoreLastError ?? scopedEventCoreError;
  const coreRecoveredError =
    authoritativeCoreRecoveredError ??
    (desktopState?.core.state === 'ready' ? authoritativeCoreLastError : null);

  // FIX-C08 结构化状态保守归一（旧主进程未下发字段一律收敛为 null，绝不臆造已知/可重试）
  const workspaceRejection =
    desktopState === null ? null : normalizeDesktopWorkspaceRejection(desktopState.workspace.rejection);
  // FIX-C08：`desktop/main.ts` 的 `workspace.canRetry` 在 `initState !== 'error'` 时恒为 false；
  // 仅当 `initState === 'error'` 时才将其作为错误态可重试权威标志，避免误压制 ready/no-vault 下的操作错误。
  const workspaceCanRetry =
    desktopState !== null &&
    desktopState.workspace.initState === 'error' &&
    typeof desktopState.workspace.canRetry === 'boolean'
      ? desktopState.workspace.canRetry
      : null;
  const coreGeneration =
    desktopState !== null &&
    typeof desktopState.core.generation === 'number' &&
    Number.isInteger(desktopState.core.generation) &&
    desktopState.core.generation >= 0
      ? desktopState.core.generation
      : null;
  const coreExitStatus =
    desktopState === null ? null : normalizeDesktopCoreExitStatus(desktopState.core.exitStatus);
  const coreLastStop =
    desktopState === null ? null : normalizeDesktopCoreStopRecord(desktopState.core.lastStop);
  const lockOwner =
    desktopState === null ? null : normalizeDesktopLockOwnerView(desktopState.core.lockOwner);

  // 若当前操作错误由 IPC 抛出（仅带 code/detailCode/message）且与主进程 rejection 码匹配，自动并入脱敏 detail[]/causeCode/retryable
  const enrichedError: DesktopErrorLike | null = (() => {
    if (error === null) return null;
    if (workspaceRejection === null) return error;
    const errCode = effectiveErrorCode(error);
    if (errCode !== workspaceRejection.code) return error;
    const hasDetail = Array.isArray(error.detail) && error.detail.length > 0;
    const hasCause = typeof error.causeCode === 'string' && error.causeCode.length > 0;
    const hasRetryable = typeof error.retryable === 'boolean';
    if (hasDetail && hasCause && hasRetryable) return error;
    return {
      ...error,
      ...(!hasDetail && workspaceRejection.detail ? { detail: workspaceRejection.detail } : {}),
      ...(!hasCause && workspaceRejection.causeCode ? { causeCode: workspaceRejection.causeCode } : {}),
      ...(!hasRetryable ? { retryable: workspaceRejection.retryable } : {}),
    };
  })();

  let lifecycle: WorkspaceLifecycleView;
  if (mode === 'web') lifecycle = 'web';
  else if (loading) lifecycle = 'loading';
  else if (unavailable && desktopState === null) lifecycle = 'unavailable';
  else lifecycle = initState ?? 'error';

  const recoveredErrorDismissed =
    currentGeneration !== null && recoveredDismissedGen === currentGeneration;

  const activeVault = desktopState === null ? null : desktopState.workspace.vault;
  const hotSwitchDisabled = isHotSwitchDisabledInRuntime(mode, activeVault !== null);

  return {
    mode,
    lifecycle,
    vault: activeVault,
    recent: desktopState === null ? NO_RECENT : desktopState.workspace.recent,
    coreState: desktopState === null ? null : desktopState.core.state,
    coreLastError,
    coreRecoveredError,
    coreInstanceId,
    coreGeneration,
    coreExitStatus,
    coreLastStop,
    lockOwner,
    workspaceRejection,
    workspaceCanRetry,
    recoveredErrorDismissed,
    dismissRecoveredError,
    offlineOnly: desktopState === null ? false : desktopState.offlineOnly === true,
    generation: currentGeneration,
    lastMaintenance: desktopState?.lastMaintenance ?? null,
    keyProtection: desktopState === null ? null : desktopState.keyProtection,
    error: enrichedError,
    recoveryPath: stateError?.recoveryPath ?? workspaceRejection?.recoveryPath ?? null,
    lastCancelledAction,
    busy,
    hotSwitchDisabled,
    canRetryLastAction: !hotSwitchDisabled && lastAttemptedAction !== null,
    reload,
    retryLastAction,
    clearActionError,
    createNewVault,
    openExistingVault,
    switchToVault,
  };
}
