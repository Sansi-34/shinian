/**
 * 拒绝码（**逐字**固定，外部验收脚本按这些字符串断言，不得改写）。
 *
 * - `vault_restore_interrupted` 恢复中断，需要从安全副本另存后再打开
 * - `vault_json_missing`         桌面模式下找不到（或读不出可用的）`vault.json`
 * - `vault_format_unsupported`   `formatVersion` 高于当前支持版本（或非正整数）
 * - `vault_schema_unsupported`   `schemaVersion` 与当前支持版本不一致
 * - `migrations_missing`         迁移目录不存在 / 不是目录 / 没有任何 `.sql`
 * - `migration_journal_missing`  `meta/_journal.json` 存在但不可解析（缺失不拒绝，见「journal 策略」；
 *                                若契约改为必需，则缺失亦用本码）
 * - `sql_incomplete`             journal 声明的某个 tag 没有对应 `.sql`，或某个 `.sql`
 *                                为空/不可读（候选序列里每一个 `.sql` 都校验）
 * - `db_migration_history_unknown` 有用户表却没有 `_migrations`；`_migrations` 里有当前
 *                                资源中不存在的名字；已应用集合不是已知序列的前缀
 * - `db_upgrade_not_supported`   存在待应用迁移（需要升级，而本轮不支持升级）
 * - `db_key_state_unknown`       库已存在且非空，但 `keyProvider` 缺失或取不到指纹
 * - `db_fingerprint_mismatch`    `keyProvider` 指纹与 `vault.json` 记录不一致
 * - `db_unreadable`              以只读方式打开既有库失败（任何原因）
 */
export type OpenGuardCode =
  | 'vault_restore_interrupted'
  | 'vault_json_missing'
  | 'vault_format_unsupported'
  | 'vault_schema_unsupported'
  | 'migrations_missing'
  /* DESKTOP-BOOT-003D FIX-05 追加：独立于目录枚举的预期迁移资源清单 */
  | 'migration_manifest_missing'
  | 'migration_manifest_mismatch'
  /** 两侧数据库只有一侧存在（既不是新建，也不是可确认的既有 Vault）。 */
  | 'db_side_missing'
  /** 数据库路径不能证明落在 Vault 目录内（路径别名 / 目录联接 / 越界）。 */
  | 'db_path_outside_vault'
  | 'migration_journal_missing'
  | 'sql_incomplete'
  | 'db_migration_history_unknown'
  | 'db_upgrade_not_supported'
  | 'db_key_state_unknown'
  | 'db_fingerprint_mismatch'
  | 'db_unreadable';

/* ==========================================================================
 * 拒绝异常
 * ========================================================================== */

/**
 * 打开前门禁拒绝。
 *
 * 刻意**不**继承/复用 `VaultError`（VAULT 工作流的类型）：Core 数据层的拒绝码是
 * 独立契约，跨工作流继承会让两边的码空间互相污染。
 */
export class DatabaseOpenRejected extends Error {
  public readonly code: OpenGuardCode;
  public readonly detail: readonly string[];

  constructor(code: OpenGuardCode, message: string, detail: readonly string[] = []) {
    super(message);
    this.name = 'DatabaseOpenRejected';
    this.code = code;
    this.detail = detail;
  }

  /** 供日志/UI/IPC 的安全投影：只有码、文案与诊断明细，绝不含密钥或正文。 */
  public toSafeJSON(): {
    code: OpenGuardCode;
    message: string;
    detail: readonly string[];
  } {
    return { code: this.code, message: this.message, detail: this.detail };
  }
}

export function reject(
  code: OpenGuardCode,
  message: string,
  detail: readonly string[] = [],
): DatabaseOpenRejected {
  return new DatabaseOpenRejected(code, message, detail);
}
