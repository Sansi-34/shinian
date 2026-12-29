# ADR 0004 · Agent 的 `sync` 能力必须与 `read/write` 分离，且需显式配对

| 项 | 值 |
| --- | --- |
| 状态 | 已采纳（ARCH-001B B3） |
| 日期 | 2026-12-14 |
| 相关 | `src/server/agentTokenService.ts`、`src/server/syncRoutes.ts`、`src/server/mcpServerRoutes.ts`、迁移 `0030_agent_tokens.sql` |

## 背景

旧实现里，多端同步端点 `/api/agent/v1/sync/*` 复用 Agent 令牌的 `read` / `write` 能力。
后果是一条**实质性的权限边界混用**：

> **一个"帮用户记笔记的 Agent 令牌"，天然等于"一台可以复制整个工作空间的同步设备"。**

这不是理论风险：令牌一旦泄漏，攻击者不需要任何额外权限就能把整库拉走（pull 需要 `read`，
而 `write` 令牌按规则天然包含 `read`）。反过来，普通写作 Agent 也能进同步通道推数据。

## 决策

1. 新增**设备复制能力** `sync`，与内容能力正交：

```ts
export const AGENT_SCOPES = ['read', 'write', 'delete', 'sync'] as const;
export const CONTENT_SCOPES = ['read', 'write', 'delete'];
export const SYNC_SCOPE = 'sync';
```

2. 同步端点**只认 `sync`**（`syncRoutes.ts#requireSyncAgent`）：
   - 无 `sync` → `403 sync_scope_required`（附可执行的重新配对指引）；
   - 有 `sync` 但方向所需**内容能力**不足 → `403 insufficient_scope`
     （`pull` 需 `read`，`push` 需 `write`）⇒ 只读设备令牌能拉不能推。
3. **绝不静默扩权**：既有令牌不会被自动加 `sync`。必须由**人类工作区主人**调用
   `POST /api/settings/agent-tokens/:id/pair-sync`（`requireHumanOwner` 强制），
   由 `pairSyncDevice()` 幂等地追加 `sync`。
4. 旧设备令牌想继续同步 ⇒ **必须重新配对一次**（有意的不兼容）。

## 后果

**正面**

- 「写作 Agent」与「同步设备」成为两种可区分的身份；泄漏一台设备的令牌不再等于泄漏"可以改笔记"的权限。
- 权限收敛是**显式动作**，可审计（`recordAgentAudit` 记 `denied` 与原因）。
- Agent 完全进不了"管理令牌"的面板：`requireHumanOwner` 在 `req.agentToken` 存在时直接拒绝。

**负面 / 代价**

- **破坏了兼容性**：旧设备令牌升级后同步会 403，用户必须重新配对。
  `INDEPENDENT-AUDIT-001A-F.md` 审查项 11 已把它登记为"有意的不兼容"（fixture 也已改）。
- 组合判定更复杂：`sync` + 内容能力两个维度都要过，出错时的错误码要能指导用户（
  所以两个 403 的文案不同）。
- 端点与文档必须同步更新，否则集成方会拿 `write` 令牌打同步端口然后困惑。

## 替代方案（均未采纳）

| 方案 | 为什么不选 |
| --- | --- |
| 保留 `write` 兼容同步，只加日志告警 | 权限边界仍然混用；告警不等于阻止 |
| 让旧令牌"首次同步时自动升级为 sync" | 静默扩权，恰恰是本次要消除的模式 |
| 用独立的一类主体（设备证书/密钥对）替代令牌 | 需要新的密钥分发与轮换机制，成本远超本阶段；且会与既有令牌面板分裂 |
| 只靠"同步开关"（`allowLocal` / `enabled`）限制 | 那是**本机**行为开关，管不住"别的设备拿令牌来拉" |

## 证据

- `src/server/agentTokenService.ts`：`AGENT_SCOPES` / `CONTENT_SCOPES` / `SYNC_SCOPE`（`:25-31`）、
  `pairSyncDevice()`（`:242`，幂等、禁吊吊销令牌、不静默）。
- `src/server/syncRoutes.ts#requireSyncAgent`（`:50`）：先判 `sync`，再判内容方向，两处都记 `denied` 审计。
- `src/server/mcpServerRoutes.ts#requireHumanOwner`（`:64`）：`req.agentToken` 存在或者无人类会话 → 拒。
- 回归：`tests/arch001/scenarios/b3-agent-sync-scope.test.ts`（B3-01…B3-08）、
  `s05-agent-scope-isolation.test.ts`；`INDEPENDENT-AUDIT-001A-F.md` 审查项 3 判"✅ 真实隔离"。

