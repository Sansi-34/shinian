# SHINIAN-ARCH-001A · 架构基线与回归验证体系（阶段报告）

| 项 | 值 |
| --- | --- |
| 治理代号 | SHINIAN-ARCH-001 |
| 阶段 | ARCH-001A（架构基线与回归验证体系建设） |
| 基线 commit | `1667c62`（开工前 `git status --porcelain` 为空） |
| 执行日期 | 2026-12-14 |
| 技术栈（未变更） | Electron 45.5.0 / React 19 / TypeScript 5.9 / Vite 6 / Fastify 5 / SQLite + Drizzle 0.38 / FTS5 |
| 本阶段性质 | **只建设基线与护栏，不修业务缺陷**。缺陷修复从 ARCH-001B 起 |
| 交付物 | 本文 + `ARCHITECTURE-BASELINE.md` + `DEPENDENCY-RULES.md` + 4 份机器基线 + 6 个脚本 + 4 个测试套件 |

---

## 0. 方法与前提（必须先说清）

### 0.1 审查报告正文不在仓库内

任务书要求「先读取完整架构审查报告」。实际核查：

```
$ git ls-files | grep -iE 'arch|audit'   → 无架构审查文档
$ 全仓检索 "架构健康度|7 项 P0|ARCH-001"  → 0 命中
$ git log --oneline -5                  → HEAD = 1667c62，工作树干净
```

仓库里只有任务书给出的统计摘要（5.0/10、7×P0、16×P1、5×P2、378 项测试）。
因此本阶段**没有套用旧行号**，而是把摘要当假设，逐条回到源码重新取证。
本报告的 P0/P1/P2 计数是重新推导的结果，与摘要的对应关系见 §1.4。

### 0.2 取证手段

| 手段 | 用途 |
| --- | --- |
| `scripts/arch/lib/archGraph.mjs`（**TypeScript AST**） | 359 个模块的四种依赖边、入口、可达性、循环、领域矩阵 |
| `scripts/arch/dbBaseline.mjs`（合成 Vault + 回放迁移） | 控制库/业务库结构、49 触发器、Drizzle 漂移、同步白名单、导出面 |
| `scripts/arch/checkArchitecture.mjs` | 六条约束的可执行判定（AC-01…AC-06） |
| 正则枚举 + 逐段阅读 | 路由注册点、`sqlite.prepare`、`as` 断言、重复函数体、`revision = revision + 1` |
| 三路并行只读审计（服务端/桌面/前端） | 产出带行号的候选发现；**所有写进本报告的关键结论都由本人回到源码复核** |
| 变异测试 | 故意破坏 4 处约束，证明检查器真的会失败（§5.3） |

### 0.3 本阶段**没有**做的事

- 没有修改任何 `src/**`、`desktop/**`、`drizzle/**` 下的业务文件（一个字节都没有）。
- 没有新增迁移，没有改动已发布迁移（SI-01 强制 sha256 一致）。
- 没有删除或跳过任何既有测试；`test:unit` 只做**追加**（378 → 424）。
- 没有新增运行时依赖（`dependencies` / `devDependencies` 完全未变）。

---

## 1. 已确认的问题及源码证据

### 1.1 P0（10 项：数据丢失 / 隐私残留 / 权限分叉 / Vault 生命周期）

#### P0-01 Vault 锁把「心跳静默」当作「写入者已停止」，可回收仍存活实例的锁

`desktop/vaultManager.ts:933-941`：

```ts
const hbExpired = Number.isFinite(hbMs) && (nowMs - hbMs) >= LOCK_STALE_HEARTBEAT_MS;  // 45s
if (holder.mainPid !== process.pid && !coreAlive && hbExpired) {
  return { reclaimable: true, reason: `检测到本机失效锁（心跳已停止超过 …秒）…` };
}
```

该分支**不要求 `mainPid` 已死**。而 `desktop/main.ts:2620` 的维护流程先停 Core（`coreAlive=false`），
再执行**完全同步**的备份/恢复（`offlineBackup.ts:924-956` 是 `readSync`/`writeSync` 循环），
主进程主动放弃事件循环 → 10s 心跳定时器不再执行 → 45s 后另一个实例判定「可回收」。

**影响**：一体式安装目录被复制（各自独立 `userData`，单实例锁不互斥）时，
B 在 A 备份期间打开同一 Vault → 删掉 A 的活锁 → **两个 Core 同时写同一个 SQLite**。

**已有防御**：回收前需取得 `.reclaim` 协同锁 + 原文比对（`:984-993`），不会误删内容已变化的锁；
hostname / vaultId 不同一律不回收（`:916-921`）。

**验证**：`PEND-LOCK-01`（当前红）。**修复阶段：ARCH-001C**

---

#### P0-02 锁所有权被外部接管后没有任何上报通道

`desktop/vaultManager.ts:1222-1230` 的 `stopHeartbeat()` 只写一个模块级字符串
`lastVaultDiagnostic`；`VaultLockHandle` 只暴露 `updateCoreBinding` / `isHeartbeatActive` / `release`。
`desktop/main.ts` 全文**没有任何 `setInterval`**，`recheckLockOwnership` 只在 5 个离散时点调用。
`coreRunner.ts:895` 的 `notifyOwnershipLost()` **已存在但全仓零调用**。

**影响**：P0-01 回收成功后，旧实例继续写入，直到下次切换/停机才发现——那时已写入大量数据。

**验证**：`PEND-LOCK-02`（当前红）。**修复阶段：ARCH-001C**

---

#### P0-03 数据库未干净关闭仍释放排他锁

`desktop/main.ts:3530-3533` 的 `lockSafeToRelease` **不含** `cleanShutdown`：

```ts
const lockSafeToRelease = stopConfirmed
  && (stopEvidence === 'exit-event' || …)
  && (boundSession === null || recheckLockOwnership(boundSession.lock));
```

而 `coreRunner.ts:1292-1319` 第 2/3 层 `kill()` 成功后返回的仍是 `evidence:'exit-event'`，
子进程来不及执行 `wal_checkpoint(TRUNCATE)` → `receipt === null`、`cleanShutdown === false`，
**但锁照样被释放**。

**影响**：① 停机五项记录失真；② 残留非空 `-wal` 使下次备份被 `backup_unclean_wal` 拒绝
（用户以为「备份坏了」）；③ 下一个写入者直接落在未 checkpoint 的库上。

**验证**：`PEND-STOP-01`（当前红）。**修复阶段：ARCH-001C**

---

#### P0-04 Agent「勾选今日待办」绕过 attempt 状态机的全部守卫

`src/server/mcpServerService.ts:834-882`：

```ts
const nextRevision = (row.revision ?? 1) + 1;                       // 读后写，无 CAS
sqlite.prepare('UPDATE attempts SET state = ?, revision = ?, updated_at = ? WHERE id = ?')
      .run(nextState, nextRevision, now, cleanId);                  // 无事务、无回执
```

对照 REST 同一动作 `src/server/index.ts:1069-1223`（155 行，全在事务内）的 4 道守卫：
`state` 白名单、`revision` CAS、进 `done/cancelled` 前检查未来日程（否则 409 `future_schedules`）、
转 `cancelled` 时清主题固定下一步 —— **Agent 路径一条都没有**。

**影响**：丢更新；已排进日历的待办被标 done 后未来日程不提示也不取消（日历上的幽灵安排）；
`topics.next_attempt_id` 指向已完成的 attempt。

**验证方向（001B 补）**：建 attempt → 排明日日程 → MCP 置 done → 断言 409。**修复阶段：ARCH-001B/001D**

---

#### P0-05 同步 push 绕过全部领域校验

`src/server/syncEngineService.ts:373-421` 按 `TABLE_SPECS` 的列名把远端 payload **原样 UPSERT**，
唯一前置校验是 `sanitizeForeignKeys`（只查外键存在性）。入口 `syncRoutes.ts:85-99` 对 `data`
只做 `z.record(z.string(), z.unknown())`。

| 规则 | REST / MCP | 同步 push |
| --- | --- | --- |
| `attempts.state` 白名单（`index.ts:78` 注释自述曾写入 `zzz_bad`） | ✅ | ❌ |
| `captures.raw_text ≤ 4000` | ✅ | ❌ |
| `revision` 单调 / CAS | ✅ 41 处 | ❌ 可倒退 |
| 日程重叠检查 | ✅ | ❌ |
| 冲突检测 | — | ⚠️ 仅覆盖 `capture.raw_text` / `diary.body_markdown` |

**影响**：多端同步把已修复的数据污染原样带回来，并破坏所有 CAS 前提。

**验证**：`SC-04a`（见 P0-10）。**修复阶段：ARCH-001B**

---

#### P0-06 MCP `tools/call` 不按声明的 inputSchema 校验，`String()` 强转把类型错误变成垃圾数据

`src/server/mcpServerService.ts:1488-1511` 从不读 `t.inputSchema`；
`executeMcpToolCall`（`:1295-1412`）17 个 case 全部手工强转（`String(args.content ?? '')` 等）。

| 入参 | `/mcp` `tools/call` | `/api/agent/v1/notes` |
| --- | --- | --- |
| `{"content":{"text":"x"}}` | `"[object Object]"` → **落库垃圾念头** | 400 `content_required` |
| `{"limit":"5"}` | 静默变 10 | — |

`tools/list` 声明的 `minimum/maximum/required` **没有任何执行点读取** → 对 Agent 撒谎。

**修复阶段：ARCH-001D**

---

#### P0-07 前后端数据契约 100% 手抄、零编译期关联，且已漂移

`src/shared` / `src/contracts` / `src/types` 目录均不存在；`server → client` 与
`client → server` 引用均为 0（图谱实测）。已发生的真实漂移：

| 类型 | 客户端 | 服务端 | 差异 |
| --- | --- | --- | --- |
| `AskCandidate.state` | `types.ts:1638` `AttemptState \| null` | `askTypes.ts:54` `string \| null` | 类型不一致 |
| `AskCandidate.outcome` | `types.ts:1639` `AttemptOutcome \| null` | `askTypes.ts:55` `string \| null` | 类型不一致 |
| `AskCandidate.matchedKeywords` | `types.ts:1644` 可选 | `askTypes.ts:60` 必填 | 可选性不一致 |
| `Capture.kind` | `types.ts:11` 可选 | `schema.ts:29` NOT NULL default | 可选性不一致 |
| `ASK_MAX_*` 常量 | 5 个 | **10 个** | 客户端缺 5 个上限 |

`src/client/types.ts` 出度 0、入度 87 —— 它是全仓最大叶子节点，事实上成了「契约层替身」，
但与真正的契约无关。**修复阶段：ARCH-001F**

---

#### P0-08【本轮新增】记忆授权读取失败时 **fail-open**（用户关掉的长期记忆会被库故障重新打开）

`src/server/workspaceSettings.ts`：

```ts
function readRaw(key: string): string | null {
  try { … } catch { return null; }            // ← 任何读取异常都被吞成 null
}
export function longTermMemoryEnabled(): boolean {
  const raw = readRaw(LONG_TERM_MEMORY_KEY);
  if (raw === null) return true;              // ← null 被当成「开启」
  return raw !== '0' && raw !== 'false';
}
```

`readRaw` 无法区分「键不存在」与「读取失败」，而 `longTermMemoryEnabled` 把 `null` 当作
**开启**。于是：库损坏 / 表缺失 / 迁移未完成 / 磁盘错误 → **记忆授权被判定为允许** →
`assistMemoryGate().allowed === true` → 记忆派生内容可以出站。

这是 P0-01 出站授权门禁地基上的 fail-open：**「证明不了用户同意」被当成了「用户同意」**。
与本仓库其它门禁（读不出就 fail-closed）口径相反。

**验证**：`SC-06b`（当前红，事务内 `ALTER TABLE workspace_settings RENAME` 模拟读取失败后回滚）。
**修复阶段：ARCH-001B**

---

#### P0-09【本轮新增】同日不同 UUID 的日记在同步时被静默删除

`src/server/syncEngineService.ts:382-393`：upsert 前按
`UNIQUE(scope_type, period_key, COALESCE(topic_id,''))` 找到同日另一条，**直接 DELETE** 再插入，
不留冲突记录。

两台设备各自为同一天写日记（UUID 必然不同）→ 先到的那条**凭空消失**。
而同一仓库对文章冲突的处理（`tests/sync001` S03）是「保留双方 + 生成冲突副本」——日记没有同等保护。

**验证**：`SC-01`（当前红）。**修复阶段：ARCH-001B**

---

#### P0-10【本轮新增】同步产生「孤儿尝试」：父缺失时把外键置 NULL 而不是跳过

`src/server/syncEngineService.ts:345-346`：

```ts
} else if (entityType === 'attempt') {
  if (out.capture_id && !rowExists('captures', 'id', String(out.capture_id))) out.capture_id = null;
```

对照同类实体：`experience_note` / `topic_member` 在父缺失时 `return null`（整条跳过，安全）。
`attempt` 却**置 NULL 后照常落库** → 界面上看不到归属、导出里多一条、级联清理永远碰不到它。

**验证**：`SC-04a`（当前红）。**修复阶段：ARCH-001B**

### 1.2 P1（28 项：高耦合与可维护性债务）

#### 1.2.1 同一业务规则在多个入口重复实现（7 项，上一轮已确认）

| 编号 | 规则 | 重复实现 | 等价性 | 证据 |
| --- | --- | --- | --- | --- |
| P1-01 | 「请求主体必须是已登录主人」 | `requireAuth` **16 份**（15 个 `function` + 1 个内联箭头）+ `requireHumanOwner` 2 份 + Agent scope 判定 2 种形态 | 等价 | `index.ts:472`、`activity.ts:383`、`aiRoutes.ts:71`、`askAi.ts:317`、`experienceRoutes.ts:18`、`graphRoutes.ts:137`、`linkRoutes.ts:26`、`nextActionRoutes.ts:16`、`researchRoutes.ts:34`、`reviewAi.ts:284`、`reviewData.ts:1195`、`scheduleRoutes.ts:24`、`toolRoutes.ts:18`、`topicExportRoutes.ts:9`、`topicRoutes.ts:35`、`experienceDraftService.ts:308`；`mcpServerRoutes.ts:63`、`syncRoutes.ts:34` |
| P1-02 | `operationId` 幂等回执 | **11 份**，指纹 2 种格式（裸 JSON vs sha256），键名 2 种空间 | **不等价** | `index.ts:826` vs `workspaceApi.ts:32`、`topicService.ts:334`、`experienceService.ts:183`、`nextActionService.ts:219`、`reviewData.ts:1189`、`aiRoutes.ts:173`、`researchService.ts:1782`、`scheduleService.ts:436`、`linkRoutes.ts:260`；`dailyPlannerService.ts:567`（带前缀） |
| P1-03 | 念头删除级联（12 步） | **3 份逐行等价** | 当前等价，返回值/事务边界不同 | `index.ts:772-809`、`mcpServerService.ts:543-571`、`syncEngineService.ts:423-458` |
| P1-04 | 创建 attempt | **2 份**，校验集/指纹/上限不同 | **不等价**（REST 创建路径无 `resultText` 上限、缺 4 条经验域守卫） | `index.ts:838-940` vs `experienceService.ts:1229-1377` |
| P1-05 | 搜索 | **6–11 套**；`GET /api/captures?q=` LIKE 未转义，Agent 版已转义 | **漂移** | `index.ts:594` vs `mcpServerService.ts:221-225` |
| P1-06 | `captures.raw_text` 非空 + ≤4000 | **6 处**，其中 1 处魔数 4000、同步路径完全缺失 | **已漂移** | `index.ts:604/652`、`mcpServerService.ts:333/410`、`dailyPlannerService.ts:611`、`syncEngineService.ts:505` |
| P1-07 | 主题成员挂载 | **4 份**，`dailyPlannerService` 裸 SQL 且不写 `member_kind` | **不等价** | `topicService.ts:1144`、`mcpServerService.ts:361`、`dailyPlannerService.ts:621`、`topicRoutes.ts:163` |

#### 1.2.2 服务端结构（6 项）

| 编号 | 问题 | 证据 |
| --- | --- | --- |
| P1-08 | `index.ts` 三合一：`buildServer()` 单函数 **1,427 行**，含鉴权钩子/错误处理/会话限流/念头与尝试 CRUD/导出/静态资源；出度 40（全仓最高）；import 被函数劈成两段 | `src/server/index.ts:259-1686` |
| P1-09 | 校验方言 5 套：zod / `expect*` / service 内手写 / **未校验的请求入参断言 170 处**（`req.params as` 94 + `(req.body ?? {}) as` 49 + `req.query as` 22 + `req.body as` 5）/ 外部工具 schema 编译器。`apiCatalog.ts:73-89` 自标 `legacy-untyped` | 见左 |
| P1-10 | 错误语义 5 套：全局 handler + **17 个自定义错误类**（`HttpError` 同名 4 个）+ 3 个 `sendError`（语义各异）+ 2 个包装器 | `index.ts:326-353`、`workspaceApi.ts:55-79`、`mcpServerRoutes.ts:82-91` |
| P1-11 | `revision` CAS **41 处手写**，冲突响应 3 种形状（`version conflict` 带正文 / `revision_conflict` 不带 / 428 强制） | 41 处分布于 20 个文件；`index.ts:642-651`、`mcpServerService.ts:426-444`、`workspaceApi.ts:28-30` |
| P1-12 | 冲突令牌 2 份实现：哈希载荷不同、比较器不同（`<`/`>` vs `localeCompare`）、409 体不同 → token 不可互换 | `scheduleService.ts:374-432` vs `nextActionService.ts:886-952` |
| P1-13 | 24 个文件 >800 行（占该层 53.8%）；`reviewData.ts` 数据层与路由混居（`:1170-1635`）；`reviewRoutes.ts` 只是 5 行转发 shim | 见左 |

#### 1.2.3 前端结构（5 项）

| 编号 | 问题 | 证据 |
| --- | --- | --- |
| P1-14 | `HomeV2Page.tsx` 单组件 8,035 行 / 单函数 7,633 行：`useState` 73、`useEffect` 19、`useMemo` 2、`useCallback` 7、`useRef` 13（114 个 hook）、**57 个内联函数（3,212 行）**、**非导出子组件 0 个**、JSX 3,254 行（`composerNode` 单块 1,126 行）、一次挂载并发 10 个接口、直接调用 41 个 `api.*` 方法 / 62 个调用点、覆盖 12 个业务域 | `HomeV2Page.tsx:404-8035`、`:4333-5458`、`:6054-8034` |
| P1-15 | 对话 turn 双份状态（store + 组件 state）靠 `setTurns` shim 拆分；store 每 SSE delta 帧 emit 新快照 → 8,035 行组件整树重渲染；订阅用手写 `useState + subscribe` 而非 `useSyncExternalStore` | `conversationStore.ts:29-113`、`HomeV2Page.tsx:584-615`、`:684-693` |
| P1-16 | `api.ts` **236 个方法**（`:790-3704`，2,915 行）；**3 份 SSE 解析器**（其中 2 份逐字符相同）；10 个手写 adapter（534 行，入参 `any`）；112 次 `encodeURIComponent`；`types.ts` 里 11 个错误文案函数（4 个同构） | `api.ts:943-995`、`:2778-2801`、`:2873-2897` |
| P1-17 | 前端**零运行时校验**：`from 'zod'` 引用 0 次（服务端 27 个文件在用）；236 个响应全部 `as` 断言（`api.ts:205/222`）；唯一防御是把 JSON 解析失败降级成 `{}` 再 `as T` | `api.ts:201-243` |
| P1-18 | 全局可变状态散落 6 类载体，同一状态多副本已实证 6 例（对话 turn / 会话搜索词 / 最近模型 / 长期记忆开关 / MCP 开关 / `THEME_KEY` 两处独立读写） | `conversationStore.ts:59`、`preferences.ts:93/158/414`、`theme.ts:26` + `ThemeSwitcher.tsx:19` |

#### 1.2.4 跨端与资产（3 项）

| 编号 | 问题 | 证据 |
| --- | --- | --- |
| P1-19 | 样式双轨：53 个 CSS Module（20,563 行）+ 13 个全局 CSS（13,072 行）同时生效；**176 个 `!important`**（`legacy-cosmos.css` 一个文件 116 个）；`styles.css` 单文件 2,348 个硬编码 px + 301 个 hex；444 处内联 `style={{}}` | `main.tsx:3-8`、`App.tsx:15-16` |
| P1-20 | `src/client/standalone/` 是**第二套后端**：`handlers.ts` 注册 **118 条路由**、`views.ts` 视图复制、`store.ts` localStorage 版 DB；与 Fastify 服务端**零一致性约束**（契约漂移变成三方问题） | `standalone/handlers.ts:66/1890`、`store.ts:190/209` |
| P1-21 | 备份包内含**明文 `sessions`（Cookie token）与 `accounts`**；`bundleDigest` 只对 manifest 自报的 `files[].sha256` 聚合、**无签名/HMAC**（篡改者可重算通过）；恢复只校验 `vaultId` 不校验 `masterKeyFingerprint`（破坏性替换完成后才发现密钥不匹配） | `offlineBackup.ts:227-302`、`:999-1005`、`:658-672`、`:777` |

#### 1.2.5【本轮新增】数据结构与同步/导出一致性（7 项）

| 编号 | 问题 | 证据 |
| --- | --- | --- |
| P1-22 | **主题 `next_attempt_id` 同步顺序丢失**：`UPSERT_ORDER` 中 topic(2) 早于 attempt(5)，`sanitizeForeignKeys` 在父缺失时置 null → 同批 push 里「钉住的下一步」消失 | `syncEngineService.ts:61-68`（顺序）、`:329-331`（置空）；验证 `SC-03a` |
| P1-23 | **跨页依赖被静默切断**：`plans` 不在 `SYNC_ENTITY_TYPES`，`attempt.plan_id` 在每次跨设备同步时被置 null | `syncEngineService.ts:348-352`；验证 `SC-04b` |
| P1-24 | **独立日程导出字段缺失**：Markdown 导出只 SELECT 7 列，`title`/`description`/`location`/`category`/`all_day`/`protected`/`recurrence_json` 全部丢失 → 「导出」退化成一行时间戳 | `markdownVaultExport.ts:449-458`；验证 `SC-10` |
| P1-25 | **Drizzle 声明不是结构真源**：`schema.ts` 只覆盖 **22 / 59** 张表；2 处真实漂移（`experience_notes.verification_status`；`schedule_blocks` 11 列：`title`/`description`/`location`/`category`/`all_day`/`protected`/`source`/`recurrence_json`/`plan_id`/`plan_step_id`/`topic_id`） | `db-invariants.json` → `drizzleDiff`；`SI-07a/b/c` 守护 |
| P1-26 | **JSON 全量导出名不副实**：`getWorkspaceExportRows` 只导出 9 个数据集（plans/planVersions/knowledgeRelations/memories/conversations/conversationMessages/growthDiaries/growthDiarySources/growthDiaryRevisions），**缺 captures / attempts / topics / experience_notes / schedule_blocks / resources 六张核心表**；而 Markdown 导出这六张都有 | `workspaceExport.ts:3-70` vs `markdownVaultExport.ts:329-465`；`SI-09a` 守护 |
| P1-27 | **19 个孤立模块**：6 个 v1 遗留组件 + `ThemeSwitcher` + `WorkspaceEntryPage` + `StatusBar` + 3 个类型模块全仓零 import；`src/client/competition/*`（6 文件）是**未声明的独立构建入口**（由 `competition/build.mjs` 自行打包，vite/package.json 均未声明） | `arch-map.json` → `reachability.orphanModules`；`AC-06`/`AG-10` 守护 |
| P1-28 | **客户端 17 模块运行时环导致路由级代码分割失效**：14 个页面 → `V2Shell` → `ui/Rail` → `routePreloader` → 14 个页面。`Rail` 一被加载，全部页面模块进入模块图 | `arch-map.json` → `runtimeCycles`；`AC-03` 守护 |

### 1.3 P2（9 项：工程规范）

| 编号 | 问题 | 证据 |
| --- | --- | --- |
| P2-01 | 迁移编号重复：`0009_ask.sql` 与 `0009_sessions.sql` 共用前缀（执行器按文件名字典序排序，顺序确定但前缀不唯一）。已登记为已知问题，本轮不重命名（会破坏已升级用户库的 `_migrations` 记录） | `drizzle/migrations/0009_*`；`SI-03` |
| P2-02 | `drizzle/migrations/meta/_journal.json` 只登记 8 条，目录有 33 个 `.sql` → drizzle-kit 与实际序列失同步（`openGuard.ts:411-418` 如实记录了这个偏差并因此降级 journal 校验） | `meta/_journal.json` |
| P2-03 | `tests/` 不进入任何 tsconfig，测试代码从未被类型检查。实证：`tests/memory001/evalScenarios.ts:9` 的 `import type` 路径多了**一级 `..`**（解析到仓库父目录），因 `import type` 被擦除而长期无人发现 | 见左 |
| P2-04 | IPC 通道数文档漂移：实际 15 个 invoke + 1 个推事件，`main.ts:21-23`/`:3009`、`ipcValidators.ts:5` 仍写「11 个」（`preload.cts:129` 已正确） | 见左 |
| P2-05 | `HomeV2Page.tsx:5733-6048` 有 **316 行 `false ? (…) : null` 死代码** + 4 行 `void x;` 绕过 `noUnusedLocals`；由此产生 4 个死 state；同文件并存两个 operationId 生成器（`makeOpId` 8 处 / `newOperationId` 15 处） | 见左 |
| P2-06 | MCP 端口发现文件写在 `os.homedir()`、**未设 `mode`**（umask 通常 0644），且 `shutdown()` 内**没有清理**（注释声称「退出时自动清理」不成立） | `main.ts:233-260`、`:3444-3604` |
| P2-07 | 无自动更新通道（无 `electron-updater`、`electron-builder.yml` 无 `publish` 段）→ 安全补丁无下发路径；日志 `logLine` 同步 `appendFileSync`，无轮转无上限 | `package.json`、`main.ts:554-566` |
| P2-08 | 主密钥在 Core 子进程内以 hex/base64/base64url **三份字符串形态常驻**且永不清零；`keyProviderFromWire` 的 `material.key` 也不清零（父端已正确 `zeroMasterKey`，子端没有） | `desktopCoreEntry.ts:79-94`、`:170-181` |
| P2-09 | 27 个 `scripts/*.mjs` 未被任何 npm script 引用（由 `.ps1` / CI / 人工调用），工具链入口不可枚举 | `arch-map.json` → `reachability.unreachableToolScripts` |

### 1.4 与原审查摘要的对应关系

| 摘要 | 本报告 | 说明 |
| --- | --- | --- |
| 架构健康度 5.0/10 | **不重新打分** | 打分需要原报告细则；本阶段只提供可复核的客观指标（分层矩阵 / 上帝文件 / 重复实现计数 / 循环 / 数据结构 / 测试基线），留待 ARCH-001F 统一评级 |
| 7 项 P0 | **10 项 P0** | 原 7 项全部复核成立；本轮新增 3 项（P0-08 记忆授权 fail-open、P0-09 日记同步静默删除、P0-10 同步孤儿尝试）——均由场景回归用例在真实隔离库上复现 |
| 16 项 P1 | **28 项 P1** | 差异原因：①「同一规则多入口重复」按规则拆开计数；②本轮新增 7 项数据结构/同步/导出/死代码问题 |
| 5 项 P2 | **9 项 P2** | 新增 P2-03（tests 不入 tsconfig）、P2-05（死代码与双 ID 生成器）、P2-08（子进程密钥常驻）、P2-09（工具脚本入口不可枚举） |
| 378 项测试通过 | **378 项实测复现一致** | 作为对照基线，现已增长到 424（只增不减） |

---

## 2. 本阶段实际完成的修改

### 2.1 新增：TypeScript AST 架构扫描器

`scripts/arch/lib/archGraph.mjs`（728 行，零第三方运行时依赖，用 `typescript` 编译器 API）

- 四类依赖边判定：`static` / `dynamic` / `require` / `type-only`；
- 入口检测（`index.html`、`package.json#main`、`build:core --entry`、npm scripts）→ 可达性 BFS；
- Tarjan 求环，并**分别**给出运行时环与含类型边的环；
- 分层矩阵（按唯一模块对）、领域矩阵、上帝文件、扇入扇出、AI SDK 导入点、非代码资产清单；
- 输出确定性（同代码两次扫描字节一致）。

**过程中修掉的两个真实缺陷**（都写进了注释，防止后人重犯）：

1. `import Default, { type X } from 'y'` 被误判为 type-only → 漏掉 25 条运行时边，并把
   `GraphCanvas.tsx`（1,700 行）误报成孤立模块。修正为「有默认导入即值绑定」。
2. `URL.pathname` 与 `argv[1]` 比较判 `isMain` → 仓库路径含中文时百分号编码导致
   脚本「静默不执行」。统一改用 `fileURLToPath`。

### 2.2 新增：六条约束的可执行检查器

`scripts/arch/checkArchitecture.mjs` + `npm run check:architecture`

| 规则 | 判定 | 当前 |
| --- | --- | --- |
| AC-01 | client 不得依赖 server/db/desktop | 0 条 ✅ |
| AC-02 | 共享协议层不得引入 db/Electron（规则已就位，`src/contracts/` 尚未建立） | ✅ |
| AC-03 | 不得新增运行时循环（type-only 环单列） | 2 组运行时，均在基线 ✅ |
| AC-04 | AI SDK 只能从白名单导入 | 3 处，全部在白名单 ✅ |
| AC-05 | 上帝文件棘轮 + 跨领域边棘轮 + 领域方向禁令 | 59 个上帝文件未增长；290/790 条领域边无新增；0 违反 ✅ |
| AC-06 | 例外/入口是否被扩大（含「例外腐烂」与「未声明入口」） | 1 例外 / 2 禁令 / 5 入口，均未扩大 ✅ |

### 2.3 新增：数据结构基线（合成 Vault 回放全部迁移）

`scripts/arch/dbBaseline.mjs` + `npm run arch:db` → `baseline/db-invariants.json`

冻结内容：控制库/业务库表结构与索引外键、**真实执行的迁移清单**（不是目录列表）、
**49 个触发器及其职责**、**Drizzle 声明与真实结构的差异**、同步实体白名单及列、
JSON/Markdown 导出面与缺口、敏感数据排除规则（7 条）。

### 2.4 新增：关键场景回归用例（20 项）

`tests/arch001/scenarios/`（14 项，绿）+ `tests/arch001/pending/scenarios/`（6 项，红）

共享底座 `tests/arch001/_harness.ts`：唯一临时根 + 合成主密钥 + 合成库，
并**显式进入租户上下文**（`runWithTenant`）——因为业务数据访问在无请求上下文时会直接抛错
（这是仓库的真实安全机制，测试不绕过它）。

### 2.5 新增：安全不变量测试（21 项）

`tests/arch001/safetyInvariants.test.ts`：迁移不可变性（SI-01/02/03）、测试隔离门禁（SI-04）、
触发器与同步表结构（SI-05）、控制库/业务库迁移记录（SI-06）、Drizzle 漂移（SI-07）、
同步白名单与敏感表（SI-08）、导出面（SI-09）。

### 2.6 修改：只动了 `package.json`

| 变更 | 内容 |
| --- | --- |
| 新增 script | `check:architecture`、`arch:map`、`arch:check`、`arch:migrations`、`arch:db`、`test:arch001`、`test:arch001:pending` |
| `test:unit` | 链尾**追加** `test:arch001` 与 `test:arch001:pending`（只增不减） |

`dependencies` / `devDependencies` **零变更**。

---

## 3. 修改前后的目录结构与依赖关系

### 3.1 目录结构（只新增，未移动任何既有业务文件）

```
docs/architecture/                                  ← 新增
├── ARCHITECTURE-BASELINE.md                        架构清单（数字/矩阵/孤立/循环）
├── DEPENDENCY-RULES.md                             依赖规则（分层/六条约束/棘轮）
├── README.md                                       命令入口与刷新流程
├── baseline/
│   ├── arch-map.json                               全量图谱（359 模块 / 1363 边）
│   ├── arch-ratchet.json                           棘轮基线
│   ├── db-invariants.json                          数据库结构基线（v2）
│   └── migrations.json                             已发布迁移 sha256 冻结
└── reports/
    └── ARCH-001A.md                                本文件

scripts/arch/                                       ← 新增
├── lib/archGraph.mjs                               AST 扫描器
├── checkArchitecture.mjs                           AC-01…AC-06
├── dbBaseline.mjs                                  合成库结构冻结
├── migrationsBaseline.mjs                          迁移 sha256 冻结
└── runPendingRegression.mjs                        红名单闸门

tests/arch001/                                      ← 新增
├── _harness.ts                                     场景测试共享隔离底座
├── architectureGuard.test.ts                       架构守卫 11 项
├── safetyInvariants.test.ts                        安全不变量 21 项
├── scenarios/                                      绿：14 项场景回归
│   ├── s02-source-deletion-residue.test.ts
│   ├── s03b-topic-next-attempt-existing.test.ts
│   ├── s05-agent-scope-isolation.test.ts
│   ├── s06a-memory-gate-normal.test.ts
│   ├── s07-offline-policy-parity.test.ts
│   ├── s08-vault-ownership-loss.test.ts
│   └── s09-stop-recovery-rollback.test.ts
└── pending/                                        红：9 项已知缺陷复现
    ├── expected-failures.json
    ├── lockLifecycle.test.ts
    ├── stopReleaseGate.test.ts
    └── scenarios/
        ├── s01-diary-sync-conflict.test.ts
        ├── s03a-topic-next-attempt-batch.test.ts
        ├── s04-sync-fk-order.test.ts
        ├── s06b-memory-gate-read-failure.test.ts
        └── s10-standalone-schedule-export.test.ts
```

### 3.2 依赖关系变化

**产品代码依赖图：零变化**（没有改任何业务文件的 import）。

新增依赖边只有 6 条，全部落在 `test` / `tool` 层（该层规则为 `*`）：

```
tests/arch001/*.test.ts        → scripts/arch/lib/archGraph.mjs
tests/arch001/scenarios/*      → src/db/db.ts, src/server/*, src/core/*, desktop/*   （test 层不受限）
scripts/arch/checkArchitecture.mjs → scripts/arch/lib/archGraph.mjs
```

图谱规模从「337 模块 / 1281 边（v1 正则口径）」变为「**359 模块 / 1363 边（AST 口径）**」，
其中差异主要来自 AST 口径更准确（多出 118 条动态导入、少计了误判的 type-only），
而非架构本身变化。**跨层违规仍为 0，运行时环仍为 2。**

---

## 4. 新增 / 修改 / 删除的文件清单

### 新增（31 个：5 脚本 + 18 测试 + 8 文档/基线）

| 文件 | 行数 | 作用 |
| --- | ---: | --- |
| `scripts/arch/lib/archGraph.mjs` | 728 | AST 架构扫描器（四类依赖 + 入口 + 可达性 + 环） |
| `scripts/arch/checkArchitecture.mjs` | 343 | 六条约束检查器（AC-01…AC-06） |
| `scripts/arch/dbBaseline.mjs` | 423 | 数据库结构基线（合成库回放迁移） |
| `scripts/arch/migrationsBaseline.mjs` | 109 | 已发布迁移 sha256 冻结 |
| `scripts/arch/runPendingRegression.mjs` | 120 | 红名单闸门（递归扫描 pending） |
| `tests/arch001/_harness.ts` | 199 | 场景测试共享隔离底座（临时根 + 租户上下文） |
| `tests/arch001/architectureGuard.test.ts` | 175 | 架构守卫 11 项 |
| `tests/arch001/safetyInvariants.test.ts` | 446 | 安全不变量 21 项 |
| `tests/arch001/scenarios/*.test.ts`（7 个） | ~330 | 绿场景回归 14 项 |
| `tests/arch001/pending/scenarios/*.test.ts`（5 个） | ~290 | 红场景复现 6 项 |
| `tests/arch001/pending/lockLifecycle.test.ts` | 139 | P0-01/P0-02 复现（红） |
| `tests/arch001/pending/stopReleaseGate.test.ts` | 54 | P0-03 复现（红） |
| `tests/arch001/pending/expected-failures.json` | 78 | 红名单登记（9 条） |
| `docs/architecture/ARCHITECTURE-BASELINE.md` | 288 | 架构清单 |
| `docs/architecture/DEPENDENCY-RULES.md` | 221 | 依赖规则 |
| `docs/architecture/README.md` | 107 | 命令与流程 |
| `docs/architecture/reports/ARCH-001A.md` | 本文件 | 阶段报告 |
| `docs/architecture/baseline/*.json`（4 个） | 生成 | arch-map / arch-ratchet / db-invariants / migrations |

### 修改（1 个）

| 文件 | 改动 |
| --- | --- |
| `package.json` | 新增 7 个 script；`test:unit` 链尾追加 2 项 |

### 删除（1 个，本会话临时文件）

| 文件 | 原因 |
| --- | --- |
| `scripts/arch/archMap.mjs` | v1 正则扫描器的 CLI，已被 `checkArchitecture.mjs` 完全取代（`--write` / 检查 / 摘要三合一），保留会造成两套口径 |

> 上一轮生成的 `reports/ARCH-001A-baseline.md` 已由本文件取代（内容为子集），
> 避免同一阶段存在两份互相矛盾的报告。

---

## 5. 新增回归测试及测试结果

### 5.1 测试总览

| 套件 | 用例数 | 结果 |
| --- | ---: | --- |
| 既有 8 个套件（memory001 / boot003d / diary / stage4 / search / companion / agent / sync） | 378 | ✅ 全绿（与基线一致） |
| `architectureGuard.test.ts`（AG-01…AG-10） | 11 | ✅ 全绿 |
| `safetyInvariants.test.ts`（SI-01…SI-09） | 21 | ✅ 全绿 |
| `scenarios/`（绿场景 SC-02/03b/05/06a/07/08/09） | 14 | ✅ 全绿 |
| **`test:unit` 合计** | **424** | ✅ **424 pass / 0 fail** |
| `pending/`（红名单，独立闸门） | 9 | ✅ 按清单失败（9/9 一致） |

### 5.2 10 个关键场景的覆盖情况

| # | 场景 | 用例 | 状态 | 结论 |
| --- | --- | --- | --- | --- |
| 1 | 同日不同 UUID 的日记同步冲突 | `SC-01` | 🔴 红 | **P0-09**：先到的那条被静默删除 |
| 2 | 删除来源后不重开日记，直接读同步结果 | `SC-02` | ✅ 绿 | 触发器即时清洗生效（`source_status=deleted`、三个快照置空、`has_stale_sources=1`） |
| 3 | 主题 `next_attempt_id` 的同步保留 | `SC-03a` 🔴 / `SC-03b` ✅ | 混合 | **P1-22**：同批 push 时被置空；父已存在时正常保留 |
| 4 | 同步中的双向外键与跨页依赖 | `SC-04a` 🔴 / `SC-04b` 🔴 | 红 | **P0-10** 孤儿尝试；**P1-23** `plan_id` 被静默切断 |
| 5 | 普通 Agent 写权限与物理删除权限隔离 | `SC-05a/b/c` | ✅ 绿 | `write` 不含 `delete`；物理删除还要求显式 `confirm:true`（双重确认） |
| 6 | 长期记忆设置读取失败时的授权判定 | `SC-06a` ✅ / `SC-06b` 🔴 | 混合 | **P0-08**：正常路径正确，**读取失败时 fail-open** |
| 7 | 桌面与 Web 关闭联网后的策略一致性 | `SC-07a/b/c` | ✅ 绿 | 两种运行时在 `offlineOnly` 下都收紧到 L1，`webAccessEnabled()` 都读回 false |
| 8 | Vault 已 ready 后失去锁所有权 | `SC-08a/b` | ✅ 绿 | 复核为 false、心跳停止、不覆盖对方锁、`release()` 拒绝删除（通知缺口由 PEND-LOCK-02 单列） |
| 9 | 停机恢复失败且自动回滚失败 | `SC-09a/b/c` | ✅ 绿 | 三种情形都 `recovered:false`、锁原样保留、诊断结论精确（`live-owner` / `unknown-owner` / `no-lock`） |
| 10 | 独立日程完整导出 | `SC-10` | 🔴 红 | **P1-24**：标题/描述/地点全部丢失 |

**红名单处置**：6 个失败用例已登记进 `expected-failures.json`（含缺陷定位与修复阶段），
由 `test:arch001:pending` 严格比对——**新增未登记失败会失败，偷偷修好不升级也会失败**。
对应修复阶段：`SC-01/04a/06b` → ARCH-001B（P0），`SC-03a/04b/10` → ARCH-001B（P1）。

### 5.3 变异测试：证明护栏真的会咬

| 变异 | 期望 | 退出码 | 实际命中 | 判定 |
| --- | --- | ---: | --- | --- |
| M1 客户端新增 `import { db } from '../../db/db'` | AC-01 | 1 | AC-01 | ✅ 被拦住 |
| M2 `companion.ts` 顶部加 `import { generateText } from 'ai'` | AC-04 | 1 | AC-04 | ✅ 被拦住 |
| M3 `HomeV2Page.tsx` 追加 1 行 | AC-05a | 1 | AC-05a | ✅ 被拦住 |
| M4 `timezone.ts` 反向 import `scheduleService` | AC-03 | 1 | AC-03 + AC-05b | ✅ 被拦住 |
| M5 修改已发布迁移 1 字节 | SI-01 | 1 | SI-01 | ✅ 被拦住（上一轮已验证） |
| M6 新增迁移 `DROP TRIGGER` | SI-05a | 1 | SI-05a | ✅ 被拦住（上一轮已验证） |

每次变异后按字节精确还原；`git status` 确认业务文件零改动。

### 5.4 阶段验收命令与真实结果

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck:all` | **EXIT=0**（client / desktop / core 三工程 0 error） |
| `npm run test:unit` | **EXIT=0，424 pass / 0 fail** |
| `npm run check:architecture` | **EXIT=0**（六条规则全部满足） |
| `npm run test:arch001` | **EXIT=0，46 项通过** |
| `npm run test:arch001:pending` | **EXIT=0**（9 项按清单失败，集合完全一致） |
| `npm run arch:db` | EXIT=0（控制库 3 表 / 业务库 59 表 49 触发器 33 迁移） |

**未执行并如实记录**：`npm run build:release-candidate`、`npm run verify:core`、
`npm run verify`（Python 验收入口）、`scripts/test_*.py` 全套。
理由：本阶段未修改 `src/**`、`desktop/**`、`drizzle/**` 与打包配置，构建产物不可能变化；
Python 依赖未安装，且铁律要求不得擅自解除其门禁。**均不标记为 PASS。**
建议在 ARCH-001C 修改 `desktop/**` 时强制执行前两条。

---

## 6. 兼容性和安全影响

### 6.1 兼容性

| 维度 | 影响 |
| --- | --- |
| 用户数据 | **零影响**：未新增/修改迁移，未改 schema，未触碰 `db/`、`backups/` 或任何真实 Vault |
| API 契约 | **零影响**：未改任何路由、请求体、响应体 |
| 前端行为/视觉 | **零影响**：未改任何 `.tsx` / `.css` |
| 桌面功能/快捷键/打包 | **零影响**：未改 `desktop/**` 与 `electron-builder.yml` |
| 既有测试 | **只增不减**：378 → 424，原 378 项全部保持通过 |
| 依赖 | **零新增**：`dependencies` / `devDependencies` 未变；扫描器只用已安装的 `typescript` 与 `node:` 内置模块 |
| 开发者工作流 | 新增 7 个 npm script；`npm run arch:map` 会重写基线文件，需与代码同一提交 |

### 6.2 安全影响（全部为正向）

1. **迁移不可变性**从文档纪律升级为 sha256 断言——这是最容易出事且最难发现的点
   （改一个已发布迁移会让旧库与新库结构永久分叉，运行期无任何报错）。
2. **隐私清洗触发器**从「迁移里写了就行」升级为「初始化后必须存在、事件类型正确、且不得被改成空壳」。
3. **同步墓碑与防回声**的表与列被冻结；**同步白名单不得扩大**（新增实体 = 扩大数据出境面）。
4. **敏感数据排除规则**被反向断言：7 条规则引用的表与列必须真实存在（防止规则腐烂成空文）；
   且**敏感表绝不允许出现在同步白名单**。
5. **测试隔离门禁**被反向断言固定：任何试图把测试根指向仓库 `db/`、`backups/`、文件系统根、
   符号链接的改动都会立刻失败。
6. **AI SDK 入口收口**：任何绕过 `aiProvider.callModel` 的新导入都会失败——这是 P0-01
   出站授权门禁不被架空的结构保证。
7. **架构红线**（client→server/db/desktop、server→client/desktop、db→上层）成为零容忍断言。

### 6.3 未削弱任何安全机制

逐条核对铁律清单：Electron sandbox / contextIsolation / IPC 校验 / Vault 排他锁 /
Core 停机确认 / P0-01 出站授权门禁 / AI 零正式写入权 / 用户撤权 / 隐私清洗触发器 /
同步墓碑与防回声 / 主密钥保护与指纹校验 / 测试隔离门禁 —— **全部未触碰**，
其中 6 项新增了守护测试。P0-01 门禁的静态覆盖率测试（`tests/memory001/callSiteCoverage.test.ts`
的 COV-01/02/03）经复核仍然有效。

---

## 7. 尚未解决的问题

### 7.1 按阶段分配

| 阶段 | 内容 |
| --- | --- |
| **ARCH-001B** | P0-04/05/06（服务端规则收口）、**P0-08/09/10（本轮新增）**、P1-02/03/04/05/06/07/22/23/24/26；提取 `attemptService` / `captureService` / `searchService` / `exportService` |
| **ARCH-001C** | P0-01/02/03（红名单三条锁/停机用例）、P1-21 备份包完整性、P2-05/06/07 |
| **ARCH-001D** | P1-01/08/09/10/11/12/13（服务端分层、鉴权收敛、校验统一、上帝服务拆分） |
| **ARCH-001E** | P1-14/15/16/17/18/19/28（巨石组件、状态管理、样式双轨、路由分割） |
| **ARCH-001F** | P0-07（契约层）、P1-20（standalone 一致性）、P1-25（Drizzle 与结构对齐）、P1-27（死代码清理）、P2-01/02/03/04/08/09 |

### 7.2 本阶段**无法**验证的部分（如实声明）

1. **桌面运行时行为未实测**：本机无 electron 可执行文件。P0-01/02/03 的结论来自静态阅读 +
   单元级复现（`pending/lockLifecycle`、`pending/stopReleaseGate`、`scenarios/s08`、`s09`），
   **未在真实 Electron 中触发**。`desktop/**` 既有测试头部也标注 `UNVERIFIED`。
2. **`PEND-STOP-01` 是源码事实断言，不是行为测试**：`lockSafeToRelease` 是 `main.ts` 里
   `shutdown()` 的局部常量，而 `main.ts` 直接依赖 electron 运行时。
   ARCH-001C 把判定提成纯函数后**必须**替换为行为测试（pending 机制会强制这件事）。
3. **场景测试驱动的是服务层函数，不是完整 HTTP 链路**：`applyClientPush` 被直接调用
   （在 `runWithTenant` 上下文内），而不是经过 `POST /api/agent/v1/sync/push`。
   因此「路由层的鉴权/参数校验」不在这些用例覆盖范围内（那部分由 `tests/sync001` 覆盖）。
4. **未与运行时 `apiCatalog` 实际输出比对路由总数**（审计口径是 `fastify.X(` 正则计数 177 处，
   与 `index.ts:315` 注释自述一致，但未在运行时验证）。
5. **P1-19 的「疑似死 CSS」计数**（`styles.css` 864 个类名中 397 个无引用）标为推测 ——
   动态拼接的类名会漏计，必须靠「逐个注释 import + e2e 截图对比」确认。
6. **`build:release-candidate` / `verify:core` / Python 验收入口未运行**（理由见 §5.4）。

---

## 8. 回滚方式与下一阶段建议

### 8.1 回滚

本阶段是**纯追加**，回滚成本极低：

```powershell
# 先确认工作树状态（只应有 package.json + 3 个新目录）
git status --porcelain

# 方案 A：精确回滚（推荐）
Remove-Item -Recurse -Force docs\architecture
Remove-Item -Recurse -Force scripts\arch
Remove-Item -Recurse -Force tests\arch001
git checkout -- package.json

# 方案 B：整体丢弃（⚠ 仅在这些目录全部是本次新增时使用）
git clean -fd docs/architecture scripts/arch tests/arch001
git checkout -- package.json
```

**不需要**回滚任何业务代码、数据库、迁移或用户数据 —— 本阶段一个字节都没改。

### 8.2 后续每个阶段的固定动作

1. 阶段开始：`npm run check:architecture`（确认起点干净）。
2. 阶段中：新增跨层依赖 / 循环 / 上帝文件膨胀 / 新 AI SDK 导入会被立即拦住。
3. 阶段末：`npm run typecheck:all` + `npm run test:unit` + `npm run check:architecture`。
4. 若确实降低了债务：`npm run arch:map` 刷新基线，并在报告里说明。
5. 若修复了红名单用例：把它从 `pending/` 移到正式套件，并从 `expected-failures.json` 删除
   （否则 `test:arch001:pending` 会红——这是强制的收口动作）。

### 8.3 下一阶段建议：ARCH-001B（P0 数据一致性与隐私授权修复）

**建议顺序**（每步独立可验证、可回滚）：

1. **先补行为测试**（在旧实现上必须红，现已部分就位）：
   - Agent 勾选待办遇未来日程应 409（当前 200）
   - 同步 push 推 `attempt.state='zzz_bad'` 应被拒（当前落库）
   - `tools/call` 传 `content:{}` 应 400（当前写入 `[object Object]`）
   三条先加入 `pending/` 并登记，再动代码。
2. **修 P0-08（最小改动、最高收益）**：`readRaw` 区分「键不存在」与「读取失败」，
   读取失败时 `longTermMemoryEnabled()` 返回 false。这是纯 fail-closed 收紧，
   不改变任何正常路径行为，且 `SC-06b` 会立刻转绿。
3. **提取领域函数**（不改行为）：`attemptService.updateAttemptState()`、
   `captureService.assertCaptureText()/insertCapture()`、`searchService.searchCaptures()`、
   `syncService.applyRow()`（含 `assertSyncRow`）。
4. **同步修复三件套**：依赖拓扑排序（P1-22）、父缺失一律跳过（P0-10）、
   日记同日冲突保留双方 + 冲突副本（P0-09）。
5. **导出补全**：`getWorkspaceExportRows` 增加 6 张核心表（P1-26）；
   Markdown 日程导出补字段（P1-24）。
6. 每完成一步：`npm run test:unit` + `npm run check:architecture`，
   并记录红名单缩短情况。

**风险提示**：001B 会触碰 `src/server/**` 的写路径，是本轮风险最高的阶段之一。
建议每个领域函数提取单独一个提交，提交信息写明「等价搬移，无行为变化」，便于逐条 review。

---

## 附录 A：命令速查

```powershell
npm run check:architecture        # 六条约束（人类可读）
npm run check:architecture -- --json   # 机器可读
npm run arch:map                  # 刷新棘轮基线（唯一正当用途：债务确实降低时）
npm run arch:db                   # 合成 Vault 回放迁移并重算结构基线
npm run arch:migrations           # 重算已发布迁移 sha256
npm run test:arch001              # 架构守卫 + 安全不变量 + 绿场景（46 项）
npm run test:arch001:pending      # 已知缺陷红名单闸门（9 项）
```

## 附录 B：如何独立复核本报告的每条结论

```powershell
# 架构清单与循环
node scripts/arch/lib/archGraph.mjs

# P0-08 记忆授权 fail-open
Select-String -Path src\server\workspaceSettings.ts -Pattern 'function readRaw' -Context 0,8
Select-String -Path src\server\workspaceSettings.ts -Pattern 'if \(raw === null\) return true'

# P0-09 日记同日静默删除
Select-String -Path src\server\syncEngineService.ts -Pattern 'existingSameDay' -Context 2,6

# P0-10 孤儿尝试
Select-String -Path src\server\syncEngineService.ts -Pattern "out.capture_id = null" -Context 3,1

# P1-22 同步顺序
Select-String -Path src\server\syncEngineService.ts -Pattern 'UPSERT_ORDER' -Context 0,10

# P1-24 日程导出缺字段
Select-String -Path src\server\markdownVaultExport.ts -Pattern 'FROM schedule_blocks' -Context 3,2

# P1-26 JSON 导出缺核心表
Select-String -Path src\server\workspaceExport.ts -Pattern 'FROM '

# P1-25 Drizzle 覆盖范围
npm run arch:db

# 全部守卫
npm run check:architecture; npm run test:arch001; npm run test:arch001:pending
```
