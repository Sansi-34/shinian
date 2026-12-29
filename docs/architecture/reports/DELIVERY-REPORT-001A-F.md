# 拾念 SHINIAN · ARCH-001A～001F 交付报告

> 用途：交给外部评审者（GPT / 人类架构师）独立审阅。
> 本报告所有数字均由**实际执行**得出，非估算。凡未验证项均明确标注。
> 项目：Local-first 个人成长桌面软件 ｜ 栈：Electron 45 + React 19 + TS 5.9 + Fastify 5 + SQLite/FTS5
> 基线 commit：`1667c62` ｜ 报告日期：2026-12-14

---

## 0. 一句话结论

**代码质量大体可信（520 项测试独立复跑全绿、迁移升级路径实测无损），
但交付状态不合格：全部成果未提交进 Git，且 3 个原始 P0 缺陷未修复。
当前状态不可复现、不建议发布。**

---

## 1. 任务范围（六个阶段实际要求什么）

| 阶段 | 核心要求 |
| --- | --- |
| 001A | 建立架构护栏：依赖图扫描、六条规则、DB/迁移基线、安全不变量测试、红名单机制 |
| 001B | 修 P0 数据一致性与隐私授权（日记同步、删源隐私、Agent/设备权限、记忆授权、网络策略） |
| 001C | 桌面生命周期与写入资格（失锁封写、恢复失败不重启、启动副作用解耦、IPC 协议、主进程拆解） |
| 001D | 服务端模块化（统一 deleteCapture、路由拆解、解工具授权循环依赖、AI 出站、MCP 能力定义、契约治理） |
| 001E | 前端内部重构（拆 HomeV2Page、保留会话不变量、拆 Memories、api 分域、CSS 治理、视觉回归验证） |
| 001F | 架构收口（同步引擎结构化、FTS 增量、Schema/导出治理、仓库整理、测试脚本整理、贡献者文档） |

---

## 2. 交付物清单

### 2.1 Git 状态（**最重要的事实**）

```
HEAD = 1667c62           ← 与基线相同，零提交
已跟踪改动：25 文件，+1141 / −2516
未跟踪：20 个条目         ← 承载全部新增模块
```

**未跟踪但被 `package.json` 引用的关键路径**：
`scripts/arch/`、`tests/arch001/`、`docs/architecture/`、
`src/server/{app,sync,syncDiaryConflict,domains,ai}/`、`src/client/{features,api}/`、
`desktop/{session,recovery,window,ipc}/`、`drizzle/migrations/0032、0033`。

**后果**：干净克隆后 `npm run test:unit` 因缺少
`scripts/arch/runPendingRegression.mjs`、`tests/arch001/_harness.ts` 等 6 个文件而立即失败。

根目录另残留过程产物：`.home-states.json`、`.menu-body.txt`、`.menu-transformed.txt`。

### 2.2 新增模块（约 4,513 行）

| 路径 | 行数 | 作用 |
| --- | --- | --- |
| `src/server/app.ts` | 1,802 | Fastify 服务工厂（零启动副作用，从 index.ts 拆出） |
| `src/server/domains/captures/deleteCapture.ts` | 175 | 念头删除唯一领域用例（10 类级联 + 单事务 + 统计） |
| `src/server/ai/tools/toolCatalog.ts` | — | 工具目录叶子（切断授权循环依赖） |
| `src/server/ai/tools/capabilities.ts` | — | 统一能力定义（九项字段 + 传输差异解释） |
| `src/server/sync/protocol/entityTypes.ts` | 421 合计 | 同步实体白名单、落库顺序、表映射 |
| `src/server/sync/entities/referencePolicy.ts` | ↑ | 引用策略表（required / deferred / local-only） |
| `src/server/sync/apply/pendingRefs.ts` | ↑ | 待补全引用登记与关系补全 |
| `src/server/syncDiaryConflict.ts` | 150 | 日记自然业务键冲突保全 |
| `src/core/shutdown.ts` | 155 | 统一停机协调器 |
| `desktop/session/vaultSessionController.ts` | 157 | 会话写入资格状态机 |
| `desktop/recovery/maintenanceOutcome.ts` | 142 | 维护四态模型 |
| `desktop/window/applicationMenu.ts` | 170 | 原生菜单（依赖注入） |
| `desktop/ipc/protocolVersion.ts` | 55 | IPC 协议版本 |
| `src/client/features/home/state/turnsPartition.ts` + `useConversationTurns.ts` | 595 合计 | 轮次合并纯函数 + 会话状态 hook |
| `src/client/features/home/commands/planDraftCommands.ts` | ↑ | 计划草案命令统一执行器 |
| `src/client/features/memory/memoryViewModel.ts` | ↑ | 记忆纯视图逻辑 |
| `src/client/api/transport/index.ts` | 195 | 客户端传输层（普通/流式/下载/错误映射/standalone） |
| `src/client/api/domains.ts` | 132 | 九领域可核对基线 |

### 2.3 新增迁移

| 迁移 | 作用 |
| --- | --- |
| `0032_diary_derived_privacy_scrub.sql` | 8 个派生副本清洗触发器 + 1 个 FTS 摘除触发器 |
| `0033_sync_pending_refs.sql` | `sync_pending_refs` 表 + 2 索引（纯增表） |

### 2.4 文档

已写：`OVERVIEW.md`、`TESTING.md`、`SYNC.md`、`FINAL-AUDIT.md`、
各阶段报告 `ARCH-001A…001F.md`、`ARCH-001E-css-analysis.md`、`INDEPENDENT-AUDIT-001A-F.md`。
**未写**：`CONTRIBUTING.md`、`DATABASE.md`、`RUNTIME.md`、`AI-SECURITY.md`、
`AGENT-INTEGRATION.md`、`decisions/`、`archive/`。

---

## 3. 验证证据（全部实际执行）

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck:all` | **EXIT=0**（client / desktop / core 三工程） |
| `npm run test:unit` | **520 pass / 0 fail / 0 skipped / 0 todo** |
| `npm run check:architecture` | **EXIT=0**（六条规则全绿） |
| `npm run build:release-candidate` | **EXIT=0**（96 文件 Core 指纹一致） |
| `npm run verify:core` | **EXIT=0**（`badSpecifiers: 0`） |

分套件实测：`arch001` 142 ／ `sync` 5 ／ `diary` 10 ／ `agent:mcp` 10 ／
`boot003d` 133 ／ `memory001` 192。

### 独立补做的验证（评审者最该看这部分）

**A. 全新隔离库迁移回放**：35 个迁移全部应用成功，含 0032/0033。

**B. 填充库升级路径**（把迁移集限制在 0031 → 写入数据 → 用完整集打开）：

```
升级前: migrations=33  caps=1 atts=1  正文="用户确认正文" 反思="手写反思"
升级后: migrations=35  caps=1 atts=1  正文/反思完好  sync_pending_refs 已建表
→ 纯增量迁移，无数据丢失 ✅
```

**C. 升级后隐私触发器对遗留数据是否生效**（删除来源念头后）：

```
来源摘录置空 true / source_status=deleted
草稿与修订不再含秘文 true
用户确认正文保留 true / 手写反思保留 true
→ 触发器对升级前数据同样生效 ✅
```

**D. 测试完整性扫描**：`.skip`/`.only`/`todo` **0 处**；恒真断言 **0 处**；
空 `catch {}` **0 处**；被删除的已跟踪测试 **0 个**。

---

## 4. 逐项完成度

### 4.1 P0 级（10 项）

| 编号 | 问题 | 结论 |
| --- | --- | --- |
| P0-01 | 锁把"心跳静默"当"写入者已停止" | ✅ 修复（删回收分支，改 fail-closed + 指引） |
| P0-02 | 锁被接管无上报通道 | ✅ 修复（`onOwnershipLost`） |
| P0-03 | 未干净关库仍释放锁 | ✅ 修复（`&& cleanShutdown`） |
| **P0-04** | **Agent 勾选待办绕过 attempt 状态机** | ❌ **未修复**（`:837` 直接 `UPDATE attempts SET state`） |
| **P0-05** | **同步 push 绕过全部领域校验** | ❌ **未修复**（无 `assertSyncRow` 类校验） |
| **P0-06** | **MCP `tools/call` 不按 inputSchema 校验** | ❌ **未修复**（仍 `String()` 强转） |
| P0-07 | 前后端契约手抄漂移 | ⚠️ 部分（`capabilities.ts` + 契约基线 35.3%；Drizzle 仍 22/60 表） |
| P0-08 | 记忆授权读失败 fail-open | ✅ 修复（四态，读失败/缺上下文均拒绝） |
| P0-09 | 同日不同 UUID 日记被静默删除 | ✅ 修复（双方保全 + 冲突登记） |
| P0-10 | 同步孤儿尝试 | ✅ 修复（`required` → 整行跳过） |

**原始 7 项 P0：修复 3（全部为 Vault 锁组）、部分 1、未修复 3（全部为"校验收口"组）。**

### 4.2 场景回归（SC 组）

通过 16 ／ **仍红 2**（`SC-04b` 丢 `plan_id`、`SC-10` 独立日程导出缺字段）。

### 4.3 其他关键要求

| 要求 | 结论 |
| --- | --- |
| Agent 权限 vs 设备权限隔离 | ✅ `sync` 为独立能力域，不与 read/write 互含 |
| 桌面/Web 联网授权一致 | ✅ Web 不再无条件 `maxLevel=3` |
| 失锁/恢复失败阻止写入 | ✅ 封写 + 停 Core + 禁重启 + 禁 ready（C01–C18） |
| 工具授权循环依赖解除 | ✅ 运行时与类型双向归零 |
| 巨石文件解耦 | ⚠️ 仅 `index.ts→app.ts` 真实拆分；`HomeV2Page` −108(1.3%)、`api.ts` −41；`syncEngineService` **+143**、`main.ts` **+123** |
| 视觉回归验证 | ❌ **完全未做**（无浏览器运行时） |
| 贡献者文档（10 问） | ❌ 覆盖 4/10 |

---

## 5. 架构指标（前后对比）

| 指标 | 基线 001A | 现在 | 判定 |
| --- | --- | --- | --- |
| 模块 / 依赖边 | 359 / 1,363 | 392 / 1,429 | 增长 |
| 跨层违规 / 领域违规 | 0 / 0 | 0 / 0 | 保持 ✅ |
| 运行时循环 | 2 组 | **1 组** | −1 ✅ |
| ≥1000 行文件 | 60 | 59 | −1 |
| 测试用例 | 424 | **520** | +96 ✅ |
| API 契约覆盖 | 未测量 | 97/275 = **35.3%** | 首次可量化 |
| DB 表 / 触发器 / 迁移 | — | 61 / 58 / 35 | — |

巨石文件（统一算法实测）：
`index.ts` 1,896→**72** ｜ `HomeV2Page` 8,035→7,927 ｜ `api.ts` 3,792→3,751 ｜
`syncEngineService` 1,373→**1,516** ｜ `main.ts` 3,867→**3,990** ｜ `vaultManager` 2,499→2,555。

---

## 6. 已知问题（分级）

### 阻断级（发布前必须解决）

1. **零提交，克隆即坏**（见 §2.1）。
2. **P0-04 / P0-05 / P0-06 未修复**——同一根因：写入口缺统一领域校验层。
3. **前端与桌面零运行验证**——本轮改动最大处是 `setTurns` 会话状态所有权语义，
   仅逻辑测试覆盖，无截图、无 Electron 启动。

### 严重

4. **两处护栏被放宽**：
   - `safetyInvariants.test.ts:240` 隐私触发器断言 `== 49` → `>= 49`，且基线可自动重生成；
   - 上帝文件棘轮被**上调**（`main.ts` 3990、`syncEngineService` 1516），未来无法强制收缩。
5. **2 个缺陷仍红**：`SC-04b`、`SC-10`（后者根因未定位）。
6. **Drizzle 只声明 22/60 表**，`schedule_blocks` 少 11 列（正是独立日程字段）。
7. **FTS5 每次同步全量重建**，且失败被 `catch {}` 吞掉。

### 一般

8. 根目录残留过程文件；`output/` 未入 `.gitignore`。
9. 6 篇架构文档缺失；历史报告平铺 `reports/` 未归档，易被误读为当前实现。
10. 遗留 3 处宽松断言（`tools >= 14` 实际 17、`datasets.length > 0` 等）。
11. 客户端仍有 1 组运行时循环、孤立模块 23 个。

---

## 7. 未验证清单（不冒充通过）

| # | 项目 | 原因 |
| --- | --- | --- |
| 1 | 视觉回归 11 项（首页/对话/计划/记忆/日记/图谱/设置/侧栏/深浅色/窄宽屏/切换恢复） | 仅有 `puppeteer-core`，无 Chromium，网络受限 |
| 2 | 真实 Electron 桌面启动 | 无 Electron 运行环境 |
| 3 | `npm run verify`（Python 验收入口） | 未执行 |
| 4 | 多设备真机同步 | 仅合成 harness |
| 5 | 大库 FTS 重建性能 | 无基准测试 |
| 6 | Hob 插件安装流程 | 未执行 |
| 7 | Windows 中文/空格路径打包安装 | 仅路径解析层覆盖 |
| 8 | 旧设备令牌兼容 | **有意的不兼容**：新增 `sync` 能力，需一次性重新配对 |

---

## 8. 复现方式（评审者可自行核验）

```bash
git rev-parse --short HEAD          # 期望 1667c62（即"零提交"证据）
git status --porcelain              # 期望 20 个 ?? 未跟踪条目

npm install
npm run typecheck:all               # 期望 EXIT=0
npm run test:unit                   # 期望 520 pass / 0 fail
npm run check:architecture          # 期望 EXIT=0
npm run build:release-candidate     # 期望 EXIT=0
```

---

## 9. 希望评审者重点判断的问题

1. **P0-01/02/03 的失锁与停机处理**是否真的能阻止双写入者？
   请重点看 `desktop/vaultManager.ts` 的 `decideStaleLockReclaim` 与
   `desktop/main.ts` 的 `lockSafeToRelease`、`handleOwnershipLost`。
2. **P0-09 日记冲突保全**是否可能在某个路径上仍丢数据？
   （`src/server/syncDiaryConflict.ts`、`syncEngineService` 的两遍应用）
3. **0032 触发器的清洗强度与误伤边界**是否恰当？
   （只清 `origin='ai_draft' AND status='draft_generated'` 的正文，其余保留）
4. **`sync_pending_refs` 两遍应用**是否引入新的不一致（如引用被回填到已删除实体）？
5. **`setTurns` 重构**（副作用移出 React 更新器）是否真的消除了 StrictMode 双写？
6. **护栏放宽**（触发器断言、棘轮上调）是否可接受，还是必须回退？
7. 是否认同"**成果未提交**"足以单独构成阻断发布的理由？

---

## 10. 我的判断

- 修复质量：**Vault 锁组与授权组（P0-01/02/03/08、SC-06b、SC-07）质量高**，有先红后绿的真实回归；
- 完成度：**被高估**。ARCH-001B 把 P0-04/05/06 列入自己的范围但未交付，报告未标注；
- 发布建议：**不建议**，直到 §6 三条阻断级问题解决。

评审时请优先相信本报告 §3 的命令输出与 §8 的复现步骤，而不是任何阶段报告的自我评价。
