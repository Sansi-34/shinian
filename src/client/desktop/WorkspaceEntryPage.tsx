/**
 * src/client/desktop/WorkspaceEntryPage.tsx —— 应用内「工作空间」入口 / 切换面板
 *
 * 归属：`SHINIAN DESKTOP-001BC` · FRONTEND-CONTRACT（契约 §7.1 / §7.2-4 / §7.2-5）
 * 状态：**UNVERIFIED —— 本轮只在源码与静态类型检查层面成立，尚未在真实 Electron 窗口里渲染过。**
 *        布局、对比度、焦点可达性都需要在真实窗口里目视复核。
 *
 * **重要可达性限制（SHELL 确认的硬约束，不要美化）**：
 *   - 桌面版窗口内容由 Core 的 HTTP 服务提供，而**没有 Vault 就无法 `startCore()`**，
 *     因此「无工作空间」时**根本没有任何可渲染界面**。
 *   - 首次使用**完全走原生 Electron 对话框**（欢迎框 → 目录选择 → 创建/打开 → 启动 Core → 开窗）；
 *     本轮不引入 `file://`、不引入自定义协议。
 *   - 所以本页**不是首屏**：它只在**已经打开工作空间**时被加载，是应用内的工作空间信息 / 切换面板。
 *     下面的 `no-vault` 分支在生产中大概率**不可达**，保留它只为「状态机完整性 + 边界兜底」，
 *     **不得**为了让它当首屏而编造 Web 兜底逻辑。
 *
 * 职责边界（刻意做小）：
 *   - 展示当前工作空间信息 + 切换 + 最近列表 + 错误态 + 主密钥保护强度披露。
 *   - 只调用 `./workspace` 的封装；**本文件不出现 `window.shinianDesktop`**（契约 §7.2-1/5）。
 *   - 不引入任何新依赖、不引入状态库、不写全局状态；只用 hook 内 state。
 *   - 样式只消费既有 V2 token（`--bg` / `--ink` / `--line` / `--accent` …）并带兜底值，
 *     不新增调色板、不改既有页面布局与组件结构。
 *
 * 状态（契约 §3.5 `WorkspaceInitState`，另有前端态）：
 *   ready    → 当前工作空间信息 + 最近列表（可切换）
 *   opening  → 进度说明（不假装成功）
 *   error    → 错误码（归类 + 精确原因）+ 可读说明 + 恢复路径 + 恢复动作
 *   no-vault → 创建工作空间 / 打开已有 / 最近列表（生产中大概率不可达，见上）
 *   web / loading / unavailable → 明确说明，不假装可用
 *   keyProtection（修订 R2）→ 降级或不可用时在任何态都会显示披露块
 */

import type { ReactElement } from 'react';
import { describeDesktopError } from './bridge';
import {
  classifyErrorRecoverability,
  deriveDesktopRuntimeStatus,
  extractErrorCauseCode,
  extractErrorDetailLines,
  extractErrorReason,
  formatStopFactsTriad,
  isSwitchRequiresRestartError,
  parseVaultExitNotice,
  parseVaultLockPresentation,
} from './status';
import type { RecentVaultEntry } from './types';
import { useWorkspaceState, type WorkspaceView } from './workspace';
import styles from './WorkspaceEntryPage.module.css';

/** 最近打开时间的可读化；解析失败时原样回显（不抛错）。 */
function formatTime(iso: string): string {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return iso;
  return time.toLocaleString('zh-CN', { hour12: false });
}

/** 指纹只展示前缀：它是单向摘要，但仍无必要铺满一行。 */
function shortFingerprint(fingerprint: string): string {
  if (fingerprint.length <= 12) return fingerprint;
  return `${fingerprint.slice(0, 12)}…`;
}

export default function WorkspaceEntryPage(): ReactElement {
  const view = useWorkspaceState();
  const isWeb = view.mode === 'web';

  return (
    <div className={styles.page}>
      <div className={styles.card}>
        <header className={styles.head}>
          <p className={styles.kicker}>拾念 SHINIAN · 本地工作空间</p>
          <h1 className={styles.title}>
            {isWeb ? '本地工作空间（桌面版能力）' : view.lifecycle === 'ready' ? '当前工作空间' : '工作空间'}
          </h1>
          <p className={styles.lead}>
            工作空间（Vault）是你自己的本地目录：记录、附件与备份都放在里面。拾念只在你通过系统对话框选定的目录上工作，不会自行扫描硬盘。
          </p>
          {!isWeb && (
            <p className={styles.headNote}>
              安装后默认自动使用程序文件夹内的 data 目录，开箱即用；你也可以随时在此打开、创建或切换到其他本地数据目录。
            </p>
          )}
        </header>

        <KeyProtectionDisclosure view={view} />

        <EntryBody view={view} />

        <footer className={styles.foot}>
          <span>UNVERIFIED — 本页尚未在真实 Electron 窗口中渲染验证。</span>
          <span className={styles.footMono}>
            {view.mode} · {view.lifecycle}
            {view.coreState === null ? '' : ` · core:${view.coreState}`}
          </span>
        </footer>
      </div>
    </div>
  );
}

/** 按运行模式 + 生命周期分派；所有分支都不假设成功。 */
function EntryBody({ view }: { view: WorkspaceView }): ReactElement {
  if (view.mode === 'web') return <WebModeNotice />;
  if (view.lifecycle === 'loading') return <LoadingBlock />;
  if (view.coreState === 'stopping') return <ClosingBlock view={view} />;
  if (view.lifecycle === 'unavailable') return <UnavailableBlock view={view} />;
  if (view.lifecycle === 'error') return <ErrorBlock view={view} />;
  if (view.lifecycle === 'opening') return <OpeningBlock view={view} />;
  if (view.lifecycle === 'ready') return <ReadyBlock view={view} />;
  return <NoVaultBlock view={view} />;
}

function ClosingBlock({ view }: { view: WorkspaceView }): ReactElement {
  const notice = parseVaultExitNotice(view.coreState, view.vault !== null, view.error, view.coreLastError);
  return (
    <section className={styles.body}>
      <div className={styles.loadingRow} role="status" aria-live="polite" data-testid="entry-closing-card">
        <span className={styles.spinner} aria-hidden="true" />
        <span>{notice?.title ?? '正在关闭，正在等待旧进程退出'}</span>
      </div>
      <p className={styles.hint}>
        {notice?.description ??
          '正在等待本地核心完成停机并确认旧进程退出；在旧进程确认退出前不会显示安全关闭成功。'}
      </p>
      <p className={styles.metaLine}>
        核心状态：<code>{view.coreState ?? 'stopping'}</code>
      </p>
    </section>
  );
}

function WebModeNotice(): ReactElement {
  return (
    <section className={styles.body}>
      <div className={styles.noticeBox}>
        <p className={styles.noticeTitle}>当前是 Web 模式</p>
        <p className={styles.noticeText}>
          本地工作空间（Vault）只在拾念桌面应用内提供。这个页面在 Web 模式下不提供替代能力，也不会用假数据模拟桌面状态。
        </p>
        <p className={styles.noticeText}>要在本机使用本地工作空间，请启动拾念桌面版。</p>
      </div>
    </section>
  );
}

function LoadingBlock(): ReactElement {
  return (
    <section className={styles.body}>
      <div className={styles.loadingRow} role="status" aria-live="polite">
        <span className={styles.spinner} aria-hidden="true" />
        <span>正在读取桌面状态…</span>
      </div>
    </section>
  );
}

/**
 * `no-vault` 分支：**生产中大概率不可达**（见文件头「可达性限制」）。
 *
 * 为什么还保留：① 状态机完整性；② 若未来引入应用内「先建库再开窗」的路径，这里是唯一入口。
 * 因此这里的文案必须诚实：先说明首次使用走原生对话框，再给出创建/打开动作，
 * **不得**把自己包装成"首屏"。
 */
function NoVaultBlock({ view }: { view: WorkspaceView }): ReactElement {
  return (
    <section className={styles.body}>
      <div className={styles.noticeBox}>
        <p className={styles.noticeTitle}>当前没有活跃的工作空间</p>
        <p className={styles.noticeText}>
          正常启动流程里不会有这一步：首次使用由桌面应用的欢迎对话框完成（选择目录 → 创建或打开 → 启动本地核心），
          窗口内容本身由本地核心提供。这里的按钮只作为界面内的兜底路径。
        </p>
      </div>

      {view.error !== null && <ErrorNotice view={view} />}

      <div className={styles.actions}>
        <button
          type="button"
          className={styles.primary}
          disabled={view.busy}
          onClick={() => view.createNewVault()}
        >
          创建工作空间…
        </button>
        <button
          type="button"
          className={styles.secondary}
          disabled={view.busy}
          onClick={() => view.openExistingVault()}
        >
          打开已有工作空间…
        </button>
        <button type="button" className={styles.ghost} disabled={view.busy} onClick={() => view.reload()}>
          刷新列表
        </button>
      </div>

      <p className={styles.hint}>
        创建和打开都会先弹出系统目录选择框，只有你选中的目录才会被拾念访问。若目录里已经有工作空间，「创建」会被拒绝，请改用「打开」。
      </p>

      <RecentList view={view} />
    </section>
  );
}

function RecentList({ view }: { view: WorkspaceView }): ReactElement {
  if (view.recent.length === 0) {
    return <p className={styles.empty}>还没有最近打开过的工作空间。</p>;
  }
  return (
    <div className={styles.recentWrap}>
      <h2 className={styles.sectionTitle}>
        {view.hotSwitchDisabled ? '最近打开（V0.1 更换需安全退出后重启）' : '最近打开'}
      </h2>
      <ul className={styles.recentList}>
        {view.recent.map((entry) => (
          <RecentItem
            key={entry.vaultId}
            entry={entry}
            isCurrent={view.vault?.vaultId === entry.vaultId}
            hotSwitchDisabled={view.hotSwitchDisabled}
            busy={view.busy}
            onSwitch={() => {
              if (view.hotSwitchDisabled) return;
              view.switchToVault(entry.vaultId);
            }}
          />
        ))}
      </ul>
    </div>
  );
}

function RecentItem({
  entry,
  isCurrent,
  hotSwitchDisabled,
  busy,
  onSwitch,
}: {
  entry: RecentVaultEntry;
  isCurrent: boolean;
  hotSwitchDisabled: boolean;
  busy: boolean;
  onSwitch: () => void;
}): ReactElement {
  const openable = entry.pathExists && entry.recognized;
  const switchBlocked = hotSwitchDisabled && !isCurrent;
  return (
    <li className={styles.recentItem}>
      <div className={styles.recentMain}>
        <p className={styles.recentTitle}>{entry.label ?? entry.vaultPath}</p>
        <p className={styles.recentPath} title={entry.vaultPath}>
          {entry.vaultPath}
        </p>
        <div className={styles.badges}>
          <span className={styles.badge}>最近打开 {formatTime(entry.lastOpenedAt)}</span>
          {isCurrent && <span className={styles.badge}>当前活动</span>}
          {entry.isSyncFolder && <span className={styles.badgeWarn}>同步盘目录</span>}
          {!entry.pathExists && <span className={styles.badgeDanger}>路径已不存在</span>}
          {entry.pathExists && !entry.recognized && (
            <span className={styles.badgeDanger}>无法识别为工作空间</span>
          )}
        </div>
      </div>
      <button
        type="button"
        className={styles.rowAction}
        disabled={switchBlocked || isCurrent || busy || !openable}
        onClick={onSwitch}
        title={
          switchBlocked
            ? 'V0.1 不支持运行中热切换：请先安全退出拾念后重新打开'
            : isCurrent
              ? '当前正在使用该工作空间'
              : openable
                ? '打开该工作空间'
                : '该目录已不可用'
        }
      >
        {isCurrent ? '使用中' : switchBlocked ? '需退出后打开' : '打开'}
      </button>
    </li>
  );
}

function OpeningBlock({ view }: { view: WorkspaceView }): ReactElement {
  return (
    <section className={styles.body}>
      <div className={styles.loadingRow} role="status" aria-live="polite">
        <span className={styles.spinner} aria-hidden="true" />
        <span>正在打开工作空间…</span>
      </div>
      <p className={styles.hint}>
        正在校验目录、恢复主密钥并启动本地核心。这个过程中请不要关闭窗口；若长时间没有进展，下面会给出具体错误码。
      </p>
      <p className={styles.metaLine}>
        核心状态：<code>{view.coreState ?? 'unknown'}</code>
      </p>
    </section>
  );
}

function ReadyBlock({ view }: { view: WorkspaceView }): ReactElement {
  const vault = view.vault;
  const runtimeStatus = deriveDesktopRuntimeStatus({
    mode: view.mode,
    lifecycle: view.lifecycle,
    hasVault: vault !== null,
    coreState: view.coreState,
    activeError: view.error,
    coreLastError: view.coreLastError,
    coreRecoveredError: view.coreRecoveredError,
    recoveredDismissed: view.recoveredErrorDismissed,
    keyProtection: view.keyProtection,
    isOnline: true,
    offlineOnly: view.offlineOnly,
  });
  const recoveredError = view.coreRecoveredError ?? view.coreLastError;

  return (
    <section className={styles.body}>
      <div className={styles.noticeBox}>
        <p className={styles.noticeTitle}>
          {runtimeStatus.localServiceStopped
            ? `本地服务已停止（${runtimeStatus.badgeLabel}）`
            : `工作空间已就绪（${runtimeStatus.badgeLabel}）`}
        </p>
        {vault === null ? (
          <p className={styles.noticeText}>主进程报告初始化完成，但没有返回工作空间信息。</p>
        ) : (
          <dl className={styles.kv}>
            <dt>名称</dt>
            <dd>{vault.label ?? '（未命名）'}</dd>
            <dt>位置</dt>
            <dd className={styles.mono}>{vault.vaultPath}</dd>
            <dt>版本</dt>
            <dd>
              格式 v{vault.formatVersion} · 数据 v{vault.schemaVersion}
            </dd>
            <dt>密钥指纹</dt>
            <dd className={styles.mono}>{shortFingerprint(vault.masterKeyFingerprint)}</dd>
          </dl>
        )}
        <p className={styles.noticeText} data-testid="entry-restart-switch-guide">
          当前版本（V0.1）采用「一个应用进程对应一个活动工作空间」方案，不支持运行中热切换。如需更换或新建工作空间，请先安全关闭拾念（等待 Core 退出、数据库关闭与排他锁释放），再重新启动选择目标工作空间。
        </p>
        {vault !== null && vault.isSyncFolder && (
          <p className={styles.warnText}>
            该工作空间位于同步盘目录（{vault.syncFolderKind ?? '类型未知'}）：同时有多台设备写入会损坏数据库，请只在一台机器上写。
          </p>
        )}
      </div>

      {/* D1：区分「历史错误已恢复」与「当前活跃错误」，绝不因 undefined 或已恢复的历史错误报红 */}
      {runtimeStatus.hasRecoveredError && recoveredError !== null && !view.recoveredErrorDismissed && (
        <div className={styles.noticeBox} role="status">
          <p className={styles.noticeTitle}>历史核心诊断（已恢复，非当前故障）</p>
          <p className={styles.noticeText}>
            本地核心当前正常运行；以下为此前记录过的已恢复历史诊断（{recoveredError.code}）：
            {recoveredError.message}
          </p>
          <div className={styles.actions}>
            <button type="button" className={styles.ghost} onClick={() => view.dismissRecoveredError()}>
              收起历史提示
            </button>
          </div>
        </div>
      )}

      {runtimeStatus.hasActiveError && <ErrorNotice view={view} />}

      <RecentList view={view} />
    </section>
  );
}

function UnavailableBlock({ view }: { view: WorkspaceView }): ReactElement {
  return (
    <section className={styles.body}>
      <ErrorNotice view={view} />
      <div className={styles.actions}>
        <button type="button" className={styles.secondary} disabled={view.busy} onClick={() => view.reload()}>
          重新读取桌面状态
        </button>
        <button type="button" className={styles.ghost} disabled={view.busy} onClick={() => view.openExistingVault()}>
          直接尝试打开目录…
        </button>
      </div>
      <p className={styles.hint}>
        桌面状态读不到时，拾念不会猜测工作空间内容，也不会伪造一个「可用」的界面。
      </p>
    </section>
  );
}

function ErrorBlock({ view }: { view: WorkspaceView }): ReactElement {
  const errClass = classifyErrorRecoverability(view.error ?? view.coreLastError, view.coreState, {
    rejection: view.workspaceRejection,
    workspaceCanRetry: view.workspaceCanRetry,
  });
  const canRetry = errClass.recoverability === 'retryable';
  return (
    <section className={styles.body} data-recoverability={errClass.recoverability}>
      <ErrorNotice view={view} />

      <div className={styles.actions}>
        {canRetry ? (
          <>
            <button
              type="button"
              className={styles.secondary}
              disabled={view.busy}
              onClick={() => (view.canRetryLastAction ? view.retryLastAction() : view.reload())}
            >
              重新尝试
            </button>
            <button
              type="button"
              className={styles.secondary}
              disabled={view.busy}
              onClick={() => view.clearActionError()}
            >
              返回工作空间选择
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={styles.secondary}
              disabled={view.busy}
              onClick={() => view.clearActionError()}
            >
              返回工作空间选择
            </button>
            <button
              type="button"
              className={styles.ghost}
              disabled={view.busy}
              onClick={() => view.reload()}
            >
              重新检查状态
            </button>
          </>
        )}
        {!view.hotSwitchDisabled && (
          <>
            <button type="button" className={styles.secondary} disabled={view.busy} onClick={() => view.openExistingVault()}>
              选择其他工作空间…
            </button>
            <button type="button" className={styles.ghost} disabled={view.busy} onClick={() => view.createNewVault()}>
              创建工作空间…
            </button>
          </>
        )}
      </div>

      <p className={styles.hint}>
        {view.hotSwitchDisabled
          ? 'V0.1 采用单进程单活动工作空间策略，不提供运行中热切换、自动恢复、自动重启或强制解锁；如需更换工作空间请先安全退出后重新启动。'
          : '出错时拾念不会自动切换到别的工作空间，也不会回退到其它数据目录或由前端绕过排他锁；当前不提供强制解锁、自动重启或自动恢复倒计时。'}
      </p>

      <RecentList view={view} />
    </section>
  );
}

/**
 * 主密钥保护强度披露（修订 R2；契约 §3.5 / §6.1 / §6.3）。
 *
 * 这是**安全告知要求**，不是可选装饰：
 *   - `degraded === true` 或 `backend === 'none'` 时必须明确提示；
 *   - 不得静默略过，也不得用绿色/正常态样式把降级"糊"过去；
 *   - 正常态不渲染提示（宁可不说话，也不给"一切安全"的错觉）。
 *
 * 口径（任何文案都不得违反）：本模块只保护**第 [7] 层主密钥信封**；
 * **应用隐私锁 ≠ 数据库静态加密**，`control.sqlite` / `tenant.sqlite` 仍是明文 SQLite，
 * 因此**绝不许宣称「数据库已加密」**。
 */
function KeyProtectionDisclosure({ view }: { view: WorkspaceView }): ReactElement | null {
  const status = view.keyProtection;
  if (view.mode === 'web' || status === null) return null;

  const unusable = status.backend === 'none';
  if (!unusable && !status.degraded) return null;

  return (
    <section className={styles.body}>
      <div
        className={`${styles.keyBox} ${unusable ? styles.keyCritical : styles.keyDegraded}`}
        role="alert"
      >
        <p className={styles.keyTitle}>
          {unusable ? '无法安全保存主密钥' : '主密钥保护强度已降低'}
        </p>
        <p className={styles.keyText}>
          {unusable
            ? '本机既没有可用的操作系统安全存储，也没有可用的口令信封。拾念不会用明文兜底保存主密钥，因此创建或打开工作空间会失败。请先让系统安全存储可用后再试。'
            : status.backend === 'passphrase'
              ? '系统安全存储不可用，主密钥改用口令信封（scrypt + AES-256-GCM）保护。保护强度低于操作系统安全存储：请设置足够强的口令，并留意本提示。'
              : '主密钥当前处于降级保护路径，保护强度低于操作系统安全存储。'}
        </p>

        <p className={styles.keyMeta}>
          后端：<code>{status.backend}</code> · 系统安全存储：{status.osSecureAvailable ? '可用' : '不可用'}
        </p>
        {status.reason.length > 0 && (
          <p className={styles.keyReason}>
            技术原因：<code>{status.reason}</code>
          </p>
        )}

        {/* 口径声明：防止把「密钥信封受到保护」误读成「数据库已加密」。 */}
        <p className={styles.keyScope}>
          说明：以上只描述主密钥信封在本机的保护方式。应用隐私锁 ≠ 数据库静态加密 ——
          工作空间里的 <code>control.sqlite</code> / <code>tenant.sqlite</code> 仍是明文 SQLite，
          这不是加密数据库。
        </p>
      </div>
    </section>
  );
}

/**
 * 单条错误展示（两层码）：
 *   - `detailCode` 存在 → 它给**精确文案**，`code` 给**归类文案**；
 *   - 只有 `code` → 用主进程/桥接给的可读 message，并展示归类码；
 *   - 两个码都不可用 → message 已是兜底文案（`desktop_unexpected`）。
 */
function ErrorLine({
  scope,
  code,
  detailCode,
  message,
  recoveryPath,
}: {
  scope: string;
  code: string;
  detailCode?: string;
  message: string;
  recoveryPath: string | null;
}): ReactElement {
  const described = describeDesktopError(
    detailCode === undefined ? { code, message } : { code, message, detailCode }
  );
  return (
    <div className={styles.errorRow}>
      <p className={styles.errorScope}>{scope}</p>
      <p className={styles.errorMessage}>{described.headline}</p>
      {described.backendDetail !== null && (
        <p className={styles.errorHint}>后端详情：{described.backendDetail}</p>
      )}
      {described.category !== null && <p className={styles.errorHint}>归类：{described.category}</p>}
      <p className={styles.errorCode}>
        错误码：<code>{code}</code>
        {detailCode === undefined ? null : (
          <>
            {' '}
            · 精确原因码：<code>{detailCode}</code>
          </>
        )}
      </p>
      {recoveryPath !== null && (
        <p className={styles.errorCode}>
          恢复路径：<code>{recoveryPath}</code>
        </p>
      )}
    </div>
  );
}

/** 统一错误展示：支持 003C 旧写入者状态未知、本地服务已停止、锁所有权未知与 VaultError 结构化诊断（无自动恢复倒计时）。 */
function ErrorNotice({ view }: { view: WorkspaceView }): ReactElement {
  const coreError = view.coreLastError;
  const workspaceError = view.error;
  const exitNotice = parseVaultExitNotice(view.coreState, view.vault !== null, workspaceError, coreError, {
    exitStatus: view.coreExitStatus,
    lastStop: view.coreLastStop,
    rejection: view.workspaceRejection,
    workspaceCanRetry: view.workspaceCanRetry,
  });
  const lockInfo =
    parseVaultLockPresentation(workspaceError, {
      rejection: view.workspaceRejection,
      lockOwner: view.lockOwner,
      workspaceCanRetry: view.workspaceCanRetry,
    }) ??
    parseVaultLockPresentation(coreError, {
      rejection: view.workspaceRejection,
      lockOwner: view.lockOwner,
      workspaceCanRetry: view.workspaceCanRetry,
    });
  const errClass = classifyErrorRecoverability(workspaceError ?? coreError, view.coreState, {
    rejection: view.workspaceRejection,
    workspaceCanRetry: view.workspaceCanRetry,
  });
  const wsDetails = extractErrorDetailLines(workspaceError);
  const wsCause = extractErrorCauseCode(workspaceError);
  const wsReason = extractErrorReason(workspaceError);
  const stopTriad = exitNotice ? formatStopFactsTriad(exitNotice.exitStatus, exitNotice.lastStop) : null;

  if (isSwitchRequiresRestartError(workspaceError) || isSwitchRequiresRestartError(coreError)) {
    return (
      <div
        className={styles.errorBox}
        role="status"
        data-testid="entry-restart-required-card"
        data-recoverability="non_recoverable"
      >
        <p className={styles.errorTitle}>需要安全退出后重新打开工作空间（V0.1 单进程单工作空间）</p>
        <p className={styles.errorMessage}>
          {workspaceError?.message ||
            '当前版本（V0.1）不支持运行中切换工作空间。请正常关闭拾念，等待核心退出与排他锁释放后重新启动选择目标工作空间。'}
        </p>
        {wsDetails.map((line, idx) => (
          <p key={idx} className={styles.errorHint}>
            · {line}
          </p>
        ))}
        <p className={styles.errorCode}>
          错误码：<code>{workspaceError?.detailCode ?? workspaceError?.code ?? 'vault_switch_requires_restart'}</code>
        </p>
      </div>
    );
  }

  if (
    exitNotice !== null &&
    (exitNotice.kind === 'waiting_previous_exit' || exitNotice.kind === 'core_stopped_unexpectedly')
  ) {
    return (
      <div
        className={styles.errorBox}
        role="alert"
        data-testid={
          exitNotice.kind === 'waiting_previous_exit' ? 'entry-waiting-exit-card' : 'entry-core-stopped-card'
        }
        data-recoverability={exitNotice.recoverability}
      >
        <p className={styles.errorTitle}>
          {exitNotice.title}（{exitNotice.recoverabilityLabel}）
        </p>
        <p className={styles.errorMessage}>{exitNotice.description}</p>
        {exitNotice.backendReason && <p className={styles.errorMessage}>{exitNotice.backendReason}</p>}
        {exitNotice.detailLines.map((line, idx) => (
          <p key={idx} className={styles.errorHint}>
            · {line}
          </p>
        ))}
        <p className={styles.errorHint}>{exitNotice.guidance}</p>
        <p className={styles.errorCode}>
          {exitNotice.errorCode && (
            <>
              错误码：<code>{exitNotice.errorCode}</code> ·{' '}
            </>
          )}
          Core 状态：<code>{view.coreState ?? 'unknown'}</code>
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
        </p>
        {stopTriad !== null && (
          <div data-testid="entry-stop-facts">
            <p className={styles.errorCode}>
              {stopTriad.databaseClose.label}：<code>{stopTriad.databaseClose.statusLabel}</code>（
              <code>{stopTriad.databaseClose.detail}</code>）
            </p>
            <p className={styles.errorCode}>
              {stopTriad.coreExit.label}：<code>{stopTriad.coreExit.statusLabel}</code>（
              <code>{stopTriad.coreExit.detail}</code>）
            </p>
            <p className={styles.errorCode}>
              {stopTriad.lockRelease.label}：<code>{stopTriad.lockRelease.statusLabel}</code>（
              <code>{stopTriad.lockRelease.detail}</code>）
            </p>
          </div>
        )}
      </div>
    );
  }

  if (lockInfo !== null) {
    return (
      <div
        className={styles.errorBox}
        role="alert"
        data-lock-kind={lockInfo.lockKind}
        data-recoverability={lockInfo.recoverability}
      >
        <p className={styles.errorTitle}>
          {lockInfo.title}（{lockInfo.recoverabilityLabel}）
        </p>
        <p className={styles.errorMessage}>{lockInfo.backendReason}</p>
        {lockInfo.detailLines.map((line, idx) => (
          <p key={idx} className={styles.errorHint}>
            · {line}
          </p>
        ))}
        <p className={styles.errorHint}>{lockInfo.guidance}</p>
        <p className={styles.errorCode}>
          错误码：<code>{lockInfo.errorCode}</code>
          {lockInfo.causeCode && (
            <>
              {' '}
              · 系统原因码：<code>{lockInfo.causeCode}</code>
            </>
          )}
          {lockInfo.structuredReason && (
            <>
              {' '}
              · 结构化原因：<code>{lockInfo.structuredReason}</code>
            </>
          )}
          {lockInfo.lockOwner && (
            <>
              {' '}
              · 锁所有权：
              <code>
                {lockInfo.lockOwner.known
                  ? `known(${lockInfo.lockOwner.lockOwnerId ? `${lockInfo.lockOwner.lockOwnerId.slice(0, 8)}…` : 'ok'})`
                  : 'unknown'}
              </code>
            </>
          )}
        </p>
      </div>
    );
  }

  return (
    <div className={styles.errorBox} role="alert" data-recoverability={errClass.recoverability}>
      <p className={styles.errorTitle}>这一步没有完成（{errClass.badgeLabel}）</p>
      <p className={styles.errorHint}>{errClass.summary}</p>

      {coreError === null && workspaceError === null && (
        <p className={styles.errorMessage}>没有拿到具体原因。</p>
      )}

      {/* 修订 R4：Core 错误优先 —— 窗口重载/重连后它仍然存在，通常是用户最需要的原因。 */}
      {coreError !== null && (
        <ErrorLine
          scope="本地核心"
          code={coreError.code}
          message={coreError.message}
          recoveryPath={coreError.recoveryPath}
        />
      )}

      {workspaceError !== null && (
        <>
          <ErrorLine
            scope={coreError === null ? '工作空间' : '工作空间（同时报告）'}
            code={workspaceError.code}
            detailCode={workspaceError.detailCode}
            message={workspaceError.message}
            recoveryPath={view.recoveryPath}
          />
          {wsDetails.map((line, idx) => (
            <p key={idx} className={styles.errorHint}>
              · {line}
            </p>
          ))}
          {(wsCause || wsReason) && (
            <p className={styles.errorCode}>
              {wsCause && (
                <>
                  系统原因码：<code>{wsCause}</code>
                </>
              )}
              {wsCause && wsReason ? ' · ' : ''}
              {wsReason && (
                <>
                  结构化原因：<code>{wsReason}</code>
                </>
              )}
            </p>
          )}
        </>
      )}
    </div>
  );
}
