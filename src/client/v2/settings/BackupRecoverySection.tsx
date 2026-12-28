/**
 * src/client/v2/settings/BackupRecoverySection.tsx
 * 桌面端完整停机灾备、一键恢复与恢复密钥导出/导入向导（阶段三闭环）。
 *
 * 安全口径铁律：
 *  - 停机备份与恢复必须经主进程先停止 Core 确认退出，再执行逐文件 SHA-256 校验；
 *  - 恢复密钥仅保护主密钥信封（用于换机/重装恢复加密凭据），绝不宣称「数据库静态加密」；
 *  - 主密钥明文永远不经 IPC 返回渲染进程；口令在提交后立即从组件状态清空。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  OfflineBackupSummaryItem,
  OfflineRestoreResult,
  RecoveryKeyExportResult,
  RecoveryKeyImportResult,
} from '../../desktop/types';
import { describeDesktopError } from '../../desktop/bridge';
import { useDesktop } from '../desktop/DesktopContext';
import {
  exportRecoveryKeyDesktop,
  importRecoveryKeyDesktop,
  listOfflineBackupsDesktop,
  restoreOfflineBackupDesktop,
} from '../desktop/desktopActions';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import styles from '../SettingsV2Page.module.css';

const PASSPHRASE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function generateClientRecoveryPassphrase(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    throw new Error('当前环境缺少安全随机数生成器，请手动输入至少 10 位强口令。');
  }
  const groups: string[] = [];
  for (let g = 0; g < 6; g += 1) {
    let part = '';
    for (let i = 0; i < 4; i += 1) {
      part += PASSPHRASE_ALPHABET[bytes[g * 4 + i]! % PASSPHRASE_ALPHABET.length];
    }
    groups.push(part);
  }
  return groups.join('-');
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatIso(iso: string): string {
  if (!iso) return '时间未知';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

function kindLabel(kind: OfflineBackupSummaryItem['kind']): string {
  if (kind === 'offline-backup') return '停机完整备份';
  if (kind === 'pre-restore') return '恢复前安全点';
  return '升级前快照';
}

export default function BackupRecoverySection() {
  const {
    workspace,
    backupRunning,
    lastBackupResult,
    lastBackupError,
    triggerOfflineBackup,
    workspaceTransitionBusy,
    pushNotice,
  } = useDesktop();
  const isDesktop = workspace.mode === 'desktop';

  // 备份清单与恢复状态
  const [backups, setBackups] = useState<OfflineBackupSummaryItem[]>([]);
  const listRequest = useRef(0);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [confirmBundlePath, setConfirmBundlePath] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [lastRestoreResult, setLastRestoreResult] = useState<OfflineRestoreResult | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  // 恢复密钥导出状态
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [showExportPassphrase, setShowExportPassphrase] = useState(true);
  const [exportAck, setExportAck] = useState(false);
  const [exportingKey, setExportingKey] = useState(false);
  const [exportResult, setExportResult] = useState<RecoveryKeyExportResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  // 恢复密钥导入状态
  const [importPassphrase, setImportPassphrase] = useState('');
  const [showImportPassphrase, setShowImportPassphrase] = useState(false);
  const [allowOtherVault, setAllowOtherVault] = useState(false);
  const [importingKey, setImportingKey] = useState(false);
  const [importResult, setImportResult] = useState<RecoveryKeyImportResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  useEffect(() => {
    const receipt = workspace.lastMaintenance;
    setLastRestoreResult(receipt?.kind === 'restore' ? receipt.result : null);
    setRestoreError(null);
  }, [workspace.generation, workspace.lastMaintenance]);

  const refreshBackups = useCallback(async () => {
    if (!isDesktop) return;
    const requestId = ++listRequest.current;
    setConfirmBundlePath(null);
    setLoadingBackups(true);
    setListError(null);
    const res = await listOfflineBackupsDesktop();
    if (requestId !== listRequest.current) return;
    setLoadingBackups(false);
    if (!res.ok) {
      setBackups([]);
      setListError(describeDesktopError(res.error).headline);
      return;
    }
    setBackups(res.value);
  }, [isDesktop]);

  useEffect(() => {
    if (!isDesktop) return;
    void refreshBackups();
    return () => { listRequest.current += 1; };
  }, [isDesktop, refreshBackups, lastBackupResult, workspace.generation, workspace.vault?.vaultPath]);

  const handleTriggerBackup = async () => {
    await triggerOfflineBackup();
    await refreshBackups();
  };

  const handleConfirmRestore = async (item: OfflineBackupSummaryItem) => {
    if (restoring || loadingBackups || backupRunning || workspaceTransitionBusy ||
        !item.restorable || !item.manifestSha256 || confirmBundlePath !== item.bundlePath) return;
    setRestoring(true);
    setRestoreError(null);
    setLastRestoreResult(null);
    const res = await restoreOfflineBackupDesktop(item.bundlePath, item.manifestSha256);
    setRestoring(false);
    setConfirmBundlePath(null);
    if (!res.ok) {
      const desc = describeDesktopError(res.error);
      setRestoreError(`${desc.headline}（${res.error.code}）`);
      pushNotice('error', desc.headline);
      return;
    }
    setLastRestoreResult(res.value);
    if (!res.value.ok) {
      pushNotice('warn', res.value.message);
      await refreshBackups();
      return;
    }
    pushNotice('ok', '停机恢复已完成，正在重新加载工作空间数据…');
    await refreshBackups();
  };

  const handleGeneratePassphrase = () => {
    try {
      const generated = generateClientRecoveryPassphrase();
      setExportPassphrase(generated);
      setShowExportPassphrase(true);
      setExportError(null);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : '生成随机口令失败');
    }
  };

  const handleCopyPassphrase = async () => {
    if (!exportPassphrase.trim()) return;
    try {
      await navigator.clipboard.writeText(exportPassphrase.trim());
      pushNotice('ok', '恢复口令已复制到剪贴板，请抄写后及时清空剪贴板。');
    } catch {
      pushNotice('warn', '无法自动复制，请手动选中并抄写恢复口令。');
    }
  };

  const handleExportRecoveryKey = async () => {
    const trimmed = exportPassphrase.trim();
    if (trimmed.length < 10) {
      setExportError('恢复口令去除首尾空格后至少需要 10 个字符（建议直接点击「生成高熵随机口令」）。');
      return;
    }
    if (!exportAck) {
      setExportError('请先勾选确认您已将恢复口令与信封文件分开妥善保管。');
      return;
    }
    setExportingKey(true);
    setExportError(null);
    setExportResult(null);
    const res = await exportRecoveryKeyDesktop(trimmed);
    setExportingKey(false);
    if (!res.ok) {
      const desc = describeDesktopError(res.error);
      setExportError(desc.backendDetail ? `${desc.headline}：${desc.backendDetail}` : desc.headline);
      return;
    }
    setExportResult(res.value);
    if (res.value.saved) {
      setExportPassphrase('');
      setExportAck(false);
      pushNotice('ok', '恢复密钥信封已加密导出，请妥善保存信封文件与恢复口令。');
    }
  };

  const handleImportRecoveryKey = async () => {
    const trimmed = importPassphrase.trim();
    if (trimmed.length < 10) {
      setImportError('请输入您导出时设置的恢复口令（至少 10 个字符）。');
      return;
    }
    setImportingKey(true);
    setImportError(null);
    setImportResult(null);
    const res = await importRecoveryKeyDesktop(trimmed, allowOtherVault);
    setImportingKey(false);
    if (!res.ok) {
      const desc = describeDesktopError(res.error);
      setImportError(desc.backendDetail ? `${desc.headline}：${desc.backendDetail}` : desc.headline);
      return;
    }
    setImportResult(res.value);
    if (res.value.imported) {
      setImportPassphrase('');
      pushNotice('ok', res.value.message);
    }
  };

  const busy = backupRunning || restoring || workspaceTransitionBusy;

  return (
    <section className={styles.section}>
      <h1>完整灾备、一键恢复与恢复密钥（P0-02 停机口径）</h1>
      <p className={styles.lead}>
        完整灾备会先安全停止本地核心写入，再对数据库、元数据与全量附件逐文件计算 SHA-256 哈希，确保跨库处于同一恢复点。
      </p>

      {/* 卡片 1：停机完整备份 */}
      <div className={styles.card}>
        <div className={styles.rowBetween}>
          <h2>停机完整备份</h2>
          <Pill kind={isDesktop ? 'active' : 'idle'}>
            {isDesktop ? '内置停机引擎（开发态 / 打包版通用）' : 'Web CLI 口径'}
          </Pill>
        </div>

        {isDesktop ? (
          <>
            <p className={styles.note}>
              执行期间主进程会自动停止本地核心（保持工作空间排他锁不被其它进程抢占），打包 <code>vault.json</code>、
              <code>control.sqlite</code>、<code>tenant.sqlite</code> 及全部 <code>attachments/</code> 附件并生成 SHA-256 清单，完成后自动重启核心。
              <strong>备份包绝不包含明文主密钥</strong>（仅写入指纹）。
            </p>
            <div className={styles.actions}>
              <Button variant="primary" disabled={busy} onClick={() => void handleTriggerBackup()}>
                {backupRunning ? '正在停机备份并校验哈希…' : '立即执行停机完整备份'}
              </Button>
              <Button variant="ghost" disabled={loadingBackups || busy} onClick={() => void refreshBackups()}>
                {loadingBackups ? '刷新中…' : '刷新备份列表'}
              </Button>
            </div>
            {lastBackupError && <p className={styles.warnBox}>{lastBackupError}</p>}
            {lastBackupResult && (
              <div className={styles.backupMeta}>
                <p>
                  上次备份：<strong>{lastBackupResult.ok ? '成功' : '未完成'}</strong>
                  {lastBackupResult.mode ? ` · 模式：${lastBackupResult.mode}` : ''}
                  {typeof lastBackupResult.fileCount === 'number'
                    ? ` · 文件数：${lastBackupResult.fileCount}（含附件 ${lastBackupResult.attachmentCount ?? 0} 个 · ${formatBytes(lastBackupResult.totalBytes ?? 0)}）`
                    : ''}
                </p>
                {lastBackupResult.bundlePath && (
                  <p className={styles.mono}>备份包路径：{lastBackupResult.bundlePath}</p>
                )}
                {lastBackupResult.manifestSha256 && (
                  <p className={styles.mono}>清单 SHA-256：{lastBackupResult.manifestSha256}</p>
                )}
                {lastBackupResult.stderrTail && (
                  <details>
                    <summary>技术诊断详情</summary>
                    <pre className={styles.pre}>{lastBackupResult.stderrTail}</pre>
                  </details>
                )}
              </div>
            )}
          </>
        ) : (
          <p className={styles.note}>
            Web 自部署模式下，请在停止服务后于部署主机运行 <code>node scripts/backup-all.mjs --offline</code> 生成完整备份包，并使用 <code>scripts/restore.mjs</code> 校验恢复。
          </p>
        )}
      </div>

      {/* 卡片 2：历史备份列表与一键停机恢复 */}
      {isDesktop && (
        <div className={styles.card}>
          <div className={styles.rowBetween}>
            <h2>历史备份清单与停机恢复</h2>
            <Pill kind={backups.length > 0 ? 'active' : 'idle'}>共 {backups.length} 份</Pill>
          </div>
          <p className={styles.note}>
            列表会检查文件是否齐全、大小和工作空间身份。恢复前会逐文件核对 SHA-256，并将当前数据另存为 <code>pre-restore-*</code> 安全回滚点。若自动回滚未完成，请保留原件和回滚点。
          </p>

          {listError && <p className={styles.warnBox}>{listError}</p>}
          {restoreError && <p className={styles.errBox}>{restoreError}</p>}
          {lastRestoreResult && !lastRestoreResult.ok && (
            <div className={styles.errBox} role="alert">
              <p><strong>上次恢复未完成。</strong>{lastRestoreResult.message}</p>
              {lastRestoreResult.safetyBackupPath && (
                <p className={styles.mono}>恢复前安全回滚点：{lastRestoreResult.safetyBackupPath}</p>
              )}
            </div>
          )}
          {lastRestoreResult && lastRestoreResult.ok && (
            <div className={styles.okBox}>
              <p>
                <strong>停机恢复成功</strong>：已恢复 {lastRestoreResult.restoredFiles} 个文件（含附件{' '}
                {lastRestoreResult.restoredAttachments} 个）。
              </p>
              {lastRestoreResult.safetyBackupPath && (
                <p className={styles.mono}>恢复前安全回滚点：{lastRestoreResult.safetyBackupPath}</p>
              )}
            </div>
          )}

          {backups.length === 0 ? (
            <p className={styles.note}>当前工作空间 <code>.shinian/backups/</code> 目录下暂无可识别的备份包。</p>
          ) : (
            <div className={styles.backupList}>
              {backups.map((item) => {
                const confirming = item.restorable && confirmBundlePath === item.bundlePath;
                return (
                  <div key={item.bundlePath} className={styles.backupItem}>
                    <div className={styles.rowBetween}>
                      <div>
                        <strong>{item.bundleName}</strong>{' '}
                        <Pill kind={item.kind === 'offline-backup' ? 'active' : 'idle'}>
                          {kindLabel(item.kind)}
                        </Pill>
                      </div>
                      {item.restorable ? (
                        <Button
                          variant="ghost"
                          disabled={busy || loadingBackups}
                          onClick={() => setConfirmBundlePath(confirming ? null : item.bundlePath)}
                        >
                          {confirming ? '取消' : '恢复到此版本'}
                        </Button>
                      ) : (
                        <span className={styles.mutedTag}>{item.kind === 'pre-migration' ? '仅留档' : '无法恢复'}</span>
                      )}
                    </div>
                    <p className={styles.note}>
                      时间：{formatIso(item.createdAt)} · 文件：{item.fileCount} 个（附件 {item.attachmentCount} 个）·
                      体积：{formatBytes(item.totalBytes)}
                      {item.appVersion ? ` · 版本：v${item.appVersion}` : ''}
                    </p>
                    {item.manifestSha256 && (
                      <p className={styles.mono}>清单摘要：{item.manifestSha256.slice(0, 24)}…</p>
                    )}
                    {item.note && <p className={styles.note}>{item.note}</p>}

                    {confirming && (
                      <div className={styles.warnBox} role="alert">
                        <p>
                          <strong>确认执行停机恢复？</strong>将把当前工作空间替换为 <code>{item.bundleName}</code>{' '}
                          中的数据与附件。恢复前会自动备份当前状态到 <code>pre-restore-*</code>，期间页面会自动刷新。
                        </p>
                        <div className={styles.actions}>
                          <Button
                            variant="primary"
                            disabled={busy || loadingBackups}
                            onClick={() => void handleConfirmRestore(item)}
                          >
                            {restoring ? '正在校验备份并恢复…' : '确认停机恢复'}
                          </Button>
                          <Button variant="ghost" disabled={restoring} onClick={() => setConfirmBundlePath(null)}>
                            取消
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 卡片 3：恢复密钥（Recovery Key）导出与换机导入 */}
      <div className={styles.card}>
        <div className={styles.rowBetween}>
          <h2>恢复密钥（换机 / 重装系统恢复）</h2>
          <Pill kind={isDesktop ? 'active' : 'idle'}>{isDesktop ? 'scrypt + AES-256-GCM' : '仅桌面版'}</Pill>
        </div>
        <p className={styles.note}>
          恢复密钥用于加密导出当前工作空间的<strong>主密钥信封</strong>（解密 AI / GitHub / MCP 凭据所需），
          解决更换电脑、重装系统或切换操作系统用户后无法解封本机安全存储（DPAPI / Keychain）的问题。
          <strong>注意：恢复密钥不等于数据库静态加密</strong>（SQLite 业务库仍为明文文件，全盘静态加密请启用系统磁盘加密）。
        </p>

        {isDesktop ? (
          <>
            {/* 子区 A：导出恢复密钥 */}
            <div className={styles.settingRowCol}>
              <h3>1. 导出加密恢复密钥文件（.json）</h3>
              <p>
                建议为当前工作空间导出一份加密恢复信封，并将「信封文件」与「恢复口令」分开离线保存。主密钥明文永不离开主进程内存。
              </p>
              <div className={styles.inlineForm}>
                <input
                  type={showExportPassphrase ? 'text' : 'password'}
                  value={exportPassphrase}
                  onChange={(e) => setExportPassphrase(e.target.value)}
                  placeholder="输入至少 10 位强口令，或点击右侧一键生成"
                  autoComplete="new-password"
                  disabled={exportingKey || busy}
                />
                <Button variant="ghost" disabled={exportingKey || busy} onClick={handleGeneratePassphrase}>
                  生成高熵随机口令
                </Button>
                <Button
                  variant="ghost"
                  disabled={!exportPassphrase.trim()}
                  onClick={() => void handleCopyPassphrase()}
                >
                  复制口令
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => setShowExportPassphrase((v) => !v)}
                >
                  {showExportPassphrase ? '隐藏' : '显示'}
                </Button>
              </div>
              <label className={styles.checkRow}>
                <input
                  type="checkbox"
                  checked={exportAck}
                  onChange={(e) => setExportAck(e.target.checked)}
                  disabled={exportingKey || busy}
                />
                <span>我已抄写并妥善保存上述恢复口令（与导出的信封文件分开放置），理解遗忘口令后无法找回。</span>
              </label>
              <div className={styles.actions}>
                <Button
                  variant="primary"
                  disabled={exportingKey || busy || !exportAck || exportPassphrase.trim().length < 10}
                  onClick={() => void handleExportRecoveryKey()}
                >
                  {exportingKey ? '正在派生密钥并加密导出…' : '加密导出恢复密钥文件'}
                </Button>
              </div>
              {exportError && <p className={styles.errBox}>{exportError}</p>}
              {exportResult && exportResult.saved && (
                <div className={styles.okBox}>
                  <p><strong>{exportResult.message}</strong></p>
                  {exportResult.filePath && <p className={styles.mono}>导出路径：{exportResult.filePath}</p>}
                  {exportResult.masterKeyFingerprint && (
                    <p className={styles.mono}>主密钥指纹：{exportResult.masterKeyFingerprint}</p>
                  )}
                </div>
              )}
            </div>

            {/* 子区 B：导入恢复密钥（本机校验重封 / 换机迁移） */}
            <div className={styles.settingRowCol}>
              <h3>2. 导入恢复密钥（本机重封 / 换机迁移）</h3>
              <p>
                换机时可先在新电脑安装拾念进入设置页，勾选下方「换机模式」导入旧电脑导出的恢复信封文件，再通过顶部菜单「文件 → 打开既有数据目录」直接打开旧数据目录。
              </p>
              <div className={styles.inlineForm}>
                <input
                  type={showImportPassphrase ? 'text' : 'password'}
                  value={importPassphrase}
                  onChange={(e) => setImportPassphrase(e.target.value)}
                  placeholder="输入导出该恢复密钥信封时使用的恢复口令"
                  autoComplete="off"
                  disabled={importingKey || busy}
                />
                <Button variant="ghost" onClick={() => setShowImportPassphrase((v) => !v)}>
                  {showImportPassphrase ? '隐藏' : '显示'}
                </Button>
              </div>
              <label className={styles.checkRow}>
                <input
                  type="checkbox"
                  checked={allowOtherVault}
                  onChange={(e) => setAllowOtherVault(e.target.checked)}
                  disabled={importingKey || busy}
                />
                <span>换机模式：允许导入其他工作空间（不同 vaultId）的恢复密钥，预先写入本机安全存储</span>
              </label>
              <div className={styles.actions}>
                <Button
                  variant="primary"
                  disabled={importingKey || busy || importPassphrase.trim().length < 10}
                  onClick={() => void handleImportRecoveryKey()}
                >
                  {importingKey ? '正在校验并解封写入本机…' : '选择恢复信封并导入'}
                </Button>
              </div>
              {importError && <p className={styles.errBox}>{importError}</p>}
              {importResult && importResult.imported && (
                <div className={styles.okBox}>
                  <p><strong>{importResult.message}</strong></p>
                  {importResult.masterKeyFingerprint && (
                    <p className={styles.mono}>已重封指纹：{importResult.masterKeyFingerprint}</p>
                  )}
                </div>
              )}
            </div>
          </>
        ) : (
          <p className={styles.note}>
            Web 自部署模式下主密钥由部署主机的 <code>db/master.key</code> 管理，无需使用桌面恢复密钥向导。
          </p>
        )}
      </div>
    </section>
  );
}
