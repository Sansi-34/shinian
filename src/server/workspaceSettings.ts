/**
 * 服务端持久化的全局工作区设置（TASK-009C-01B §08）。
 *
 * 为什么需要它：长期记忆开关原本只存在浏览器 localStorage，
 * 不同浏览器会互相冲突，而且客户端偏好不能被当作服务端可信授权。
 *
 * 语义（三档，互不越权）：
 *  - 全局（本表）：账户级总闸门，关闭后**任何**请求都不能通过 useMemory=true 扩大授权。
 *  - 单次请求 useMemory：只能在全局允许的前提下**进一步收紧**，不能放宽。
 *  - 场景策略 allowMemory：同样只能收紧。
 * 有效授权 = 全局 && 单次 && 场景。
 */
import { sqlite } from '../db/db';

export const LONG_TERM_MEMORY_KEY = 'long_term_memory_enabled';

function readRaw(key: string): string | null {
  const row = sqlite.prepare('SELECT value FROM workspace_settings WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

/**
 * 全局长期记忆授权。行缺失时返回 true——与迁移前行为一致，
 * 不因缺少配置而静默收紧或扩大。
 */
export function longTermMemoryEnabled(): boolean {
  const raw = readRaw(LONG_TERM_MEMORY_KEY);
  if (raw === null) return true;
  return raw !== '0' && raw !== 'false';
}

export function setLongTermMemoryEnabled(enabled: boolean): boolean {
  sqlite.prepare(`INSERT INTO workspace_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(LONG_TERM_MEMORY_KEY, enabled ? '1' : '0', Date.now());
  return longTermMemoryEnabled();
}

/** 供 API 返回的当前全局授权面。 */
export function workspaceSettingsView(): {
  longTermMemoryEnabled: boolean;
  /** 说明该值是服务端权威值，浏览器本地偏好不应被当作授权。 */
  source: 'server';
} {
  return { longTermMemoryEnabled: longTermMemoryEnabled(), source: 'server' };
}

/**
 * 有效记忆授权：全局闸门 + 单次请求 + 场景策略三者取交集。
 * 任何一层关闭都不能被上层打开。
 */
export function effectiveMemoryAllowed(input: {
  requestUseMemory?: boolean | null;
  sceneAllowMemory?: boolean | null;
}): boolean {
  if (!longTermMemoryEnabled()) return false;
  if (input.requestUseMemory === false) return false;
  if (input.sceneAllowMemory === false) return false;
  return true;
}
