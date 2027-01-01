/**
 * 拾念 SHINIAN · Core 运行时配置契约（DESKTOP-001A §3.1）
 *
 * 纯类型 + 纯函数：**导入本模块零副作用**（不读环境变量、不建目录、不开数据库、不读密钥）。
 * 唯一例外是 `validateRuntimeConfig()` 允许在显式调用时读取 `SHINIAN_DESKTOP_ALLOW_REMOTE`
 * （这是契约 §3.1 明确要求的降级门禁），模块加载期不做任何 env 读取。
 *
 * 使用者：
 *  - `src/server/index.ts` 的 `createApp(config)`（Core 侧装配）
 *  - `desktop/coreRunner.ts`（SHELL，经私有 IPC 下发 `RuntimeConfig`，严禁走 argv）
 *  - `src/db/db.ts` 的 `initDatabase(options)`（只消费 `DatabaseRuntimeOptions` 类型）
 *
 * 状态：UNVERIFIED — 本轮仅源码与静态检查，运行时行为未验证。
 */

/** Core 的两种启动模式。web = 现有自部署 Web；desktop = Electron 壳内嵌（离线单用户）。 */
export type RuntimeMode = 'web' | 'desktop';

/**
 * 主密钥提供者。
 * - desktop：由 Electron 主进程（`safeStorage` 解封后）经私有 IPC 注入内存 Buffer，**不落盘**。
 * - web：`null`，回落 `db/master.key` 文件读取（现有行为，逐字节一致）。
 */
export interface KeyProvider {
  /** 返回 32 字节主密钥（调用方不得持久化、不得写日志、不得放入错误信息或响应）。 */
  getMasterKey(): Buffer;
  /** `'mk1:' + sha256(masterKey)` 前 64 hex，仅用于非敏感比对。 */
  getMasterKeyFingerprint(): string;
}

/**
 * 数据库运行时选项。
 * 全部为**确定绝对路径**：调用方（SHELL/VAULT）负责校验，Core 侧只做"空串/控制字符"兜底拒绝。
 */
export interface DatabaseRuntimeOptions {
  controlDbPath: string;
  tenantDbPath: string;
  resourceDir: string;
  backupDir: string;
  migrationsDir: string;
  controlMigrationsDir: string;
  /** 缺省 5000。 */
  busyTimeoutMs?: number;
  /** 缺省 null（= 回落主密钥文件读取）。 */
  keyProvider?: KeyProvider | null;
  /**
   * `<Vault>/.shinian/vault.json` 的绝对路径（DESKTOP-BOOT-003C FIX-C05）。
   *
   * 仅**桌面模式**由 SHELL（`desktop/coreRunner.ts`）传入；Web 模式不传
   * （缺省 `undefined`，语义 = 无 Vault 元信息，Core 不做 Vault 门禁）。
   * 打开前门禁（`src/db/openGuard.ts`）用它做版本/身份/指纹比对；
   * 缺省时门禁会按 `path.dirname(controlDbPath)/vault.json` 推导。
   */
  vaultJsonPath?: string;
  /**
   * 桌面端受控增量升级开关（默认 false，fail closed）。
   *
   * 仅当桌面壳已完成：排他锁持有 + 确认无其它写入者运行 + `desktop/migrationGate.ts`
   * 升级前快照落盘后，才显式传入 `true`，允许 `openGuard` 与 `runMigrations` 执行
   * 合法有序的前向增量 SQL 迁移。未传或为 `false` 时，遇到待应用迁移仍严格拒绝。
   */
  allowPendingMigrations?: boolean;
}

/** Core 启动配置：Web 与桌面共用的唯一入参形状。 */
export interface RuntimeConfig {
  runtimeMode: RuntimeMode;
  /** 缺省 '127.0.0.1'。 */
  host?: string;
  /** 0 = 动态分配，回环监听使用浏览器可用的高端口。createApp 回报实际端口。 */
  port?: number;
  /** 静态站点目录；`null` = 不注册静态路由（桌面模式通常为 null 或由壳层自带站点）。 */
  clientDir?: string | null;
  database: DatabaseRuntimeOptions;
  /** `runtimeMode === 'desktop'` 时必填（长度 ≥ 32，建议 32 字节随机 hex）。 */
  desktopToken?: string | null;
  /** 缺省：false（未配置模型时纯离线运行；显式传 true 或 SHINIAN_OFFLINE_ONLY=1 时强制仅允许回环）。 */
  offlineOnly?: boolean;
  instanceId?: string;
}

/** `busy_timeout` 缺省值（毫秒）。 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

/** 桌面令牌最小长度（契约 §3.1：≥32）。 */
export const DESKTOP_TOKEN_MIN_LENGTH = 32;

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function isNonEmptyPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value === value.trim() && !CONTROL_CHARS.test(value);
}

/**
 * 解析"是否强制离线"。
 *
 * - 显式传入 `config.offlineOnly === true` 或环境变量 `SHINIAN_OFFLINE_ONLY=1` 时为 true；
 * - 默认 false（未配置模型时纯离线运行；用户主动配置本机或远程 BYOK 模型后可正常连接）。
 *
 * 使用者：`src/server/index.ts`（装配期写入门禁状态）、`src/server/aiProvider.ts`（请求期拒绝远程 baseURL）。
 */
export function resolveOfflineOnly(config: RuntimeConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  if (config.offlineOnly === true) return true;
  if (config.offlineOnly === false) return env.SHINIAN_OFFLINE_ONLY === '1';
  return env.SHINIAN_OFFLINE_ONLY === '1';
}

/**
 * 构造期校验：非法组合直接抛错（fail closed），不推迟到请求期。
 *
 * 拒绝：
 *  - `runtimeMode` 不是 'web' / 'desktop'；
 *  - `runtimeMode === 'desktop'` 且 `desktopToken` 缺失或长度 < 32（或含空白/控制字符）；
 *  - 任一 `database.*` 路径为空 / 含前后空白 / 含控制字符；
 *    （`database.vaultJsonPath` 为**可选**字段：仅在提供时校验，DESKTOP-BOOT-003C FIX-C05）
 *  - `busyTimeoutMs` 非正整数；`port` 越界。
 *
 * 使用者：`createApp()` 的第一行（SHELL 的 `coreRunner` 也应在 fork 前自检同一函数）。
 */
export function validateRuntimeConfig(config: RuntimeConfig): void {
  if (!config || typeof config !== 'object') {
    throw new Error('[runtime-config] 拒绝启动：缺少 RuntimeConfig。');
  }
  if (config.runtimeMode !== 'web' && config.runtimeMode !== 'desktop') {
    throw new Error(`[runtime-config] 拒绝启动：runtimeMode 非法（${String(config.runtimeMode)}）。`);
  }

  if (config.runtimeMode === 'desktop') {
    const token = config.desktopToken;
    if (typeof token !== 'string' || token.length < DESKTOP_TOKEN_MIN_LENGTH) {
      throw new Error(
        `[runtime-config] 拒绝启动：desktop 模式必须提供长度 ≥ ${DESKTOP_TOKEN_MIN_LENGTH} 的 X-Shinian-Desktop-Token。`,
      );
    }
    if (token !== token.trim() || CONTROL_CHARS.test(token)) {
      throw new Error('[runtime-config] 拒绝启动：desktopToken 含空白或控制字符。');
    }
  }

  const db = config.database;
  if (!db || typeof db !== 'object') {
    throw new Error('[runtime-config] 拒绝启动：缺少 database 运行时选项。');
  }
  const pathFields: Array<[string, unknown]> = [
    ['database.controlDbPath', db.controlDbPath],
    ['database.tenantDbPath', db.tenantDbPath],
    ['database.resourceDir', db.resourceDir],
    ['database.backupDir', db.backupDir],
    ['database.migrationsDir', db.migrationsDir],
    ['database.controlMigrationsDir', db.controlMigrationsDir],
  ];
  for (const [label, value] of pathFields) {
    if (!isNonEmptyPath(value)) {
      throw new Error(`[runtime-config] 拒绝启动：${label} 为空、含前后空白或含控制字符。`);
    }
  }

  // DESKTOP-BOOT-003C FIX-C05：`vaultJsonPath` 是**可选**字段（仅桌面由 SHELL 传入），
  // 因此只在它存在时按同一口径校验；不得让它变成必填，也不得改变 Web 模式的任何行为。
  if (db.vaultJsonPath !== undefined) {
    if (!isNonEmptyPath(db.vaultJsonPath)) {
      throw new Error('[runtime-config] 拒绝启动：database.vaultJsonPath 为空、含前后空白或含控制字符。');
    }
  }

  if (db.busyTimeoutMs !== undefined) {
    if (!Number.isInteger(db.busyTimeoutMs) || db.busyTimeoutMs <= 0) {
      throw new Error('[runtime-config] 拒绝启动：busyTimeoutMs 必须是正整数（毫秒）。');
    }
  }

  if (config.port !== undefined) {
    if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
      throw new Error('[runtime-config] 拒绝启动：port 必须是 0..65535 的整数（0 = 动态分配）。');
    }
  }
}
