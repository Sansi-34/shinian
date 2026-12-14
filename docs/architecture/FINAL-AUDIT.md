# SHINIAN 最终架构审计（FINAL-AUDIT）

> 扫描时间：2026-12-14 ｜ 扫描命令：`npm run arch:check` / `npm run arch:db` / `npm run arch:contract` / `npm run test:unit` / `npm run check:architecture`
> 对照基线：ARCH-001A（`docs/architecture/baseline/arch-map.json` 初始版本）

---

## 1. 目录结构变化（ARCH-001A → 现在）

### 新增的架构层

| 路径 | 阶段 | 作用 |
| --- | --- | --- |
| `desktop/session/` | 001C | Vault 会话写入资格状态机 |
| `desktop/recovery/` | 001C | 维护操作四态模型 |
| `desktop/window/` | 001C | 原生菜单（deps 注入） |
| `desktop/ipc/` | 001C | IPC 协议版本 |
| `src/core/shutdown.ts` | 001C | 统一停机协调 |
| `src/server/app.ts` | 001C | 服务工厂（零启动副作用） |
| `src/server/domains/captures/` | 001D | 领域用例（删除念头） |
| `src/server/ai/tools/` | 001D | 能力定义 + 工具目录叶子 |
| `src/server/sync/protocol/` | 001F | 同步实体协议常量 |
| `src/server/sync/entities/` | 001F | 引用策略表 |
| `src/server/sync/apply/` | 001F | 待补全引用与关系补全 |
| `src/client/features/home/` | 001E | 首页状态与命令 |
| `src/client/features/memory/` | 001E | 记忆视图逻辑 |
| `src/client/api/transport/` | 001E | 客户端传输层 |

### 未按要求建立（如实登记）

`src/server/sync/{conflicts,cursors,scheduler,transport}/`、
`src/client/api/{captures,conversations,…}.ts`（9 个领域文件）、
`src/client/features/home/{components,turns,hooks,selectors}`、
`styles/{reset,tokens,base,legacy,motion}.css`、
`tests/{unit,integration,contracts,desktop,sync,privacy,e2e,fixtures}/`、
`scripts/{build,ci,maintenance,diagnostics,legacy}/`、
`docs/architecture/{decisions,archive}/` —— **均未创建**。

---

## 2. 巨石文件变化

| 文件 | 001A | 现在 | 变化 |
| --- | --- | --- | --- |
| `src/client/v2/HomeV2Page.tsx` | 8,036 | **7,927** | −109 |
| `src/client/types.ts` | 4,701 | 4,700 | −1 |
| `desktop/main.ts` | 3,867 | **3,990** | **+123** ⚠ |
| `src/client/api.ts` | 3,792 | **3,750** | −42 |
| `desktop/vaultManager.ts` | 2,499 | **2,555** | **+56** ⚠ |
| `src/client/v2/MemoriesV2Page.tsx` | 2,510 | **2,455** | −55 |
| `src/server/index.ts` | 1,896 | **72** | **−1,824** ✅ |
| `src/server/app.ts` | — | 1,802 | 新（从 index.ts 拆出） |
| `src/server/syncEngineService.ts` | 1,373 | **~1,530** | **+157** ⚠ |
| `src/server/mcpServerService.ts` | 1,820 | 1,790 | −30 |

**≥1000 行文件总数：60 → 59**（净减 1）。

`⚠` 标记的四处增长全部源于新增的安全/一致性机制（失锁编排、四态判定、
同步引用策略、两遍应用），已作为存量债务登记，非无意义膨胀。
`syncEngineService` 的增长中包含约 70 行注释解释"为什么不能保留悬空引用"。

---

## 3. 循环依赖变化

| 类别 | 001A | 现在 |
| --- | --- | --- |
| 运行时循环 | 3 组 | **1 组** ✅ |
| 含 type-only 循环 | 3 组 | **2 组** ✅ |

已消除：
- `src/server/{toolAuthorization,toolExecutor,toolRegistry}`（001D，运行时+类型双清零）；
- `src/server/sync/{syncEngineService, referencePolicy}`（001F，抽出 `protocol/entityTypes` 叶子）。

剩余 2 组（均非本阶段范围）：

| 循环 | 说明 |
| --- | --- |
| `src/client/desktop/{status,workspace}.ts` | 客户端状态互引 |
| `src/client/v2/*` 16 页面 + `routePreloader` | 路由预加载环 |

---

## 4. 跨层依赖变化

```
跨层违规 0 / 领域违规 0
领域级依赖边：server=301 / client=797
分层例外：1 条（core → server/app.ts，组合根）
领域方向禁令：2 条，均未违反
产品入口 5 个 / 工具入口 22 个；可达模块 251 / 孤立 23 / 未声明入口候选 2
```

**孤立 23 个 / 未声明入口候选 2 个未处理**（`check:architecture` 在基线内通过，
但这属于"存在但没人用"的代码，建议下一阶段核验）。

---

## 5. API 契约覆盖

| 指标 | 值 |
| --- | --- |
| 真实注册的 `/api/*` 操作 | **275** |
| 有类型化 schema | **97** |
| legacy-untyped | **178** |
| **覆盖率** | **35.3%** |

基线机制：`npm run arch:contract`（真装配枚举，非手抄）。
闸门：`legacy-untyped` 只许减、`typed` 只许增、基线缺失即失败。

**结论：契约治理机制已建立，覆盖率仍低（35.3%），是本项目最大的量化短板之一。**

---

## 6. 数据库结构差异

```
tenant : 60 表 / 58 触发器 / 35 迁移
Drizzle 声明 22 表，差异 2 处，未声明表 37 个
experience_notes : 库有未声明 [verification_status]
schedule_blocks  : 库有未声明 [all_day, category, description, location, plan_id,
                                plan_step_id, protected, recurrence_json, source,
                                title, topic_id]   ← 11 列
```

**这是 requirement 三明确要求核验的两张表，差异已量化但未修复。**

正确做法：补 `src/db/schema.ts` 声明（不产生迁移，因为库结构已是对的），
然后让 `arch:db` 差异归零。登记为 F-FU-5。

另有一处**设计矛盾未修复**：
`attempts(plan_id, plan_revision) REFERENCES plan_versions(plan_id, revision)` ——
参与同步的表对本地专属表设硬外键（导致 SC-04b）。
修复需重建 `attempts`，但被视图 `workspace_node_topics` 阻塞。

---

## 7. 同步一致性结果

| 场景 | 状态 |
| --- | --- |
| 父实体尚未到达（必填父） | ✅ 整行跳过 + 计入 skipped |
| 父实体尚未到达（软引用） | ✅ 写 NULL + 登记待补全 + 第二遍回填 |
| 跨页依赖（`plan_id`） | 🔴 SC-04b 未修复（外键矛盾） |
| 循环关系（`topic ↔ attempt`） | ✅ 两遍应用可处理 |
| 乱序到达 | ✅ 同上 |
| 重复推送 | ✅ 幂等（`sync_pending_refs` 主键冲突即更新；`replaceVaultTurns` 绝对赋值） |
| 离线编辑 | ✅ 沿用既有 changelog |
| 删除墓碑 | ✅ 与待补全引用语义分离（不复活已删数据） |
| 断线重试 | ✅ 幂等 |
| 同步中断 | ✅ 单事务，失败即整体回滚 |
| 未包含在同步范围内的实体 | ✅ `local-only` 引用完全不触碰 |

测试：`tests/sync001` 5 项全绿；`tests/arch001` 142 项全绿。

---

## 8. AI 安全约束验证

| 约束 | 验证方式 | 状态 |
| --- | --- | --- |
| P0-01 出站门禁 `assertOutboundGrant` | 未改动 | ✅ |
| 记忆授权 fail-closed（读失败即拒绝） | B4-01…B4-06 | ✅ |
| 内部 AI 正式业务零直写 | D07/D09（风险上限 L1、无 internal-ai 写入能力） | ✅ |
| 外部 MCP 工具默认 L3 + 查询失败 fail-closed | `toolCatalog` | ✅ |
| 封条 / 账本 / 发送前复查 | 未改动 | ✅ |
| 删除审计不含正文标题 | B3-07 | ✅ |

---

## 9. 桌面生命周期验证

| 场景 | 验证 | 状态 |
| --- | --- | --- |
| 运行期失锁 → 停 Core + 封写 + 记故障 | C01–C04、PEND-LOCK-02 | ✅ |
| 心跳静默不得抢锁 | PEND-LOCK-01 | ✅ |
| 未干净关库不得释放锁 | PEND-STOP-01 | ✅ |
| 恢复未完成 → 禁止重启 Core / 禁止 ready | C06–C09 | ✅ |
| 延迟消息丢弃 | C05 | ✅ |
| 并发关闭安全 | C15 | ✅ |
| 应用级单实例锁 + Vault 排他锁保留 | C24 | ✅ |
| **真实 Electron 端到端启动** | — | ❌ **未验证**（无 Electron 运行环境） |

---

## 10. 测试通过 / 失败 / 跳过

| 命令 | tests | pass | fail | skipped |
| --- | --- | --- | --- | --- |
| `npm run test:unit` | **520** | **520** | **0** | **0** |
| `npm run test:arch001` | 142 | 142 | 0 | 0 |
| `npm run test:arch001:pending` | 2 | 0 | 2（**预期失败**） | 0 |
| `npm run typecheck:all` | — | EXIT=0 | — | — |
| `npm run check:architecture` | — | EXIT=0 | — | — |
| `npm run build:release-candidate` | — | EXIT=0 | — | — |
| `npm run verify:core` | — | EXIT=0（`badSpecifiers: 0`） | — | — |

pending 红名单（2 项，均为**已确认未修复**）：
`SC-04b`、`SC-10`。

---

## 11. 未验证项目（明确列出，不冒充完成）

| # | 未验证项 | 原因 |
| --- | --- | --- |
| 1 | **视觉回归**（首页/对话/计划/记忆/日记/图谱/设置/侧栏/深浅色/窄宽屏） | 无浏览器自动化运行时（仅有 `puppeteer-core`，无自带 Chromium，网络受限） |
| 2 | **真实 Electron 桌面启动** | 无 Electron 运行环境 |
| 3 | **Python 验收入口**（`npm run verify`） | 未执行 |
| 4 | **多设备真实同步** | 只用合成 harness 验证，未跨真机 |
| 5 | **大库性能**（FTS 全量重建的实际耗时） | 未做基准测试 |
| 6 | **Hob 插件实际安装流程** | 未执行 |
| 7 | **Windows 中文/空格路径下的打包安装** | 仅测试层覆盖路径解析 |

---

## 12. 剩余技术债（完整清单）

| 编号 | 债务 | 严重度 | 建议阶段 |
| --- | --- | --- | --- |
| F-FU-1 | `docs/archive/` 未建，历史报告冒充当前实现 | **P0** | 001G |
| E-FU-1 | 视觉回归未自动化 | **P0** | 001G |
| F-FU-6 | SC-04b：重建 attempts + 依赖视图 | P1 | 001G |
| F-FU-7 | SC-10：导出根因未定位 | P1 | 001G |
| F-FU-4 | FTS5 全量重建 + 异常被吞 | P1 | 001G |
| F-FU-5 | Drizzle 只声明 22/60 表；`schedule_blocks` 少 11 列 | P1 | 001G |
| F-FU-2 | `tests/` `scripts/` 目录未重组 | P1 | 001G |
| F-FU-3 | Hob 插件桥未收敛单一权威源 | P1 | 001G |
| F-FU-8 | 6 篇架构文档未写（CONTRIBUTING/RUNTIME/DATABASE/AI-SECURITY/AGENT-INTEGRATION/decisions） | P1 | 001G |
| D-FU-1 | `app.ts` 1,802 行、128 路由，领域目录只落地 captures | P1 | 001G |
| D-FU-2 | 契约覆盖率 35.3% | P1 | 持续 |
| E-FU-2 | 首页 7,927 行；composer/turns/thread 未拆 | P1 | 001G |
| E-FU-3/4 | API 分域 0/9；`types.ts` 4,700 行未动 | P1 | 001G |
| E-FU-5 | 记忆页 47 个 useState，候选/来源/冲突组件未拆 | P1 | 001G |
| E-FU-6 | CSS `styles/*` 结构未建立（44 个同名变量冲突） | P1 | 001G |
| — | 孤立模块 23 个、未声明入口候选 2 个 | P2 | 001G |
| — | 客户端 2 组循环依赖 | P2 | 001G |
| — | `output/` 32 个文件应入 `.gitignore` | P2 | 001G |

---

## 13. 审计结论

**架构健康度（客观）**

| 维度 | 评价 |
| --- | --- |
| 安全红线 | 强 —— 六条架构规则 + 142 项专项，全部可复跑 |
| 数据一致性 | 中 —— 同步 2 个高危缺陷已修，2 个仍红 |
| 模块化程度 | 中 —— 服务端已分层，前端与 `app.ts` 仍是巨石 |
| 契约治理 | 弱 —— 35.3% 覆盖，机制已建 |
| 文档可用性 | 弱 —— 4/10 贡献者问题有答案 |
| 验证完备性 | 中 —— 逻辑/构建层可信，**视觉与桌面端未验证** |

**本阶段（001F）未达"收口完成"标准**：要求的七项中，第一项（同步结构）完成约 70%
（2/3 缺陷修复 + 结构落地），第三项（Schema/导出）只完成量化与部分导出改进，
第四、五、六项基本未动（仅文档 4 篇）。

不得将上述未完成项标记为完成。

---

# 第二轮修订（独立审查 + 修复后，2026-12-14 晚）

> 上文 §11/§12 的部分结论在本轮已被修复，为避免"过期结论冒充当前实现"，逐条更新。
> 凡未在此列出的，仍按上文处理。

## 已关闭项

| 原编号 | 原结论 | 当前状态 | 证据 |
| --- | --- | --- | --- |
| **NEW-P0-1** 成果未提交、克隆即坏 | 阻断级 | **已关闭**：分 4 个提交入库（`abaf416`→`bbd2c0d`），干净 clone 内关键文件全部存在、工作树干净 | `git clone` + `Test-Path` 实测 |
| **NEW-P0-2** 隐私触发器断言弱化为 `>=49` | 阻断级 | **已关闭**：恢复为精确 `58`（`EXPECTED_TENANT_TRIGGER_COUNT`），并新增前缀驱动的"非空壳"语义断言（SI-05f）。变异验证：把 58 改成 57 会真实报红 | `npm run test:arch001` 145 项；变异测试 |
| **SI-09a 恒真断言** | 未发现（本轮审计新发现） | **已修复**：原断言拿集合与它自己比较（`baselineGap` 与 `current` 同源），`added` 恒为空。现改为用 `coreDataTables − json.tables` 现算缺口再比对 | 同上 |
| **SI-09c 仅判非空** | 未发现 | **已修复**：三份数据集/表清单改为写死清单精确相等 | 同上 |
| `tools.length >= 14` 宽松断言 | P2 | **已修复**：改为精确 `17`（`tests/agent001:844`），与同文件既有精确断言同口径 | `npm run test:agent:mcp` 10 项 |
| **SC-10 独立日程导出** | 仍红、根因未定位 | **已关闭**：真因是**用例读错字段**（读 `result.files`，真实返回是 `{filename, zip, ...}`），产品侧 001F 的 17 列扩宽其实已生效。用例重写为解包真实 ZIP 后断言内容，并新增 SC-10b | `s10-standalone-schedule-export.test.ts` 2 项通过 |
| F-FU-1 `docs/archive/` 未建 | P0 | **已关闭**：7 份历史阶段报告已移入 `docs/archive/`，并写明"不代表当前实现" | `docs/archive/` 实测存在 |
| F-FU-8 6 篇架构文档未写 | P1 | **已关闭**：`CONTRIBUTING.md`、`DATABASE.md`、`RUNTIME.md`、`AI-SECURITY.md`、`AGENT-INTEGRATION.md`、`decisions/`（6 个 ADR）已写完 | 实测存在 |
| `sync_tombstones` 描述错误 | 未发现 | **已修复**：该表**不存在**；真实机制是 `0031` 的 `sync_log_*_del` 触发器往 `sync_changelog` 写 `op='delete'`。`SYNC.md` §5 已改正 | 迁移原文 |
| `src/core/shutdown.ts` 是死代码 | 未发现（本轮审计新发现） | **已修复**：此前**无任何生产引用**（仅被自己的测试引用），001C 报告中"统一停机"属虚报。现已接入 `src/server/index.ts`，让 Web CLI 首次获得信号驱动的优雅停机 | `index.ts:22` 引用 + typecheck |
| 架构门禁从未进入 CI | 未发现 | **已修复**：`ci.yml` 新增 `check:architecture` 步骤。此前六条规则只在本地手工执行 | `.github/workflows/ci.yml` |
| P0-04 Agent 勾选绕过状态机 | 未修复 | **已修复**（Agent 路径）；owner HTTP 路径本轮只加了**状态枚举校验**，完整转换规则因缺 UI E2E 未启用 | `p0-attempt-mcp.test.ts` 13 项 |
| P0-05 同步 push 绕过领域校验 | 未修复 | **已修复**：新增 `sync/apply/assertSyncRow.ts` 行校验层 | `p0-sync-row-validation.test.ts` |
| P0-06 MCP 不按 inputSchema 校验 | 未修复 | **已修复**：17 个工具 zod 化，`String()` 强转全部移除 | 同上 |

## 仍未关闭

| 编号 | 债务 | 说明 |
| --- | --- | --- |
| **SC-04b** | 同步丢 `plan_id` | 唯一剩余 pending 红名单项。需重建 `attempts` 去掉指向本地专属 `plan_versions` 的复合外键；实测 `DROP TABLE` 被 2 个视图（`workspace_knowledge_relations`、`workspace_node_topics`）+ 7 触发器 + 8 索引牵制，属独立高风险 schema 手术，登记 ARCH-001G |
| F-FU-4 | FTS5 全量重建 + `catch {}` 吞异常 | 未修 |
| F-FU-5 | Drizzle 只声明 22/60 表；`schedule_blocks` 少 11 列 | 未修（已量化） |
| F-FU-2/F-FU-3 | tests/scripts 目录未重组；Hob 桥未收敛 | 未修 |
| 上帝文件棘轮上调 | `main.ts 3990` / `syncEngineService 1516` 为**存量债务**（只降不升，已按债项而非静默放宽处理） | 需后续收缩 |
| E-FU-1 | 视觉回归未自动化 | 未修（无浏览器运行时） |
| 真实 Electron 启动 / `npm run verify` / 多设备真机 | 未验证 | 环境限制 |

## 独立审查新增的发现（本轮审计产出，供后续跟踪）

1. **`interrupted` 状态在 agent 新建的 `stateMachine.ts` 中缺失**（真实 5 态写成 4 态）——
   已退回修复。教训：状态枚举必须以 `app.ts:88` 与 `practiceService` 的 zod 枚举为准。
2. **`attempts.state` 有 4 处写入路径**，状态机此前只接 1 处（Agent）。
   本轮补了 owner HTTP 的枚举校验；`experienceService.ts:1140` 与 `planService.ts:249` 仍直写，
   需在 UI E2E 可验证后再纳入完整转换规则。
3. **`app.ts#close()` 本身已具备完整有序停机与幂等**，因此 001C 的 `shutdown.ts`
   属于"为已满足的需求新增抽象"；本轮改为接入真正缺停机的 Web CLI 路径，赋予其实际作用。
4. **CI 从未执行架构门禁**，导致六条规则长期无强制力（本轮已补）。
