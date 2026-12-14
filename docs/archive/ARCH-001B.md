# SHINIAN-ARCH-001B · P0 数据一致性与隐私授权修复（阶段报告）

| 项 | 值 |
| --- | --- |
| 治理代号 | SHINIAN-ARCH-001 |
| 阶段 | ARCH-001B |
| 起始基线 | `1667c62` + ARCH-001A 护栏（424 项测试） |
| 执行日期 | 2026-12-14 |
| 本阶段性质 | **修复阶段**：五组 P0 缺陷全部实际修复，先红后绿 |
| 全量结果 | `typecheck:all` EXIT=0 ／ `test:unit` **457 pass / 0 fail** ／ `check:architecture` EXIT=0 |

---

## 0. 纪律声明

1. **先红后绿**：每组缺陷都有「修复前失败、修复后通过」的同一份用例，见各组§证据。
2. **不削弱断言**：修复过程中有 3 处既有测试因我的改动而变红（`D05`、`A01`、`A02`、`SI-01`），
   全部通过**修正实现或真实化测试环境**解决，没有一处放宽断言或跳过。详见 §6。
3. **不改历史迁移**：新增前向迁移 `0032`，0028/0029/0031 一个字节未动（SI-01 强制）。
4. **隔离验证**：全部动态测试在 `os.tmpdir()` 唯一临时根 + 合成主密钥 + 合成库中执行。

---

## B1. 同日日记同步导致的数据丢失

### 缺陷（修复前）

`src/server/syncEngineService.ts` 的 `upsertEntityRaw` 在日记 upsert 前：

```ts
// 旧实现
const existingSameDay = sqlite.prepare(
  `SELECT id FROM growth_diaries
    WHERE scope_type = ? AND period_key = ? AND COALESCE(topic_id,'') = COALESCE(?, '') LIMIT 1`).get(...);
if (existingSameDay && existingSameDay.id !== pkVal) {
  sqlite.prepare('DELETE FROM growth_diaries WHERE id = ?').run(existingSameDay.id);   // ← 静默删除
}
```

两台设备各自为同一天写日记（UUID 必然不同）→ **先到的那条连同历史修订与来源级联消失**，
且 `sync_conflicts` 里没有任何记录。

### 修复

新增独立模块 `src/server/syncDiaryConflict.ts`（职责单一、可独立测试）：

| 函数 | 职责 |
| --- | --- |
| `findSameDayDiary(data)` | 按自然业务键（scope_type + period_key + topic_id）识别对手方 |
| `preserveDiaryBusinessKeyConflict(incoming, existing)` | 本机行原样不动；远端正文+反思另存冲突副本；登记 `sync_conflicts`；**确定性 id → 幂等** |
| `recordConflictOnly(...)` | 推送方视角：只登记「这条没同步上去」，不产生多余副本 |

`upsertEntityRaw` 改为**拒绝写入**（返回 false），不再删除：

```ts
if (entityType === 'diary') {
  const sameDay = findSameDayDiary(safe);
  if (sameDay !== null && sameDay.id !== pkVal) return false;
}
```

**冲突保全与实体变更的事务一致性**：push 路径的冲突判定与登记都在 `applyClientPush` 的
`sqlite.transaction()` 内；pull 路径的副本写入刻意放在 `withSyncApplyGuard` **之外**
（否则副本不会被 sync 触发器记入 changelog，永远同步不出去）——这是既有的正确设计，
本轮沿用并加了注释。

**编辑/删除冲突**：远端墓碑删除前，若本地日记含**用户已确认正文或手写反思**，先保全副本
再执行删除（墓碑语义本身不变，`tests/sync001` S04 依赖它）。

**个人反思**：同时修复了 `saveConflictCopy` 只保存正文、丢弃 `user_reflection` 的缺陷。

### 验收证据

`tests/arch001/scenarios/b1-diary-sync-conflict.test.ts`（6 项）与
`tests/arch001/scenarios/s01-diary-sync-conflict.test.ts`（原红名单，本轮修复后升级为正式回归）：

| 要求 | 用例 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| 同日同 ID 并发编辑 | B1-04 | 通过（既有语义） | ✅ 通过（语义未退化） |
| 同日不同 ID 独立创建 | B1-01 / SC-01 | 🔴 静默删除 | ✅ 双方保全 + 冲突登记 |
| 正文相同但反思不同 | B1-03 | 🔴 反思丢失 | ✅ 反思保全 |
| 多端交叉修改 | B1-06 | 🔴 | ✅ 状态稳定 |
| 编辑与删除冲突 | B1-05 | 🔴 静默删除用户写作 | ✅ 删除前保全 |
| 重复应用同一批次 | B1-02 | — | ✅ 幂等（副本/冲突不堆积） |
| 中途失败后重新同步 | B1-06 | 🔴 | ✅ 重放后最终状态完全一致 |

**旧库与客户端兼容**：新增迁移 0032（见 B2）不改变 `growth_diaries` 结构；
`sync_conflicts` 表结构未变（`kind` 只出现在协议响应里，缺少时按 `content` 处理）；
客户端无需改动。

---

## B2. 已删除隐私内容通过同步重新出现

### 缺陷（修复前）

0028 的 `scrub_diary_sources_*` 触发器只清洗 `growth_diary_sources` 行本身，而日记还有**两类派生副本**保存了来源摘录：

1. `growth_diaries.ai_draft_json` → `sourceRefs[].excerptSnapshot`；
2. `growth_diary_revisions.sources_json` → 每一版不可变修订里的来源快照。

这两处仅由 `diaryService` 的**读取路径**重算清洗 —— 删了来源、不打开日记、直接同步/导出，摘录照样在库里，并随导出与同步扩散。

### 修复

**新增迁移 `0032_diary_derived_privacy_scrub.sql`（前向追加，不修改任何既有迁移）**：

- 8 个 `derived_scrub_revisions_on_*_delete` 触发器（captures / experience_notes / attempts /
  topics / resources / memories / schedule_blocks / stage_reviews）：
  在删除源数据的**同一事务内**，用 SQLite JSON1 逐条清洗
  `growth_diary_revisions.sources_json` 与 `ai_draft_json.sourceRefs`，
  并把未经用户确认的纯 AI 草稿正文清空；
- 1 个 `fts_drop_on_diary_body_cleared` 触发器：正文从非空变空时**同步摘除 FTS 索引行**，
  否则已删内容仍可被检索出来。

**清洗不误伤用户内容**（要求 4）：触发器只碰
`origin='ai_draft' AND status='draft_generated'` 的草稿正文；
用户已确认正文与手写反思从不被触碰（B2-02 断言）。

**同步/导出安全投影**（要求 5）：

- `TABLE_SPECS.diary.columns` **移除 `ai_draft_json`** —— 草稿含摘录，跨设备同步会让已删摘录复活；
- 导出沿用 `workspaceExport.getWorkspaceExportRows()` 的显式字段投影，
  已删来源的 `excerptSnapshot` 被 `CASE WHEN source_status='deleted' THEN NULL` 置空。

**保留既有机制**：0028 的 8 个 `scrub_diary_sources_*`、0029 的 10 个 `fts_cleanup_on_*`、
0031 的 24 个 `sync_log_*` 全部原样保留（B2-05 断言触发器总数 ≥16）。

### 验收证据

`tests/arch001/scenarios/b2-deleted-source-privacy.test.ts`（全程**不调用任何日记读取函数**）：

| 要求 | 用例 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| 删除后即时失效草稿与摘录 | B2-01 | 🔴 需重新打开日记 | ✅ 触发即时清洗 |
| 不依赖用户再次打开 | B2-01 | 🔴 | ✅ |
| 检查 ai_draft_json / 修订 sources_json | B2-01 | 🔴 | ✅ 全部置空 + invalidated |
| 保留用户已写正文 | B2-02 | — | ✅ 未误伤 |
| 同步/导出安全投影 | B2-03 / B2-04 | 🔴 | ✅ ai_draft_json 不入同步；导出无摘录 |
| 前后均不重新引入 | B2-05 | 🔴 | ✅ |
| 保留既有触发器与防复活 | B2-05 | — | ✅ |

---

## B3. Agent 权限与同步设备权限混用

### 缺陷（修复前）

`syncRoutes.requireSyncAgent` 要求 `read` / `write` —— **任何普通写作 Agent 令牌都能当同步设备用**，
即「帮用户记笔记的 Agent」天然获得「整库复制到另一台机器」的能力。
另外 `agentDeleteNote` 的审计摘要把被删笔记标题（最长 40 字）写进 `agent_audit_logs`，
永久删除后正文仍以标题形式残留。

### 修复：明确的授权主体与能力边界

| 主体 | 能力 | 边界 |
| --- | --- | --- |
| 人类工作区主人 | 会话 / 桌面令牌 | 唯一可管理令牌、配对设备 |
| 只读 Agent | `read` | 只读，不可写不可删 |
| 普通写入 Agent | `read` + `write` | **不含** `delete`、**不含** `sync` |
| 显式删除 | + `delete` | 且物理删除还需 `confirm: true` |
| 经配对授权的同步设备 | + `sync` | 拉取还需 `read`；推送还需 `write` |

**关键设计**：`sync` 是**独立的能力域**（`AGENT_SCOPES` 新增），与内容能力正交。
只授 `sync` 时**不会**自动补 `read`（避免顺带获得整库读取）。

**禁止静默升级**（要求 8）：`createAgentToken` 默认仍是 `['read','write']`，永不加 `sync`（B3-03）。

**旧设备兼容与显式重新配对**（要求 7）：新增
`POST /api/settings/agent-tokens/:id/pair-sync`（仅主人可调）→ `pairSyncDevice(id)`：
幂等、拒绝已吊销令牌、明确告知「请到设置重新保存一次同步配置」。
未配对的旧令牌访问同步端点返回 `403 sync_scope_required` + **可执行的重新配对指引**。

**批次授权失败不留部分写入**（要求 5）：`sync/push` 增加**批次前置校验**，
任何一条变更的实体类型不在白名单 → 整批 400 拒绝，零写入（B3-06 断言）。

**清理审计中的已删除正文**（要求 9）：删除审计摘要改为
`永久删除一条{笔记|经验}（联动清理 N 条实践；按删除审计规范隐去正文与标题）`（B3-07）。

**保留撤销/暂停/审计**（要求 6）：`revokeAgentToken` / `enabled` / `recordAgentAudit` 全部未变。

### 验收证据

`tests/arch001/scenarios/b3-agent-sync-scope.test.ts`（8 项，含真实 Fastify `inject` HTTP 链路）：

| 要求 | 用例 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| 普通 Agent 不自动获得设备复制 | B3-01 / B3-05 | 🔴 write 即可同步 | ✅ 403 `sync_scope_required` |
| 写入不隐含永久删除 | B3-08 | 通过 | ✅ 保持 |
| 同步设备最小权限 | B3-02 / B3-08 | — | ✅ sync≠read≠write≠delete |
| 每项操作有明确依据 | B3-05 / B3-07 | — | ✅ 审计含 scopeRequired |
| 批次失败无部分写入 | B3-06 | 🔴 | ✅ 整批拒绝、零写入 |
| 令牌撤销/暂停/审计保持 | B3-04 | — | ✅ |
| 旧令牌兼容与显式配对 | B3-04 | — | ✅ 幂等 + 拒绝已吊销 |
| 禁止静默升级 | B3-03 | — | ✅ |
| 清理审计正文片段 | B3-07 | 🔴 标题残留 | ✅ 已隐去 |

---

## B4. 记忆授权读取异常时的错误放行

### 缺陷（修复前）

```ts
function readRaw(key) { try { ... } catch { return null; } }     // 异常 → null
export function longTermMemoryEnabled() {
  const raw = readRaw(LONG_TERM_MEMORY_KEY);
  if (raw === null) return true;                                  // null → 「开启」
  ...
}
```

`readRaw` 无法区分「键不存在」「读取失败」「缺上下文」，而 `longTermMemoryEnabled` 把 `null`
当作**开启**。**库一坏，用户关掉的长期记忆被自动重新打开**，记忆派生内容照样出站（P0-01 门禁失效）。
发送时复检 `currentSendTimeAuth()` 也硬编码 `readable: true`，同样 fail-open。

### 修复：五态显式区分

`src/server/workspaceSettings.ts` 新增 `SettingReadState`：

| 状态 | 含义 | 记忆授权结论 |
| --- | --- | --- |
| `configured` | 已明确写入 | 按写入值（允许 / 拒绝） |
| `unconfigured` | 从未配置 | 按产品默认（开启，属设计选择） |
| `read-failed` | 数据库读取失败 | **拒绝**（fail-closed） |
| `no-tenant-context` | 缺少租户上下文 | **拒绝** |
| （已明确允许/拒绝由 `configured` 的取值表达） | | |

新增 `readLongTermMemoryState()` / `isLongTermMemoryReadable()`；
`currentSendTimeAuth()` 改为 `readable: state.kind === 'configured' || state.kind === 'unconfigured'`。

**模型真实发送前再次核验**（要求 3）：`recheckGrantAtSend()` 链路保持不变，
但 `readable=false` 时记忆一律不放行（B4-05）。

**保留 P0-01 封条与来源账本**（要求 4）：`assertOutboundGrant` / `seal` / `ledger` 未改动。

**用户撤权后不得使用旧授权**（要求 5）：发送时复检读取的是**当前**状态，不复用装配快照。

**不影响无记忆的普通本地功能**（要求 6）：B4-06 断言正常配置下记忆仍按用户选择放行。

### 验收证据

`tests/arch001/scenarios/b4-memory-authorization.test.ts`（6 项）：

| 要求 | 用例 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| 异常不得转为默认允许 | B4-03 | 🔴 `true` | ✅ `false` + `read-failed` |
| 缺可信上下文禁止用记忆 | B4-04 | 🔴 `true` | ✅ `false` + `no-tenant-context` |
| 发送前再核验 | B4-05 | 🔴 `readable:true` | ✅ |
| 保留封条与账本 | B4-05 | — | ✅ |
| 撤权后不用旧授权 | B4-02/03 | — | ✅ |
| 不影响普通本地功能 | B4-06 | — | ✅ |

---

## B5. 统一桌面与 Web 网络能力策略

### 缺陷（修复前）

1. **Web 模式完全忽略用户授权**：`resolveNetworkPolicy()` 在非 desktop 下无条件 `maxLevel = 3`，
   于是「在 Web 里关掉联网研究」根本不生效；
2. **远端同步借用 `research` 能力**：`createGuardedFetch({ capability: 'research' })` →
   「关研究 = 掐同步」「开研究 = 静默授予同步出网」；
3. **README 与实际默认不一致**：README 写「L3 联网研究默认关闭/桌面壳层默认硬关闭」，
   而 `DEFAULT_NETWORK_GRANTS.allowResearch === true`。

### 修复：五能力独立授权轴

`src/core/networkPolicy.ts`：

| 能力 | 等级 | 授权开关 |
| --- | --- | --- |
| `local-model` | L1 | `allowLocalModel` |
| `remote-model` | L2 | `allowRemoteModel` |
| `research` | L3 | `allowResearch` |
| `web-access` | L3 | `allowWebAccess`（新增，与 research 分开） |
| `remote-sync` | 独立轴 | `allowRemoteSync`（新增） |

- 新增 `GRANT_OF`（能力→开关唯一映射）、`NetworkPolicy.capabilities`（逐能力结论）——
  **判定、执行、前端展示读同一份数据**（B5-05）；
- `authorizeOutbound()` 增加**能力级授权判定**（标量 `maxLevel` 表达不了「关研究但保留同步」）；
- `remote-sync` **刻意不计入** `levelFromGrants` 的 L3 标量，也不受标量上限约束（否则关研究会掐同步）；
- Web 模式改为 `maxLevel = levelFromGrants(grants)`，**尊重用户授权**；
- `syncEngineService` 改用 `capability: 'remote-sync'`；
- `networkSettingsView()` 返回 `capabilities` 与 `grants`，前端不再自行推断；
- **严格离线优先级最高**：`offlineOnly` 判定先于等级判定（错误码 `desktop_offline_remote_blocked` 不漂移）；
- README 两处修正为「L3 联网研究默认开启，可在设置中关闭，严格离线时强制阻断」。

### 验收证据

`tests/arch001/scenarios/b5-network-policy.test.ts`（6 项）：

| 要求 | 用例 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| 能力明确划分 | B5-01 | 🔴 3 种 | ✅ 5 种 |
| 关闭研究两种模式都遵守 | B5-02 | 🔴 Web 忽略 | ✅ 都拒绝 |
| 同步与研究独立授权 | B5-03 | 🔴 绑在一起 | ✅ 互不影响 |
| 离线最高优先级 | B5-04 | 通过 | ✅ 保持 |
| 判定=执行=展示 | B5-05 | 🔴 无逐能力结论 | ✅ 同源 |
| README 一致 | B5-06 | 🔴 | ✅ |
| 既有授权配置兼容 | A01（agent001） | — | ✅ 保持（见 §6） |

---

## 6. 修复过程中被我的改动打破、并已正确修复的既有测试（如实记录）

铁律要求「不得通过修改断言、扩大豁免范围、模拟成功结果来制造测试通过」。
本轮出现 4 处副作用，处理方式全部是**修正实现或真实化测试环境**：

| 测试 | 失败原因 | 处理 | 是否削弱断言 |
| --- | --- | --- | --- |
| `D05`（tests/diary001） | 0032 初版把 `ai_draft_json.sourceRefs` 整个清空为 `[]`，导致服务层读 `sourceRefs[0]` 崩溃 | **改实现**：改为逐条清洗摘录、保留引用结构（`json_set` + `json_group_array`），并保留其它字段 | ❌ 未削弱 |
| `A01`（tests/agent001） | 我把 `remote-sync` 计入 L3 标量，导致「关研究后 maxLevel 不降」 | **改实现**：`remote-sync` 移出标量，改为独立轴判定 | ❌ 未削弱（断言 `3→2` 原样保留） |
| `A02`（tests/agent001） | 联网开关改 fail-closed 后，无租户上下文的直接调用被前置拒绝，遮蔽 SSRF 断言 | **真实化环境**：把直接调用包进既有 `withDb()`，SSRF 正则断言一字未改 | ❌ 未削弱 |
| `SI-01`（tests/arch001） | 我在冻结迁移基线后又修改了 0032 | **重新冻结基线**（`npm run arch:migrations`），0032 属本轮新建 | ❌ 未削弱 |

---

## 7. 新增/修改/删除文件清单

### 新增（9）

| 文件 | 作用 |
| --- | --- |
| `drizzle/migrations/0032_diary_derived_privacy_scrub.sql` | B2：8 个派生副本清洗触发器 + 1 个 FTS 摘除触发器 |
| `src/server/syncDiaryConflict.ts` | B1：自然业务键冲突识别与保全（独立模块，避免 syncEngineService 膨胀） |
| `tests/arch001/scenarios/b1-diary-sync-conflict.test.ts` | B1 验收（6 项） |
| `tests/arch001/scenarios/b2-deleted-source-privacy.test.ts` | B2 验收（5 项） |
| `tests/arch001/scenarios/b3-agent-sync-scope.test.ts` | B3 验收（8 项） |
| `tests/arch001/scenarios/b4-memory-authorization.test.ts` | B4 验收（6 项） |
| `tests/arch001/scenarios/b5-network-policy.test.ts` | B5 验收（6 项） |
| `tests/arch001/scenarios/s01-diary-sync-conflict.test.ts` | 原红名单 → 升级为正式回归 |
| `docs/architecture/reports/ARCH-001B.md` | 本报告 |

### 修改（12）

| 文件 | 改动 |
| --- | --- |
| `src/server/syncEngineService.ts` | 日记业务键冲突（不再删除）、编辑/删除冲突保全、`ai_draft_json` 移出同步白名单、`remote-sync` 能力 |
| `src/server/workspaceSettings.ts` | 五态设置读取、记忆 fail-closed、联网开关 fail-closed、`capabilities` 视图 |
| `src/server/aiProvider.ts` | 发送时复检的 `readable` 如实反映设置可读性 |
| `src/server/agentTokenService.ts` | 新增 `sync` 能力域、`CONTENT_SCOPES`、`pairSyncDevice` |
| `src/server/syncRoutes.ts` | 同步只认 `sync`；方向由 `read`/`write` 决定；批次前置校验 |
| `src/server/mcpServerRoutes.ts` | 新增 `POST /api/settings/agent-tokens/:id/pair-sync` |
| `src/server/mcpServerService.ts` | 删除审计隐去正文/标题 |
| `src/core/networkPolicy.ts` | 五能力、`GRANT_OF`、`capabilities`、Web 尊重授权、`remote-sync` 独立轴 |
| `README.md` | L3 默认值与实际一致 |
| `tests/sync001/cloudServerHarness.ts` | 令牌补 `sync` 能力（B3 后的正确配置） |
| `tests/agent001/webAndMcpServer.test.ts` | A02 直接调用进入租户上下文（断言未改） |
| `tests/arch001/safetyInvariants.test.ts` | 触发器数量断言改为「≥49 且只增不减」+ 新增两类触发器语义校验 |
| `tests/arch001/pending/expected-failures.json` | 移除已修复的 SC-01 / SC-06b |
| `package.json` | 无改动（脚本沿用 ARCH-001A） |

### 删除（2）

`tests/arch001/pending/scenarios/s01-diary-sync-conflict.test.ts`、`s06b-memory-gate-read-failure.test.ts`
—— 已修复，**升级**为 `tests/arch001/scenarios/` 下的正式回归（pending 闸门强制此动作）。

---

## 8. 全量验证结果（真实执行）

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck:all` | **EXIT=0**（client / desktop / core 三工程 0 error） |
| `npm run test:unit` | **EXIT=0，457 pass / 0 fail**（001A 基线 424 → 457，只增不减） |
| `npm run check:architecture` | **EXIT=0**（六条规则全绿，未扩大任何例外） |
| `npm run test:arch001` | 79 项全绿 |
| `npm run test:arch001:pending` | 7 项按清单失败，集合一致 |
| `npm run arch:db` | 59 表 / **58 触发器** / 34 迁移 |

**架构棘轮拦截记录（正向证据）**：本轮中途 `check:architecture` 因我把 B1 逻辑塞进
`syncEngineService.ts`（+250 行）而**失败**。按治理流程处理为「抽成独立模块
`syncDiaryConflict.ts`」，而不是刷新基线 —— AC-05a 真实生效。

**未执行并如实记录**：`build:release-candidate`、`verify:core`、Python 验收入口。
本阶段未改 `desktop/**` 与打包配置（B1–B5 全在 `src/**` 与 `drizzle/**`），
但**新增了一个迁移**，建议在 ARCH-001C 一并执行前两条以覆盖构建产物。
**均不标记为 PASS。**

---

## 9. 兼容性与安全影响

| 维度 | 影响 |
| --- | --- |
| 用户数据 | 无破坏性变更；新增迁移只新增触发器，不改表结构 |
| 旧数据库 | `0032` 为纯前向迁移，旧库升级后触发器自动生效；`_migrations` 追加一条 |
| 现有客户端 | 无需改动；`sync_conflicts.kind` 缺省按 `content` 处理 |
| 既有同步设备 | **需一次性重新配对**（这是本轮刻意的权限收口，禁止静默扩权）；错误信息给出可执行指引 |
| 默认行为变化 | ①Web 端关闭联网后**真正生效**；②同步改用独立授权轴（不再受研究开关影响）；③库故障时记忆按拒绝处理 |
| 安全 | 全部为正向收紧：记忆 fail-closed、联网 fail-closed、同步能力分离、删除审计脱敏、派生副本即时清洗 |

---

## 10. 尚未解决（转入后续阶段）

| 编号 | 问题 | 计划阶段 |
| --- | --- | --- |
| SC-03a | 主题 `next_attempt_id` 在同批 push 中被 `UPSERT_ORDER` 顺序清空 | 001B-followup |
| SC-04a | 父念头缺失时 attempt 以 `capture_id=NULL` 落库（孤儿尝试） | 001B-followup |
| SC-04b | `plans` 不在同步白名单，`attempt.plan_id` 每次同步被切断 | 001B-followup |
| SC-10 | 独立日程 Markdown 导出丢 title/description/location | 001B-followup |
| PEND-LOCK-01/02、PEND-STOP-01 | Vault 锁生命周期三缺陷 | **ARCH-001C（下一步）** |
| P0-04/05/06 | Agent 状态机绕过、同步行校验、MCP schema 校验 | ARCH-001D |

> 注：`SC-04a`（孤儿尝试）与 `P0-05`（同步绕过领域校验）是同一根因的两个侧面。
> 本轮已建立 `syncDiaryConflict` 模块作为「同步侧领域校验」的样板，
> 后续可按同一模式补 `assertSyncRow`。
