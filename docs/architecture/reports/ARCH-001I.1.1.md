# SHINIAN-ARCH-001I.1.1 · 同步冲突原子提交与远端删除竞争阻断补验报告

> 范围：仅针对 ARCH-001I.1 独立复查（审查包 `ARCH-001I1-review-1601`，原候选快照 8 项中 5 项失败）暴露的两项阻断性根因。
>
> 约束：暂缓 I.2（离线多步转换、超 500 条队头阻塞）、暂缓提交/推送/发布；未修改任何已发布迁移或 `docs/architecture/baseline/**`；未放宽既有断言或删除 pending；未触碰真实用户库、真实 Vault 或真实密钥。
>
> **冻结原则**：本报告落盘后即冻结最终候选树；最终候选树号、两轮独立 `repro-i1.mjs` 原始快照与全部门禁退出码均存放于树外证据目录 `output/arch-001i11/`（受 `.gitignore` 忽略，避免自引用循环）。

---

## 1. 改动路径清单（ARCH-001I.1.1 增量）

| 路径 | 角色与变更摘要 |
|---|---|
| `src/core/syncEchoPolicy.ts` | 新增纯策略函数 `classifyPushUpsertAgainstMissingRemote`，在零 DB 依赖层区分合法首次创建、空库首次同步、服务端明确删除墓碑（`conflict-remote-deleted`）与历史已压缩/证据不足（`conflict-insufficient-evidence`）；扩展 `buildConflictCopyDocument` 的可选 `conflictKind` 以产出明确冲突摘要（保留未确认纯 AI 日记草稿零正文副本红线）。 |
| `src/db/syncBaselines.ts` | 新增 `readRemoteEntityChangelogStatus`（利用既有索引 `idx_sync_changelog_entity` 查实体最新日志，并基于 `sqlite_sequence` 检测 `sync_changelog` 压缩缺口）、`persistSyncRunState` 与 `settleAckedPushBaselinesInTx`；重构 `applyPullPageInGuard` 使其在 `guard=1` 阶段仅应用远端业务行并延迟返回 `deferredBaselines` / `resolvedSeqEntries`，由外层单事务在 `guard=0` 后原子落盘。 |
| `src/db/syncPushCommit.ts` | **新增** Push 回包单事务双段协调器（db 层，零反向依赖 `server`、不直接写 `attempts` 表）：统一排序冲突（非删除父→子，`remote-deleted` 子→父）、先快照实时本地行、防父删级联丢脏子实践、在 `guard=0` 后同事务原子写入冲突副本/冲突记录/确认基线与推送游标，并在事务回滚时仅清理服务端明确回报冲突实体的无效在途凭证。 |
| `src/server/syncEngineService.ts` | 将 `withSyncApplyGuard` 升级为单事务双段原语 `runAtomicSyncTransaction`；Pull 单页与 Push 回包分别在单次 SQLite 事务内原子完成远端落库（`guard=1`）→ 恢复 `guard=0` → 写冲突副本（正常进入 `sync_changelog`）/登记 `sync_conflicts`/写 `sync_entity_baselines`/推进游标 → `refreshChangedFtsDocuments()`（保留 SAVEPOINT 失败可观测语义）；在 `applyClientPush` 服务端事务内接入 `remoteExisting === null` 删除竞争与历史压缩判定；严禁跨 HTTP 持有 SQLite 写事务。 |
| `tests/arch001/scenarios/i1-1-conflict-atomicity.test.ts` | **新增** 12 项隔离回归（A01–A12）：完整迁入 `repro-i1.mjs` 全部 8 个场景（含另开只读连接验证已提交状态、断开重连与双轮幂等重试），并补齐父删级联子实践回滚（A09）、同页多项混合回滚（A10）、冲突登记后双方向游标写失败回滚（A11）及 FTS 失败可观测与修复语义（A12）。 |
| `tests/arch001/scenarios/i1-1-push-delete-competition.test.ts` | **新增** 6 项隔离回归（D01–D06）：Push 竞争父删级联未推子实践（D01）、旧客户端省略 `baseHash` 遇墓碑（D02）、空库首次同步与压缩后合法新建绝不仅凭 `baseRevision > 0` 误判（D03）、历史已压缩证据不足安全保留与明确报告（D04）、响应丢失与删除后重试（D05）及隐私清洗日记遇 `push-delete` 零正文回流（D06）。 |
| `docs/architecture/reports/ARCH-001I.1.1.md` | 本补验报告（冻结前落盘，不含自引用树号）。 |
| `.gitignore` | 新增忽略 `output/arch-001i11/`，确保树外验收证据不进入冻结候选树与源码主干。 |

---

## 2. 两项根因与修复边界说明

### 根因 1：本机冲突处理单事务原子提交
- **原缺陷**：`withSyncApplyGuard` 提交后事务即结束，冲突副本（`captures`）、冲突记录（`sync_conflicts`）和游标（`sync_remote_state`）在事务外依次写入。副本或冲突写入失败时，远端覆盖与确认基线已持久化提交，造成本地未推正文丢失或留下孤立副本且重试无法恢复。
- **修复机制**：
  1. `runAtomicSyncTransaction(inGuard, afterGuard)` 将整页 Pull 或整个 Push 回包的本地落库收口到**单个 SQLite 写事务**（绝不跨 HTTP 持有事务）；
  2. `sync_apply_guard.active = 1` 仅包住远端业务表读写与 `completePendingRefs`；
  3. 同一事务内先恢复 `sync_apply_guard.active = 0`，随后再写冲突副本（保证 `sync_log_captures_ins` 正常将其记入 `sync_changelog` 同步上云）、写 `sync_conflicts`、写 `sync_entity_baselines` 并推进对应游标；
  4. 事务末尾调用 `refreshChangedFtsDocuments()`（内层使用 SQLite `SAVEPOINT`）：外层业务/副本/冲突/游标任一步失败均整批回滚（`local` 恢复原值、0 孤立副本、0 孤立冲突、基线与双游标不动、`guard=0`）；若仅 FTS 投影失败则仅回滚内层 SAVEPOINT 并持久化 `search_fts_progress.status='failed'`（不泄露正文，不阻塞业务提交，支持后续增量或重建修复）；
  5. Push 回包事务因本机写入故障回滚后，仅安全清除已被服务端明确回报 `conflicts`（未写入服务端）实体的无效 `pending_push`，保留同批次其他可能已在服务端落库实体的 `pending_push` 凭证。

### 根因 2：远端删除与旧基线更新竞争
- **原缺陷**：Pull 后、Push 进入实际写入前若对端删除了记录，`applyClientPush` 见 `remoteExisting === null` 直接走 `upsertEntityRaw`，将旧基线更新当新建插入，导致原 ID 在远端静默复活。
- **修复机制**（全部判断与写入在 `applyClientPush` 同一服务端 SQLite 事务内完成）：
  1. **确凿删除墓碑（`latestLog.op === 'delete'`）**：当客户端携带旧版本信号（非空 `baseHash`、`baseRevision > 0` 或省略基线的旧客户端 `revision > 1`）时，拒绝复活原 ID，返回 `kind: 'remote-deleted'`（`remoteData: null`）；客户端在单事务内删本地原 ID、保全未推正文为冲突副本（若为父 `capture` 同时捕捞未推脏子 `attempt`）并登记 `acked_op='delete'`，收敛形态与 `pull-delete` 对称。
  2. **历史已压缩 / 证据不足（`remoteExisting === null` 且无 `delete` 墓碑）**：若客户端持有针对当前服务器的持久化 `baseHash`，或服务端曾存在该实体日志，或服务端 `sync_changelog` 已发生压缩（`sqlite_sequence` 与现存行数/最小 `seq` 出现缺口）且旧客户端携带 `baseRevision > 0`，服务端绝不静默复活原 ID，返回 `kind: 'remote-missing'`；客户端安全保留本地原记录并落盘明确标注“证据不足/缺少删除历史”的冲突与副本。
  3. **严格兼容与非误判边界**：合法新建（`baseRevision=0/null, baseHash=null`，即使历史已压缩）与空库首次同步（服务端无压缩历史、`baseHash=null`，哪怕 `baseRevision > 0`）均正常放行创建，**严禁仅凭 `baseRevision > 0` 判为已删**。
  4. **隐私清洗红线**：服务端拒绝复活时绝不把客户端正文写入业务表、副本、FTS 或 `sync_changelog`；客户端对未确认纯 AI 日记草稿严禁生成含正文冲突副本。

---

## 3. 故障注入点与可复现验收命令

全部 8 个独立复查场景（`pull-control`、`push-control`、`pull-copy`、`push-copy`、`pull-record`、`push-record`、`pull-delete`、`push-delete`）及 10 个扩展场景（A09–A12、D01–D06）的修复前后实测双端数据、冲突记录、副本、确认基线、双游标、独立只读连接、断开重连与双轮重试证据均已固化于树外证据文件 `output/arch-001i11/evidence.json`（及日志目录 `output/arch-001i11/logs/`）。

在隔离候选副本根目录执行的标准可复现验收命令：
```powershell
# 1) 独立原样复测 repro-i1.mjs（连跑两轮，均须 8/8 通过、退出码 0）
Get-Content -Raw -Encoding utf8 -LiteralPath '<审查包路径>/repro-i1.mjs' | node --import tsx --input-type=module
Get-Content -Raw -Encoding utf8 -LiteralPath '<审查包路径>/repro-i1.mjs' | node --import tsx --input-type=module

# 2) 全套项目门禁
npm run typecheck:all
npm run test:unit
npm run check:architecture
npm run test:arch001:pending
npm run check:migrations -- --git-tree <实际候选树号>
npm run build:release-candidate; if ($LASTEXITCODE -eq 0) { npm run verify:core }
npm run build:site
```

---

## 4. 未验证项与后续待办（显式边界）

1. **ARCH-001I.2 暂缓项（本轮有意不混做）**：离线多步状态转换（如 `done → todo → in_progress`）被拒阻塞与超 500 条队头阻塞的逐项确认/持久化隔离/幂等重试/用户解决路径单列 I.2 实施。
2. **真机桌面安装包与真实生产环境**：未执行 `npm run pack:desktop`（Electron 安装包打包）、未在真实用户 Vault / 真实密钥 / 远程公网多设备环境运行同步；全部验证均在合成租户库与本机回环 HTTP 隔离执行。
3. **跨进程真网络断电（kill -9 / 断电级文件系统落盘）**：本轮故障注入使用 SQLite 事务内 `TEMP TRIGGER` 与断开重连（关闭并重新打开 SQLite 连接 + 独立只读连接核验）验证原子提交与崩溃后可见状态，未模拟操作系统级电源中断。
4. **Git 提交/推送/发布**：按指令暂缓，真实暂存区与 `HEAD` 保持未改动。
