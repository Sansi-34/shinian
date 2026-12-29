/**
 * SHINIAN-ARCH-001D · 工具目录的**叶子**视图。
 *
 * 为什么需要这个文件：`toolAuthorization.ts` 与 `toolExecutor.ts` 之间原本存在真实运行时环：
 *
 *   toolAuthorization.ts --(availableTools)--> toolExecutor.ts
 *   toolExecutor.ts --(checkToolAuthorization 等)--> toolAuthorization.ts
 *
 * 环本身在 ESM 下能跑，但它把「谁能授权」与「谁能执行」耦合成不可分割的一团：
 * 任何一方想单独测试或单独演进都得拉着另一方，且循环一扩大就会在模块求值顺序上出现
 * 难查的 `undefined` 引用。
 *
 * 解法不是用动态 import 掩盖（那只是把环藏起来），而是把**授权需要的全部信息**
 * （工具 id / 来源 / 风险等级）抽成一个只依赖 `db` 与 `toolRegistry` 的叶子模块。
 * `toolAuthorization` 只依赖这个叶子；`toolExecutor` 依赖 `toolAuthorization`。
 * 依赖从此**单向**：executor → authorization → catalog → registry。
 *
 * 依赖边界（必须保持）：
 *  - 本文件**不得** import `toolExecutor`、`toolAuthorization` 的任何值；
 *  - `toolRegistry` 只做 `import type`，运行时不留边（类型在编译期擦除）。
 */

import { sqlite } from '../../../db/db';
import { listInternalTools, type RiskLevel } from '../../toolRegistry';

/** 授权判定所需的最小工具信息（不含描述/schema，避免把大对象带进入授权链路）。 */
export interface ToolCatalogEntry {
  readonly id: string;
  readonly source: 'internal' | 'mcp';
  readonly riskLevel: RiskLevel | string;
  readonly serverId: string | null;
}

/** 用户在本机禁用过的工具名（按 MCP server 维度）。 */
function disabledToolsOf(serverId: string): Set<string> {
  const rows = sqlite
    .prepare('SELECT tool_name FROM mcp_disabled_tools WHERE server_id = ?')
    .all(serverId) as Array<{ tool_name: string }>;
  return new Set(rows.map((row) => row.tool_name));
}

/**
 * 列出目录里的全部工具（内部 + 已连接 MCP 的工具）。
 *
 * 与 `toolExecutor.availableTools()` 的差别：这里**只**回答「目录里有哪些工具」，
 * 不回答「能不能执行」（那需要 MCP 闸门、schema 完整性等更重的判断）。
 * 授权只需要前者。
 */
export function toolCatalogEntries(): ToolCatalogEntry[] {
  const internal: ToolCatalogEntry[] = listInternalTools().map((tool) => ({
    id: tool.id,
    source: 'internal' as const,
    riskLevel: tool.riskLevel,
    serverId: null,
  }));

  let mcpEntries: ToolCatalogEntry[] = [];
  try {
    const servers = sqlite
      .prepare(`SELECT id, tools_json AS toolsJson FROM mcp_servers WHERE enabled = 1 AND status = 'connected'`)
      .all() as Array<{ id: string; toolsJson: string }>;
    mcpEntries = servers.flatMap((server) => {
      let tools: Array<{ name: string }> = [];
      try {
        tools = JSON.parse(server.toolsJson) as Array<{ name: string }>;
      } catch {
        return [];
      }
      const disabled = disabledToolsOf(server.id);
      return tools
        .filter((tool) => !disabled.has(tool.name))
        .map((tool) => ({
          // 与 toolExecutor 的命名规则保持一致：外部工具统一 `mcp.<server>/<tool>` 前缀。
          id: `mcp.${server.id}/${tool.name}`,
          source: 'mcp' as const,
          // 外部工具的风险等级无法由本地代码写死，一律按最高处理（不可默认放行）。
          riskLevel: 'L3' as RiskLevel,
          serverId: server.id,
        }));
    });
  } catch {
    // MCP 表不存在或查询失败：视为没有外部工具（fail-closed，绝不放行）。
    mcpEntries = [];
  }

  return [...internal, ...mcpEntries];
}
