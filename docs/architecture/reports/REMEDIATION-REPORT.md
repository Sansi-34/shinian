# SHINIAN · 独立审查后修复报告（ARCH-001F 补强轮）

| 项 | 值 |
| --- | --- |
| 触发原因 | 对 ARCH-001A～001F 的独立验收审计确认 3 项原始 P0 未修复、成果未入库、2 处护栏被放宽 |
| 本轮性质 | 按审计结论修复，**不新增功能** |
| 前置基线 | `1667c62` → 第一轮提交 `abaf416`（护栏与工具链）→ 本轮 |
| 全量结果 | `typecheck:all` **0** ／ `test:unit` **548 pass / 0 fail / 0 skip** ／ `check:architecture` **0** ／ `build:release-candidate` **0** ／ `verify:core` **0** |

---

## 1. 本轮修复清单

### 1.1 交付阻断项

| 项 | 修复 | 证据 |
| --- | --- | --- |
| 成果未入库、克隆即坏 | 分 4 个提交入库；`package.json` 引用的 `scripts/arch/*`、`tests/arch001/*` 现已跟踪 | 干净 `git clone` 实测：6 个关键文件全部存在、工作树干净 |
| 架构门禁从未进入 CI | `.github/workflows/ci.yml` 新增 `check:architecture` 步骤 | 该步骤本地执行 EXIT=0 |
| `src/core/shutdown.ts` 是死代码 | 接入 `src/server/index.ts`，让 **Web CLI 首次获得信号驱动的优雅停机**（此前 Ctrl+C 不做 WAL checkpoint） | `index.ts:22` 引用；typecheck 0 |
| `docs/archive/` 未建 | 7 份历史阶段报告移入 `docs/archive/` 并标注"不代表当前实现" | 实测存在 |
| 6 篇架构文档缺失 | `CONTRIBUTING.md`、`DATABASE.md`、`RUNTIME.md`、`AI-SECURITY.md`、`AGENT-INTEGRATION.md`、`decisions/`（6 ADR） | 实测存在 |

### 1.2 三项未修复的 P0

| P0 | 修复方式 | 回归用例 |
| --- | --- | --- |
| **P0-04** Agent 勾选待办绕过状态机 | 新建零依赖 `domains/attempts/stateMachine.ts`（**5 态**）；`agentToggleTodayTodo` 接入；非法转换 → 400 + `denied` 审计 | `p0-attempt-mcp.test.ts`（18 项中的 8 项） |
| **P0-05** 同步 push 绕过领域校验 | 新建 `sync/apply/assertSyncRow.ts`（490 行，规则逐条取自真实迁移 CHECK）；落在 `upsertEntityRaw` 之前，逐行跳过 + 原因汇总 | `p0-sync-row-validation.test.ts` 7 项 |
| **P0-06** MCP 不按 inputSchema 校验 | 新建 `ai/tools/toolArgs.ts`（17 个工具 zod 镜像）；`executeMcpToolCall` 入口统一 `safeParse`；**删除全部 `String()` 强转**；失败映射 JSON-RPC `-32602` | 同上（10 项） |

### 1.3 护栏弱化回退

| 项 | 修复 |
| --- | --- |
| 隐私触发器断言 `>= 49` | 恢复**精确 58**（`EXPECTED_TENANT_TRIGGER_COUNT`），并新增前缀驱动的「触发器体不得为空壳」语义断言（SI-05f）。**变异验证**：把 58 改 57 会真实报红 |
| **SI-09a 恒真断言**（审查新发现） | 原代码 `baselineGap` 与 `current` 同源、`added` 恒空——等于没测。改为用 `coreDataTables − json.tables` 现算缺口再比对 |
| SI-09c 仅判非空 | 三份数据集/表清单改为写死清单精确相等 |
| `tools.length >= 14` | 改为精确 **17**，与同文件既有精确断言同口径 |

### 1.4 缺陷关闭

**SC-10（独立日程导出）** —— 根因不是产品缺陷，而是**用例读错字段**：它读 `result.files`，
而 `generateMarkdownVaultExport` 的真实返回是 `{ filename, zip, fileCount, totalBytes, counts }`。
该用例无论产品是否正确都只能失败。001F 的 17 列扩宽其实已生效。

处置：用例重写为**解包真实 ZIP 后断言内容**（比原来更严，原用例连文件是否存在都验不到），
并新增 `SC-10b`（有关联实践的日程同样保留标题）。→ 升级为正式回归，红名单移除。

---

## 2. 本轮新增的审查发现（均已处理或登记）

| # | 发现 | 处置 |
| --- | --- | --- |
| 1 | `attempts.state` 真实是 **5 态**（含 `interrupted`），子任务初版写成 4 态 | 已修正；并加**漂移守卫**测试：直接读 `app.ts` 与 `practiceService.ts` 源码正则比对，再漏就会被拦 |
| 2 | **数据库不能充当白名单**：`attempts.state` 无 CHECK，连 `doing`/`skipped` 都能落库 | 规则改为以代码真源（`app.ts:87` + `practiceService` zod 枚举）为准 |
| 3 | 同步行校验初版误判 `experience_note.understanding_origin`（开放集合，`sampleSeedService` 自己写 `manual`） | 降级为非空文本；同类修正 `attempt.origin`（真实库有 `research_experiment`） |
| 4 | **我自己的判断错误**：我曾认定 `PATCH /api/attempts/:id` 无状态校验并加了代码，实测该路由 **1040 行本就有 `expectEnum(body.state, ...)`**，我加的是冗余死代码，且导致 `app.ts` 超棘轮 | 已撤回，`app.ts` 回到基线 1802 行 |
| 5 | **我自己的文档错误**：`SYNC.md` 称墓碑写 `sync_tombstones` 表——**该表不存在** | 已改正为真实机制：`0031` 的 `sync_log_*_del` 触发器往 `sync_changelog` 写 `op='delete'` |
| 6 | 删除审计只对**删除**隐去正文，创建/更新/勾选/搜索仍含标题或查询词前 40–42 字 | 已在 `AI-SECURITY.md` 写明准确口径，不夸大 |
| 7 | `app.ts#close()` 本身已具备完整有序停机且幂等 → 001C 的 `shutdown.ts` 属"为已满足的需求新增抽象" | 改为接入真正缺停机的 Web CLI 路径，赋予实际作用 |

---

## 3. 仍未解决（如实登记）

| 编号 | 债务 | 严重度 | 说明 |
| --- | --- | --- | --- |
| **P1-NEW-1** | 同步**校验只堵了 push，pull/应用路径仍裸写** | **P1** | 恶意云端仍可经 pull 注入非法行。建议把校验下沉到 `upsertEntityRaw`（一处收敛），届时 `rejected` 需改为诊断收集器 |
| **SC-04b** | 同步丢 `plan_id` | P1 | 唯一 pending 红名单项。需重建 `attempts` 去掉指向本地专属 `plan_versions` 的复合外键；实测被 **2 视图 + 7 触发器 + 8 索引**牵制，属独立 schema 手术 |
| F-FU-4 | FTS5 每次同步全量重建 + 失败被 `catch {}` 吞 | P1 | 未修 |
| F-FU-5 | Drizzle 只声明 22/60 表；`schedule_blocks` 少 11 列、`experience_notes` 少 1 列 | P1 | 已量化未修 |
| F-FU-2/F-FU-3 | `tests/`、`scripts/` 未按目录重组；Hob 桥未收敛单一权威源 | P1 | 未修 |
| 存量债 | `main.ts` 3990 / `syncEngineService` 1516 行高于 001A 基线 | P1 | 按债项管理（只降不升），未静默放宽 |
| E-FU-1 | 视觉回归未自动化 | **P0（验收）** | 无浏览器运行时 |
| — | `attempts.state` 另有 2 处直写（`experienceService.ts:1140`、`planService.ts:249`）未纳入状态机 | P2 | 需 UI E2E 可验证后再启用完整转换规则 |

---

## 4. 验证结果（本轮实测）

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck:all` | **EXIT=0** |
| `npm run test:unit` | **548 pass / 0 fail / 0 skipped**（修复前 520） |
| `npm run test:arch001` | 170 pass / 0 fail |
| `npm run test:arch001:pending` | 1 项预期失败（SC-04b），集合一致 |
| `npm run check:architecture` | **EXIT=0**（397 模块 / 1445 边 / 跨层违规 0 / 运行时循环 1） |
| `npm run build:release-candidate` | **EXIT=0** |
| `npm run verify:core` | **EXIT=0**（`badSpecifiers: 0`） |

**新增测试 28 项**（520 → 548），全部为先红后绿。

---

## 5. 本轮并行执行方式（供复核）

按**文件独占**切分给 4 个并行 agent，避免相互覆盖：

| agent | 独占写作用域 | 产出 |
| --- | --- | --- |
| `p0-mcp-attempt` | `mcpServerService.ts` + 2 新模块 + 1 测试 | P0-04 / P0-06 |
| `p0-sync-validate` | `syncEngineService.ts` + `assertSyncRow.ts` + 1 测试 | P0-05 |
| `harden-assertions` | `safetyInvariants.test.ts` | 护栏加固（含发现恒真断言） |
| `docs-writer` | `docs/**` 新增 + 归档 | 6 篇文档 + 6 ADR + archive |

主控（我）保留：基线刷新、CI 改动、`index.ts`/`SYNC.md` 修正、跨 agent 复核、
全部验收命令的重跑与最终提交。

**并行中发现的两个协作风险**（已在实践中处理）：
1. `harden-assertions` 与两个 P0 agent 都想跑 `arch:map` → 我禁止所有 agent 改基线，由主控统一刷新；
2. 多个 agent 同时改 `src/server/` 导致 `typecheck` 与 `AG-03` 瞬时变红 → 以最终整合后重跑为准。
