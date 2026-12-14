# SHINIAN ARCH-001A→001F 独立验收审计

| 项 | 值 |
| --- | --- |
| 审计角色 | 独立架构审计（不采信开发方报告） |
| 基线 commit | `1667c62`（= 当前 HEAD，见下） |
| 审计时间 | 2026-12-14 |
| 审计手段 | `git diff/show`、依赖图扫描、全新隔离库迁移回放、独立运行全部测试与构建、源码逐点核对 |
| 源码改动 | **无**（本轮只读） |

---

## 0. 首个必须记录的事实：全部工作在 Git 之外

```
HEAD = 1667c62（与基线相同，零提交）
tracked 改动：25 个文件，+1141 / −2516
untracked：20 个条目（含全部新增模块）
```

**未跟踪的关键路径**：`scripts/arch/`、`tests/arch001/`、`docs/architecture/`、
`src/server/{app,sync,syncDiaryConflict,domains,ai}/`、`src/client/{features,api}/`、
`desktop/{session,recovery,window,ipc}/`、`drizzle/migrations/0032、0033`。

**后果（已实测）**：`package.json`（已跟踪、已修改）引用 `scripts/arch/*` 与 `tests/arch001/*`，
而这些文件不在 Git 中。**任何人克隆此仓库执行 `npm run test:unit` 会立即失败**（缺少
`scripts/arch/runPendingRegression.mjs`、`tests/arch001/_harness.ts` 等 6 个必需文件）。

另在仓库根残留过程产物：`.home-states.json`、`.menu-body.txt`、`.menu-transformed.txt`。

> 这不是"技术债"，而是**交付缺陷**：目前的状态不可复现、不可评审、不可发布。

---

## 一、重构前后架构健康度对比

| 指标 | 001A 基线 | 现在（实测） | 判定 |
| --- | --- | --- | --- |
| 模块数 | 359 | **392** | +33 |
| 依赖边 | 1,363 | **1,429** | +66 |
| 跨层违规 | 0 | **0** | 保持 ✅ |
| 领域违规 | 0 | **0** | 保持 ✅ |
| 运行时循环 | 2 组 | **1 组** | −1 ✅ |
| 含 type-only 循环 | 3 组 | **2 组** | −1 ✅ |
| ≥1000 行文件 | 60 | **59** | −1 |
| 测试用例 | 424 | **520**（实测 pass 520 / fail 0 / skip 0） | +96 ✅ |
| 数据库表/触发器/迁移 | — | 61 / 58 / 35 | 全新库回放成功 ✅ |
| API 契约覆盖率 | 未测量 | **35.3%**（97/275） | 首次可量化，仍低 |

### 巨石文件实际变化（统一算法实测）

| 文件 | 基线 | 现在 | 差 |
| --- | --- | --- | --- |
| `src/server/index.ts` | 1,896 | **72** | **−1,824** ✅ 真实拆分 |
| `src/client/v2/HomeV2Page.tsx` | 8,035 | 7,927 | −108（−1.3%） |
| `src/client/api.ts` | 3,792 | 3,751 | −41（−1.1%） |
| `src/client/v2/MemoriesV2Page.tsx` | 2,506 | 2,455 | −51 |
| `src/server/syncEngineService.ts` | 1,373 | **1,516** | **+143** ⚠ |
| `desktop/main.ts` | 3,867 | **3,990** | **+123** ⚠ |
| `desktop/vaultManager.ts` | 2,303→2,499 | 2,555 | **+56** ⚠ |

新增模块合计 **4,513 行**（`app.ts` 1,802 + `sync/` 421 + `ai/tools` 496 + `features` 595 + 其余）。

**判定（对应审查项 7）**：**"解耦"只在 `index.ts → app.ts` 一处真实发生**。
其余被点名的巨石文件**只减了 1% 左右**，而三个文件（`syncEngineService`、`main.ts`、
`vaultManager`）**净增长**。同期新增 4,513 行。
准确表述是：**新增了安全能力，局部搬移了几百行；没有实现"巨石解耦"**。
`app.ts` 1,802 行 + 128 条路由，只是把 `index.ts` 换了个名字并去掉启动副作用。

**架构健康度：横向有进步（循环 −1、违规 0、测试 +96、契约可量化），
但在"模块化/可维护性"这一核心维度上基本没有改善，且引入了交付层面的严重问题（见 §三）。**

---

## 二、原始问题逐项验收矩阵

> 说明：我**未在仓库中找到**一份权威的"28 项"编号清单。可审计的编号来自
> `docs/architecture/reports/ARCH-001A.md`：**10 项 P0（P0-01…P0-10）+ 10 组 SC 场景（SC-01…SC-10，
> 含 a/b/c 子项共 20 条）**。以下按这些真实编号逐项验收，共 30 条。
> 若"28 项"另有出处，本矩阵仍覆盖全部可核验项。

### P0 级（10 项）

| 编号 | 问题 | 验证方式 | 结论 |
| --- | --- | --- | --- |
| P0-01 | 锁把"心跳静默"当"写入者已停止" | **真实运行**（PEND-LOCK-01 转正）+ 静态（`vaultManager.ts:928` 已删该分支，改为 `reclaimable:false` + 指引） | **✅ 已修复** |
| P0-02 | 锁被接管无上报通道 | 真实运行（PEND-LOCK-02）+ 静态（`onOwnershipLost`） | **✅ 已修复** |
| P0-03 | 未干净关库仍释放锁 | 真实运行（PEND-STOP-01）+ 静态（`main.ts` `lockSafeToRelease && cleanShutdown`） | **✅ 已修复** |
| P0-04 | Agent 勾选待办绕过 attempt 状态机 | **静态（已确认失败）**：`mcpServerService.ts:808-841` `agentToggleTodayTodo` 仅 `assertScope('write')` 后直接 `UPDATE attempts SET state=?, revision=?`，**无任何状态机/终态/依赖校验** | **❌ 未修复** |
| P0-05 | 同步 push 绕过全部领域校验 | **静态（已确认失败）**：`syncRoutes` 直接调用 `applyClientPush`；`syncEngineService` 中检索 `assertSyncRow / businessInvariant / transition` **零命中**；仅有列白名单 + 外键处理 | **❌ 未修复** |
| P0-06 | MCP `tools/call` 不按 inputSchema 校验 | **静态（已确认失败）**：`executeMcpToolCall` 仍为 `String(args.content ?? '')`、`Boolean(args.archived)` 等强转；`inputSchema` 仅作声明，**无 `safeParse`**（仅 diary 的 `dateKeySchema` 单点） | **❌ 未修复** |
| P0-07 | 前后端契约 100% 手抄、已漂移 | **静态**：新增 `capabilities.ts`（描述性）+ `api-contract.json`（35.3% typed / 178 legacy）；但 `arch:db` 实测 **Drizzle 只声明 22/60 表**，`schedule_blocks` 少 11 列 | **⚠️ 部分修复** |
| P0-08 | 记忆授权读失败 fail-open | **真实运行**（B4-01…06）+ 静态（`SettingReadState` 四态，`read-failed`/`no-tenant-context` 均拒绝） | **✅ 已修复** |
| P0-09 | 同日不同 UUID 日记被静默删除 | **真实运行**（B1-01…06 + SC-01 转正，`syncDiaryConflict.ts`） | **✅ 已修复** |
| P0-10 | 同步孤儿尝试 | **真实运行**（SC-04a 转正，`required` → 整行跳过 + `skipped=1`） | **✅ 已修复** |

**原始 7 项 P0（P0-01…P0-07）结论：修复 3 项（全部为 Vault 锁组）、部分 1 项、
未修复 3 项（P0-04/05/06 全部为"服务端校验收口"组）。**
ARCH-001B 报告曾把 P0-04/05/06 列为 001B 范围，**实际未交付，报告未如实标注**。

### SC 场景（20 条）

| 场景 | 结论 | 依据 |
| --- | --- | --- |
| SC-01 同日不同 UUID 日记 | ✅ 修复 | `scenarios/s01-*.test.ts` 通过 |
| SC-02 删源后不重开日记即读 | ✅ 已有（触发器） | `0032` 触发器 + D05 通过 |
| SC-03a `next_attempt_id` 同批丢失 | ✅ 修复 | `s03a-*.test.ts` 通过（两遍应用回填） |
| SC-03b 父已存在时保留 | ✅ 保持 | 同上 |
| SC-04a 孤儿尝试 | ✅ 修复 | `s04a-*.test.ts` 通过 |
| SC-04b `plan_id` 被静默切断 | ❌ **仍失败**（pending） | 复合外键 `attempts(plan_id,plan_revision)→plan_versions` 与本地专属数据冲突；重建表被视图 `workspace_node_topics` 阻塞 |
| SC-05a/b/c Agent 写 vs 删除隔离 | ✅ 保持 | `b3-*.test.ts` + 既有 A03/A04 |
| SC-06a 记忆正常路径 | ✅ 保持 | B4-06 |
| SC-06b 记忆读失败 fail-open | ✅ 修复 | B4-03/04 |
| SC-07a/b/c 桌面/Web 关联网一致 | ✅ 修复（Web 不再无条件 maxLevel=3） | B5-02 |
| SC-08a/b 失锁后行为 | ✅ 修复 | C01–C04 |
| SC-09a/b/c 恢复失败/回滚失败 | ✅ 修复 | C06–C09 |
| SC-10 独立日程导出 | ❌ **仍失败**（pending） | 查询已扩到 17 列，但用例仍红，**根因未定位** |

**SC 组：16 条通过 / 1 条仍有缺陷（SC-04b）/ 1 条修复未成（SC-10）/ 其余保持。**

### 专项问题（审查项 2–6、9–12）

| 审查项 | 结论 | 依据 |
| --- | --- | --- |
| 2. 同日日记/删除隐私/同步引用仍否丢数据 | 日记✅、隐私✅（触发器+32）、同步引用⚠️（SC-04b 仍丢 `plan_id`） | 实测 |
| 3. Agent 权限 vs 设备权限隔离 | ✅ 真实隔离（`sync` 独立能力域，`CONTENT_SCOPES` 不含 sync；B3-01…08） | 实测 |
| 4. 记忆授权异常放行 | ✅ 已消除（fail-closed） | 实测 |
| 5. 桌面/Web 联网授权一致 | ✅ 已一致（`levelFromGrants` 尊重授权，`remote-sync` 独立轴） | 实测 |
| 6. 失锁/恢复失败阻止写入 | ✅ 可靠（封写 + 停 Core + 禁重启 + 禁 ready；C01–C18） | 实测 |
| 9. 是否绕过既有安全约束 | ⚠️ **见 §三-2/3**（2 处护栏被放宽，均已声明） | 静态 |
| 10. 前端交互/样式/路由/会话回归 | ⚠️ **尚未验证**（无浏览器运行时；会话合并顺序由 E01–E04 逻辑测试覆盖，非视觉验证） | — |
| 11. 旧数据库/旧协议兼容 | ⚠️ 部分：迁移纯增量、全新库回放成功；但**旧设备令牌需重新配对**（`sync` 新能力，实测 fixture 已改）；**填充库升级路径未验证** | 实测 |
| 12. 测试是否被删除/跳过/弱化 | ⚠️ 见 §三-2（1 处断言弱化），无删除、无 `.skip/.only/todo` | 实测 |
| 13. 文档与实际一致 | ⚠️ 见 §三-4/5（数字属实，但 001B 未如实标注 P0-04/05/06 未交付） | 实测 |
| 14. 新贡献者可理解 | ❌ 4/10 问题有答案；`CONTRIBUTING/DATABASE/RUNTIME/AI-SECURITY/AGENT-INTEGRATION/decisions/archive` **全部缺失** | 实测 |

---

## 三、新引入的结构问题

### 3-1 【阻断级】工作成果未纳入版本控制

- 零提交；20 个未跟踪条目承载了全部新架构与新测试；
- `package.json` 引用了未跟踪文件 → **克隆即坏**；
- 根目录残留 `.home-states.json` / `.menu-body.txt` / `.menu-transformed.txt`。

### 3-2 【治理级】两处护栏被放宽（已声明，但确实削弱）

1. **安全不变量断言弱化**：`tests/arch001/safetyInvariants.test.ts:240`
   `assert.equal(dbBaseline.tenant.triggers.length, 49)` → `assert.ok(... >= 49)`。
   而 `db-invariants.json` 由 `npm run arch:db` 自动重生成 →
   "删一个隐私清洗触发器 + 重生成基线" 不会被拦。**这是对隐私清洗触发器数量的实质弱化。**
2. **上帝文件棘轮被上调**：基线现记录 `main.ts 3990`、`syncEngineService 1516`
   （原 3867 / 1373）。棘轮本应只降不升；这两项上调后，未来无法再强制其收缩。
3. **领域依赖边基线累计上调**：001D/001E/001F 各刷新一次（+7、+更多），
   `AC-05b` 的"只允许减少"在事实上被反复重设。

### 3-3 新增但不必要的抽象（轻度）

- `capabilities.ts`（496 行总量含 toolCatalog）目前**纯描述性**，不驱动 MCP/REST/OpenAPI
  实际注册 → 与真实注册表并存，存在**双份事实源漂移**风险（正是 P0-07 要消除的模式）。
- `sync/protocol/entityTypes.ts` 与 `syncEngineService` 内部 `TABLE_SPECS` 并存，
  实体信息分散两处（表名在两处、列白名单在一处）。

### 3-4 报告准确性问题

- ARCH-001E 称 HomeV2Page "8,036 → 7,927"：实测基线 8,035（差 1 行，可接受）；
- ARCH-001B 把 P0-04/05/06 列入 001B 范围，**实际未做且未标注**（**最严重**）；
- ARCH-001F 自述"未达收口标准"，与实测一致，属**如实**。

---

## 四、剩余 P0 / P1 / P2

### P0（发布前必须）

| 编号 | 问题 | 状态 |
| --- | --- | --- |
| P0-04 | Agent 勾选待办绕过 attempt 状态机 | 未修复 |
| P0-05 | 同步 push 绕过全部领域校验 | 未修复 |
| P0-06 | MCP `tools/call` 不按 inputSchema 校验 | 未修复 |
| NEW-P0-1 | 全部成果未提交，`package.json` 引用未跟踪文件 → 克隆即坏 | 未处理 |
| NEW-P0-2 | 隐私清洗触发器数量断言被弱化为 `>=49` | 已放宽，未回退 |

### P1

`SC-04b`（`plan_id` 跨页依赖丢失）、`SC-10`（独立日程导出仍红）、
`P0-07` 剩余部分（Drizzle 22/60 表、`schedule_blocks` 少 11 列）、
FTS5 全量重建 + 异常被 `catch {}` 吞掉、旧设备令牌需重新配对（兼容性）、
`docs/archive/` 缺失（历史报告冒充当前实现）、视觉回归零验证、
填充库升级路径未验证。

### P2

`app.ts` 1,802 行 / 128 路由未按领域拆分、`HomeV2Page` 7,927 行、
API 分域 0/9、`types.ts` 4,700 行、CSS `styles/*` 未建立、
客户端 2 组循环、孤立模块 23 个、`output/` 32 文件未入 `.gitignore`、
6 篇架构文档缺失。

---

## 五、是否建议发布新版本

### 结论：**不建议发布。**

依据（按严重度）：

1. **不可复现**：零提交 + `package.json` 引用未跟踪文件。克隆即 `test:unit` 失败。
   任何发布产物都无法由仓库状态重建。
2. **3 项原始 P0 未修复**（P0-04/05/06）——全部是"服务端校验收口"。
   这意味着：Agent 可绕过状态机改尝试状态；同步 push 可写入未经领域校验的数据；
   MCP 可把类型错误静默转成垃圾数据。这三项直接影响数据完整性。
3. **2 项缺陷仍红**（SC-04b 丢 `plan_id`、SC-10 独立日程导出丢字段）。
4. **隐私护栏断言被弱化**（`>=49`），且已随基线上调。
5. **视觉与桌面端零验证**：`HomeV2Page`/`MemoriesV2Page`/`api.ts` 均被改动，
   没有任何截图或真实浏览器/Electron 运行证据；会话状态所有权被重构
   （`setTurns` 语义改变）仅由逻辑测试覆盖。

可以发布的前提（全部满足才考虑）：
提交全部工作 → 修复 P0-04/05/06 → 回退断言弱化 → 补视觉回归与 Electron 冒烟 →
验证填充库升级路径。

值得肯定的是：**Vault 锁组（P0-01/02/03）与记忆/网络授权组（P0-08、SC-06b、SC-07）
的修复质量高**，有先红后绿的真实回归，且测试确实在隔离环境中运行（我独立跑通 520 项）。

---

## 六、下一轮最值得投入的三个方向

### 1. 把"服务端校验收口"真正做掉（P0-04/05/06）——收益最高

这三项同源：**写入口缺少统一的领域校验层**。
建议一次性引入 `assertSyncRow(entityType, data)` / `assertAttemptTransition(from,to,ctx)` /
`validateToolArgs(schema, args)` 三个小函数，分别接到
`applyClientPush`、`agentToggleTodayTodo`、`executeMcpToolCall`。
它们正是 `docs/architecture` 里已经描述但未落地的部分，成本可控、收益直接（补 3 个 P0）。

### 2. 建立"仓库可复现性"门禁——否则前面所有工作都是私有的

- 立即提交（含 `scripts/arch/`、`tests/arch001/`、`docs/`、迁移、新模块）；
- 加一条 CI：**在干净 clone 上跑 `npm ci && npm run typecheck:all && npm run test:unit`**；
- 清理根目录过程产物；`output/` 入 `.gitignore`。
没有这条，任何"架构治理"都无法被外部评审或长期维护。

### 3. 回退护栏弱化 + 补视觉/桌面验证

- 恢复隐私触发器"精确数量"断言（或改为"每个已知触发器必须存在且非空壳"，比 `>=49` 更严）；
- 棘轮对已增长文件保持"只降"（不回填增量为新基线）；
- 用 Playwright/Puppeteer 建立 11 项基线截图（深浅主题 × 窄/宽屏）+ Electron 启动冒烟。
因为本轮改动面最大的恰恰是**前端会话状态所有权**，而它目前**完全没有视觉证据**。

---

## 附：本次审计中我自己的一个更正

初测时我用 `Measure-Object -Line` 统计行数，得到"HomeV2Page 增长 173 行"的错误结论；
改用统一算法（`split('\n')` + 尾换行处理）后确认报告数字（8,035→7,927，−108）**属实**。
记录在此以示审计自身也需可复核。

---

# 第二轮补证（原「尚未验证」项逐条落地）

## 补-1 【已验证】填充库升级路径（原审查项 11 由「未验证」升级为「通过」）

构造真实升级场景：把迁移集限制在 0031，初始化一个**有数据**的库
（capture / attempt / 已确认日记 + `ai_draft_json` + 修订），再用完整迁移集重新打开。

```
升级前: migrations=33  caps=1 atts=1  正文="用户确认正文" 反思="手写反思"
升级后: migrations=35  caps=1 atts=1  正文="用户确认正文" 反思="手写反思"
判定: 迁移 33→35 | 数据保留 true | sync_pending_refs 建表 true
```

**结论：0032 / 0033 是纯增量迁移，对已填充的旧库可安全应用，无数据丢失。**

## 补-2 【已验证】升级后隐私触发器对「遗留数据」生效

这是 0032 最容易被忽略的风险点：触发器只对**新建库**有效是不够的，
必须对升级前既有数据同样生效。实测（升级完成后删除来源念头）：

```
来源摘录置空: true    source_status: deleted
草稿/修订仍含秘文: false
用户确认正文保留: true   手写反思保留: true
结论: 升级后触发器对遗留数据生效 ✅
```

**结论：要求 2「删除隐私是否仍存在数据丢失」在升级路径上也不成立——清除到位且不误伤用户内容。**

## 补-3 【已验证】测试未被删除 / 跳过 / 空断言

| 检查 | 结果 |
| --- | --- |
| `.skip(` / `.only(` / `test.todo(` | **0 处** |
| `assert.ok(true)` / `expect(true)` 恒真断言 | **0 处** |
| 空的 `catch {}` 吞掉失败 | **0 处** |
| 被删除的已跟踪测试（git 状态 `D`） | **0 个** |
| 被修改的已跟踪测试 | 仅 2 个（`agent001` 加 `withDb` 包裹、`sync001` 令牌补 `sync`），断言文本未改 |

## 补-4 【新发现】三处宽松断言（latent，暂未造成漏检）

| 位置 | 断言 | 实际值 | 风险 |
| --- | --- | --- | --- |
| `safetyInvariants.test.ts:240` | `triggers.length >= 49` | 58 | **已弱化**：删 9 个隐私触发器仍通过（基线可自动重生成） |
| `webAndMcpServer.test.ts:844` | `tools.length >= 14` | **17** | 工具减到 14 不会失败（本轮未发生，属隐患） |
| `safetyInvariants.test.ts:450-452` | `datasets.length > 0` | — | 导出面可被削减而不报警 |

## 补-5 【已验证】文档所述命令与路径全部真实存在

`package.json` 中确认存在：`typecheck:all`、`test:unit`、`check:architecture`、
`test:arch001`、`test:arch001:pending`、`build:release-candidate`、`verify:core`、
`serve`、`dev`、`build:desktop`、`arch:db`、`arch:contract`。
`OVERVIEW.md` / `SYNC.md` 声明的 9 条模块路径**全部存在**。

> 说明：我的一次自动化检查因 PowerShell 中文编码导致 JSON 解析失败，误报「全部缺失」；
> 直接读取原始输出后确认**全部存在**。此为审计工具侧错误，已更正。

## 补证后的验收项状态变化

| 审查项 | 第一轮 | 第二轮（补证后） |
| --- | --- | --- |
| 11. 旧数据库/旧协议兼容 | ⚠️ 部分/未验证 | **✅ 迁移与触发器已验证通过**；仅「旧设备令牌需重新配对」为**有意的不兼容**（已在报告声明） |
| 12. 测试删除/跳过/弱化 | ⚠️ 见三-2 | **✅ 无删除、无跳过、无空断言**；发现 3 处宽松断言（1 处已弱化、2 处隐患） |
| 13. 文档与实际一致 | ⚠️ | **✅ 命令与路径全部有效**；不实之处仅在报告正文的完成度表述 |

## 未验证项（第二轮后仍然无法验证）

| # | 项目 | 原因 |
| --- | --- | --- |
| 1 | 视觉回归（11 项截图） | 无浏览器自动化运行时（仅 `puppeteer-core`，无 Chromium） |
| 2 | 真实 Electron 桌面启动 | 无 Electron 运行环境 |
| 3 | Python 验收入口 `npm run verify` | 未执行 |
| 4 | 多设备真机同步 | 仅合成 harness |
| 5 | 大库 FTS 重建性能 | 无基准测试 |
| 6 | Hob 插件安装流程 | 未执行 |
| 7 | Windows 中文/空格路径打包安装 | 仅路径解析层覆盖 |

**结论不变：决策依据未因补证而反转。**
补证使「数据安全与迁移兼容」的可信度**上升**（升级路径 + 遗留数据触发器均实测通过），
但不改变三条阻断理由：**成果未提交（克隆即坏）、3 项原始 P0 未修、前端/桌面零运行验证**。
