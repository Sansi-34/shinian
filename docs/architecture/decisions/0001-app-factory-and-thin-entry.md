# ADR 0001 · 把 `index.ts` 拆成「零副作用工厂 `app.ts`」+ 薄入口

| 项 | 值 |
| --- | --- |
| 状态 | 已采纳（ARCH-001C 起） |
| 日期 | 2026-12-14 |
| 相关 | `src/server/app.ts`、`src/server/index.ts`、`src/core/desktopCoreEntry.ts` |

## 背景

拆之前 `src/server/index.ts` 是 1,896 行的单文件（`FINAL-AUDIT.md` §2 记录）。
它在**模块加载期**就做三件事：读 env、开数据库、`listen` 端口。后果是三条真实故障链：

1. **桌面 Core 无法"先拿配置再开库"**：Core 子进程要等父进程 `init` 消息才知道 Vault 路径，
   但 `import` 一旦发生，模块体已经按 env 里的仓库默认路径打开了 `db/shinian.sqlite` ——
   这正是"桌面进程里悄悄打开了非 Vault 库"的 P0 级事故。
2. **测试无法只装配不监听**：任何 `import` 都会占端口，只能靠环境变量绕。
3. **启动副作用位置不可控**：谁 import 谁触发，静态扫描也无法证明"没有别的入口在监听"。

## 决策

- `src/server/app.ts` 只导出 `createApp(config: RuntimeConfig): Promise<RunningCore>`
  与各路由注册函数；import 它**不读 env、不开库、不监听**。
- `src/server/index.ts` 变成**唯一**有启动副作用的 Web 入口：读 `PORT`/`HOST` → 组装
  `RuntimeConfig` → 调 `createApp()`；并且只在 `!isCoreAutostartSuppressed()` 时执行。
- 桌面 Core 入口 `src/core/desktopCoreEntry.ts` 先 `suppressCoreAutostart()`，
  再 `await import('../server/app')` 并自行 `createApp(config)`。
- 向后兼容：`index.ts` 用 `export * from './app'` 再导出，既有 `import('src/server/index.ts')`
  取 `createApp` 的测试/工具不用改。

## 后果

**正面**

- 桌面 Core 的启动顺序变成显式契约：`init` 消息 → 重建 KeyProvider → `createApp()`；
  没有主密钥就**构造期 fail closed**，不会回落到 `masterKeyFile`。
- `createApp()` 可被测试直接调用（`tests/boot003d` 就靠这一点注入 mock）。
- 「唯一会 listen 的文件」可以被静态断言（`AC-01…AC-06` 里的入口清单）。

**负面 / 代价**

- `app.ts` 成了新的巨石：`FINAL-AUDIT.md` §2 记录 1,802 行、128 条路由；
  领域目录只落地了 `domains/captures/deleteCapture.ts` 一处（登记为 D-FU-1，未修）。
- 多了一层"再导出"，读者可能误以为 `index.ts` 里还有业务代码。

## 替代方案（均未采纳）

| 方案 | 为什么不选 |
| --- | --- |
| 保持单文件，用 env 开关区分模式 | 无法证明"import 不产生副作用"；测试仍要绕端口 |
| 把工厂放 `src/core/` | 会把 Fastify 依赖拖进 core 层，破坏分层（`AC-01`/`AC-02`） |
| 按领域一次性把 `app.ts` 拆成多个 plugin 文件 | 收口阶段风险过大；只拆入口、不动路由注册顺序，可保持行为等价 |

## 证据

- `src/server/index.ts` 只做"读 env → 装配 → createApp"，且以
  `if (!isCoreAutostartSuppressed())` 包裹（`index.ts:62`）。
- `src/server/app.ts#createApp` 的顺序（按符号检索，行号会随改动漂移）：`validateRuntimeConfig` → `setRuntimeMode` →
  KeyProvider 校验 → `initDatabase` → 恢复 interrupted → `buildServer` → `listen` → `startSyncScheduler`。
- `src/core/desktopCoreEntry.ts` 中 `suppressCoreAutostart()` 在 `await import('../server/app')` **之前**。
- `FINAL-AUDIT.md` §2：`src/server/index.ts` 1,896 → 72 行（−1,824），`app.ts` 新 1,802 行。

