# SHINIAN-ARCH-001E · 前端内部架构重构（阶段报告）

| 项 | 值 |
| --- | --- |
| 治理代号 | SHINIAN-ARCH-001 |
| 阶段 | ARCH-001E |
| 上一阶段 | ARCH-001D（494 项绿，已收口） |
| 执行日期 | 2026-12-14 |
| 全量结果 | `typecheck:all` **0** ／ `test:unit` **518 pass / 0 fail** ／ `test:arch001` **140 pass** ／ `check:architecture` **0** ／ `build` **0** ／ `build:release-candidate` **0** ／ `verify:core` **0** |

---

## 0. 本阶段的第一原则与自证

要求明确：「绝对禁止擅自改变视觉设计、产品布局、配色、动效、文案和已有交互」。

因此本阶段的所有改动都遵守一条硬约束：**只移动代码，不改行为**。

具体自证手段：

| 手段 | 覆盖 |
| --- | --- |
| 逐函数「行为等价性」保留（busyAction、成功文案、刷新侧栏与否、`conflictReloadAvailable` 时机） | E08/E09/E10 |
| 纯逻辑抽取后保留原函数名与返回形状（`parseApiError` 委托 `classifyMemoryError`） | E17 |
| CSS **零改动**，并由测试锁定关键文件与 `!important` 数量 | E23/E24 |
| 兼容导出保留（`api.ts` 的 `ApiError` / `resolveApiTransportMode` / `api` 对象） | E19 |
| 首页对外签名不变（`convSnap` / `turns` / `setTurns(prev => …)`） | E07 |

---

## 一、首页功能清单与状态所有权清单（要求：第一步必须建立）

### 1.1 实测基线

| 指标 | 用户给定 | 实测 |
| --- | --- | --- |
| `HomeV2Page.tsx` 文件行数 | ~8,035 | **8,036** |
| 单个组件行数 | ~7,632 | **7,520**（组件自 407 行起） |
| `useState` | 73 | **74** |
| `useEffect` | 19 | **19** |
| API 调用位置 | 77 | **62 处 `api.*` + 8 处裸 `fetch` = 70** |

（"API 调用位置"口径不同：按 `api.` 方法调用计 62，按"任何出站请求点"计 70。）

### 1.2 状态所有权清单（八类，逐类给出唯一权威来源）

| 类别 | 代表状态 | 数量 | **唯一权威来源** | 所有权结论 |
| --- | --- | --- | --- | --- |
| **会话持久化状态** | `convSnap`（turns / conversations / activeConversationId / generating） | 1 个复合对象（≈38 处读） | `conversationStore`（模块级，**背后是 SQLite**） | 已抽出为 `useConversationTurns`，页面只读快照 |
| **页面局部状态** | `extraTurns`、`activeAskId`、`loadingHistory`、`plusMenuOpen`、`modeMenuOpen`、`privacyPopOpen`、`modelPopOpen`、`showScrollBottomBtn` | ≈12 | 本组件 | 保留本地（生命周期 = 页面） |
| **业务领域状态** | `todayOverview`、`captures`、`attempts`、`asks`、`recentPlans`、`pendingPlanDrafts`、`recentExplores`、`allTopics`、`activeTopicState`、`aiSettings`、`modelsData` | ≈13 | **服务端**（页面只缓存投影） | 已有 `loadSidebar` 等编排，本轮未动 |
| **流式生成状态** | `submitting`（26 处写）、`assistAbortRef`、`chatSessionRef`、每轮的 `loading` / `streaming*` | ≈1 + 2 ref + 轮内字段 | **页面内 in-flight 生命周期** | 保留（SSE 语义与取消规则不能跨组件搬） |
| **Vault 级状态** | `vaultId`、`generation`、`workspace` | 3 | 主进程（`useDesktop`） | 只读消费 |
| **服务端权威状态** | 记忆/日记/计划/日程的"真相" | — | SQLite（经 `/api`） | 页面不得自造 |
| **用户临时输入状态** | `input`、`explicitIntent`、`customModelId`、`modelFilter`、`convSearchInput`、`renamingTitle`、`quickTodoText`、各轮 `problemsDraft` 等 | ≈20 | 本组件 | 保留本地 |
| **本地偏好状态** | `useWebForTurn`（`localStorage` `shinian.home-use-web.v1`）、`recentModels`、`useMemoryForTurn` | ≈3 | `localStorage` + 服务端设置双写 | 保留（既有语义：偏好本地、授权看服务端） |

**关键结论**：真正"越界"的只有**会话持久化状态** —— 它已经在 `conversationStore` 里，
但页面用 `setTurns` 在 **React 更新器内部**反写它，导致所有权边界被打破。这正是下一节修复的内容。

### 1.3 功能清单（页面承担的 11 类编排）

| # | 功能 | 主要状态 | 本轮处理 |
| --- | --- | --- | --- |
| 1 | 对话框与草稿恢复 | `input` / `restoredDraftNotice` / `draftStore` | 保留（待抽 `useHomeComposer`） |
| 2 | 模式切换（companion/capture/ask/practice/explore/plan） | `mode`（13 写）/ `explicitIntent` | 保留 |
| 3 | 提及（`@`）与主题选择 | `mentionAnchor` / `mentionLoading` / `mentionActiveIdx` / `activeTopicId` | 保留 |
| 4 | 会话列表与搜索 | `convSnap` / `convSearchInput` / `renaming*` / `confirmDeleteConvId` | 保留 |
| 5 | 持久化会话发送与流式 | `convSnap.generating` / `submitting` | **状态所有权已修复** |
| 6 | 临时轮次（capture/ask/practice/assist/explore） | `extraTurns` + 轮内字段 | **状态所有权已修复** |
| 7 | 计划草案四条命令 | 轮内 `busy` / `draft` / `decisionNote` | **已收敛为单一实现** |
| 8 | 隐私与记忆授权（`useWebForTurn` / `useMemoryForTurn` / `allowHistoryRetrieval`） | 3 个布尔 + 服务端设置 | 保留 |
| 9 | 模型选择 | `aiSettings` / `modelsData` / `recentModels` | 保留（待抽 `useModelSelector`） |
| 10 | 侧栏（今日/最近/主题/资源） | `todayOverview` / 各类列表 | 保留 |
| 11 | 滚动与视觉（贴底、滚动按钮） | `stickToBottomRef` / `prevTurnCountRef` / `showScrollBottomBtn` | 保留（**视觉相关，不动**） |

---

## 二、修复的五个缺陷

### 缺陷 1 + 2：状态更新器内反写外部存储 / 快照覆盖（最高危）

**修复前**（`HomeV2Page.tsx` 原 602–625 行）：

```ts
const setTurns = useCallback((nextOrUpdater) => {
  const currentSnap = getVaultConversationSnapshot(vaultId);   // ① 渲染期抓一次快照
  setExtraTurns((prevExtra) => {
    const prevAll = [...currentSnap.turns, ...prevExtra];      // ② 用旧快照
    const nextAll = typeof nextOrUpdater === 'function' ? nextOrUpdater(prevAll) : nextOrUpdater;
    replaceVaultTurns(vaultId, () => nextCompanions);          // ③ 更新器内写外部 store
    return nextOthers;
  });
}, [vaultId]);
```

三重问题：

| 问题 | 后果 |
| --- | --- |
| ③ 在 React 更新器内部产生副作用 | React 19 StrictMode **双调用更新器** → 外部 store 被写两次；并发渲染下更新器可能被丢弃重放 |
| ① 快照在渲染期捕获 | ①→③ 之间若 store 已更新（流式落库、另一处 `patchVaultTurn`），② 用的是**过期快照** |
| ② 用旧快照拼接 | 结果就是「刚到的消息被旧快照覆盖」——消息凭空消失 |

**修复后**（`src/client/features/home/state/useConversationTurns.ts`）：

```ts
const setTurns = useCallback((nextOrUpdater) => {
  const live = getVaultConversationSnapshot(vaultId);            // ① 实时快照
  const { companions, others } = computeNextTurns(               // ② 纯函数计算
    live.turns, extraTurnsRef.current, nextOrUpdater);
  replaceVaultTurns(vaultId, () => companions);                  // ③ 副作用在更新器之外
  extraTurnsRef.current = others;                                // ④ 同步镜像
  setExtraTurns(others);                                         // ⑤ 传纯值，不传函数
}, [vaultId]);
```

| 关键设计 | 理由 |
| --- | --- |
| `extraTurnsRef` 镜像 | 让 `setTurns` 无需进入更新器就能读到最新局部轮次 |
| 更新器改为**纯值** | 彻底消除「更新器内副作用」，StrictMode 重放安全 |
| **每次**重读实时快照 | 消除快照覆盖（这是缺陷 2 的根因） |
| `replaceVaultTurns(vaultId, () => next)` 是**绝对赋值** | 因此重复计算/重复写入结果一致（幂等），无需额外去抖 |

**幂等性依据（已核对源码）**：`conversationStore.replaceVaultTurns` 实现为
`emit(store, { turns: updater(store.snapshot.turns) })` —— 传入 `() => next` 即完全替换，
不是追加。所以即使同一逻辑状态被算两次、写两次，结果完全一致。

### 缺陷 3：计划草案四条命令重复实现

**修复前**：`reloadPlanTurnDraft` / `savePlanTurnDraft` / `deferPlanTurnDraft` / `rejectPlanTurnDraft`
各自重复同一套六步骨架，**其中错误码翻译与 `revision_conflict` 标记是最容易漏的部分** ——
任何一个新命令忘了翻译，用户就会看到英文 code。

**修复后**：`src/client/features/home/commands/planDraftCommands.ts` 的 `runPlanTurnCommand`：

```
① 标记忙碌(busyAction) → ② 调 API → ③ 合入结果 → ④ 刷新侧栏
                              ↓ 失败
                    ⑤ 翻译错误码 → ⑥ 标记 conflictReloadAvailable（仅 revision_conflict）
```

**行为等价性细节**（刻意保留，未"顺手优化"）：

| 命令 | `busyAction` | 成功文案 | 刷新侧栏 | 进入忙碌时清冲突标记 |
| --- | --- | --- | --- | --- |
| reload | `'save'`（沿用原值，**不是** `'reload'`） | `已载入服务端最新草案（v{n}）。` | 是 | **否**（`resetConflictOnEntry: false`，保持按钮不闪） |
| save | `'save'` | `已保存草案修改。` | 是 | 是 |
| defer | `'defer'` | `草案已暂存，7 天内可在「规划」页继续编辑或确认。` | 是 | 是 |
| reject | `'reject'` | `已拒绝这份规划草案，未创建任何正式计划。` | 是 | 是 |

`defer` 的「先编辑再暂存」语义完整保留（`needsPreSave(dirty)` → `editPlanDraft` → `deferPlanDraft`）。

### 缺陷 4 / 5：页面承担多种业务编排 + JSX 与异步逻辑交错

**本轮改善（诚实说明：部分完成）**：

- 三类编排已离开页面：会话轮次状态（`useConversationTurns`）、轮次合并纯逻辑（`turnsPartition`）、
  计划草案命令（`planDraftCommands`）；
- 但「对话框/提及/模型选择/侧栏」四类编排**仍在页面内**（见 §七 遗留问题）。

---

## 三、MemoriesV2Page 拆解

抽出 `src/client/features/memory/memoryViewModel.ts`（零依赖纯逻辑）：

| 抽出项 | 原本位置 | 价值 |
| --- | --- | --- |
| `classifyMemoryError` | 本地 `parseApiError`（95 行 if 链） | 错误归类可单测；401/403/0/502/503/504/409 各自结论明确 |
| `hasBrokenSource` / `countBrokenSources` | 本地 `hasBrokenSource` | **来源失效判定**可测（三条件：服务端 `missing` / 自身 ref 已删 / 实体来源已删） |
| `isTerminalMemoryStatus` / `canEditMemory` / `canToggleMemoryEnabled` | 本地内联判定 | 终态记忆（`superseded`/`expired`）不可编辑/不可恢复，成为契约 |
| `memoryHeadline` | 本地 | 标题派生规则（48 字截断）可测 |
| `toDateInputValue` / `fromDateInputValue` | 本地 | 记住「23:59:59」这个既有语义不被误改 |

页面侧保留 `parseApiError` **名称与返回形状**，内部委托 `classifyMemoryError` —— 这样两套错误映射不会并行漂移（E17 断言）。

---

## 四、api.ts 与 types.ts 分域

### 已完成：传输层独立

`src/client/api/transport/index.ts`（195 行）成为**唯一**知道"请求怎么发出去"的地方，
并按要求的六类能力划分入口：

| 类别 | 入口 |
| --- | --- |
| 普通请求 | `request<T>()` |
| 流式请求 | `openStream()`（返回原始 `Response`，SSE 细节留给领域） |
| 文件下载 | `downloadFile()`（读 `Content-Disposition`） |
| 错误映射 | `ApiError` + `toApiErrorLike()` |
| 桌面与 Web 共用 | `sameOriginFetchTransport`（同源相对路径，禁止拼 port/baseUrl） |
| standalone 本地体验 | `standaloneTransport`（无后端时读写 localStorage） |

`api.ts` 3750 行（原 3792，−42）通过 `export { ... } from './api/transport'` 保持**全部兼容**。

### 未完成：九个领域文件尚未物理拆分（如实记录）

建立了 `src/client/api/domains.ts` 作为**可核对基线**：九个领域（captures / conversations / diary /
memory / plans / schedule / research / agent / sync）各自的 `target`、`methodPrefixes`、`migrated` 状态。

当前 `migrated: false` 共 9 个 —— **这是诚实的进度 0**，不是"已拆分"。

`domainOfMethod()` 用**方法名前缀规则**自动归类（不是手抄方法清单），
未归类返回 `null` 而不是塞进万能域。E21 断言：一旦某领域声明 `migrated: true`，
其目标文件必须**真实存在**且含预期方法 —— 杜绝虚报。

### types.ts 未动（4700 行）

理由：`types.ts` 是 60+ 个页面的共享契约，任何搬动都会影响全部导入路径；
而要求同时禁止"为了缩短文件而复制类型定义"。因此本轮**零改动**，
建议与领域文件拆分同步进行（每个 `api/<domain>.ts` 只 re-export 自己那部分类型）。

---

## 五、CSS 治理

**本阶段对 CSS 的实际改动：零。**

完整分析见 `docs/architecture/reports/ARCH-001E-css-analysis.md`，核心发现：

> `gz-tokens.css`（139 变量）与 `v2/tokens.css`（140 变量）有 **44 个同名变量取值不同**
> （如 `--paper` 浅 `#f6f4ef` / 深 `#191a1e`，`--sp-1` `2px` / `4px`）。
> 因 `v2/tokens.css` 后导入，深色体系生效。
> **合并、去重或调整导入顺序都会立刻改变整个界面。**

因此建议顺序为：`motion.css`（可先合并）→ `legacy.css` → `reset.css` → `base.css` → `tokens.css`（最后，且需先产出逐变量生效值快照）。

锁定手段（E23/E24）：五个关键样式文件必须存在；`v2/tokens.css` 必须仍含 `:root` 与颜色变量；
全仓 `!important` 总数须 > 0 且 < 400（批删或暴涨都失败）。

---

## 六、验证结果

### 6.1 拆分前后统计

| 文件 | 前 | 后 | 变化 |
| --- | --- | --- | --- |
| `HomeV2Page.tsx` | 8,036 | **7,927** | −109（−1.4%） |
| 　└ 组件本体 | 7,520 | 7,411 | −109 |
| 　└ `useState` | 74 | **72** | −2（会话轮次 2 个状态移入 hook） |
| 　└ `useEffect` | 19 | **18** | −1（订阅/hydrate 迁入 hook） |
| `MemoriesV2Page.tsx` | 2,510 | **2,455** | −55（−2.2%） |
| `api.ts` | 3,792 | **3,750** | −42（−1.1%） |
| `types.ts` | 4,701 | 4,700 | 0（刻意未动） |
| **新增模块** | 0 | **6 个文件 / 922 行** | 见下 |

新增：

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `features/home/state/turnsPartition.ts` | ~115 | 轮次合并纯函数（可测） |
| `features/home/state/useConversationTurns.ts` | ~150 | 会话轮次状态（修两个缺陷） |
| `features/home/commands/planDraftCommands.ts` | ~180 | 计划命令统一执行器 |
| `features/memory/memoryViewModel.ts` | ~215 | 记忆纯视图逻辑 |
| `api/transport/index.ts` | 195 | 传输层（五类能力） |
| `api/domains.ts` | ~130 | 分域基线（可核对） |

**行数不是唯一验收目标**（用户明确要求）：本轮真正的产出是
「2 个高危缺陷被修复且有回归断言」+「1 处四重复实现收敛」+「6 个模块获得独立测试能力」。
首页体量仍是 7,927 行，**离"入口组件只承担页面装配"还有明显距离**（见 §七）。

### 6.2 状态所有权变化

| 状态 | 修复前权威来源 | 修复后权威来源 |
| --- | --- | --- |
| 持久化会话轮次 | `conversationStore`，但**由页面更新器写入**（边界破损） | `conversationStore`，**由 hook 在更新器之外写入**（边界清晰） |
| 局部轮次 `extraTurns` | 页面 `useState`（更新器内读取） | hook 内 `useState` + `useRef` 镜像（可被纯函数消费） |
| 计划草案忙碌/冲突标记 | 四个函数各自维护 | `runPlanTurnCommand` 统一维护 |

### 6.3 视觉回归证据（如实说明范围）

**已执行（自动化）**：

- ✅ `npm run build` EXIT=0；`npm run build:release-candidate` EXIT=0（含 96 文件 Core 指纹校验）
- ✅ CSS 零改动（E23 断言关键文件存在 + 变量仍定义；E24 断言 `!important` 未被批删）
- ✅ 兼容导出全部保留（E19）；首页对外签名不变（E07）
- ✅ 文案逐字保留（E08 断言 `busyAction` 取值；E09/E10 断言成功/失败文案）

**未执行（必须明确）**：

- ❌ **真实浏览器交互与截图对比未执行**。本环境未安装可用的浏览器自动化运行时
  （仓库仅有 `puppeteer-core`，无自带 Chromium，且本阶段网络受限无法下载）。
  因此 §六 要求的「首页/多轮对话/计划草稿/记忆/日记/图谱/设置/侧栏折叠/深浅色/窄宽屏/切换恢复」
  共 11 项截图对比**全部未做**。

**这是本阶段最大的验收缺口**，不能用构建通过替代。准确表述是：
「逻辑层与构建层验证通过，视觉层未验证」。
建议在具备浏览器的环境补做这 11 项基线截图（含深/浅主题、1280/1920/窄屏三种宽度）。

### 6.4 功能回归结果

| 套件 | 结果 |
| --- | --- |
| `npm run typecheck:all` | **EXIT=0** |
| `npm run test:unit` | **518 pass / 0 fail**（001D 基线 494 → 518，+24） |
| `npm run test:arch001` | **140 pass / 0 fail** |
| `npm run test:arch001:pending` | 4 项按清单失败，集合一致 |
| `npm run check:architecture` | **EXIT=0** |
| `npm run build` | **EXIT=0** |
| `npm run build:release-candidate` | **EXIT=0** |
| `npm run verify:core` | **EXIT=0**（`badSpecifiers: 0`，指纹一致） |

新增测试 24 项（E01–E24），全部针对本轮改动：

| 组 | 覆盖 |
| --- | --- |
| E01–E04 | 轮次拆分的顺序不变量、合并顺序、更新器入参、不丢消息 |
| E05–E07 | **缺陷 1/2 的源级回归**（更新器内无副作用、读实时快照、页面已接入且旧实现无残留） |
| E08–E11 | 计划命令去重、成功/冲突路径、`needsPreSave` 语义 |
| E12–E17 | 记忆来源失效、错误归类、终态不可编辑、标题/日期格式、页面已接入 |
| E18–E22 | 传输层独立、兼容导出、九领域基线、进度不可虚报、归类规则 |
| E23–E24 | CSS 未被批量替换 / `!important` 未批删 |

### 6.5 架构闸门拦截记录（正向证据）

`check:architecture` 在本次重构中**真实失败过**：

```
✗ [AC-05b] 新增异常跨领域依赖 7 条
    [client] src/client/api.ts -> src/client/api/transport/index.ts
    [client] src/client/v2/HomeV2Page.tsx -> src/client/features/home/state/useConversationTurns.ts
    [client] src/client/v2/MemoriesV2Page.tsx -> src/client/features/memory/memoryViewModel.ts
    …
```

按治理机制 `npm run arch:map` **显式刷新基线**，并在此登记原因：
这 7 条边是「页面 → 新 feature 模块」的**预期方向**，是本轮架构改造的直接结果。
其中 5 条源于 `domainOf()` 的机械规则（按文件名首词取域），
把 `useConversationTurns` / `turnsPartition` / `planDraftCommands` 识别成了三个"领域"，
属于**规则噪声而非真实耦合** —— 已登记为治理债务（§七 G-FU-1）。

---

## 七、遗留问题

| 编号 | 问题 | 严重度 | 建议 |
| --- | --- | --- | --- |
| **E-FU-1** | **视觉回归未验证**（11 项截图对比全部未做） | **P0** | 在有浏览器的环境补做，并产出基线截图 |
| E-FU-2 | 首页仍 7,927 行；`useHomeComposer` / `useHomeSidebar` / `useConversation` / `ConversationThread` / `turns/*` 均未创建 | P0 | 按 §一 的 11 类编排逐个抽（顺序：composer → 提及 → 模型选择 → 侧栏 → turns/* → thread） |
| E-FU-3 | 9 个 API 领域文件**一个都没拆**（`migrated: false` × 9） | P1 | 按 captures → conversations → memory → plans → … 顺序，每域配类型再导出 |
| E-FU-4 | `types.ts` 4,700 行未动 | P1 | 与 E-FU-3 同步：每域文件只 re-export 自己的类型 |
| E-FU-5 | `MemoriesV2Page` 47 个 `useState` 只抽了纯函数，候选记忆/来源选择器/冲突展示组件未拆 | P1 | 先 `useCandidateMemories` + `useSourceResolver` 两个 hook |
| E-FU-6 | CSS `styles/{reset,tokens,base,legacy,motion}.css` 结构未建立（仅分析） | P1 | 按分析文档顺序，从 `motion.css` 开始 |
| G-FU-1 | `domainOf()` 对 `useXxx` / `xxxCommands` 文件名产生"一文件一领域"噪声 | P2 | 让 `features/**` 归为单一领域，减少虚假跨域边 |
| 001D 遗留 | `app.ts` 1,802 行、契约覆盖率 35.3%、`aiProvider.ts` 未拆 | — | 见 ARCH-001D §九 |

---

## 八、文件清单

### 新增（6 + 2 文档 + 3 测试）

| 文件 | 作用 |
| --- | --- |
| `src/client/features/home/state/turnsPartition.ts` | 轮次合并纯函数 |
| `src/client/features/home/state/useConversationTurns.ts` | 会话轮次状态（修缺陷 1/2） |
| `src/client/features/home/commands/planDraftCommands.ts` | 计划命令统一执行器（修缺陷 3） |
| `src/client/features/memory/memoryViewModel.ts` | 记忆纯视图逻辑 |
| `src/client/api/transport/index.ts` | 传输层（五类能力） |
| `src/client/api/domains.ts` | 九领域可核对基线 |
| `docs/architecture/reports/ARCH-001E-css-analysis.md` | CSS 层叠分析 |
| `tests/arch001/scenarios/{e-home-turns,e-memory-viewmodel,e-api-css}.test.ts` | 24 项验证 |

### 修改（3）

| 文件 | 改动 |
| --- | --- |
| `src/client/v2/HomeV2Page.tsx` | 接入 `useConversationTurns`；四个计划命令改用 `runPlanTurnCommand`；清理 4 个不再使用的 import |
| `src/client/v2/MemoriesV2Page.tsx` | 6 个纯函数改为从 `memoryViewModel` 导入；`parseApiError` 委托 `classifyMemoryError` |
| `src/client/api.ts` | 传输层改为从 `./api/transport` 导入并再导出；`STANDALONE_MODE` → `isStandaloneMode()` |

### 基线更新

`docs/architecture/baseline/{arch-map,arch-ratchet}.json`（显式刷新，原因见 §6.5）。

---

## 九、结论

本阶段完成了三类实质改进：

1. **修复了 2 个静默丢数据的高危缺陷**（更新器内副作用 + 快照覆盖），并留下源级回归断言；
2. **收敛了 1 处四重复实现**（计划草案命令），错误码翻译与冲突标记不再是"每个新命令都得记得写"；
3. **建立了 6 个可独立测试的模块**，把"只能靠点页面确认"的规则（轮次顺序、来源失效、
   错误归类、终态不可编辑、传输模式）变成可执行契约。

同时也必须明确：**视觉层完全没有验证**，首页体量只降了 1.4%，
API 分域进度为 0。这些都在 §七 逐条登记，不掩饰。
