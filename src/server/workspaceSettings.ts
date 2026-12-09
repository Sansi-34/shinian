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
import { resolveNetworkPolicy, setNetworkGrants } from '../core/networkPolicy';
import { decryptSecret, encryptSecret } from './aiSettings';

export const LONG_TERM_MEMORY_KEY = 'long_term_memory_enabled';
export const WEB_ACCESS_ENABLED_KEY = 'web_access_enabled';
export const WEB_SEARCH_URL_KEY = 'web_search_url';
export const WEB_SEARCH_KEY_CIPHER_KEY = 'web_search_key_cipher';

const WEB_SEARCH_KEY_AAD = 'shinian:web-search-key:v1';

function readRaw(key: string): string | null {
  try {
    const row = sqlite.prepare('SELECT value FROM workspace_settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string): void {
  sqlite.prepare(`INSERT INTO workspace_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, value, Date.now());
}

function deleteRaw(key: string): void {
  sqlite.prepare('DELETE FROM workspace_settings WHERE key = ?').run(key);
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
  writeRaw(LONG_TERM_MEMORY_KEY, enabled ? '1' : '0');
  return longTermMemoryEnabled();
}

/**
 * 全局 L3 联网搜索与网页读取授权（持久化在 workspace_settings）。
 * - 未显式关闭且未处于严格离线模式（offlineOnly）时默认开启（true），保证外部探索、
 *   重新检索与首页联网对话开箱即用；
 * - 用户在「设置 → 联网与 Agent 接入」关闭后持久化为 '0' 并立即收紧网络策略至 L2。
 */
export function webAccessEnabled(): boolean {
  const raw = readRaw(WEB_ACCESS_ENABLED_KEY);
  if (raw === null) {
    const policy = resolveNetworkPolicy();
    return !policy.offlineOnly;
  }
  return raw === '1' || raw === 'true';
}

export function syncNetworkGrantsFromSettings(): void {
  try {
    setNetworkGrants({ allowResearch: webAccessEnabled() });
  } catch {
    /* 尚未开库时保持默认策略 */
  }
}

export function setWebAccessEnabled(enabled: boolean): boolean {
  writeRaw(WEB_ACCESS_ENABLED_KEY, enabled ? '1' : '0');
  setNetworkGrants({ allowResearch: enabled });
  return webAccessEnabled();
}

export function getWebSearchCustomConfig(): { url: string | null; apiKey: string | null; hasApiKey: boolean } {
  const rawUrl = (readRaw(WEB_SEARCH_URL_KEY) ?? process.env.SHINIAN_WEB_SEARCH_URL ?? '').trim();
  const cipher = readRaw(WEB_SEARCH_KEY_CIPHER_KEY);
  let apiKey: string | null = null;
  if (cipher) {
    try {
      apiKey = decryptSecret(cipher, WEB_SEARCH_KEY_AAD);
    } catch {
      apiKey = null;
    }
  } else if (process.env.SHINIAN_WEB_SEARCH_KEY?.trim()) {
    apiKey = process.env.SHINIAN_WEB_SEARCH_KEY.trim();
  }
  return {
    url: rawUrl || null,
    apiKey,
    hasApiKey: Boolean(apiKey),
  };
}

export function setWebSearchCustomConfig(input: {
  url?: string | null;
  apiKey?: string | null;
  clearApiKey?: boolean;
}): void {
  if (input.url !== undefined) {
    const cleaned = (input.url ?? '').trim();
    if (!cleaned) {
      deleteRaw(WEB_SEARCH_URL_KEY);
    } else {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('自定义搜索地址仅支持 http:// 或 https://');
      }
      writeRaw(WEB_SEARCH_URL_KEY, cleaned);
    }
  }
  if (input.clearApiKey) {
    deleteRaw(WEB_SEARCH_KEY_CIPHER_KEY);
  } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    writeRaw(WEB_SEARCH_KEY_CIPHER_KEY, encryptSecret(input.apiKey.trim(), WEB_SEARCH_KEY_AAD));
  }
}

export function networkSettingsView() {
  const enabled = webAccessEnabled();
  const policy = resolveNetworkPolicy();
  const custom = getWebSearchCustomConfig();
  return {
    webAccessEnabled: enabled,
    effectiveAllowed: enabled && !policy.offlineOnly && policy.maxLevel >= 3,
    offlineOnly: policy.offlineOnly,
    runtimeMode: policy.runtimeMode ?? 'web',
    maxLevel: policy.maxLevel,
    customSearchUrl: custom.url,
    hasCustomSearchKey: custom.hasApiKey,
    defaultEngine: custom.url ? 'custom' : 'builtin_public',
    reason: policy.offlineOnly
      ? '当前处于严格离线模式（offlineOnly），已强制阻断远程联网。'
      : enabled
        ? '已允许联网搜索、网页正文读取与外部研究（L3）。'
        : '联网搜索默认关闭；开启后 AI 伙伴与外部探索可实时检索公开网页。',
  };
}

/** 供 API 返回的当前全局授权面。 */
export function workspaceSettingsView(): {
  longTermMemoryEnabled: boolean;
  webAccessEnabled: boolean;
  /** 说明该值是服务端权威值，浏览器本地偏好不应被当作授权。 */
  source: 'server';
} {
  return {
    longTermMemoryEnabled: longTermMemoryEnabled(),
    webAccessEnabled: webAccessEnabled(),
    source: 'server',
  };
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
