# 运行时（RUNTIME）：启动模式、进程结构、停机与写入资格

> 一句话：**启动副作用只允许出现在两个入口**——Web CLI 的 `src/server/index.ts` 与桌面 Core 的
> `src/core/desktopCoreEntry.ts`；`src/server/app.ts` 是**零启动副作用**的工厂。
> 写入资格由**锁**（vault.lock）与**会话状态机**（`desktop/session/vaultSessionController.ts`）共同决定，
> 任何"说不清"的情况一律**不许写**。
>
> 本文所有路径与命令均在当前工作副本核对（`2026-12-14`），未验证项见 §8。

---

## 1. 三种运行模式与进程结构

| 模式 | 命令（已核对存在） | 进程结构 |
| --- | --- | --- |
| **桌面（正式）** | `npm run build:desktop` 或 `npm run pack:desktop` | Electron 主进程 `desktop/main.ts` → `utilityProcess.fork()` 拉起 **Core 子进程**（`dist/core/desktopCoreEntry.js`）→ Core 内跑 Fastify；渲染进程走 `desktop/preload.cts` + IPC |
| **Web（开发/自部署）** | `npm run serve`（= `tsx src/server/index.ts`） | 单进程：Fastify 直接 `listen`。默认 `127.0.0.1:3000`（`PORT` / `HOST` 可覆盖） |
| **前端开发** | `npm run dev`（= `vite`） | 只有 Vite dev server（Web 侧 API 需另起 `npm run serve`） |

补充命令：`npm run start`（`build` + `serve`）、`npm run dev:desktop`（`build:core` + 桌面 tsc + `electron .`）、
`npm run build:core`、`npm run verify:core`、`npm run rebuild:native`。

### 1.1 Core 构建链（桌面）

```
npm run build:core
  → node desktop/tools/cleanCoreOut.mjs
  → tsc -p tsconfig.core.json                 （产物到 dist/core）
  → node desktop/tools/fixEsmSpecifiers.mjs --dir dist/core      （修 ESM 后缀）
  → node desktop/tools/writeCoreBuildManifest.mjs --out dist/core --entry core/desktopCoreEntry.js
npm run verify:core
  → node desktop/tools/verifyCoreBuild.mjs --out dist/core       （产物与源指纹一致性）
```

代码里的注释明确记录过这条坑：迁移目录曾按产物位置解析成 `<app>/dist/drizzle/migrations` 而与注入的
`<app>/drizzle/migrations` 不一致，导致"桌面默认租户库 0 迁移建库且不报错"；现在迁移目录
**必须由调用方显式传入**并在 `initDatabase()` 内校验存在（见 `src/db/db.ts`）。

---

## 2. `app.ts`（工厂）与 `index.ts`（薄入口）的分工

### 2.1 `src/server/index.ts` —— 唯一会 `listen` 的 Web 入口

只做三件事（文件中逐条可见）：

1. 读 `PORT`（缺省 `3000`）/ `HOST`（缺省 `127.0.0.1`）；
2. 装配 `RuntimeConfig`（`clientDir = <repo>/dist/client`，数据库路径取 `src/db/db.ts` 导出的已验证路径）；
3. `await createApp({ runtimeMode: 'web', ... })`。

边界保证：

```ts
if (!isCoreAutostartSuppressed()) { main().catch(...) }   // 桌面模式由 Core 入口抑制本分支
export * from './app';                                    // 仅为向后兼容再导出，不引入副作用
```

即：**import 本文件不会监听端口**；桌面 Core 先 `suppressCoreAutostart()`，再
`await import('../server/app')`，确保模块体不会用 env 里的仓库路径去开真实 `db/`。

### 2.2 `src/server/app.ts` —— 零启动副作用的工厂

`createApp(config: RuntimeConfig): Promise<RunningCore>` 的顺序（实测）：

```
validateRuntimeConfig(config)
  → resolveOfflineOnly → setRuntimeMode / setOfflineOnly
  → 注入 KeyProvider（desktop 缺 KeyProvider → 构造期 fail closed，绝不回落 masterKeyFile）
  → initDatabase(config.database)        // 显式初始化（含桌面 openGuard 只读门禁）
  → syncNetworkGrantsFromSettings()      // 租户上下文内同步 L3 联网开关
  → recoverInterruptedTurns()            // 上次异常退出遗留的 pending/streaming 会话 → interrupted
  → buildServer(config) → app.listen({ host, port })   // desktop 用 port 0（临时端口）
  → startSyncScheduler()
装配失败 → app.close() + closeAllDatabases() + setCoreInstanceId(null) 后 rethrow（不留半初始化）
```

返回的 `RunningCore` 含 `port / instanceId / app / close()`。**"工厂"的含义是**：import `app.ts`
只定义函数，不读 env、不开库、不监听 —— 因此它能被测试直接装配，也能被桌面 Core 与 Web CLI 共用。

> 现状提醒（如实）：`app.ts` 仍是**巨石**（`FINAL-AUDIT.md` §2 记录 1,802 行、128 路由），
> 领域目录只落地了 `domains/captures/deleteCapture.ts` 一处。把它拆开是 D-FU-1，**未做**。

---

## 3. Core 子进程与 Vault 排他锁

### 3.1 Core 子进程（`desktop/coreRunner.ts` + `src/core/desktopCoreEntry.ts`）

- 主进程用 **Electron `utilityProcess.fork(entry)`** 拉起 Core（不是 `child_process.fork`）。
- 配置**只**从父进程私有消息进：`{ type: 'shinian:core:init', payload: RuntimeConfig & {
  desktopToken, instanceId, keyMaterial, startIdentity } }`。**严禁走 argv / env 传敏感值。**
- 子 → 父用 `process.parentPort.postMessage`（**不用 stdout**）：
  `shinian:core:ready{port,instanceId}`、`shinian:core:error{code,message}`、
  `shinian:core:stopped{graceful, dbClose, walCheckpoint, …}`。
- 每次 fork 有**独立启动身份**：`coreStartId`（随机）+ `instanceId` + `vaultId` + `generation`。
  三处防线：① 迟到消息按代次/身份丢弃；② 停机回执绑定本轮 fork；③ `CoreRunnerState`
  = `idle|forking|ready|stopping|stopped|crashed`。
- `init` 之前不读任何数据库、不监听端口；缺 `keyMaterial` 直接拒绝启动（桌面绝不允许无主密钥运行）。

### 3.2 Vault 排他锁（`desktop/vaultManager.ts`）

| 项 | 值/行为（实测常量与注释） |
| --- | --- |
| 锁文件 | `<Vault>/.shinian/locks/vault.lock` |
| 创建方式 | `wx` **排他创建**（已存在即 `EEXIST`，不覆盖） |
| 身份 | `lockOwnerId`（不可预测随机值）+ `vaultId` + `mainInstanceId` + `generation`；`LOCK_FORMAT_VERSION = 2` |
| 心跳 | `HEARTBEAT_INTERVAL_MS = 10_000` |
| 静默诊断阈值 | `LOCK_HEARTBEAT_SILENCE_DIAGNOSTIC_MS = 30_000` |
| 陈旧判定 | `LOCK_STALE_HEARTBEAT_MS = 45_000` |
| 回收协同锁 | `vault.lock.reclaim`，自身超时 `LOCK_RECLAIM_STALE_MS = 5_000` |
| 所有权比对 | **只按 `lockOwnerId`**，绝不按 PID |

纪律（源码注释明确写死）：

- **心跳静默 ≠ 写入者已停止**。旧实现把静默当"可以接管"，是 P0-01；现在改为
  `reclaimable:false` + 人工指引，绝不自动抢占。
- 旧格式锁 / 未知所有者锁 / 不可解析锁 → `vault_lock_owner_unknown`，**保持阻断**。
- 本文件**不再包含任何删除他人锁的代码路径**（原 `removeStaleLock()` 已整体删除）：
  锁现在属于别人时删除它就是替对方解锁，那是双写入者的另一种成因。
- 应用级单实例锁（`app.requestSingleInstanceLock()`）与 Vault 排他锁**同时保留**。

---

## 4. 统一停机协调器：阶段顺序是契约

`src/core/shutdown.ts` 定义**唯一的阶段顺序**：

```ts
SHUTDOWN_STAGES = ['stop-background', 'cancel-inflight', 'close-streams', 'close-http', 'close-database']
```

| 阶段 | 收尾动作 |
| --- | --- |
| `stop-background` | 停止后台定时任务（同步调度器、重试） |
| `cancel-inflight` | 中止在途生成（对话 / Agent 轮次），已生成内容落库为 `interrupted` |
| `close-streams` | 关闭长连接（SSE） |
| `close-http` | 关闭 Fastify（不再接新请求） |
| `close-database` | `wal_checkpoint(TRUNCATE)` + 关闭全部连接 |

设计约束（文件头声明并在实现中体现）：

- **幂等**：并发/重复调用返回**同一个结果对象**，绝不重复关闭（`run()` 命中 `finished` 返回
  `{...finished, executed:false}`；执行中则复用同一个 Promise）；
- **单阶段失败不中断后续阶段**（数据库关闭比 SSE 关闭重要得多），但失败必须如实进 `stages[].ok=false`；
- 缺失的阶段 handler **跳过**（记为未执行，不算失败）→ 桌面 Core（无 HTTP）与 Web（无 IPC）共用一套；
- `installSignalHandlers()` 把 `SIGTERM`/`SIGINT` 接到协调器，退出码 = 全部成功 `0` 否则 `1`。

### 4.1 ⚠️ 必须如实说明：协调器**尚未接入生产路径**

本轮实测（在 `src/`、`desktop/`、`tests/` 全量检索 `core/shutdown` / `createShutdownCoordinator` /
`SHUTDOWN_STAGES`）：**除自身与被它自己的测试引用外，零命中**。唯一使用者是
`tests/arch001/scenarios/c-shutdown.test.ts`。

生产路径目前是**各自实现同一顺序**：

- Web / 通用：`src/server/app.ts#createApp().close()` 内联顺序 = `stopSyncScheduler()` →
  `cancelAllTurns()`（租户上下文内）→ `app.close()` → `closeAllDatabases()`；
- 桌面 Core：`src/core/desktopCoreEntry.ts#shutdownCore()` → `await running.close()`，
  再按 `report.dbClose === 'ok'` 决定 `graceful` 与退出码。

**结论**：`src/core/shutdown.ts` 是"顺序的规范表达 + 可单测的幂等实现"，但**"统一"还没真正落到两个入口**。
不得写成"停机已统一"。这是一条未被 `FINAL-AUDIT.md`/`INDEPENDENT-AUDIT` 列出的现存偏差，本文如实登记。

---

## 5. 桌面写入资格：四态

`desktop/session/vaultSessionController.ts`（零 electron 依赖、零 I/O、不读时钟，可纯逻辑单测）：

```ts
type SessionWriteState =
  | 'writable'                 // 正常持锁 + Core 就绪 → 允许写
  | 'suspended'                // 启动/切换/维护中 → 暂时不许写（可自动恢复）
  | 'sealed-ownership-lost'    // 运行期失去锁所有权 → 永久封写，需人工重开工作空间
  | 'sealed-exiting';          // 停机流程中 → 不许写
```

| 判定函数 | 语义 |
| --- | --- |
| `isWritable(state)` | **只有** `writable` 允许业务写入 |
| `mayStartNewWriter({state, exitLatch})` | 允许启动新 Core / 激活新 Vault 的第一道闸；`exitLatch` 时恒 false |
| `isAutoRecoverable(state)` | **只有** `suspended` 可自动恢复；失锁与退出都是终态 |
| `nextState(current, event)` | 非法迁移返回 `null`（由调用方记日志，**不静默修正**）；`exit` 优先于一切；已是终态时保持原终态 |
| `actionsOnOwnershipLost()` | `['stop-core', 'seal-writes', 'mark-fault']`（顺序即优先级，且**不删任何锁文件**） |
| `mayRestartCoreAfterMaintenance(...)` | 失锁后**恒不许**重启 Core（旧代码"vaultSession 非空 && core 为空"→ 立刻重启了一个没锁的 Core，这条路径被显式堵死） |
| `shouldAcceptCoreMessage({messageGeneration, currentGeneration, state})` | 旧代次消息一律 `stale-generation` 丢弃 |

对应验收：`tests/arch001/scenarios/lockLifecycle.test.ts`、`c-lifecycle.test.ts`、
`s08-vault-ownership-loss.test.ts`、`s09-stop-recovery-rollback.test.ts`、`stopReleaseGate.test.ts`。
`FINAL-AUDIT.md` §9 记录 P0-01/02/03（锁组）真实修复且"运行期失锁 → 停 Core + 封写 + 记故障"有回归覆盖。

---

## 6. 两个方向的门禁（别绕过）

| 方向 | 门禁 | 行为 |
| --- | --- | --- |
| Web/CLI 打开桌面 Vault | `initDatabase()` 探测 `<dir>/vault.json` | **拒绝启动**："Web / CLI 模式不得直接写入受管桌面 Vault" |
| 桌面打开任何库 | `assertOpenableBeforeWrite()`（`src/db/openGuard.ts`） | 资源不完整 / `vault.json` 版本不支持 / 迁移历史未知 / 有升级待应用 / 主密钥指纹不符 → **在任何 SQLite 写入前**拒绝 |
| 桌面升级既有库 | `runMigrations(..., allowPendingMigrations)` | 未通过升级门禁时，有 pending 迁移即拒绝启动（避免无停机快照的静默升级） |
| 关闭后再访问 | `sealed` 封印 | 惰性重开、`openTenant()` 一律抛错，必须显式 `initDatabase(带路径)` |

---

## 7. 一次桌面启动的完整时序（概要）

```
1. 解析运行目录（desktop/appPaths.ts）→ userDataDir / keyStoreDir / defaultVaultDir
2. app.requestSingleInstanceLock()（应用级单实例）
3. 打开工作空间：读 <Vault>/.shinian/vault.json（版本/指纹校验）→ 获取 vault.lock（wx 排他创建 + 心跳）
4. 升级门禁（desktop/migrationGate.ts）→ 需要时先做停机快照再下发 allowPendingMigrations
5. coreRunner.forkCore()：utilityProcess.fork(dist/core/desktopCoreEntry.js)
6. 发送 shinian:core:init（含 RuntimeConfig + keyMaterial + startIdentity，仅私有消息）
7. Core：suppressCoreAutostart() → import app.ts → createApp() → openGuard → 迁移 → listen(port 0)
8. Core 回 shinian:core:ready{port, instanceId}；主进程置会话 writable
9. 运行期：心跳续期；失锁 → actionsOnOwnershipLost()（停 Core / 封写 / 记故障）
10. 退出：shutdownCore() → running.close()（停止调度 → 中止在途 → 关 HTTP → checkpoint + 关库）
    → 回 shinian:core:stopped{graceful,dbClose,walCheckpoint} → 仅在 lockSafeToRelease && cleanShutdown 时释放锁
```

第 3/4/10 步的具体实现分散在 `desktop/vaultManager.ts`、`desktop/migrationGate.ts`、
`desktop/coreRunner.ts`、`desktop/main.ts`（`main.ts` 为巨型文件，`FINAL-AUDIT.md` §2 记录 3,990 行）。

---

## 8. 本文未验证的内容

| 项 | 原因 |
| --- | --- |
| **真实 Electron 启动/退出**（含 fork、握手、锁回收的实际时序） | 无 Electron 运行环境（`FINAL-AUDIT.md` §9/§11 同样登记） |
| Windows 中文/空格路径下的打包与安装 | 仅测试层覆盖路径解析（`FINAL-AUDIT.md` §11 未验证项 7） |
| 桌面 Core 的 `port 0` 实际取值与主进程透传 | 只核对了 `config.port ?? 0` 与 `ready{port}` 源码，未运行验证 |
| `src/db/openGuard.ts`（991 行）每条拒绝分支 | 只核对了调用点与失败语义，未逐分支验证 |
| Vite dev server 端口 | 未核对 `vite.config.ts` 细节，未启动 |
| 心跳/陈旧锁阈值在真机上的行为 | 常量已核对，运行行为未验证 |
