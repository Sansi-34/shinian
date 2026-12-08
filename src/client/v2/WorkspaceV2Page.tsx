/**
 * src/client/v2/WorkspaceV2Page.tsx
 * 桌面工作空间（Vault）入口与 9 态管理界面：
 *  完整覆盖：
 *   1. 欢迎使用拾念  2. 创建本地工作空间  3. 打开已有工作空间  4. 最近工作空间
 *   5. Core 初始化中  6. 工作空间打开失败  7. 数据版本不兼容
 *   8. 工作空间正在切换  9. 密钥不可用或需要恢复
 *
 * 纪律：
 *  - 100% 绑定 src/client/desktop/workspace.ts 与 bridge.ts 的真实 IPC 状态机；
 *  - 不虚构第 12 个 IPC 方法，不伪造恢复密钥向导，不伪造 Web 模式的假工作空间；
 *  - 严格遵守“应用隐私锁 ≠ 数据库静态加密”与 keyProtection 降级披露要求。
 */
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { describeDesktopError } from '../desktop/bridge';
import {
  classifyErrorRecoverability,
  extractErrorCauseCode,
  extractErrorDetailLines,
  extractErrorReason,
  formatStopFactsTriad,
  isSwitchRequiresRestartError,
  parseVaultExitNotice,
  parseVaultLockPresentation,
} from '../desktop/status';
import type { RecentVaultEntry } from '../desktop/types';
import { useDesktop } from './desktop/DesktopContext';
import V2Shell from './V2Shell';
import Button from './ui/Button';
import Pill from './ui/Pill';
import styles from './WorkspaceV2Page.module.css';

const KEY_ERROR_CODES = new Set([
  'vault_key_missing',
  'vault_key_unavailable',
  'vault_key_corrupt',
  'vault_key_invalid',
  'vault_fingerprint_mismatch',
  'db_key_state_unknown',
  'db_fingerprint_mismatch',
  'recovery_not_implemented',
]);

const VERSION_OR_MIGRATION_ERROR_CODES = new Set([
  'vault_format_unsupported',
  'vault_schema_unsupported',
  'vault_migration_required',
  'vault_database_not_supported',
  'db_upgrade_not_supported',
  'db_migration_history_unknown',
  'migrations_missing',
  'migration_journal_missing',
  'sql_incomplete',
]);

function formatIso(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

function shortFp(fp: string): string {
  return fp.length <= 16 ? fp : `${fp.slice(0, 16)}…`;
}

export default function WorkspaceV2Page() {
  const navigate = useNavigate();
  const { workspace, appMeta, runtimeStatus, workspaceTransitionBusy, pushNotice } = useDesktop();
  const [newVaultLabel, setNewVaultLabel] = useState('');
  const selectorSectionRef = useRef<HTMLElement>(null);

  const isWeb = workspace.mode === 'web';
  const activeCoreError = runtimeStatus.hasActiveError ? workspace.coreLastError : null;
  const recoveredCoreError = workspace.coreRecoveredError ?? null;
  const primaryErrCode =
    workspace.error?.detailCode ??
    workspace.error?.code ??
    activeCoreError?.code ??
    null;
  const isVersionIncompatible =
    primaryErrCode !== null && VERSION_OR_MIGRATION_ERROR_CODES.has(primaryErrCode);
  const isKeyFailure =
    (primaryErrCode !== null && KEY_ERROR_CODES.has(primaryErrCode)) ||
    workspace.keyProtection?.backend === 'none';
  const isKeyDegraded = workspace.keyProtection?.degraded === true;

  // 003D / FIX-C08：按 DeepSeek 实际状态契约识别单 Vault 重启切换要求、异常退出/停机三项独立事实与锁阻断状态
  const isSwitchRestartRequired =
    !isWeb &&
    (isSwitchRequiresRestartError(workspace.error) || isSwitchRequiresRestartError(activeCoreError));
  const exitNotice = !isWeb
    ? parseVaultExitNotice(workspace.coreState, workspace.vault !== null, workspace.error, activeCoreError, {
        exitStatus: workspace.coreExitStatus,
        lastStop: workspace.coreLastStop,
        rejection: workspace.workspaceRejection,
        workspaceCanRetry: workspace.workspaceCanRetry,
      })
    : null;
  const stopFactsTriad = exitNotice ? formatStopFactsTriad(exitNotice.exitStatus, exitNotice.lastStop) : null;
  const inspectorStopTriad = (() => {
    const hasExit =
      workspace.coreExitStatus !== null &&
      (workspace.coreExitStatus.evidence !== null ||
        workspace.coreExitStatus.at !== null ||
        workspace.coreExitStatus.code !== null ||
        workspace.coreExitStatus.layer !== null);
    const hasStop =
      workspace.coreLastStop !== null &&
      (workspace.coreLastStop.at !== null ||
        workspace.coreLastStop.evidence !== null ||
        workspace.coreLastStop.dbClose !== null ||
        workspace.coreLastStop.walCheckpoint !== null ||
        workspace.coreLastStop.lockReleaseDetail !== null);
    if (!hasExit && !hasStop) return null;
    return formatStopFactsTriad(hasExit ? workspace.coreExitStatus : null, hasStop ? workspace.coreLastStop : null);
  })();
  const lockPresentation = !isWeb
    ? parseVaultLockPresentation(workspace.error, {
        rejection: workspace.workspaceRejection,
        lockOwner: workspace.lockOwner,
        workspaceCanRetry: workspace.workspaceCanRetry,
      }) ??
      parseVaultLockPresentation(activeCoreError, {
        rejection: workspace.workspaceRejection,
        lockOwner: workspace.lockOwner,
        workspaceCanRetry: workspace.workspaceCanRetry,
      })
    : null;
  const generalRecoverability = !isWeb
    ? classifyErrorRecoverability(workspace.error ?? activeCoreError, workspace.coreState, {
        rejection: workspace.workspaceRejection,
        workspaceCanRetry: workspace.workspaceCanRetry,
      })
    : null;
  const activeCoreDetailLines = extractErrorDetailLines(activeCoreError);
  const activeCoreCauseCode = extractErrorCauseCode(activeCoreError);
  const activeCoreReason = extractErrorReason(activeCoreError);
  const workspaceErrDetailLines = extractErrorDetailLines(workspace.error);
  const workspaceErrCauseCode = extractErrorCauseCode(workspace.error);
  const workspaceErrReason = extractErrorReason(workspace.error);

  const isClosing = !isWeb && exitNotice?.kind === 'closing';
  const isCoreInitializing =
    !isWeb &&
    !isClosing &&
    (workspace.lifecycle === 'loading' ||
      (workspace.lifecycle === 'opening' && workspace.vault === null) ||
      workspace.coreState === 'starting');
  const isSwitching =
    !isWeb &&
    !isClosing &&
    ((workspace.lifecycle === 'opening' && workspace.vault !== null) || workspace.busy);

  function returnToWorkspaceSelection() {
    workspace.clearActionError();
    selectorSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function copyPath(pathText: string) {
    try {
      await navigator.clipboard.writeText(pathText);
      pushNotice('ok', '已复制工作空间路径到剪贴板。');
    } catch {
      pushNotice('warn', '无法访问剪贴板，请手动选中路径复制。');
    }
  }

  function renderRecent(list: readonly RecentVaultEntry[]) {
    return (
      <section className={styles.card}>
        <div className={styles.cardHead}>
          <h2>最近工作空间</h2>
          <span className={styles.meta}>
            {workspace.hotSwitchDisabled
              ? 'V0.1 单进程单工作空间 · 更换需先安全退出后重启'
              : '仅读取本机配置记录，不扫描硬盘'}
          </span>
        </div>
        {list.length === 0 ? (
          <p className={styles.emptyText}>尚无最近打开过的本地工作空间记录。</p>
        ) : (
          <ul className={styles.recentList}>
            {list.map((entry) => {
              const isCurrent = workspace.vault?.vaultId === entry.vaultId;
              const openable = entry.pathExists && entry.recognized;
              const switchBlocked = workspace.hotSwitchDisabled && !isCurrent;
              return (
                <li key={entry.vaultId} className={styles.recentRow}>
                  <div className={styles.recentMain}>
                    <div className={styles.recentTitleRow}>
                      <span className={styles.recentTitle}>
                        {entry.label ?? entry.vaultPath.split(/[\\/]/).filter(Boolean).pop() ?? entry.vaultPath}
                      </span>
                      {isCurrent && <Pill kind="done">当前</Pill>}
                      {entry.isSyncFolder && <Pill kind="partial">同步盘目录</Pill>}
                      {!entry.pathExists && <Pill kind="fail">路径缺失</Pill>}
                      {entry.pathExists && !entry.recognized && <Pill kind="fail">非拾念目录</Pill>}
                    </div>
                    <div className={styles.monoPath} title={entry.vaultPath}>
                      {entry.vaultPath}
                    </div>
                    <div className={styles.meta}>最近打开：{formatIso(entry.lastOpenedAt)}</div>
                  </div>
                  <Button
                    variant="ghost"
                    disabled={switchBlocked || workspaceTransitionBusy || isCurrent || !openable}
                    onClick={() => {
                      if (workspace.hotSwitchDisabled) return;
                      workspace.switchToVault(entry.vaultId);
                    }}
                    title={
                      switchBlocked
                        ? 'V0.1 不支持运行中热切换：请先安全退出拾念，再重新启动选择该工作空间'
                        : undefined
                    }
                  >
                    {isCurrent ? '使用中' : switchBlocked ? '需退出后打开' : '打开'}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    );
  }

  const rightPanel = (
    <div className={styles.inspector}>
      <div className={styles.inspectorBlock}>
        <h3>工作空间原则</h3>
        <p>
          所有念头、主题、实践、经验与长期记忆默认保存在你自己选择的本地目录中，不依赖云端服务器或 Docker。
        </p>
      </div>
      <div className={styles.inspectorBlock}>
        <h3>存储与密钥口径</h3>
        <p>
          系统安全存储仅保护主密钥信封（用于加密 AI / GitHub / MCP 凭据）。应用隐私锁不等同于数据库静态加密，
          <code>control.sqlite</code> 与 <code>tenant.sqlite</code> 仍为本地明文 SQLite。
        </p>
      </div>
      <div className={styles.inspectorBlock}>
        <h3>当前运行态</h3>
        <dl className={styles.kvSmall}>
          <dt>模式</dt>
          <dd>{workspace.mode}</dd>
          <dt>状态</dt>
          <dd>{workspace.lifecycle}</dd>
          <dt>Core</dt>
          <dd>{workspace.coreState ?? '—'}</dd>
          {workspace.coreInstanceId && (
            <>
              <dt>Core 实例</dt>
              <dd className={styles.monoPath}>{workspace.coreInstanceId.slice(0, 8)}…</dd>
            </>
          )}
          {workspace.coreGeneration !== null && (
            <>
              <dt>Core 代次</dt>
              <dd>#{workspace.coreGeneration}</dd>
            </>
          )}
          {workspace.lockOwner && (
            <>
              <dt>锁所有权</dt>
              <dd>
                {workspace.lockOwner.known
                  ? `已知（${workspace.lockOwner.lockOwnerId ? `${workspace.lockOwner.lockOwnerId.slice(0, 8)}…` : '受管'}）`
                  : '未知 / 未确认'}
              </dd>
            </>
          )}
          <dt>运行判定</dt>
          <dd>{runtimeStatus.badgeLabel}</dd>
          {(workspace.offlineOnly || appMeta) && (
            <>
              <dt>离线限制</dt>
              <dd>{workspace.offlineOnly || appMeta?.offlineOnly ? '仅离线' : '按用户授权'}</dd>
            </>
          )}
        </dl>
      </div>
      {inspectorStopTriad && (
        <div className={styles.inspectorBlock} data-testid="inspector-stop-facts">
          <h3>最近停机分项结论</h3>
          <dl className={styles.kvSmall}>
            <dt>{inspectorStopTriad.databaseClose.label}</dt>
            <dd title={inspectorStopTriad.databaseClose.detail}>{inspectorStopTriad.databaseClose.statusLabel}</dd>
            <dt>{inspectorStopTriad.coreExit.label}</dt>
            <dd title={inspectorStopTriad.coreExit.detail}>{inspectorStopTriad.coreExit.statusLabel}</dd>
            <dt>{inspectorStopTriad.lockRelease.label}</dt>
            <dd title={inspectorStopTriad.lockRelease.detail}>{inspectorStopTriad.lockRelease.statusLabel}</dd>
          </dl>
        </div>
      )}
    </div>
  );

  return (
    <V2Shell
      right={rightPanel}
      rightTitle="本地存储说明"
      statusLeft={`工作空间 · ${isWeb ? 'Web 模式' : workspace.vault?.label ?? workspace.lifecycle}`}
    >
      <div className={styles.page}>
        <header className={styles.header}>
          <p className={styles.kicker}>拾念 SHINIAN · 本地优先工作空间</p>
          <h1 className={styles.title}>
            {isWeb
              ? '本地工作空间（桌面客户端能力）'
              : workspace.lifecycle === 'no-vault'
                ? '欢迎使用拾念'
                : '本地工作空间管理'}
          </h1>
          <p className={styles.subtitle}>
            拾念不是管理人生的软件，而是帮助用户理解自己人生的软件。选择一个你自己的本地目录作为工作空间（Vault），即可完全离线记录与探索。
          </p>
        </header>

        {/* Web 模式诚实提示（绝不模拟假工作空间） */}
        {isWeb && (
          <section className={styles.card}>
            <h2>当前运行在 Web 兼容模式</h2>
            <p className={styles.bodyText}>
              本地工作空间（Vault）的创建、打开与切换仅在 Electron 桌面客户端通过受控 IPC 提供。
              当前浏览器环境未检测到 <code>window.shinianDesktop</code>，因此不提供替代操作，也不会以假数据模拟桌面状态。
            </p>
            <div className={styles.actions}>
              <Button variant="primary" onClick={() => navigate('/?mode=capture&focus=1')}>
                记录第一个念头
              </Button>
              <Button variant="ghost" onClick={() => navigate('/')}>
                返回今天
              </Button>
              <Button variant="ghost" onClick={() => navigate('/settings')}>
                前往设置
              </Button>
            </div>
          </section>
        )}

        {/* 桌面态：主密钥保护强度披露（修订 R2 硬要求） */}
        {!isWeb && workspace.keyProtection !== null && (isKeyFailure || isKeyDegraded) && (
          <section
            className={`${styles.alertCard} ${workspace.keyProtection.backend === 'none' ? styles.alertDanger : styles.alertWarn}`}
            role="alert"
          >
            <h2>
              {workspace.keyProtection.backend === 'none'
                ? '密钥不可用：无法安全保存主密钥'
                : '密钥保护强度已降低（降级路径）'}
            </h2>
            <p className={styles.bodyText}>
              {workspace.keyProtection.backend === 'none'
                ? '本机当前没有可用的操作系统安全存储或口令信封后端。拾念拒绝回退明文保存主密钥，请先检查系统密钥链环境后再试。'
                : '系统安全存储暂不可用，主密钥当前经降级路径（如口令信封）保护。请妥善保管口令，并留意保护强度低于操作系统安全存储。'}
            </p>
            <p className={styles.codeMeta}>
              后端：<code>{workspace.keyProtection.backend}</code> · OS 安全存储：
              {workspace.keyProtection.osSecureAvailable ? '可用' : '不可用'}
              {workspace.keyProtection.reason ? ` · 原因：${workspace.keyProtection.reason}` : ''}
            </p>
            <p className={styles.bodyText}>
              说明：恢复密钥导入/导出图形向导当前尚未开放（<code>recovery_not_implemented</code>）。
              主密钥信封保护与应用隐私锁均不等同于数据库静态加密。
            </p>
          </section>
        )}

        {/* 任务三：正在关闭 / 正在等待旧进程退出（未确认退出前绝不显示安全关闭成功） */}
        {!isWeb && exitNotice !== null && exitNotice.kind === 'closing' && (
          <section
            className={`${styles.alertCard} ${styles.alertWarn}`}
            role="status"
            aria-live="polite"
            data-testid="vault-closing-card"
          >
            <div className={styles.cardHead}>
              <div className={styles.statusHeader}>
                <span className={styles.spinner} aria-hidden="true" />
                <h2>{exitNotice.title}</h2>
              </div>
              <Pill kind="partial">{exitNotice.badgeLabel}</Pill>
            </div>
            <p className={styles.bodyText}>{exitNotice.description}</p>
            <p className={styles.bodyText}>{exitNotice.guidance}</p>
            <p className={styles.codeMeta}>
              生命周期：<code>{workspace.lifecycle}</code> · Core 状态：<code>{workspace.coreState ?? 'stopping'}</code>
            </p>
          </section>
        )}

        {/* 003C：旧写入者状态未知 / Core 异常退出（明确显示本地服务已停止，不伪造恢复成功，不绕过锁） */}
        {!isWeb &&
          exitNotice !== null &&
          (exitNotice.kind === 'waiting_previous_exit' || exitNotice.kind === 'core_stopped_unexpectedly') && (
            <section
              className={`${styles.alertCard} ${styles.alertDanger}`}
              role="alert"
              data-testid={
                exitNotice.kind === 'waiting_previous_exit'
                  ? 'vault-waiting-exit-card'
                  : 'vault-core-stopped-card'
              }
              data-recoverability={exitNotice.recoverability}
            >
              <div className={styles.cardHead}>
                <h2>{exitNotice.title}</h2>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <Pill kind="fail">{exitNotice.badgeLabel}</Pill>
                  {exitNotice.badgeLabel !== exitNotice.recoverabilityLabel && (
                    <Pill kind={exitNotice.recoverability === 'retryable' ? 'partial' : 'fail'}>
                      {exitNotice.recoverabilityLabel}
                    </Pill>
                  )}
                </div>
              </div>
              <p className={styles.bodyText}>{exitNotice.description}</p>
              <p className={styles.bodyText}>{exitNotice.guidance}</p>
              {(exitNotice.backendReason || exitNotice.errorCode || exitNotice.detailLines.length > 0) && (
                <div className={styles.errItem}>
                  <p className={styles.errScope}>主进程 / 核心结构化诊断</p>
                  {exitNotice.backendReason && (
                    <p className={styles.errHeadline} data-testid="vault-waiting-exit-reason">
                      {exitNotice.backendReason}
                    </p>
                  )}
                  {exitNotice.detailLines.length > 0 && (
                    <ul className={styles.errDetailList}>
                      {exitNotice.detailLines.map((line, idx) => (
                        <li key={idx}>{line}</li>
                      ))}
                    </ul>
                  )}
                  <p className={styles.codeMeta}>
                    {exitNotice.errorCode && (
                      <>
                        错误码：<code>{exitNotice.errorCode}</code> ·{' '}
                      </>
                    )}
                    Core 状态：<code>{workspace.coreState ?? 'unknown'}</code>
                    {exitNotice.causeCode && (
                      <>
                        {' '}
                        · 系统原因码：<code>{exitNotice.causeCode}</code>
                      </>
                    )}
                    {exitNotice.structuredReason && (
                      <>
                        {' '}
                        · 原因分类：<code>{exitNotice.structuredReason}</code>
                      </>
                    )}
                    {exitNotice.recoveryPath && (
                      <>
                        {' '}
                        · 诊断日志/恢复路径：<code>{exitNotice.recoveryPath}</code>
                      </>
                    )}
                  </p>
                </div>
              )}
              {stopFactsTriad !== null && (
                <div className={styles.errItem} data-testid="vault-stop-facts">
                  <p className={styles.errScope}>停机三项独立结论（数据库关闭 ≠ Core 退出 ≠ 锁释放）</p>
                  <ul className={styles.errDetailList}>
                    <li data-testid="stop-fact-db">
                      <strong>{stopFactsTriad.databaseClose.label}：</strong>
                      {stopFactsTriad.databaseClose.statusLabel}（<code>{stopFactsTriad.databaseClose.detail}</code>）
                    </li>
                    <li data-testid="stop-fact-core">
                      <strong>{stopFactsTriad.coreExit.label}：</strong>
                      {stopFactsTriad.coreExit.statusLabel}（<code>{stopFactsTriad.coreExit.detail}</code>）
                    </li>
                    <li data-testid="stop-fact-lock">
                      <strong>{stopFactsTriad.lockRelease.label}：</strong>
                      {stopFactsTriad.lockRelease.statusLabel}（<code>{stopFactsTriad.lockRelease.detail}</code>）
                    </li>
                  </ul>
                </div>
              )}
              <div className={styles.actions}>
                {exitNotice.allowRetry ? (
                  <Button
                    variant="primary"
                    disabled={workspaceTransitionBusy}
                    onClick={() => (workspace.canRetryLastAction ? workspace.retryLastAction() : workspace.reload())}
                    data-testid="vault-exit-retry-btn"
                  >
                    重新尝试
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    disabled={workspaceTransitionBusy}
                    onClick={returnToWorkspaceSelection}
                    data-testid="vault-exit-back-btn"
                  >
                    返回工作空间选择
                  </Button>
                )}
                {exitNotice.allowRetry ? (
                  <Button
                    variant="ghost"
                    disabled={workspaceTransitionBusy}
                    onClick={returnToWorkspaceSelection}
                    data-testid="vault-exit-back-btn"
                  >
                    返回工作空间选择
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    disabled={workspaceTransitionBusy}
                    onClick={() => workspace.reload()}
                    data-testid="vault-exit-recheck-btn"
                  >
                    重新检查状态
                  </Button>
                )}
              </div>
            </section>
          )}

        {/* DESKTOP-BOOT-003D：V0.1 取消运行中工作空间热切换，后端返回 vault_switch_requires_restart 时的专属引导 */}
        {!isWeb && isSwitchRestartRequired && (
          <section
            className={`${styles.alertCard} ${styles.alertWarn}`}
            role="status"
            data-testid="vault-restart-required-card"
            data-recoverability="non_recoverable"
          >
            <div className={styles.cardHead}>
              <h2>需要安全退出后重新打开工作空间</h2>
              <Pill kind="partial">V0.1 单进程单工作空间</Pill>
            </div>
            <p className={styles.bodyText}>
              {workspace.error?.message ||
                '当前版本（V0.1）不支持在运行中热切换工作空间：一个应用进程仅对应一个活动 Vault。请先安全关闭拾念，再重新启动选择目标工作空间。'}
            </p>
            {workspaceErrDetailLines.length > 0 && (
              <div className={styles.errItem}>
                <p className={styles.errScope}>主进程结构化说明（vault_switch_requires_restart）</p>
                <ul className={styles.errDetailList}>
                  {workspaceErrDetailLines.map((line, idx) => (
                    <li key={idx}>{line}</li>
                  ))}
                </ul>
                <p className={styles.codeMeta}>
                  错误码：<code>{workspace.error?.detailCode ?? workspace.error?.code ?? 'vault_switch_requires_restart'}</code>
                  {workspace.recoveryPath && (
                    <>
                      {' '}
                      · 日志路径：<code>{workspace.recoveryPath}</code>
                    </>
                  )}
                </p>
              </div>
            )}
            <div className={styles.actions}>
              <Button variant="primary" disabled={workspaceTransitionBusy} onClick={() => workspace.reload()}>
                重新检查状态
              </Button>
              {workspace.coreState === 'ready' && !runtimeStatus.localServiceStopped && (
                <Button variant="ghost" onClick={() => navigate('/')}>
                  返回当前工作空间首页
                </Button>
              )}
            </div>
          </section>
        )}

        {/* 状态 5 / 8：Core 初始化中 */}
        {!isWeb && (isCoreInitializing || isSwitching) && (
          <section className={styles.card} role="status" aria-live="polite">
            <div className={styles.statusHeader}>
              <span className={styles.spinner} aria-hidden="true" />
              <h2>本地核心（Core）初始化中…</h2>
            </div>
            <p className={styles.bodyText}>
              正在校验工作空间目录、检查数据版本并等待本地核心就绪握手。初始化完成前请勿强制关闭窗口。
            </p>
            <p className={styles.codeMeta}>
              生命周期：<code>{workspace.lifecycle}</code> · Core 状态：<code>{workspace.coreState ?? 'unknown'}</code>
            </p>
          </section>
        )}

        {/* D1：历史错误已恢复提示（Core 当前已正常运行，采用中性非故障样式，绝不继续显示为当前故障） */}
        {!isWeb &&
          runtimeStatus.hasRecoveredError &&
          recoveredCoreError !== null &&
          !workspace.recoveredErrorDismissed && (
            <section className={styles.card} role="status" data-testid="core-recovered-notice">
              <div className={styles.cardHead}>
                <h2>历史核心诊断（已恢复，非当前故障）</h2>
                <Pill kind="done">当前正常运行</Pill>
              </div>
              <p className={styles.bodyText}>
                本地核心（Core）目前已恢复为正常运行状态，可以继续记录与浏览；以下仅为此前已恢复的历史诊断记录，不代表当前存在故障：
              </p>
              <div className={styles.errItem}>
                <p className={styles.errHeadline}>{recoveredCoreError.message || '历史核心异常'}</p>
                <p className={styles.codeMeta}>
                  历史错误码：<code>{recoveredCoreError.code}</code>
                  {recoveredCoreError.recoveryPath && (
                    <>
                      {' '}
                      · 恢复路径：<code>{recoveredCoreError.recoveryPath}</code>
                    </>
                  )}
                </p>
              </div>
              <div className={styles.actions}>
                <Button variant="ghost" onClick={() => workspace.dismissRecoveredError()}>
                  已知晓，收起历史记录
                </Button>
              </div>
            </section>
          )}

        {/* 003C：Vault 锁保护 / 锁所有权未知 / 旧写入者状态未知专属提示（零自动恢复倒计时，绝不提供强制解锁或绕过锁） */}
        {!isWeb && lockPresentation !== null && exitNotice === null && (
          <section
            className={`${styles.alertCard} ${lockPresentation.recoverability === 'non_recoverable' ? styles.alertDanger : styles.alertWarn}`}
            role="alert"
            data-testid="vault-lock-card"
            data-lock-kind={lockPresentation.lockKind}
            data-recoverability={lockPresentation.recoverability}
          >
            <div className={styles.cardHead}>
              <h2>{lockPresentation.title}</h2>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Pill kind={lockPresentation.recoverability === 'non_recoverable' ? 'fail' : 'partial'}>
                  {lockPresentation.badgeLabel}
                </Pill>
                <Pill kind={lockPresentation.recoverability === 'non_recoverable' ? 'fail' : 'active'}>
                  {lockPresentation.recoverabilityLabel}
                </Pill>
              </div>
            </div>
            <p className={styles.bodyText}>{lockPresentation.guidance}</p>

            <div className={styles.errItem}>
              <p className={styles.errScope}>VaultError 结构化原因与诊断信息</p>
              <p className={styles.errHeadline} data-testid="vault-lock-reason">
                {lockPresentation.backendReason}
              </p>
              {lockPresentation.detailLines.length > 0 && (
                <ul className={styles.errDetailList} data-testid="vault-lock-detail-lines">
                  {lockPresentation.detailLines.map((line, idx) => (
                    <li key={idx}>{line}</li>
                  ))}
                </ul>
              )}
              <p className={styles.codeMeta}>
                错误码：<code>{lockPresentation.errorCode}</code>
                {workspace.error?.code && workspace.error.code !== lockPresentation.errorCode && (
                  <>
                    {' '}
                    · 归类码：<code>{workspace.error.code}</code>
                  </>
                )}
                {lockPresentation.causeCode && (
                  <>
                    {' '}
                    · 系统原因码：<code>{lockPresentation.causeCode}</code>
                  </>
                )}
                {lockPresentation.structuredReason && (
                  <>
                    {' '}
                    · 结构化原因：<code>{lockPresentation.structuredReason}</code>
                  </>
                )}
                {workspace.recoveryPath && (
                  <>
                    {' '}
                    · 恢复路径：<code>{workspace.recoveryPath}</code>
                  </>
                )}
                {lockPresentation.lockOwner && (
                  <>
                    {' '}
                    · 锁所有权视图：
                    <code>
                      {lockPresentation.lockOwner.known
                        ? `known(${lockPresentation.lockOwner.lockOwnerId ? `${lockPresentation.lockOwner.lockOwnerId.slice(0, 8)}…` : 'ok'})`
                        : 'unknown'}
                    </code>
                  </>
                )}
              </p>
            </div>

            <div className={styles.actions}>
              {lockPresentation.recoverability === 'retryable' ? (
                <>
                  <Button
                    variant="primary"
                    disabled={workspaceTransitionBusy}
                    onClick={() => workspace.retryLastAction()}
                    data-testid="vault-lock-retry-btn"
                  >
                    重新尝试
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={workspaceTransitionBusy}
                    onClick={returnToWorkspaceSelection}
                    data-testid="vault-lock-back-btn"
                  >
                    返回工作空间选择
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    variant="primary"
                    disabled={workspaceTransitionBusy}
                    onClick={returnToWorkspaceSelection}
                    data-testid="vault-lock-back-btn"
                  >
                    返回工作空间选择
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={workspaceTransitionBusy}
                    onClick={() => workspace.reload()}
                    data-testid="vault-lock-recheck-btn"
                  >
                    重新检查状态
                  </Button>
                </>
              )}
            </div>
          </section>
        )}

        {/* 状态 6 / 7 / 9：数据版本不兼容 / 密钥不可用或需要恢复 / 其他工作空间错误 */}
        {!isWeb &&
          runtimeStatus.hasActiveError &&
          !isSwitchRestartRequired &&
          lockPresentation === null &&
          exitNotice === null && (
          <section
            className={`${styles.alertCard} ${styles.alertDanger}`}
            role="alert"
            data-testid="workspace-error-card"
            data-recoverability={generalRecoverability?.recoverability ?? 'non_recoverable'}
          >
            <div className={styles.cardHead}>
              <h2>
                {isVersionIncompatible
                  ? '数据版本不兼容：无法打开此工作空间'
                  : isKeyFailure
                    ? '密钥不可用或需要恢复'
                    : runtimeStatus.localServiceStopped
                      ? '本地服务已停止'
                      : '工作空间打开失败'}
              </h2>
              {generalRecoverability && (
                <Pill kind={generalRecoverability.recoverability === 'retryable' ? 'partial' : 'fail'}>
                  {generalRecoverability.badgeLabel}
                </Pill>
              )}
            </div>
            {generalRecoverability && <p className={styles.bodyText}>{generalRecoverability.summary}</p>}

            {activeCoreError && (
              <div className={styles.errItem}>
                <p className={styles.errScope}>本地核心报告</p>
                {(() => {
                  const described = describeDesktopError({
                    code: activeCoreError.code,
                    message: activeCoreError.message,
                  });
                  return (
                    <>
                      <p className={styles.errHeadline}>{described.headline}</p>
                      {described.backendDetail && <p className={styles.bodyText}>{described.backendDetail}</p>}
                    </>
                  );
                })()}
                {activeCoreDetailLines.length > 0 && (
                  <ul className={styles.errDetailList}>
                    {activeCoreDetailLines.map((line, idx) => (
                      <li key={idx}>{line}</li>
                    ))}
                  </ul>
                )}
                <p className={styles.codeMeta}>
                  错误码：<code>{activeCoreError.code}</code>
                  {activeCoreCauseCode && (
                    <>
                      {' '}
                      · 系统原因码：<code>{activeCoreCauseCode}</code>
                    </>
                  )}
                  {activeCoreReason && (
                    <>
                      {' '}
                      · 结构化原因：<code>{activeCoreReason}</code>
                    </>
                  )}
                  {activeCoreError.recoveryPath && (
                    <>
                      {' '}
                      · 恢复路径：<code>{activeCoreError.recoveryPath}</code>
                    </>
                  )}
                </p>
              </div>
            )}

            {workspace.error && (
              <div className={styles.errItem}>
                <p className={styles.errScope}>工作空间报告（VaultError / IPC）</p>
                {(() => {
                  const described = describeDesktopError(workspace.error);
                  return (
                    <>
                      <p className={styles.errHeadline}>{described.headline}</p>
                      {described.backendDetail && (
                        <p className={styles.bodyText}>后端详情：{described.backendDetail}</p>
                      )}
                      {described.category && <p className={styles.meta}>归类：{described.category}</p>}
                    </>
                  );
                })()}
                {workspaceErrDetailLines.length > 0 && (
                  <ul className={styles.errDetailList}>
                    {workspaceErrDetailLines.map((line, idx) => (
                      <li key={idx}>{line}</li>
                    ))}
                  </ul>
                )}
                <p className={styles.codeMeta}>
                  错误码：<code>{workspace.error.code}</code>
                  {workspace.error.detailCode && (
                    <>
                      {' '}
                      · 精确原因：<code>{workspace.error.detailCode}</code>
                    </>
                  )}
                  {workspaceErrCauseCode && (
                    <>
                      {' '}
                      · 系统原因码：<code>{workspaceErrCauseCode}</code>
                    </>
                  )}
                  {workspaceErrReason && (
                    <>
                      {' '}
                      · 结构化原因：<code>{workspaceErrReason}</code>
                    </>
                  )}
                  {workspace.recoveryPath && (
                    <>
                      {' '}
                      · 恢复路径：<code>{workspace.recoveryPath}</code>
                    </>
                  )}
                </p>
              </div>
            )}

            {isVersionIncompatible && (
              <p className={styles.bodyText}>
                该工作空间由更新版本的拾念创建或需要数据迁移。为防止旧版数据结构破坏已有记录，拾念禁止强行打开或静默迁移，请先升级拾念客户端。
              </p>
            )}

            {isKeyFailure && (
              <p className={styles.bodyText}>
                拾念不会自动生成新密钥覆盖旧加密凭据。图形化恢复密钥向导目前尚未在主进程开放（
                <code>recovery_not_implemented</code>），请确认原机密钥信封完好，或选择其他可用工作空间。
              </p>
            )}

            <div className={styles.actions}>
              {generalRecoverability?.recoverability === 'retryable' ? (
                <>
                  <Button
                    variant="primary"
                    disabled={workspaceTransitionBusy}
                    onClick={() => (workspace.canRetryLastAction ? workspace.retryLastAction() : workspace.reload())}
                    data-testid="workspace-error-retry-btn"
                  >
                    重新尝试
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={workspaceTransitionBusy}
                    onClick={returnToWorkspaceSelection}
                    data-testid="workspace-error-back-btn"
                  >
                    返回工作空间选择
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    variant="primary"
                    disabled={workspaceTransitionBusy}
                    onClick={returnToWorkspaceSelection}
                    data-testid="workspace-error-back-btn"
                  >
                    返回工作空间选择
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={workspaceTransitionBusy}
                    onClick={() => workspace.reload()}
                    data-testid="workspace-error-recheck-btn"
                  >
                    重新检查状态
                  </Button>
                </>
              )}
              {!workspace.hotSwitchDisabled && (
                <>
                  <Button
                    variant="ghost"
                    disabled={workspaceTransitionBusy}
                    onClick={() => workspace.openExistingVault()}
                  >
                    选择其他已有工作空间…
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={workspaceTransitionBusy}
                    onClick={() => workspace.createNewVault(newVaultLabel.trim() || undefined)}
                  >
                    创建新工作空间…
                  </Button>
                </>
              )}
            </div>
          </section>
        )}

        {/* 状态 1 / 2 / 3：当前工作空间概览 + 创建与打开 */}
        {!isWeb && workspace.vault && (
          <section className={styles.card}>
            <div className={styles.cardHead}>
              <h2>当前本地工作空间</h2>
              <Pill kind={runtimeStatus.badgeKind}>
                {runtimeStatus.badgeLabel}
              </Pill>
            </div>
            <dl className={styles.kv}>
              <dt>工作空间名称</dt>
              <dd>{workspace.vault.label ?? '（未命名工作空间）'}</dd>
              <dt>本地目录路径</dt>
              <dd className={styles.pathRow}>
                <span className={styles.monoPath}>{workspace.vault.vaultPath}</span>
                <Button variant="ghost" onClick={() => void copyPath(workspace.vault!.vaultPath)}>
                  复制路径
                </Button>
              </dd>
              <dt>数据格式版本</dt>
              <dd>
                Vault v{workspace.vault.formatVersion} · Schema v{workspace.vault.schemaVersion}
              </dd>
              <dt>主密钥指纹</dt>
              <dd className={styles.monoPath}>{shortFp(workspace.vault.masterKeyFingerprint)}</dd>
            </dl>
            {workspace.vault.isSyncFolder && (
              <p className={styles.syncWarn}>
                检测到此目录位于同步盘（{workspace.vault.syncFolderKind ?? '同步文件夹'}
                ）。禁止多台设备同时打开并写入同一个活跃 SQLite 工作空间，否则可能导致数据库损坏。
              </p>
            )}
            {runtimeStatus.localServiceStopped && (
              <p className={styles.syncWarn} role="alert" data-testid="workspace-service-stopped-note">
                本地核心服务已停止运行，当前无法继续读写此工作空间，拾念不会伪造恢复成功。请先查看上方诊断信息或返回工作空间选择。
              </p>
            )}
            <div className={styles.actions}>
              <Button
                variant="primary"
                disabled={runtimeStatus.localServiceStopped || workspace.coreState !== 'ready'}
                onClick={() => navigate('/?mode=capture&focus=1')}
              >
                进入工作空间 · 记录第一个念头
              </Button>
              <Button
                variant="ghost"
                disabled={runtimeStatus.localServiceStopped || workspace.coreState !== 'ready'}
                onClick={() => navigate('/')}
              >
                进入「今天」
              </Button>
              <Button variant="ghost" onClick={() => navigate('/settings')}>
                模型与工作空间设置（可跳过）
              </Button>
            </div>
            <p className={styles.meta}>
              无需注册账号，也不强制配置 AI 模型；所有本地记录、主题、知识大脑与成长日记均可直接离线使用。
            </p>
          </section>
        )}

        {/* 状态 2 / 3：V0.1 已有活动工作空间时展示安全退出重启引导；无活动工作空间时保留首次创建与打开入口 */}
        {!isWeb && (
          <section className={styles.card} ref={selectorSectionRef} id="workspace-selector" data-testid="workspace-selector-card">
            {workspace.hotSwitchDisabled ? (
              <div data-testid="workspace-restart-switch-guide">
                <div className={styles.cardHead}>
                  <h2>更换或新建工作空间（需安全退出后重启）</h2>
                  <Pill kind="idle">V0.1 单进程单活动 Vault</Pill>
                </div>
                <p className={styles.bodyText}>
                  为确保 SQLite 写入者互斥、停机回执与排他锁释放可独立核验，当前版本（V0.1）采用「一个应用进程对应一个活动工作空间」方案，暂不支持运行中热切换（后端门禁同步拒绝 <code>vault_switch_requires_restart</code>）。
                </p>
                <ol className={styles.errDetailList}>
                  <li>正常关闭拾念主窗口，或通过顶部系统菜单选择退出应用（切勿强制结束进程）；</li>
                  <li>等待主进程按顺序完成本地核心（Core）退出确认、数据库关闭（含 WAL）与排他锁释放；</li>
                  <li>重新启动拾念桌面客户端；</li>
                  <li>在原生启动欢迎框中选择「创建新的工作空间」或「打开已有工作空间」。</li>
                </ol>
                <div className={styles.actions}>
                  <Button variant="ghost" disabled={workspaceTransitionBusy} onClick={() => workspace.reload()}>
                    刷新工作空间状态
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className={styles.cardHead}>
                  <h2>创建或打开本地工作空间</h2>
                  <span className={styles.meta}>首次启动默认经系统原生欢迎框完成 · 无需注册账号</span>
                </div>
                <p className={styles.bodyText}>
                  为保证本地目录安全边界，所有创建与打开操作都会先调用系统原生目录选择框，拾念只访问你明确选定的目录；取消选择不会改动任何文件。可跳过 AI 模型配置，直接离线使用全部本地记录能力。
                </p>
                <div className={styles.createRow}>
                  <input
                    type="text"
                    className={styles.labelInput}
                    value={newVaultLabel}
                    onChange={(e) => setNewVaultLabel(e.target.value)}
                    placeholder="可选：为新建工作空间取一个名称（如：我的成长记录）"
                    aria-label="新建工作空间名称（可选）"
                    data-testid="workspace-label-input"
                    maxLength={120}
                    disabled={workspaceTransitionBusy}
                  />
                </div>
                <div className={styles.actions}>
                  <Button
                    variant="primary"
                    disabled={workspaceTransitionBusy}
                    onClick={() => workspace.createNewVault(newVaultLabel.trim() || undefined)}
                    data-testid="workspace-create-btn"
                  >
                    创建本地工作空间…
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={workspaceTransitionBusy}
                    onClick={() => workspace.openExistingVault()}
                    data-testid="workspace-open-btn"
                  >
                    打开已有工作空间…
                  </Button>
                  <Button variant="ghost" disabled={workspaceTransitionBusy} onClick={() => workspace.reload()}>
                    刷新状态
                  </Button>
                </div>
                {workspace.lastCancelledAction && !workspace.error && (
                  <p className={styles.cancelNotice} role="status" data-testid="workspace-cancel-notice">
                    已取消{workspace.lastCancelledAction === 'create' ? '创建' : '打开'}工作空间的目录选择，未改动任何本地文件。
                  </p>
                )}
              </>
            )}
          </section>
        )}

        {/* 状态 4：最近工作空间 */}
        {!isWeb && renderRecent(workspace.recent)}
      </div>
    </V2Shell>
  );
}
