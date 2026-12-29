# AI 安全边界（AI-SECURITY）

> 一句话：**AI 不能自己决定把什么发出去，也不能自己决定写什么。**
> 每个出站请求都要过"授权 → 声明 → 封条 → 门禁 → 发送前复查"；内部 AI 的工具**没有**正式写入权；
> 任何"读不到授权"的情况一律**拒绝**（fail-closed）。
>
> 本文每条约束都指向真实文件与行号，均为当前工作副本核对（`2026-12-14`）。未验证项见 §7。

---

## 1. 三层结构（先看清谁负责什么）

| 层 | 文件 | 解决什么 |
| --- | --- | --- |
| **联网等级/授权** | `src/core/networkPolicy.ts` | "这个通道是否被用户授权"（L0–L3、逐能力授权、offlineOnly） |
| **出站门禁（内容级）** | `src/server/outboundGuard.ts` | "即将发出去的这段字节，是否与授权/声明/账本一致" |
| **工具风险与授权** | `src/server/toolRegistry.ts`、`src/server/toolAuthorization.ts` | "内部 AI 能调用什么工具、能拿回多少数据" |

⚠️ **命名陷阱（源码明确警示）**：`networkPolicy` 的 `NetworkLevel`（L0 离线 / L1 本机模型 /
L2 远程 BYOK / L3 联网研究）与 `toolRegistry` 的 `RiskLevel`（L0 只读 / L1 草案 / L2 / L3 高风险）
**是两个不同概念，不得互相赋值或比较**。

---

## 2. 出站门禁（`src/server/outboundGuard.ts`）

### 2.1 正常链路

```
buildContext()（contextEngine）
   ├─ grant  ← grantFor() / grantForScene()        授权：场景 / allowMemory / requestId
   └─ ledger ← ledgerFrom()                        账本：sentRefs / memorySent / scene
         ↓（真正序列化之后）
declareOutbound({ system, prompt, declaration, grant, ledger })
   └─ seal = sha256(`${system}\u0000${prompt}`)    封条：把授权绑到具体字节
         ↓（传输层，最接近 fetch 的位置）
assertOutboundGrant(input)                         门禁：重新扫描即将发出的字符串
```

`sealPayload(system, prompt)`（`:505`）就是封条：**授权校验过的字符串必须就是真正发出去的字符串**
（中间任何人再拼一段，封条就对不上）。

### 2.2 门禁到底核对什么（`assertOutboundGrant`，`outboundGuard.ts:562` 起）

拒绝码（`:113-116`）：

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `OUTBOUND_DENIED_MISSING` | `outbound_grant_missing` | 该通道必须带 grant，但没带 |
| `OUTBOUND_DENIED_VIOLATION` | `outbound_grant_violation` | 声明/账本/载荷互不一致 |
| `OUTBOUND_DENIED_MEMORY` | `outbound_memory_denied` | 含记忆派生内容但当前未授权 |

核对项（逐条，来自实现）：

1. 没有 `attestation` → 只有声明也必须有 `grant`（没有 grant 就是 `outbound_grant_missing`）；
2. `ledger.scene` 必须等于 `grant.scene`；
3. `ledger.allowMemory` 必须等于 `grant.allowMemory`；
4. `grant.allowMemory === false` 时，ledger 的 `sentRefs` 里**不得**出现记忆引用；
5. `ledger.memorySent` 必须与 `sentRefs` 中是否含记忆引用一致；
6. `ledger.sentRefs` **不得**包含实际载荷里没有的引用（账本不能多记）；
7. 实际载荷里出现的来源条目**必须**都在 `ledger.sentRefs` 里（账本不能少记）；
8. 载荷里出现个人上下文标记 `shinian.personal-context.v1`（`:119`）或记忆引用 → 必须被 grant 覆盖。

**免检白名单已清空并冻结**（`:554`）：

```ts
export const GRANTLESS_DECLARATION_ALLOWLIST: Readonly<Record<string, readonly OutboundSource[]>> = Object.freeze({});
```

文件注释写得很硬：**严禁重新向本对象添加任何豁免通道；新增出站通道必须自带显式 `grant`。**

### 2.3 发送前复查（`recheckGrantAtSend`，`:848`）

不复用装配时的快照，而是用**当前**授权重判一次：

- 输入：当前 `longTermMemoryEnabled`、本轮 `useMemory`、当前 scene、以及**重新扫描**载荷得到的来源 ref；
- 规则（全部 fail-closed）：
  - 载荷/声明里确实有记忆派生内容而当前不允许记忆 → 抛 `outbound_memory_denied`；
  - 签发时 `grant.allowMemory === true` 但此刻已撤销 → 同样拒绝；
  - **未注入 `currentAuth` 或它返回 `null`** → 含记忆的载荷/声明、或 `grant.allowMemory === true` 一律拒绝；
    纯无记忆载荷放行并如实返回 `rechecked:false, allowMemory:false`；
  - **读不到当前设置**（`readable:false`）→ 含记忆的载荷照样拒绝（按最严）。
- 本文件**零 DB 依赖**（这是它能被纯逻辑单测的前提）：当前授权由
  `src/server/aiProvider.ts` 的 `guardOutbound` 在真正发请求前同步读出后注入。

---

## 3. 联网等级与逐能力授权（`src/core/networkPolicy.ts`）

| 等级 | 含义 |
| --- | --- |
| L0 | 纯离线基础功能（念头/主题/实践/经验/知识浏览/检索/导出）——绝不依赖网络 |
| L1 | 用户配置的**本机**模型（仅回环 `127.0.0.1 / ::1 / localhost`） |
| L2 | 用户授权（BYOK）的**远程**模型端点 |
| L3 | 用户授权的联网研究 / 网页读取 / 第三方 MCP |

能力 → 等级（`NETWORK_LEVEL_OF`，`:57`）：`local-model → 1`、`remote-model → 2`、
`research → 3`、`web-access → 3`、`remote-sync → 3`。

五个**独立授权轴**（`NetworkGrants`，`:66`）：`allowLocalModel / allowRemoteModel / allowResearch /
allowWebAccess / allowRemoteSync`。判定与前端展示读**同一份** `capabilities`（避免"显示=实际"漂移）。

关键设计：

- **`allowRemoteSync` 刻意不计入标量 `maxLevel`**（`:139-148`）：远端同步是正交的独立授权轴，
  否则"关掉联网研究"会把多端同步一起掐死（B5-03 锁死的反例）。
- `offlineOnly`（`SHINIAN_OFFLINE_ONLY=1`）**优先于用户授权**：上限压到 L1，非回环一律
  `desktop_offline_remote_blocked`。
- `authorizeOutbound`（`:248`）的判定顺序是契约：**先判离线拒绝，再判等级/授权拒绝**，
  否则错误码会漂移（model-audit MAJOR-2）。
- 回环地址的所需等级恒为 L1，与调用方声明的能力无关（避免"声明 remote-model 指向 127.0.0.1"被误判）。
- Web 模式同样**尊重用户授权**（B5 修复点）：旧实现无条件 `maxLevel = 3`，即"用户以为关了其实没关"。
- 诚实声明（文件头）：**"本机地址"不等于"该服务不联网"**，L1 只约束目标地址，不构成转发保证。

`L0_OFFLINE_BASELINE`（`:331`）把"基础功能不得依赖外网"固化成可被静态检查引用的清单。

---

## 4. 记忆授权：fail-closed 四态（`src/server/workspaceSettings.ts`）

旧实现把"键不存在 / 读库失败 / 缺租户上下文"统统折叠成 `null`，而
`longTermMemoryEnabled()` 又把 `null` 当"开启" ⇒ **库一坏，用户关掉的长期记忆被自动打开**（P0-08）。

现在显式区分：

```ts
export type SettingReadState =
  | { kind: 'configured'; raw: string }        // 已明确写入 → 按写入值判定
  | { kind: 'unconfigured' }                   // 从未配置 → 按产品默认（记忆默认开启，属设计选择）
  | { kind: 'read-failed'; reason: string }    // 读库失败 → 按拒绝
  | { kind: 'no-tenant-context'; reason }      // 缺租户上下文 → 按拒绝
```

- `isTrustworthy(state)`：**只有** `configured` / `unconfigured` 算可信；
- `readLongTermMemoryState()` 供门禁、诊断、前端统一取值；
- `readWebAccessState()` 同一套语义。

> 注：源码注释写"**五态**"，但类型上只有 **4 个** `kind` 成员（`configured` / `unconfigured` /
> `read-failed` / `no-tenant-context`）。这是注释笔误，**以类型定义为准**（本文按"四态"记录）。

对应验收：`tests/arch001/scenarios/b4-memory-authorization.test.ts`（B4-01…B4-06）、
`s06b-memory-gate-read-failure.test.ts`。`FINAL-AUDIT.md` §8 记录为 ✅。

---

## 5. 内部 AI 零正式写入权（工具风险上限 L1）

`src/server/toolRegistry.ts`：

- 工具声明 `source: 'internal' | 'mcp'` 与 `riskLevel: 'L0' | 'L1' | 'L2' | 'L3'`；
- **只读 L0 工具可直接执行；L1 只生成草案（不落库）；L2/L3 本阶段根本不注册**
  （文件头原话："工具生成的候选草案不获得正式写入权限"）。

`src/server/toolAuthorization.ts`：

| 硬限制 | 值 | 出处 |
| --- | --- | --- |
| 风险上限 | `riskRank(tool.riskLevel) <= riskRank('L1')` 硬过滤（未注册的 L2/L3 永不出现） | `:277-278` |
| 未知风险等级 | 按 **L3** 处理（fail-closed） | `:102-107` |
| 单轮授权有效期 | `TOOL_AUTH_MAX_TTL_MS = 600_000`（10 分钟） | `:93` |
| 单轮调用次数 | `TOOL_AUTH_MAX_CALLS = 8` | `:95` |
| 单轮参数体积 | `TOOL_AUTH_MAX_ARGUMENT_BYTES = 8_000` | `:97` |
| 单轮返回体积 | `TOOL_AUTH_MAX_RESULT_CHARS = 4_000` | `:99` |
| 记忆工具 | `MEMORY_TOOL_IDS = ['internal.search_memories']`；`memoryAccess !== true` 时直接拒绝 | `:85`、`:595` |

外部 MCP 工具另有**两道独立闸门**（默认关闭，必须精确等于 `1` 才打开）：

| 环境变量 | 常量 | 作用 |
| --- | --- | --- |
| `SHINIAN_ALLOW_MCP_EXECUTION` | `MCP_EXECUTION_SWITCH` | 允许**执行**外部 MCP 工具（否则只能配置/连接/发现） |
| `SHINIAN_ALLOW_MCP_WRITE_EXECUTION` | `MCP_WRITE_SWITCH` | 允许外部 MCP 的**写**操作（且必须同时打开上一道） |

---

## 6. 不可破坏的清单（评审红线）

以下每一条都已有回归用例；**削弱任何一条 = 拒绝合并**：

| # | 约束 | 真实位置 | 回归 |
| --- | --- | --- | --- |
| 1 | 出站必须有 grant，且声明=载荷=grant=账本；白名单冻结为空 | `src/server/outboundGuard.ts`（`assertOutboundGrant` / `GRANTLESS_DECLARATION_ALLOWLIST`） | `test_outbound_authorization.py`、`test_p0_01_wiring.py` |
| 2 | 发送前用**当前**授权复查，读不到就拒绝 | `outboundGuard.ts#recheckGrantAtSend` | `test_dynamic_revocation.py`、`b4-*` |
| 3 | 记忆授权 fail-closed（读失败/缺上下文 = 拒绝） | `src/server/workspaceSettings.ts`（`SettingReadState`） | `b4-memory-authorization.test.ts`、`b3-*` |
| 4 | 内部 AI 零正式写入权（L1 上限，L2/L3 不注册） | `toolRegistry.ts`、`toolAuthorization.ts:277` | `d-domains.test.ts`、`test_tool_authorization.py` |
| 5 | 外部 MCP 执行/写默认关闭，双闸门 | `toolAuthorization.ts:55,60` | `test_tools_mcp.py` |
| 6 | 联网等级与逐能力授权（尤其 `remote-sync` 独立轴） | `src/core/networkPolicy.ts` | `b5-network-policy.test.ts`、`s07-offline-policy-parity.test.ts` |
| 7 | 隐私清洗下沉到触发器，不依赖读路径 | `drizzle/migrations/0032_diary_derived_privacy_scrub.sql`（8 个 `derived_scrub_*` + 1 个 `fts_drop_on_diary_body_cleared`） | `b2-deleted-source-privacy.test.ts`、`s02-*` |
| 8 | 删除类审计**不留正文/标题** | `src/server/mcpServerService.ts` 中 `shinian_delete_note` 的审计摘要（检索「按删除审计规范隐去正文与标题」） | `b3-agent-sync-scope.test.ts` 的 B3-07 |
| 9 | 同步 `sync` 能力与内容能力正交、必须显式配对 | `agentTokenService.ts`（`SYNC_SCOPE` / `pairSyncDevice`）、`syncRoutes.ts#requireSyncAgent` | `b3-*`、`s05-agent-scope-isolation.test.ts` |
| 10 | 同步墓碑与待补全引用语义分离（否则删掉的数据会复活） | `sync/apply/pendingRefs.ts`、`0031` / `0033` 迁移 | `tests/sync001`、`s03a/s04a` |
| 11 | Vault 排他锁 / Core 停机确认 / 测试隔离门禁 | `desktop/vaultManager.ts`、`src/core/desktopCoreEntry.ts`、`src/db/dataPaths.ts` | `lockLifecycle` / `stopReleaseGate` / `safetyInvariants` SI-04 |

### 6.1 关于"审计不记正文与标题"的准确说法（别扩大解释）

实测 `src/server/mcpServerService.ts` 的审计摘要：

- **删除**（`shinian_delete_note`）摘要**明确隐去**正文与标题，只留"永久删除一条 X（联动清理 N 条实践…）"；
  B3-07 断言"审计摘要不得包含被删内容的标题/正文片段"，并断言摘要里出现"隐去"字样。
- **其它写/读动作**（新建/更新笔记、创建主题、新增待办、勾选待办、搜索）的 `summary` **会**包含
  标题或查询词的前 40–42 个字符（如 `勾选划去完成「${row.step.slice(0,42)}」`）。

所以准确表述是：**"删除路径不留正文/标题副本"已成立；"所有审计都不记标题"并不成立。**
把它写成后者是夸大。若目标是"全量不记标题"，那是**尚未实现的改造**（本文不假设它已做）。

---

## 7. 本文未验证的内容

| 项 | 原因 |
| --- | --- |
| 真实出站请求的行为（任何一次真的 `fetch` 到模型/研究端点） | `networkPolicy.ts` 文件头自述 `UNVERIFIED`；本轮同样未发起真实出站（无外网凭据/环境） |
| 外部 MCP 服务器真实执行/写入 | 开关默认关闭，未做真机联调 |
| 记忆授权在**真实损坏库**上的表现 | 只有逻辑测试（`b4-*`）覆盖，未构造真实损坏库 |
| 审计表 `agent_audit_logs` 的 500 条滚动裁剪在长期运行下的行为 | 只核对源码（`MAX_AUDIT_ROWS = 500`），未做长跑 |
| 出站门禁对**未来新增通道**的覆盖 | 现在靠"通道必须自带 grant"的纪律 + 冻结的空白名单，没有静态检查保证"新通道一定调了门禁"（本轮未找到这样的闸门） |
