/**
 * 工具执行授权策略（TASK-009C-01 / P0-03）。
 *
 * 为什么单独成文件：工具的「发现」与「执行」是两件事。
 * 审计结论（AUDIT-009B §9 / P0-03）是：Server 启用、工具启用、本轮 useMcp
 * 三层选择都没有变成最终执行器可校验的权限，发现成功被当成了允许执行。
 *
 * 本文件只做两件事：
 *  1. `mcpExecutionEnabled()`：服务端总闸门，默认**关闭**第三方 MCP 执行。
 *     它是后端的硬边界，不依赖前端隐藏按钮，也不听模型的话。
 *  2. 常量与错误码，供执行器、编排层与测试共用。
 *
 * 总闸门只影响「执行」，不影响已有配置、连接管理与受控工具发现（tools/list）。
 */

/** 显式打开第三方 MCP 工具执行的环境变量；只有精确等于 1 才允许。 */
export const MCP_EXECUTION_SWITCH = 'SHINIAN_ALLOW_MCP_EXECUTION';

/** 外部工具被服务端拒绝执行时对外暴露的错误码。 */
export const MCP_EXECUTION_DISABLED_CODE = 'mcp_execution_disabled';

/**
 * V1 发布策略：第三方 MCP 工具**默认不可执行**。
 *
 * 判定完全在服务端完成：即使前端传 `useMcp: true`、即使工具已启用、
 * 即使模型在提示词里要求调用，只要这里返回 false，执行器一律拒绝。
 */
export function mcpExecutionEnabled(): boolean {
  return (process.env[MCP_EXECUTION_SWITCH] ?? '').trim() === '1';
}
