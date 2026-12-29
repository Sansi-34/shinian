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

/**
 * 设置读取的**五态**结论（ARCH-001B B4）。
 *
 * 旧实现的致命缺陷：`readRaw` 把「键不存在」「数据库读取失败」「租户上下文缺失」三种情况
 * 统统折叠成 `null`，而 `longTermMemoryEnabled()` 又把 `null` 当成「开启」——
 * 于是**库一坏，用户关掉的长期记忆就被自动重新打开**（fail-open）。
 *
 * 现在把五种状态显式区分开，只有 `configured` / `unconfigured` 才是「可信的允许」：
 *  - `configured`    已明确写入过：按写入值判定（允许 / 拒绝）
 *  - `unconfigured`  从未配置：按产品默认值判定（记忆默认开启，属于设计选择，不是失败）
 *  - `read-failed`   数据库读取失败：**按拒绝处理**（证明不了用户同意，就不发送）
 *  - `no-tenant-context` 缺少租户上下文：**按拒绝处理**（无法确认是哪个工作空间的授权）
 */
export type SettingReadState =
  | { readonly kind: 'configured'; readonly raw: string }
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'read-failed'; readonly reason: string }
  | { readonly kind: 'no-tenant-context'; readonly reason: string };

function readSettingState(key: string): SettingReadState {
  try {
    const row = sqlite.prepare('SELECT value FROM workspace_settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    if (!row) return { kind: 'unconfigured' };
    return { kind: 'configured', raw: String(row.value) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('租户数据库上下文')) {
      return { kind: 'no-tenant-context', reason: 'tenant_context_missing' };
    }
    return { kind: 'read-failed', reason: message.slice(0, 160) };
  }
}

/** 只有「已配置且可信」或「从未配置（走产品默认）」才算可读；失败一律不可读。 */
function isTrustworthy(state: SettingReadState): boolean {
  return state.kind === 'configured' || state.kind === 'unconfigured';
}

function writeRaw(key: string, value: string): void {
  sqlite.prepare(`INSERT INTO workspace_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, value, Date.now());
}

function deleteRaw(key: string): void {
  sqlite.prepare('DELETE FROM workspace_settings WHERE key = ?').run(key);
}

/** 长期记忆设置的五态结论（供门禁、诊断与前端展示统一取值）。 */
export function readLongTermMemoryState(): SettingReadState {
  return readSettingState(LONG_TERM_MEMORY_KEY);
}

/**
 * 全局长期记忆授权（**fail-closed**）。
 *
 * - 行缺失（从未配置）→ true：与迁移前行为一致，不因缺少配置而静默收紧或扩大；
 * - 显式写入 → 按写入值；
 * - **读取失败 / 租户上下文缺失 → false**：证明不了用户同意，就不能把记忆发出去。
 */
export function longTermMemoryEnabled(): boolean {
  const state = readLongTermMemoryState();
  if (state.kind === 'unconfigured') return true;
  if (state.kind === 'configured') return state.raw !== '0' && state.raw !== 'false';
  return false;
}

/** 当前长期记忆授权是否「可被信任地读取」（false 时调用方必须按最严拒绝处理）。 */
export function isLongTermMemoryReadable(): boolean {
  return isTrustworthy(readLongTermMemoryState());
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
  const state = readSettingState(WEB_ACCESS_ENABLED_KEY);
  // 读取失败 / 缺租户上下文 → 按「未授权」处理（fail-closed），
  // 否则库一坏就会把「用户已关闭联网」翻转成「允许联网」。
  if (state.kind === 'read-failed' || state.kind === 'no-tenant-context') return false;
  if (state.kind === 'unconfigured') {
    const policy = resolveNetworkPolicy();
    return !policy.offlineOnly;
  }
  return state.raw === '1' || state.raw === 'true';
}

/** 联网开关的五态结论（前端与诊断统一取值，避免「显示开着、实际拒绝」的错位）。 */
export function readWebAccessState(): SettingReadState {
  return readSettingState(WEB_ACCESS_ENABLED_KEY);
}

export function syncNetworkGrantsFromSettings(): void {
  try {
    const enabled = webAccessEnabled();
    // 联网研究（L3 外部检索）与网页访问（L3 正文读取/联网搜索）同源同开关；
    // 远端同步（remote-sync）**不受**这个开关影响——它有自己的授权轴。
    setNetworkGrants({ allowResearch: enabled, allowWebAccess: enabled });
  } catch {
    /* 尚未开库时保持默认策略 */
  }
}

export function setWebAccessEnabled(enabled: boolean): boolean {
  writeRaw(WEB_ACCESS_ENABLED_KEY, enabled ? '1' : '0');
  setNetworkGrants({ allowResearch: enabled, allowWebAccess: enabled });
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
    // B5：逐能力结论与「判定」同源，前端显示不再自己推断（避免显示与执行不一致）
    capabilities: policy.capabilities,
    grants: policy.grants,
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
