/**
 * 拾念 SHINIAN · 桌面内置停机灾备与恢复引擎（纯 Node，零 Electron 依赖）
 *
 * 设计目标：
 *  1. 彻底替代打包态缺失的外部 CLI（`scripts/backup-all.mjs`），开发态与打包态共用同一套
 *     严格受测的停机一致灾备与恢复实现；
 *  2. 严格遵守 P0-02 停机一致铁律：
 *     - 必须由调用方（`desktop/main.ts`）先停止 Core 并拿到可信退出回执，显式传入
 *       `writersConfirmedStopped: true`；
 *     - 备份前核验 `control.sqlite` / `tenant.sqlite` 无未收敛的非空 `-wal`（0 字节放行）；
 *     - 打包内容覆盖 `vault.json` + `control.sqlite` + `tenant.sqlite` + `attachments/**` 全量附件；
 *     - **绝不打包明文主密钥**，清单仅记录 `masterKeyFingerprint` 与逐文件 SHA-256 及 `bundleDigest`；
 *  3. 停机恢复遵循「先全量逐文件验哈希 → 核对 Vault 身份/版本 → 生成 `pre-restore-*` 安全回滚点
 *     → 临时目录暂存二次校验 → 替换目标文件 → 任何失败自动回滚」六步闭环，绝不留下半截损坏库。
 */

import { createHash, randomBytes } from 'node:crypto';
import fs, { type Stats } from 'node:fs';
import path from 'node:path';
import { assertNoLinkChain, vaultPathsFor } from './vaultManager.js';
import {
  CONTROL_DB_FILE_NAME,
  TENANT_DB_FILE_NAME,
  VAULT_FORMAT_VERSION,
  VAULT_JSON_FILE_NAME,
  VAULT_SCHEMA_VERSION,
  type VaultInfo,
  type VaultPaths,
} from './vaultTypes.js';

/* ==========================================================================
 * 公共类型与常量
 * ========================================================================== */

export const OFFLINE_BACKUP_MANIFEST_FORMAT = 2 as const;
export const OFFLINE_BACKUP_DIR_PREFIX = 'offline-backup-';
export const PRE_RESTORE_DIR_PREFIX = 'pre-restore-';
export const PRE_MIGRATION_DIR_PREFIX = 'pre-migration-';
export const MANIFEST_FILE_NAME = 'manifest.json';

const COPY_CHUNK_BYTES = 1024 * 1024;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MAX_DIR_NAME_ATTEMPTS = 20;

export type BackupBundleKind = 'offline-backup' | 'pre-restore' | 'pre-migration';

export interface BackupFileRecord {
  /** 相对于备份包目录的 POSIX 路径（例如 `control.sqlite`、`attachments/a/b.pdf`）。 */
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface OfflineBackupStopReceiptSummary {
  readonly confirmed: boolean;
  readonly evidence: string;
  readonly dbClose: string;
  readonly walCheckpoint: string;
}

export interface OfflineBackupManifest {
  readonly manifestFormat: typeof OFFLINE_BACKUP_MANIFEST_FORMAT;
  readonly kind: 'offline-backup' | 'pre-restore';
  readonly createdAt: string;
  readonly appVersion: string;
  readonly vaultId: string;
  readonly vaultLabel: string;
  readonly formatVersion: number;
  readonly schemaVersion: number;
  readonly masterKeyFingerprint: string;
  readonly masterKeyIncluded: false;
  readonly consistency: {
    readonly mode: 'stop-the-world-desktop';
    readonly writersConfirmedStopped: true;
    readonly sameRestorePointGuaranteed: true;
    readonly stopReceipt: OfflineBackupStopReceiptSummary | null;
  };
  readonly files: readonly BackupFileRecord[];
  readonly totalBytes: number;
  readonly attachmentCount: number;
  readonly bundleDigest: string;
}

export interface OfflineBackupSummaryItem {
  readonly bundleName: string;
  readonly bundlePath: string;
  readonly kind: BackupBundleKind;
  readonly createdAt: string;
  readonly appVersion: string | null;
  readonly vaultId: string | null;
  readonly vaultLabel: string | null;
  readonly masterKeyFingerprint: string | null;
  readonly fileCount: number;
  readonly attachmentCount: number;
  readonly totalBytes: number;
  readonly manifestSha256: string | null;
  readonly restorable: boolean;
  readonly note: string | null;
}

export interface CreateOfflineBackupInput {
  readonly vault: VaultInfo;
  readonly paths?: VaultPaths;
  readonly backupsDir: string;
  readonly appVersion: string;
  readonly writersConfirmedStopped: boolean;
  readonly kind?: 'offline-backup' | 'pre-restore';
  readonly stopReceipt?: OfflineBackupStopReceiptSummary | null;
}

export type CreateOfflineBackupOutcome =
  | {
    readonly ok: true;
    readonly bundleName: string;
    readonly bundlePath: string;
    readonly manifestSha256: string;
    readonly bundleDigest: string;
    readonly fileCount: number;
    readonly attachmentCount: number;
    readonly totalBytes: number;
    readonly createdAt: string;
  }
  | {
    readonly ok: false;
    readonly code:
      | 'backup_requires_quiescence'
      | 'backup_unclean_wal'
      | 'backup_vault_invalid'
      | 'backup_io_failed';
    readonly message: string;
  };

export type VerifyOfflineBackupOutcome =
  | {
    readonly ok: true;
    readonly bundlePath: string;
    readonly kind: BackupBundleKind;
    readonly vaultId: string;
    readonly formatVersion: number;
    readonly schemaVersion: number;
    readonly masterKeyFingerprint: string | null;
    readonly manifestSha256: string;
    readonly files: readonly BackupFileRecord[];
    readonly totalBytes: number;
    readonly attachmentCount: number;
    readonly createdAt: string;
  }
  | {
    readonly ok: false;
    readonly code:
      | 'restore_bundle_missing'
      | 'restore_bundle_unsafe'
      | 'restore_manifest_invalid'
      | 'restore_bundle_corrupt';
    readonly message: string;
    readonly failedFiles: readonly string[];
  };

export interface RestoreOfflineBackupInput {
  readonly bundlePath: string;
  readonly vault: VaultInfo;
  readonly paths?: VaultPaths;
  readonly backupsDir: string;
  readonly appVersion: string;
  readonly writersConfirmedStopped: boolean;
  readonly stopReceipt?: OfflineBackupStopReceiptSummary | null;
}

export type RestoreOfflineBackupOutcome =
  | {
    readonly ok: true;
    readonly restoredFrom: string;
    readonly safetyBackupPath: string;
    readonly safetyBackupSha256: string;
    readonly restoredFiles: number;
    readonly restoredAttachments: number;
    readonly manifestSha256: string;
    readonly masterKeyFingerprint: string | null;
  }
  | {
    readonly ok: false;
    readonly code:
      | 'restore_requires_quiescence'
      | 'restore_bundle_missing'
      | 'restore_bundle_unsafe'
      | 'restore_manifest_invalid'
      | 'restore_bundle_corrupt'
      | 'restore_vault_mismatch'
      | 'restore_version_unsupported'
      | 'restore_safety_backup_failed'
      | 'restore_failed_rolled_back'
      | 'restore_failed';
    readonly message: string;
    readonly safetyBackupPath?: string | null;
    readonly failedFiles?: readonly string[];
  };

/* ==========================================================================
 * 1. 创建停机一致备份（开发态 & 打包态统一）
 * ========================================================================== */

export function createOfflineBackup(input: CreateOfflineBackupInput): CreateOfflineBackupOutcome {
  if (input.writersConfirmedStopped !== true) {
    return {
      ok: false,
      code: 'backup_requires_quiescence',
      message: '未确认所有写入者已停止：必须先停止本地核心（Core）并取得可信停机回执后才允许创建停机一致备份。',
    };
  }

  let paths: VaultPaths;
  try {
    paths = input.paths ?? vaultPathsFor(input.vault.vaultPath);
    assertNoLinkChain('工作空间目录', paths.vaultRoot);
    assertNoLinkChain('数据目录', paths.shinianDir);
    assertNoLinkChain('备份目录', input.backupsDir);
  } catch (err) {
    return {
      ok: false,
      code: 'backup_vault_invalid',
      message: `工作空间或备份路径校验失败：${describeErr(err)}`,
    };
  }

  // 检查三个核心文件存在性
  const coreSources: Array<{ readonly rel: string; readonly src: string }> = [
    { rel: VAULT_JSON_FILE_NAME, src: paths.vaultJson },
    { rel: CONTROL_DB_FILE_NAME, src: paths.controlDb },
    { rel: TENANT_DB_FILE_NAME, src: paths.tenantDb },
  ];
  for (const item of coreSources) {
    if (!isRegularFileNoLink(item.src)) {
      return {
        ok: false,
        code: 'backup_vault_invalid',
        message: `缺少必需的工作空间核心文件（${item.rel}），无法生成完整停机备份。`,
      };
    }
  }

  // 严格检查非空 WAL：正常停机（checkpoint + close）后不应残留非空 WAL
  const dirtyWals = [
    ...findNonEmptyWalArtifacts(paths.controlDb),
    ...findNonEmptyWalArtifacts(paths.tenantDb),
  ];
  if (dirtyWals.length > 0) {
    return {
      ok: false,
      code: 'backup_unclean_wal',
      message: `检测到未刷盘的非空写前日志（${dirtyWals.join('、')}），此时无法保证跨库处于同一停机恢复点，已拒绝伪造停机备份。`,
    };
  }

  const kind = input.kind ?? 'offline-backup';
  const dirPrefix = kind === 'pre-restore' ? PRE_RESTORE_DIR_PREFIX : OFFLINE_BACKUP_DIR_PREFIX;

  let bundleDir: string;
  try {
    ensureDirSafe(input.backupsDir);
    bundleDir = allocateExclusiveBundleDir(input.backupsDir, dirPrefix);
  } catch (err) {
    return {
      ok: false,
      code: 'backup_io_failed',
      message: `创建备份包目录失败：${describeErr(err)}`,
    };
  }

  try {
    const records: BackupFileRecord[] = [];
    let totalBytes = 0;
    let attachmentCount = 0;

    // 复制三个核心文件
    for (const item of coreSources) {
      const dest = path.join(bundleDir, item.rel);
      const copied = copyRegularFileWithSha256(item.src, dest);
      records.push({ path: item.rel, bytes: copied.bytes, sha256: copied.sha256 });
      totalBytes += copied.bytes;
    }

    // 递归复制 attachments/**（若目录存在）
    if (fs.existsSync(paths.attachmentsDir)) {
      const stat = fs.lstatSync(paths.attachmentsDir);
      if (stat.isSymbolicLink()) {
        throw new Error('附件目录是符号链接或目录联接，拒绝跨链备份。');
      }
      if (stat.isDirectory()) {
        const attachmentFiles = collectRegularFilesSorted(paths.attachmentsDir, '');
        for (const relUnderAttach of attachmentFiles) {
          const src = path.join(paths.attachmentsDir, ...relUnderAttach.split('/'));
          const relInBundle = `attachments/${relUnderAttach}`;
          const dest = path.join(bundleDir, ...relInBundle.split('/'));
          ensureDirSafe(path.dirname(dest));
          const copied = copyRegularFileWithSha256(src, dest);
          records.push({ path: relInBundle, bytes: copied.bytes, sha256: copied.sha256 });
          totalBytes += copied.bytes;
          attachmentCount += 1;
        }
      }
    }

    const sortedRecords = [...records].sort((a, b) => a.path.localeCompare(b.path));
    const createdAt = new Date().toISOString();
    const manifest: OfflineBackupManifest = {
      manifestFormat: OFFLINE_BACKUP_MANIFEST_FORMAT,
      kind,
      createdAt,
      appVersion: input.appVersion,
      vaultId: input.vault.vaultId,
      vaultLabel: input.vault.label ?? '',
      formatVersion: input.vault.formatVersion,
      schemaVersion: input.vault.schemaVersion,
      masterKeyFingerprint: input.vault.masterKeyFingerprint,
      masterKeyIncluded: false,
      consistency: {
        mode: 'stop-the-world-desktop',
        writersConfirmedStopped: true,
        sameRestorePointGuaranteed: true,
        stopReceipt: input.stopReceipt ?? null,
      },
      files: sortedRecords,
      totalBytes,
      attachmentCount,
      bundleDigest: computeBundleDigest(sortedRecords),
    };

    const manifestPath = path.join(bundleDir, MANIFEST_FILE_NAME);
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    writeFileAtomicUtf8(manifestPath, manifestText);
    const manifestSha256 = sha256File(manifestPath);

    return {
      ok: true,
      bundleName: path.basename(bundleDir),
      bundlePath: bundleDir,
      manifestSha256,
      bundleDigest: manifest.bundleDigest,
      fileCount: sortedRecords.length,
      attachmentCount,
      totalBytes,
      createdAt,
    };
  } catch (err) {
    // 清理不完整备份目录，避免留下误导性的半成品目录
    try {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
    return {
      ok: false,
      code: 'backup_io_failed',
      message: `停机备份写入失败：${describeErr(err)}`,
    };
  }
}

/* ==========================================================================
 * 2. 列出当前 Vault 的备份包（只读、不改任何文件）
 * ========================================================================== */

export function listOfflineBackups(backupsDir: string): readonly OfflineBackupSummaryItem[] {
  if (typeof backupsDir !== 'string' || backupsDir.trim().length === 0) return [];
  if (!fs.existsSync(backupsDir)) return [];
  let dirEntries: fs.Dirent[];
  try {
    const rootStat = fs.lstatSync(backupsDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    dirEntries = fs.readdirSync(backupsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items: OfflineBackupSummaryItem[] = [];
  for (const entry of dirEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const bundlePath = path.join(backupsDir, entry.name);
    const manifestPath = path.join(bundlePath, MANIFEST_FILE_NAME);
    if (!isRegularFileNoLink(manifestPath)) continue;

    try {
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed)) continue;
      const manifestSha256 = sha256File(manifestPath);

      if (parsed.manifestFormat === OFFLINE_BACKUP_MANIFEST_FORMAT) {
        const files = Array.isArray(parsed.files) ? parsed.files : [];
        const kind: BackupBundleKind =
          parsed.kind === 'pre-restore' ? 'pre-restore' : 'offline-backup';
        items.push({
          bundleName: entry.name,
          bundlePath,
          kind,
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
          appVersion: typeof parsed.appVersion === 'string' ? parsed.appVersion : null,
          vaultId: typeof parsed.vaultId === 'string' ? parsed.vaultId : null,
          vaultLabel: typeof parsed.vaultLabel === 'string' ? parsed.vaultLabel : null,
          masterKeyFingerprint:
            typeof parsed.masterKeyFingerprint === 'string' ? parsed.masterKeyFingerprint : null,
          fileCount: files.length,
          attachmentCount:
            typeof parsed.attachmentCount === 'number' && Number.isFinite(parsed.attachmentCount)
              ? parsed.attachmentCount
              : 0,
          totalBytes:
            typeof parsed.totalBytes === 'number' && Number.isFinite(parsed.totalBytes)
              ? parsed.totalBytes
              : 0,
          manifestSha256,
          restorable: true,
          note: kind === 'pre-restore' ? '上次恢复前自动留存的安全回滚点' : null,
        });
        continue;
      }

      // 兼容识别升级前自动快照（pre-migration-*，manifestFormat === 1）
      if (parsed.manifestFormat === 1 && entry.name.startsWith(PRE_MIGRATION_DIR_PREFIX)) {
        const files = Array.isArray(parsed.files) ? parsed.files : [];
        const presentFiles = files.filter(
          (f) => isPlainObject(f) && f.present === true && typeof f.bytes === 'number',
        );
        const totalBytes = presentFiles.reduce(
          (sum, f) => sum + (typeof (f as Record<string, unknown>).bytes === 'number' ? ((f as Record<string, unknown>).bytes as number) : 0),
          0,
        );
        items.push({
          bundleName: entry.name,
          bundlePath,
          kind: 'pre-migration',
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
          appVersion: null,
          vaultId: typeof parsed.vaultId === 'string' ? parsed.vaultId : null,
          vaultLabel: null,
          masterKeyFingerprint: null,
          fileCount: presentFiles.length,
          attachmentCount: 0,
          totalBytes,
          manifestSha256,
          restorable: false,
          note: '数据库升级前自动快照（仅含库与 vault.json，不含附件，用于升级失败人工排障）',
        });
      }
    } catch {
      // 损坏的清单不拖垮列表，如实标出不可恢复
      items.push({
        bundleName: entry.name,
        bundlePath,
        kind: entry.name.startsWith(PRE_MIGRATION_DIR_PREFIX)
          ? 'pre-migration'
          : entry.name.startsWith(PRE_RESTORE_DIR_PREFIX)
            ? 'pre-restore'
            : 'offline-backup',
        createdAt: '',
        appVersion: null,
        vaultId: null,
        vaultLabel: null,
        masterKeyFingerprint: null,
        fileCount: 0,
        attachmentCount: 0,
        totalBytes: 0,
        manifestSha256: null,
        restorable: false,
        note: '清单文件损坏或无法解析',
      });
    }
  }

  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.bundleName.localeCompare(a.bundleName));
}

/* ==========================================================================
 * 3. 全量逐文件 SHA-256 校验（恢复前硬门禁）
 * ========================================================================== */

export function verifyOfflineBackup(bundlePath: string): VerifyOfflineBackupOutcome {
  if (typeof bundlePath !== 'string' || bundlePath.trim().length === 0) {
    return { ok: false, code: 'restore_bundle_missing', message: '未指定备份包目录。', failedFiles: [] };
  }
  try {
    assertNoLinkChain('备份包目录', bundlePath);
  } catch (err) {
    return {
      ok: false,
      code: 'restore_bundle_unsafe',
      message: `备份包路径不安全：${describeErr(err)}`,
      failedFiles: [],
    };
  }
  if (!fs.existsSync(bundlePath)) {
    return { ok: false, code: 'restore_bundle_missing', message: '指定的备份包目录不存在。', failedFiles: [] };
  }
  const dirStat = fs.lstatSync(bundlePath);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ok: false, code: 'restore_bundle_unsafe', message: '备份包路径不是普通目录。', failedFiles: [] };
  }

  const manifestPath = path.join(bundlePath, MANIFEST_FILE_NAME);
  if (!isRegularFileNoLink(manifestPath)) {
    return { ok: false, code: 'restore_manifest_invalid', message: '备份包缺少 manifest.json 清单。', failedFiles: [] };
  }

  let parsed: unknown;
  let manifestSha256: string;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifestSha256 = sha256File(manifestPath);
  } catch (err) {
    return {
      ok: false,
      code: 'restore_manifest_invalid',
      message: `无法解析 manifest.json：${describeErr(err)}`,
      failedFiles: [MANIFEST_FILE_NAME],
    };
  }

  if (!isPlainObject(parsed) || parsed.manifestFormat !== OFFLINE_BACKUP_MANIFEST_FORMAT) {
    return {
      ok: false,
      code: 'restore_manifest_invalid',
      message: '该目录不是受支持的完整停机备份格式（需要 manifestFormat=2）。',
      failedFiles: [MANIFEST_FILE_NAME],
    };
  }

  if (
    typeof parsed.vaultId !== 'string'
    || typeof parsed.formatVersion !== 'number'
    || typeof parsed.schemaVersion !== 'number'
    || typeof parsed.bundleDigest !== 'string'
    || !Array.isArray(parsed.files)
  ) {
    return {
      ok: false,
      code: 'restore_manifest_invalid',
      message: '备份清单关键元数据缺失（vaultId / 版本 / files / bundleDigest）。',
      failedFiles: [MANIFEST_FILE_NAME],
    };
  }

  const records: BackupFileRecord[] = [];
  const failedFiles: string[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let attachmentCount = 0;

  for (const item of parsed.files) {
    if (
      !isPlainObject(item)
      || typeof item.path !== 'string'
      || typeof item.bytes !== 'number'
      || typeof item.sha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(item.sha256)
    ) {
      return {
        ok: false,
        code: 'restore_manifest_invalid',
        message: '备份清单中的文件条目形状非法。',
        failedFiles: [MANIFEST_FILE_NAME],
      };
    }

    const safeRel = sanitizeBundleRelPath(item.path);
    if (safeRel === null || seen.has(safeRel)) {
      return {
        ok: false,
        code: 'restore_bundle_unsafe',
        message: `备份清单包含非法或重复的相对路径（${item.path}）。`,
        failedFiles: [item.path],
      };
    }
    seen.add(safeRel);
    records.push({ path: safeRel, bytes: item.bytes, sha256: item.sha256 });
    if (safeRel.startsWith('attachments/')) attachmentCount += 1;

    const absFile = path.join(bundlePath, ...safeRel.split('/'));
    if (!isRegularFileNoLink(absFile)) {
      failedFiles.push(`${safeRel}（缺失或为符号链接）`);
      continue;
    }
    try {
      const stat = fs.lstatSync(absFile);
      const actualHash = sha256File(absFile);
      if (stat.size !== item.bytes || actualHash !== item.sha256) {
        failedFiles.push(`${safeRel}（哈希或字节数不一致）`);
      } else {
        totalBytes += stat.size;
      }
    } catch {
      failedFiles.push(`${safeRel}（读取失败）`);
    }
  }

  // 必须至少包含三个核心文件
  for (const required of [VAULT_JSON_FILE_NAME, CONTROL_DB_FILE_NAME, TENANT_DB_FILE_NAME]) {
    if (!seen.has(required)) {
      failedFiles.push(`${required}（清单缺少核心文件）`);
    }
  }

  const computedDigest = computeBundleDigest(records);
  if (computedDigest !== parsed.bundleDigest) {
    failedFiles.push('manifest.json（bundleDigest 聚合摘要不一致）');
  }

  if (failedFiles.length > 0) {
    return {
      ok: false,
      code: 'restore_bundle_corrupt',
      message: `备份包完整性校验未通过，已中止恢复（未修改任何当前数据）：${failedFiles.slice(0, 5).join('；')}`,
      failedFiles,
    };
  }

  return {
    ok: true,
    bundlePath,
    kind: parsed.kind === 'pre-restore' ? 'pre-restore' : 'offline-backup',
    vaultId: parsed.vaultId,
    formatVersion: parsed.formatVersion,
    schemaVersion: parsed.schemaVersion,
    masterKeyFingerprint:
      typeof parsed.masterKeyFingerprint === 'string' ? parsed.masterKeyFingerprint : null,
    manifestSha256,
    files: records,
    totalBytes,
    attachmentCount,
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
  };
}

/* ==========================================================================
 * 4. 停机恢复（含恢复前自动安全点 + 失败自动回滚）
 * ========================================================================== */

export function restoreOfflineBackup(input: RestoreOfflineBackupInput): RestoreOfflineBackupOutcome {
  if (input.writersConfirmedStopped !== true) {
    return {
      ok: false,
      code: 'restore_requires_quiescence',
      message: '未确认所有写入者已停止：必须先停止本地核心（Core）再执行停机恢复。',
    };
  }

  const verification = verifyOfflineBackup(input.bundlePath);
  if (!verification.ok) {
    return {
      ok: false,
      code: verification.code,
      message: verification.message,
      failedFiles: verification.failedFiles,
    };
  }

  // 核对 Vault 身份，防止把其他工作空间的备份误覆盖到当前工作空间
  if (verification.vaultId.toLowerCase() !== input.vault.vaultId.toLowerCase()) {
    return {
      ok: false,
      code: 'restore_vault_mismatch',
      message: '该备份包属于另一个工作空间（vaultId 不匹配），已拒绝覆盖当前工作空间数据。',
    };
  }

  if (verification.formatVersion > VAULT_FORMAT_VERSION || verification.schemaVersion > VAULT_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'restore_version_unsupported',
      message: `该备份包来自更新版本的拾念（format=${verification.formatVersion}, schema=${verification.schemaVersion}），当前版本无法恢复。`,
    };
  }

  let paths: VaultPaths;
  try {
    paths = input.paths ?? vaultPathsFor(input.vault.vaultPath);
    assertNoLinkChain('工作空间目录', paths.vaultRoot);
    assertNoLinkChain('数据目录', paths.shinianDir);
    assertNoLinkChain('备份目录', input.backupsDir);
  } catch (err) {
    return {
      ok: false,
      code: 'restore_bundle_unsafe',
      message: `目标工作空间路径校验失败：${describeErr(err)}`,
    };
  }

  // 第一道保护：在修改当前 Vault 任何字节前，强制留存一份 pre-restore 安全回滚点
  const safety = createOfflineBackup({
    vault: input.vault,
    paths,
    backupsDir: input.backupsDir,
    appVersion: input.appVersion,
    writersConfirmedStopped: true,
    kind: 'pre-restore',
    stopReceipt: input.stopReceipt ?? null,
  });
  if (!safety.ok) {
    return {
      ok: false,
      code: 'restore_safety_backup_failed',
      message: `恢复前自动安全回滚点创建失败，已中止恢复（原数据未做任何改动）：${safety.message}`,
    };
  }

  const stagingId = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const stagingCoreDir = path.join(paths.shinianDir, `.restore-staging-${stagingId}`);
  const attachParentDir = path.dirname(paths.attachmentsDir);
  const stagingAttachDir = path.join(attachParentDir, `.attachments-restoring-${stagingId}`);
  const oldAttachBackupDir = path.join(attachParentDir, `.attachments-previous-${stagingId}`);

  try {
    ensureDirSafe(stagingCoreDir);

    // 暂存核心文件并复核 SHA-256
    for (const rel of [VAULT_JSON_FILE_NAME, CONTROL_DB_FILE_NAME, TENANT_DB_FILE_NAME]) {
      const record = verification.files.find((f) => f.path === rel);
      if (!record) throw new Error(`清单缺少 ${rel}`);
      const src = path.join(input.bundlePath, rel);
      const staged = path.join(stagingCoreDir, rel);
      const copied = copyRegularFileWithSha256(src, staged);
      if (copied.sha256 !== record.sha256) {
        throw new Error(`暂存校验失败：${rel} 哈希不一致`);
      }
    }

    // 暂存附件树（即便备份包没有附件，也要重建干净的空附件目录）
    ensureDirSafe(stagingAttachDir);
    const attachmentRecords = verification.files.filter((f) => f.path.startsWith('attachments/'));
    for (const record of attachmentRecords) {
      const subRel = record.path.slice('attachments/'.length);
      const src = path.join(input.bundlePath, ...record.path.split('/'));
      const staged = path.join(stagingAttachDir, ...subRel.split('/'));
      ensureDirSafe(path.dirname(staged));
      const copied = copyRegularFileWithSha256(src, staged);
      if (copied.sha256 !== record.sha256) {
        throw new Error(`暂存附件校验失败：${record.path} 哈希不一致`);
      }
    }

    // 清理旧 WAL / SHM 残留，避免旧 WAL 重放到新恢复的库上
    removeWalAndShm(paths.controlDb);
    removeWalAndShm(paths.tenantDb);

    // 原子替换三个核心文件
    replaceFileViaRename(path.join(stagingCoreDir, VAULT_JSON_FILE_NAME), paths.vaultJson);
    replaceFileViaRename(path.join(stagingCoreDir, CONTROL_DB_FILE_NAME), paths.controlDb);
    replaceFileViaRename(path.join(stagingCoreDir, TENANT_DB_FILE_NAME), paths.tenantDb);

    // 替换附件目录：旧目录先改名保存 → 新目录改名就位 → 最后删旧目录
    const hadOldAttach = fs.existsSync(paths.attachmentsDir);
    if (hadOldAttach) {
      fs.renameSync(paths.attachmentsDir, oldAttachBackupDir);
    }
    fs.renameSync(stagingAttachDir, paths.attachmentsDir);
    if (hadOldAttach) {
      try {
        fs.rmSync(oldAttachBackupDir, { recursive: true, force: true });
      } catch {
        // 清理旧临时目录失败不影响恢复正确性
      }
    }
    try {
      fs.rmSync(stagingCoreDir, { recursive: true, force: true });
    } catch {
      // ignore
    }

    return {
      ok: true,
      restoredFrom: input.bundlePath,
      safetyBackupPath: safety.bundlePath,
      safetyBackupSha256: safety.manifestSha256,
      restoredFiles: verification.files.length,
      restoredAttachments: attachmentRecords.length,
      manifestSha256: verification.manifestSha256,
      masterKeyFingerprint: verification.masterKeyFingerprint,
    };
  } catch (err) {
    // 尽力从刚刚创建的 safetyBackupPath 自动回滚，绝不留下半截库
    let rollbackOk = false;
    try {
      rollbackFromSafetyBackup(safety.bundlePath, paths, oldAttachBackupDir);
      rollbackOk = true;
    } catch {
      rollbackOk = false;
    } finally {
      try { fs.rmSync(stagingCoreDir, { recursive: true, force: true }); } catch { /* ignore */ }
      try { fs.rmSync(stagingAttachDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return {
      ok: false,
      code: rollbackOk ? 'restore_failed_rolled_back' : 'restore_failed',
      message: rollbackOk
        ? `停机恢复写入过程中发生错误，已自动回滚到恢复前状态（原数据完好）：${describeErr(err)}`
        : `停机恢复失败且自动回滚未完全成功，请使用安全回滚点手动恢复（${safety.bundlePath}）：${describeErr(err)}`,
      safetyBackupPath: safety.bundlePath,
    };
  }
}

/* ==========================================================================
 * 内部工具（严格同步流式 I/O、零链接逃逸）
 * ========================================================================== */

function rollbackFromSafetyBackup(safetyBundlePath: string, paths: VaultPaths, oldAttachBackupDir: string): void {
  removeWalAndShm(paths.controlDb);
  removeWalAndShm(paths.tenantDb);
  for (const [rel, target] of [
    [VAULT_JSON_FILE_NAME, paths.vaultJson],
    [CONTROL_DB_FILE_NAME, paths.controlDb],
    [TENANT_DB_FILE_NAME, paths.tenantDb],
  ] as const) {
    const src = path.join(safetyBundlePath, rel);
    if (isRegularFileNoLink(src)) {
      const tmp = `${target}.rollback-${process.pid}-${randomBytes(4).toString('hex')}`;
      copyRegularFileWithSha256(src, tmp);
      replaceFileViaRename(tmp, target);
    }
  }
  if (!fs.existsSync(paths.attachmentsDir) && fs.existsSync(oldAttachBackupDir)) {
    fs.renameSync(oldAttachBackupDir, paths.attachmentsDir);
  }
}

function replaceFileViaRename(srcTempPath: string, targetPath: string): void {
  try {
    fs.renameSync(srcTempPath, targetPath);
  } catch {
    // Windows 目标已存在且偶发占用时先退一步再 rename
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    fs.renameSync(srcTempPath, targetPath);
  }
}

function removeWalAndShm(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const candidate = `${dbPath}${suffix}`;
    try {
      if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
    } catch {
      // ignore if already removed
    }
  }
}

function findNonEmptyWalArtifacts(dbPath: string): string[] {
  const dirty: string[] = [];
  const wal = `${dbPath}-wal`;
  try {
    if (fs.existsSync(wal)) {
      const stat = fs.lstatSync(wal);
      if (stat.isSymbolicLink() || stat.size > 0) {
        dirty.push(path.basename(wal));
      }
    }
  } catch {
    dirty.push(path.basename(wal));
  }
  return dirty;
}

function isRegularFileNoLink(filePath: string): boolean {
  try {
    const stat: Stats = fs.lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

function ensureDirSafe(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
    return;
  }
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`目录路径冲突或为符号链接（${dirPath}）`);
  }
}

function allocateExclusiveBundleDir(backupsDir: string, prefix: string): string {
  const baseStamp = formatStamp(new Date());
  for (let i = 0; i < MAX_DIR_NAME_ATTEMPTS; i += 1) {
    const suffix = i === 0 ? '' : `-${String(i).padStart(2, '0')}`;
    const candidate = path.join(backupsDir, `${prefix}${baseStamp}${suffix}`);
    try {
      fs.mkdirSync(candidate, { mode: PRIVATE_DIR_MODE });
      return candidate;
    } catch (err) {
      if (isErrCode(err, 'EEXIST')) continue;
      throw err;
    }
  }
  throw new Error('创建独占备份目录超过最大重试次数');
}

function formatStamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function collectRegularFilesSorted(rootDir: string, relPrefix: string): string[] {
  const current = relPrefix.length === 0 ? rootDir : path.join(rootDir, ...relPrefix.split('/'));
  const entries = fs.readdirSync(current, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(`附件目录包含符号链接，已拒绝备份（${relPrefix ? `${relPrefix}/` : ''}${entry.name}）`);
    }
    const rel = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...collectRegularFilesSorted(rootDir, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

function copyRegularFileWithSha256(srcPath: string, destPath: string): { readonly bytes: number; readonly sha256: string } {
  const srcStat = fs.lstatSync(srcPath);
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new Error(`源文件不是常规文件（${srcPath}）`);
  }
  const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const hash = createHash('sha256');
  let readFd: number | null = null;
  let writeFd: number | null = null;
  let totalBytes = 0;

  try {
    readFd = fs.openSync(srcPath, 'r');
    writeFd = fs.openSync(destPath, 'wx', PRIVATE_FILE_MODE);
    for (;;) {
      const read = fs.readSync(readFd, buf, 0, buf.length, null);
      if (read <= 0) break;
      const slice = read === buf.length ? buf : buf.subarray(0, read);
      hash.update(slice);
      fs.writeSync(writeFd, slice, 0, read);
      totalBytes += read;
    }
    fs.fsyncSync(writeFd);
    return { bytes: totalBytes, sha256: hash.digest('hex') };
  } finally {
    if (readFd !== null) {
      try { fs.closeSync(readFd); } catch { /* ignore */ }
    }
    if (writeFd !== null) {
      try { fs.closeSync(writeFd); } catch { /* ignore */ }
    }
  }
}

function writeFileAtomicUtf8(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, 'wx', PRIVATE_FILE_MODE);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      fd = null;
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  replaceFileViaRename(tmp, filePath);
}

function sha256File(filePath: string): string {
  const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const hash = createHash('sha256');
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(read === buf.length ? buf : buf.subarray(0, read));
    }
    return hash.digest('hex');
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function computeBundleDigest(files: readonly BackupFileRecord[]): string {
  const lines = [...files]
    .map((entry) => `${entry.path}\u0000${entry.sha256}`)
    .sort((a, b) => a.localeCompare(b))
    .join('\n');
  return createHash('sha256').update(lines, 'utf8').digest('hex');
}

function sanitizeBundleRelPath(raw: string): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const normalized = raw.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split('/').filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  if (parts.some((part) => part === '.' || part === '..')) return null;
  return parts.join('/');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === code;
}

function describeErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
