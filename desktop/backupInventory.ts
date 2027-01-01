/** 检查备份清单与文件。列表仅读元数据和身份文件，真正恢复时逐文件读回内容。 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readVaultJsonDocument } from './vaultManager.js';
import {
  CONTROL_DB_FILE_NAME, TENANT_DB_FILE_NAME, VAULT_JSON_FILE_NAME, type VaultInfo,
} from './vaultTypes.js';
import { sha256File } from './verifiedFileCopy.js';

export const OFFLINE_BACKUP_MANIFEST_FORMAT = 2 as const;
export const MANIFEST_FILE_NAME = 'manifest.json';

export type BackupBundleKind = 'offline-backup' | 'pre-restore' | 'pre-migration';

export interface BackupFileRecord {
  /** 相对于备份包目录的 POSIX 路径（例如 `control.sqlite`、`attachments/a/b.pdf`）。 */
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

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

export function matchesIdentity(dir: string, expected: Pick<VaultInfo, 'vaultId' | 'masterKeyFingerprint' | 'formatVersion' | 'schemaVersion'>): boolean {
  try {
    const doc = readVaultJsonDocument(path.join(dir, VAULT_JSON_FILE_NAME));
    return doc.vaultId.toLowerCase() === expected.vaultId.toLowerCase() &&
      doc.masterKeyFingerprint === expected.masterKeyFingerprint &&
      doc.formatVersion === expected.formatVersion && doc.schemaVersion === expected.schemaVersion;
  } catch {
    return false;
  }
}

export function computeBundleDigest(files: readonly BackupFileRecord[]): string {
  const lines = [...files]
    .map((entry) => `${entry.path}\u0000${entry.sha256}`)
    .sort((a, b) => a.localeCompare(b))
    .join('\n');
  return createHash('sha256').update(lines, 'utf8').digest('hex');
}

export function sanitizeBundleRelPath(raw: string): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const normalized = raw.replaceAll('\\', '/');
  if (normalized !== raw || normalized.includes(':')) return null;
  const parts = normalized.split('/');
  if (parts.some((part) => !part || (process.platform === 'win32' && /[. ]$/.test(part)))) return null;
  if (parts.some((part) => part === '.' || part === '..')) return null;
  return parts.join('/');
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}


const coreFiles: readonly string[] = [VAULT_JSON_FILE_NAME, CONTROL_DB_FILE_NAME, TENANT_DB_FILE_NAME];

/** 逐级检查包内目录，不能经由一个链接目录读到备份以外的文件。 */
function inspectFile(root: string, rel: string, parents: Set<string>): fs.Stats {
  const parts = rel.split('/');
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    if (parents.has(dir)) continue;
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('备份子目录无效');
    parents.add(dir);
  }
  const file = fs.lstatSync(path.join(root, rel));
  if (!file.isFile() || file.isSymbolicLink()) throw new Error('备份文件无效');
  return file;
}

export function inspectManifest(
  bundlePath: string,
  parsed: unknown,
  manifestSha256: string,
  check: 'metadata' | 'content',
): VerifyOfflineBackupOutcome {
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
    || typeof parsed.masterKeyFingerprint !== 'string'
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
  const parents = new Set<string>();
  let totalBytes = 0;
  let attachmentCount = 0;

  for (const item of parsed.files) {
    if (
      !isPlainObject(item)
      || typeof item.path !== 'string'
      || typeof item.bytes !== 'number' || !Number.isSafeInteger(item.bytes) || item.bytes < 0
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
    const key = process.platform === 'win32' ? safeRel?.toLowerCase() : safeRel;
    if (!safeRel || !key || seen.has(key) || (!coreFiles.includes(safeRel) && !safeRel.startsWith('attachments/'))) {
      return {
        ok: false,
        code: 'restore_bundle_unsafe',
        message: `备份清单包含非法或重复的相对路径（${item.path}）。`,
        failedFiles: [item.path],
      };
    }
    seen.add(key);
    records.push({ path: safeRel, bytes: item.bytes, sha256: item.sha256 });
    if (safeRel.startsWith('attachments/')) attachmentCount += 1;

    try {
      const stat = inspectFile(bundlePath, safeRel, parents);
      if (stat.size !== item.bytes || (check === 'content' && sha256File(path.join(bundlePath, safeRel)) !== item.sha256)) {
        failedFiles.push(`${safeRel}（内容或长度不一致）`);
      } else {
        totalBytes += stat.size;
      }
    } catch {
      failedFiles.push(`${safeRel}（读取失败）`);
    }
  }

  // 必须至少包含三个核心文件
  for (const required of coreFiles) {
    if (!seen.has(required)) {
      failedFiles.push(`${required}（清单缺少核心文件）`);
    }
  }

  if (failedFiles.length === 0 && !matchesIdentity(bundlePath, {
    vaultId: parsed.vaultId, masterKeyFingerprint: parsed.masterKeyFingerprint,
    formatVersion: parsed.formatVersion, schemaVersion: parsed.schemaVersion,
  })) failedFiles.push('vault.json（工作空间身份或版本与清单不一致）');

  if (parsed.totalBytes !== totalBytes || parsed.attachmentCount !== attachmentCount) {
    failedFiles.push('manifest.json（总字节数或附件数不一致）');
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
    masterKeyFingerprint: parsed.masterKeyFingerprint,
    manifestSha256,
    files: records,
    totalBytes,
    attachmentCount,
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
  };
}
