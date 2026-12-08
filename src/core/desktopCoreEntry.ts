/**
 * 拾念 SHINIAN · 桌面 Core 子进程入口（DESKTOP-001A，`src/core/**` 独占文件）
 *
 * 职责：Electron 主进程用 `utilityProcess.fork()` 拉起的**唯一** Core 子进程入口。
 * 配置只从**父进程私有消息**接收（严禁 argv / env 传敏感值），收到 `init` 后才装配
 * `createApp(config)` 并回 `ready{port, instanceId}`。
 *
 * 消息协议（与 SHELL 对齐，逐字实现）：
 *   父 → 子：
 *     `{ type: 'shinian:core:init', payload: RuntimeConfig & { desktopToken: string; instanceId: string } }`
 *     `{ type: 'shinian:core:shutdown', reason?: string }`
 *   子 → 父（`process.parentPort.postMessage`，不使用 stdout）：
 *     `{ type: 'shinian:core:ready', payload: { port: number; instanceId: string } }`
 *     `{ type: 'shinian:core:error', payload: { code: string; message: string } }`
 *     `{ type: 'shinian:core:stopped', payload?: { graceful: boolean } }`
 *
 * 主密钥传递（结构化克隆无法传递函数，因此 `KeyProvider` 必须由**本文件**在子进程内重建）：
 *   优先读取 `payload.keyMaterial = { masterKeyBase64: string; fingerprint?: string }`；
 *   兼容读取 `payload.database.keyProvider` 被序列化后的形态
 *   （`{ masterKeyBase64 | keyBase64 | key | masterKey, fingerprint }`，值可为 base64 字符串
 *   或 `Uint8Array`/`Buffer`）。两种形态都只用于在内存中重建 32 字节主密钥。
 *
 * 纪律：
 *  - 密钥不写日志、不写磁盘、不出现在任何错误信息里（错误信息经过 `redact()` 清洗）；
 *  - `init` 之前不读任何数据库、不监听任何端口（与 `db.ts` 惰性化一致）；
 *  - 导入本文件**零副作用**：非 Electron `utilityProcess` 环境下 `parentPort` 不存在，
 *    函数会立刻返回、不注册任何监听、不做任何 I/O（便于静态分析与未来测试）。
 *  - 不引入任何 `electron` 依赖：`parentPort` 仅用最小本地声明（无 `any`）。
 *
 * 状态：UNVERIFIED — 本轮仅源码与静态检查；未在 Electron 中真实 fork、未验证握手时序、
 * 未验证 `dist/core/desktopCoreEntry.js` 打包产物存在（需要 SHELL 增加 `build:core` 脚本）。
 */
import { createHash } from 'node:crypto';
import { suppressCoreAutostart } from './runtimeState';
import type { KeyProvider, RuntimeConfig } from './runtimeConfig';
import type { RunningCore } from '../server/index';

/** `init` 消息载荷：在 `RuntimeConfig` 之上把桌面必填字段收紧为非空。 */
export type CoreInitPayload = RuntimeConfig & {
  desktopToken: string;
  instanceId: string;
  /** 主密钥材料（推荐形态；见文件头说明）。 */
  keyMaterial?: { masterKeyBase64?: string; masterKeyHex?: string; fingerprint?: string };
  /**
   * 本次 fork 的独立启动身份（DESKTOP-BOOT-003C FIX-C04）。
   * 子进程必须在 ready / error / stopped 回执里原样带回 `coreStartId`。
   */
  startIdentity?: {
    readonly coreStartId?: string;
    readonly instanceId?: string;
    readonly vaultId?: string;
    readonly generation?: number;
  };
};

const MASTER_KEY_BYTES = 32;

/** Electron `utilityProcess` 子进程里的 `process.parentPort` 最小结构（不引入 electron 依赖）。 */
interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: unknown) => void): void;
  start?(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getParentPort(): ParentPortLike | null {
  const candidate = (process as unknown as { parentPort?: unknown }).parentPort;
  if (!isRecord(candidate)) return null;
  if (typeof candidate.postMessage !== 'function' || typeof candidate.on !== 'function') return null;
  return candidate as unknown as ParentPortLike;
}

// ---- 密钥清洗（只保留"是否出现过"的替换能力，不保留可复原信息之外的日志）----------

/** 需要在错误信息中被替换掉的密钥字面量（base64 / hex 两种常见表示）。 */
const secretLiterals: string[] = [];

function rememberSecret(key: Buffer): void {
  const candidates = [key.toString('base64'), key.toString('hex'), key.toString('base64url')];
  for (const candidate of candidates) {
    if (candidate && candidate.length >= 16) secretLiterals.push(candidate);
  }
}

function redact(text: string): string {
  let output = text;
  for (const secret of secretLiterals) {
    if (secret) output = output.split(secret).join('[REDACTED]');
  }
  return output.slice(0, 500);
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return redact(error.message || error.name);
  return redact(typeof error === 'string' ? error : '未知错误');
}

function fingerprintOf(key: Buffer): string {
  return `mk1:${createHash('sha256').update(key).digest('hex')}`;
}

// ---- 主密钥重建 -------------------------------------------------------------

function decodeKeyMaterial(raw: unknown): Buffer | null {
  if (typeof raw === 'string' && raw.length > 0) {
    // 允许 base64 / hex 两种字符串形态
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
    const fromBase64 = Buffer.from(raw, 'base64');
    return fromBase64.length === MASTER_KEY_BYTES ? fromBase64 : null;
  }
  if (raw instanceof Uint8Array) {
    // IPC 结构化克隆把 Buffer 还原为 Uint8Array
    return raw.length === MASTER_KEY_BYTES ? Buffer.from(raw) : null;
  }
  return null;
}

function readWireKeyMaterial(payload: CoreInitPayload): { key: Buffer; fingerprint: string | null } | null {
  const material = payload.keyMaterial;
  if (isRecord(material)) {
    const key =
      decodeKeyMaterial(material.masterKeyBase64)
      ?? decodeKeyMaterial(material.masterKeyHex)
      ?? null;
    if (key) {
      return { key, fingerprint: typeof material.fingerprint === 'string' ? material.fingerprint : null };
    }
  }

  const wireProvider = payload.database?.keyProvider as unknown;
  if (isRecord(wireProvider)) {
    const key =
      decodeKeyMaterial(wireProvider.masterKeyBase64)
      ?? decodeKeyMaterial(wireProvider.keyBase64)
      ?? decodeKeyMaterial(wireProvider.masterKey)
      ?? decodeKeyMaterial(wireProvider.key)
      ?? null;
    if (key) {
      return {
        key,
        fingerprint: typeof wireProvider.fingerprint === 'string' ? wireProvider.fingerprint : null,
      };
    }
  }
  return null;
}

/** 判断密钥字节是否是"明显非法"的密钥（全零 / 长度不对）。 */
export function isUsableMasterKeyBytes(key: Buffer | null): boolean {
  if (key === null) return false;
  if (key.length !== MASTER_KEY_BYTES) return false;
  // 全零密钥（例如共享 Buffer 被上游清零后的残留）必须视为非法，绝不当成有效密钥。
  for (const byte of key) {
    if (byte !== 0) return true;
  }
  return false;
}

/**
 * 用父进程下发的密钥材料在子进程内存中重建 `KeyProvider`（函数无法被结构化克隆）。
 *
 * DESKTOP-BOOT-003D FIX-02：
 *  1. 指纹**按实际收到的字节重算**，不再直接采信 IPC 字段；
 *  2. 消息带指纹时必须与重算值一致，否则返回 `null` → 上层在**打开数据库之前**拒绝启动；
 *  3. 全零 / 长度不对的字节一律拒绝（旧实现会把它当成合法密钥继续开库）。
 */
function keyProviderFromWire(payload: CoreInitPayload): KeyProvider | null {
  const material = readWireKeyMaterial(payload);
  if (!material || !isUsableMasterKeyBytes(material.key)) return null;
  rememberSecret(material.key);
  const fingerprint = fingerprintOf(material.key);
  if (material.fingerprint !== null && material.fingerprint !== fingerprint) {
    process.stderr.write(
      '[core] init 载荷的密钥指纹与实际字节不符：拒绝在打开数据库之前启动（未记录密钥内容）\n',
    );
    return null;
  }
  return {
    // 每次返回独立副本：调用方无法通过改写返回值影响下一次取值。
    getMasterKey: () => Buffer.from(material.key),
    getMasterKeyFingerprint: () => fingerprint,
  };
}

/** 白名单重建 `RuntimeConfig`：丢弃 `keyMaterial` 等额外字段，避免密钥随配置扩散。 */
function buildRuntimeConfig(payload: CoreInitPayload, keyProvider: KeyProvider | null): RuntimeConfig {
  const database = payload.database;
  return {
    runtimeMode: payload.runtimeMode,
    host: payload.host,
    port: payload.port,
    clientDir: payload.clientDir,
    database: {
      controlDbPath: database.controlDbPath,
      tenantDbPath: database.tenantDbPath,
      resourceDir: database.resourceDir,
      backupDir: database.backupDir,
      migrationsDir: database.migrationsDir,
      controlMigrationsDir: database.controlMigrationsDir,
      busyTimeoutMs: database.busyTimeoutMs,
      // DESKTOP-BOOT-003C FIX-C05：打开前门禁需要 vault.json 路径（版本/指纹校验）。
      ...(typeof database.vaultJsonPath === 'string' && database.vaultJsonPath.length > 0
        ? { vaultJsonPath: database.vaultJsonPath }
        : {}),
      // 受控增量升级开关：仅当桌面主进程完成升级前快照并显式放行时为 true。
      ...(database.allowPendingMigrations === true ? { allowPendingMigrations: true } : {}),
      keyProvider,
    },
    desktopToken: payload.desktopToken,
    offlineOnly: payload.offlineOnly,
    instanceId: payload.instanceId,
  };
}

// ---- 子进程主循环（DESKTOP-BOOT-003C FIX-C04 重写）--------------------------

/**
 * 子进程初始化状态（FIX-C04 单飞）。
 *
 * **纪律**：状态位必须在**任何 `await` 之前同步置位**。旧实现只在
 * `await createApp()` 返回后才设置 `core`，因此重发 init 可以在「装配进行中」再次进入装配，
 * 产生第二个 Fastify / 第二次开库 / 第二个监听器。
 */
type ChildInitState = 'idle' | 'initializing' | 'ready' | 'stopping' | 'stopped';

/** init 载荷里携带的启动身份（父端每次 fork 生成，子端必须逐字回显）。 */
interface StartIdentityOnWire {
  readonly coreStartId?: string;
  readonly instanceId?: string;
  readonly vaultId?: string;
  readonly generation?: number;
}

/** 停机回执里数据库侧的结论取值（与 `desktop/coreRunner.ts` 的 `CoreCloseState` 同义）。 */
type CloseStateWire = 'ok' | 'failed' | 'skipped' | 'not-initialized';

async function startChildEntry(): Promise<void> {
  const parentPort = getParentPort();
  // 非 Electron utilityProcess（例如被静态导入或在普通 Node 进程中误跑）：完全无动作。
  if (!parentPort) return;

  let core: RunningCore | null = null;
  /** 同步状态位（见 ChildInitState 注释）。 */
  let initState: ChildInitState = 'idle';
  /** 在途初始化（停机请求必须等待或清理它）。 */
  let initInFlight: Promise<void> | null = null;
  /** 本次 fork 的启动身份：所有回执都要带回去，父端据此丢弃旧实例的迟到消息。 */
  let startIdentity: StartIdentityOnWire | null = null;
  /** 是否已收到停机请求（收到后拒绝一切新初始化）。 */
  let shutdownRequested = false;

  const startIdentityFields = (): { coreStartId?: string } => {
    const id = startIdentity?.coreStartId;
    return typeof id === 'string' && id.length > 0 ? { coreStartId: id } : {};
  };

  const post = (message: unknown): void => {
    try {
      parentPort.postMessage(message);
    } catch {
      // 父进程已退出时 postMessage 会抛错，忽略即可
    }
  };

  const postError = (code: string, message: string): void => {
    post({
      type: 'shinian:core:error',
      payload: { code, message, ...startIdentityFields() },
    });
  };

  const postStopped = (payload: {
    readonly graceful: boolean;
    readonly dbClose: CloseStateWire;
    readonly walCheckpoint: CloseStateWire;
  }): void => {
    post({
      type: 'shinian:core:stopped',
      payload: { ...payload, ...startIdentityFields() },
    });
  };

  const exitSoon = (code: number): void => {
    // 给 postMessage 一点时间落地，再退出，避免父进程只看得到 EOF
    setTimeout(() => process.exit(code), 50);
  };

  /**
   * 停机回执只允许发出一份（DESKTOP-BOOT-003D FIX-04）。
   *
   * 旧实现在「装配刚完成时收到停机」会走两条路：`runInit()` 内直接 `shutdownCore()`
   * 关闭真实实例，随后 `handleShutdown()` 等待返回后又调一次，得到第二份
   * `dbClose=not-initialized` 的回执，把真实的关闭结论覆盖成"空实例"。
   * 现在用同步标志保证：**一份停机只产生一份最终关闭结果**。
   */
  let closeReceiptPosted = false;
  const postCloseReceiptOnce = (payload: {
    readonly graceful: boolean;
    readonly dbClose: CloseStateWire;
    readonly walCheckpoint: CloseStateWire;
  }): boolean => {
    if (closeReceiptPosted) {
      process.stderr.write(`[core] 已发出停机回执，忽略重复回执（dbClose=${payload.dbClose}）\n`);
      return false;
    }
    closeReceiptPosted = true;
    postStopped(payload);
    return true;
  };

  /**
   * 关闭已装配的 Core 并回执（FIX-C03：**分别**记录数据库关闭与 WAL checkpoint 结论）。
   *
   * 关键纪律：`graceful` 只在数据库侧真的成功关闭时才为 true；
   * 进程退出本身不等于数据库正常停机，父端另有独立字段记录进程退出与退出码。
   */
  const shutdownCore = async (why: string): Promise<void> => {
    const running = core;
    core = null;
    if (running === null) {
      // 没有装配出任何 Core（init 尚未成功 / 被停机打断）：没有数据库需要关闭，如实回执。
      initState = 'stopped';
      process.stderr.write(`[core] shutdown 回执：${redact(why)} 时未持有已装配实例，dbClose=not-initialized\n`);
      if (postCloseReceiptOnce({ graceful: true, dbClose: 'not-initialized', walCheckpoint: 'not-initialized' })) {
        exitSoon(0);
      }
      return;
    }
    let dbClose: CloseStateWire = 'unknown' as CloseStateWire;
    let walCheckpoint: CloseStateWire = 'unknown' as CloseStateWire;
    try {
      const report = await running.close();
      dbClose = report.dbClose;
      walCheckpoint = report.walCheckpoint;
    } catch (error: unknown) {
      dbClose = 'failed';
      walCheckpoint = 'unknown' as CloseStateWire;
      process.stderr.write(`[core] 数据库关闭异常：${messageOf(error)}\n`);
    }
    const graceful = dbClose === 'ok';
    initState = 'stopped';
    if (postCloseReceiptOnce({ graceful, dbClose, walCheckpoint })) {
      exitSoon(graceful ? 0 : 1);
    }
  };

  /** 真正的装配过程（异步）。**只能**由 handleInit 在同步置位 `initializing` 后启动一次。 */
  const runInit = async (rawPayload: unknown): Promise<void> => {
    try {
      if (!isRecord(rawPayload)) {
        throw new Error('init 消息缺少 payload 对象。');
      }
      const payload = rawPayload as unknown as CoreInitPayload;
      if (payload.runtimeMode !== 'desktop') {
        throw new Error('desktopCoreEntry 只接受 runtimeMode=desktop 的配置。');
      }
      // DESKTOP-BOOT-003D FIX-04：协议与启动身份必须完整；缺任何一项都拒绝装配。
      const identity = payload.startIdentity;
      if (identity === undefined
        || typeof identity.coreStartId !== 'string' || identity.coreStartId.length === 0
        || typeof identity.instanceId !== 'string' || identity.instanceId.length === 0
        || typeof identity.vaultId !== 'string' || identity.vaultId.length === 0
        || typeof identity.generation !== 'number' || !Number.isInteger(identity.generation)) {
        throw new Error('init 载荷缺少完整启动身份（coreStartId/instanceId/vaultId/generation）。');
      }
      if (typeof payload.desktopToken !== 'string' || payload.desktopToken.length === 0) {
        throw new Error('init 缺少 desktopToken。');
      }
      if (!isRecord(payload.database)) {
        throw new Error('init 缺少 database 运行时选项。');
      }

      const keyProvider = keyProviderFromWire(payload);
      if (keyProvider === null) {
        // DESKTOP-001A 收紧（Vault 契约 §5.1 / 第 [7] 层）：桌面模式绝不允许
        // 「没有主密钥材料」地启动。否则 Core 会回落到 `ensureMasterKeyFromFile()`
        // 并在磁盘上新建明文主密钥，破坏「主密钥永无明文落盘」。
        throw new Error(
          'init 载荷缺少可用的 keyMaterial（masterKeyBase64/masterKeyHex）：'
            + '桌面模式拒绝在无主密钥的情况下启动。',
        );
      }
      const config = buildRuntimeConfig(payload, keyProvider);

      // 关键顺序：先抑制 Web 自启动分支，再动态 import，确保 index.ts 模块体
      // 不会用 env 里的仓库路径去开真实 db/（P0 级数据事故）。
      suppressCoreAutostart();
      const coreModule: typeof import('../server/index') = await import('../server/index');

      // 停机请求可能在本 await 期间到达：此时**不得**再装配（否则会留下无人管理的写入者）。
      if (shutdownRequested) {
        initState = 'stopped';
        if (postCloseReceiptOnce({ graceful: true, dbClose: 'not-initialized', walCheckpoint: 'not-initialized' })) {
          exitSoon(0);
        }
        return;
      }

      const running = await coreModule.createApp(config);
      core = running;

      // 装配完成后、回 ready 之前再查一次停机请求（覆盖 createApp 耗时期间到达的停机）。
      if (shutdownRequested) {
        await shutdownCore('stopping-during-initialize');
        return;
      }
      initState = 'ready';
      post({
        type: 'shinian:core:ready',
        payload: { port: running.port, instanceId: running.instanceId, ...startIdentityFields() },
      });
    } catch (error) {
      initState = 'stopped';
      const structuredCode = isRecord(error)
        && typeof error.code === 'string'
        && /^[a-z0-9_]{1,48}$/i.test(error.code)
        ? error.code
        : 'init_failed';
      postError(structuredCode, messageOf(error));
      exitSoon(1);
    }
  };

  const handleInit = (rawPayload: unknown): void => {
    // ---- 同步段（FIX-C04）：状态判定 + 置位 + 身份提取，全部在第一个 await 之前完成 ----
    if (shutdownRequested || initState === 'stopping' || initState === 'stopped') {
      // 停机期间拒绝新的初始化（不允许在收尾过程中再拉起装配）。
      postError('core_stopping', 'Core 正在停机或已停机，拒绝新的初始化。');
      return;
    }
    if (initState === 'initializing') {
      // 同一生命周期内的重复 init：不重复装配（不建第二个 Fastify、不二次开库、不二次监听）。
      postError('init_in_progress', 'Core 初始化正在进行中，拒绝重复 init（单飞）。');
      return;
    }
    if (initState === 'ready' || core !== null) {
      postError('already_initialized', 'Core 已经完成初始化，拒绝重复 init。');
      return;
    }
    if (isRecord(rawPayload) && isRecord((rawPayload as Record<string, unknown>)['startIdentity'])) {
      const identity = (rawPayload as Record<string, unknown>)['startIdentity'] as Record<string, unknown>;
      startIdentity = {
        coreStartId: typeof identity['coreStartId'] === 'string' ? identity['coreStartId'] : undefined,
        instanceId: typeof identity['instanceId'] === 'string' ? identity['instanceId'] : undefined,
        vaultId: typeof identity['vaultId'] === 'string' ? identity['vaultId'] : undefined,
        generation: typeof identity['generation'] === 'number' ? identity['generation'] : undefined,
      };
    }
    initState = 'initializing';
    initInFlight = runInit(rawPayload);
  };

  const handleShutdown = async (reason?: string): Promise<void> => {
    if (shutdownRequested) return; // 幂等：重复 shutdown 不重复关闭
    shutdownRequested = true;
    // 停机期间拒绝新 init（见 handleInit 的第一条分支）。
    initState = 'stopping';
    // 只写 stderr，且只写非敏感原因；stdout/协议通道不承载日志。
    if (reason) process.stderr.write(`[core] shutdown requested: ${redact(String(reason))}\n`);

    // 初始化在途：**等待**它结束（成功则随后关闭刚装配的实例，失败则按未初始化回执），
    // 绝不在装配未完成时回 graceful。
    const inflight = initInFlight;
    if (inflight !== null) {
      try {
        await inflight;
      } catch {
        // runInit 自行捕获并已回执；这里只保证顺序。
      }
    }
    await shutdownCore('shutdown-message');
  };

  parentPort.on('message', (event: unknown) => {
    const data = isRecord(event) && 'data' in event ? (event as { data: unknown }).data : event;
    if (!isRecord(data)) return;
    const type = data.type;
    if (type === 'shinian:core:init') {
      handleInit(data.payload);
    } else if (type === 'shinian:core:shutdown') {
      void handleShutdown(typeof data.reason === 'string' ? data.reason : undefined);
    }
  });
  parentPort.start?.();

  process.on('uncaughtException', (error: unknown) => {
    postError('uncaught_exception', messageOf(error));
    exitSoon(1);
  });
  process.on('unhandledRejection', (reason: unknown) => {
    postError('unhandled_rejection', messageOf(reason));
    exitSoon(1);
  });
  // 父进程异常消失时的兜底：尽量优雅关闭，避免 -wal/-shm 残留。
  process.on('SIGTERM', () => {
    void handleShutdown('SIGTERM');
  });
}

void startChildEntry().catch((error: unknown) => {
  process.stderr.write(`[core] 子进程入口启动失败：${messageOf(error)}\n`);
  process.exit(1);
});
