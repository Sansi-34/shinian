import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { lookup } from 'node:dns/promises';
import { APICallError } from 'ai';
import { eq } from 'drizzle-orm';
import { db, getKeyProvider, masterKeyFile } from '../db/db';
import { getRuntimeMode } from '../core/runtimeState';
import { authorizeOutbound, type NetworkCapability } from '../core/networkPolicy';
import { aiSettings, type AiSettings } from '../db/schema';

export const AI_SETTINGS_ID = 'default';
export const MAX_CAPTURE_CHARS = 4000;
export const MAX_CONSTRAINT_CHARS = 200;
export const MASTER_KEY_AAD = 'shinian:ai-settings:v1';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_TEST_TIMEOUT_MS = 20_000;

export type AiErrorCode =
  | 'unreachable'
  | 'auth'
  | 'model_unavailable'
  | 'timeout'
  | 'invalid_response'
  | 'rate_limited'
  | 'redirect_blocked'
  | 'invalid_url'
  | 'local_not_allowed'
  | 'cancelled'
  | 'interrupted'
  | 'incomplete_stream'
  | 'ai_not_configured'
  | 'ai_disabled'
  | 'generation_in_progress'
  | 'too_many_generations'
  | 'suggestion_expired'
  | 'not_adoptable'
  // DESKTOP-001A 新增（§3.4）：桌面离线模式下试图使用非回环 baseURL。
  // **新增错误码，未替换任何既有错误码**；只在 runtimeMode==='desktop' 且 offlineOnly 时产生。
  | 'desktop_offline_remote_blocked'
  // DESKTOP-002 §6 新增：该联网等级（L2/L3）尚未获得用户授权。
  // **新增错误码，未替换任何既有错误码**；只在 desktop 策略收紧时产生。
  | 'network_level_not_granted';

const ERROR_MESSAGES: Record<AiErrorCode, string> = {
  unreachable: '地址不可达',
  auth: '认证失败',
  model_unavailable: '模型不可用',
  timeout: '请求超时',
  invalid_response: '响应格式不支持',
  rate_limited: '请求过于频繁',
  redirect_blocked: '地址重定向被拒绝',
  invalid_url: '地址格式不支持',
  local_not_allowed: '本机地址未获允许',
  cancelled: '已取消',
  interrupted: '服务重启中断',
  incomplete_stream: '流式回复中断',
  ai_not_configured: '未配置',
  ai_disabled: '已停用',
  generation_in_progress: '正在生成',
  too_many_generations: '生成任务过多',
  suggestion_expired: '建议已过期',
  not_adoptable: '该建议不能直接采用',
  desktop_offline_remote_blocked: '桌面离线模式已阻止远程地址',
  network_level_not_granted: '该联网能力尚未获得授权',
};

export function errorMessageForCode(code: AiErrorCode): string {
  return ERROR_MESSAGES[code] ?? '请求失败';
}

export class AiError extends Error {
  readonly code: AiErrorCode;
  readonly detail: string;

  constructor(code: AiErrorCode, message?: string, detail?: string) {
    super(message ?? ERROR_MESSAGES[code]);
    this.name = 'AiError';
    this.code = code;
    this.detail = detail ?? message ?? ERROR_MESSAGES[code];
  }
}

// ---------- 主密钥 ----------

/**
 * 直接消费 db.ts 在启动前已规范化并校验的确定绝对路径；
 * 不再重新读取或 trim process.env，也不得回退仓库默认路径。
 */
export function resolveMasterKeyPath(): string {
  return masterKeyFile;
}

export function getMasterKeyStatus(): { path: string; exists: boolean } {
  // 桌面模式：主密钥由 Electron 主进程经私有 IPC 注入内存，磁盘上不存在密钥文件。
  // 这里只回报一个固定占位标记（非敏感），不暴露任何密钥内容。
  if (getKeyProvider()) return { path: '[injected:key-provider]', exists: true };
  const keyPath = resolveMasterKeyPath();
  return { path: keyPath, exists: fs.existsSync(keyPath) };
}

/**
 * 统一主密钥取值点（DESKTOP-001A §3.4）。
 *
 * 优先级：`getKeyProvider()`（桌面：主进程 `safeStorage` 解封后经私有 IPC 注入的内存 32B 密钥）
 * → 否则回落 `masterKeyFile` 文件读取（**Web 现行为，逐字节一致**）。
 *
 * 安全：返回值只允许交给 AES-GCM，不得持久化、不得写日志、不得进入错误信息或 API 响应。
 * 使用者：`ensureMasterKey()`（本文件）、`encryptSecret` / `decryptSecret`，
 * 并因此覆盖 `githubSettings.ts`、`mcpClient.ts`、`toolExecutor` 等全部加解密调用链。
 * 状态：UNVERIFIED — 本轮仅源码与静态检查（桌面注入路径未真实运行）。
 */
export function getMasterKeyBuffer(): Buffer {
  const provider = getKeyProvider();
  if (provider) {
    const key = provider.getMasterKey();
    if (!Buffer.isBuffer(key) || key.length !== 32) {
      // 绝不把密钥内容拼进错误信息。
      throw new Error('注入的主密钥无效：必须提供 32 字节 Buffer（内容不予记录）。');
    }
    return key;
  }
  // DESKTOP-001A 收紧（Vault 契约 §5.1 / 第 [7] 层「主密钥永无明文落盘」）：
  // 桌面模式一律不得回落到 `ensureMasterKeyFromFile()`。该回落分支在文件缺失时会
  // **新建**一个明文 32 字节主密钥（`fs.writeFileSync(..., flag:'wx', mode:0o600)`），
  // 而桌面模式下 `masterKeyFile` 并未随 Vault 路径注入，落点会是仓库默认 `db/master.key`。
  // 这是纵深防御：正常路径已由 `createApp()` 与 `desktopCoreEntry` 在装配期拒绝，
  // 此处确保任何遗漏的调用点也不会把明文主密钥写进正式数据目录或 Vault。
  // Web 模式（`getRuntimeMode() === 'web' | null`）行为逐字节不变。
  if (getRuntimeMode() === 'desktop') {
    throw new Error(
      '桌面模式缺少 KeyProvider 注入：拒绝回落主密钥文件'
        + '（Vault 契约 §5.1 禁止主密钥明文落盘）。请由 SHELL 经私有 IPC 注入内存主密钥。',
    );
  }
  return ensureMasterKeyFromFile();
}

/** 首次需要加密时自动生成 32 字节主密钥（64 位小写 hex）。无 KeyProvider 时的 Web 行为。 */
export function ensureMasterKey(): Buffer {
  return getMasterKeyBuffer();
}

function ensureMasterKeyFromFile(): Buffer {
  const keyPath = resolveMasterKeyPath();
  if (fs.existsSync(keyPath)) {
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(keyPath, 0o600);
      } catch {
        // 忽略：部分文件系统不支持 chmod
      }
    }
    return readMasterKey(keyPath);
  }

  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const hex = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(keyPath, hex, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(keyPath, 0o600);
      } catch {
        // 忽略：部分文件系统不支持 chmod
      }
    }
  } catch (err: unknown) {
    // 不用 `any`：主密钥写盘分支必须保持类型可检查（core-audit MINOR）。
    const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
    if (code !== 'EEXIST') throw err;
  }
  return readMasterKey(keyPath);
}

function readMasterKey(keyPath: string): Buffer {
  const raw = fs.readFileSync(keyPath, 'utf8').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`主密钥文件格式无效（需要 64 位 hex）：${keyPath}`);
  }
  return Buffer.from(raw, 'hex');
}

// ---------- 加解密 ----------

export function encryptSecret(plaintext: string, aad: string): string {
  const key = ensureMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptSecret(ciphertext: string, aad: string): string {
  const parts = ciphertext.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new AiError('ai_not_configured', '无法解密已保存的凭据，请重新填写。');
  }
  const key = ensureMasterKey();
  const iv = Buffer.from(parts[1]!, 'base64');
  const tag = Buffer.from(parts[2]!, 'base64');
  const data = Buffer.from(parts[3]!, 'base64');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new AiError('ai_not_configured', '无法解密已保存的凭据，请重新填写。');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function encryptApiKey(plaintext: string): string {
  return encryptSecret(plaintext, MASTER_KEY_AAD);
}

export function decryptApiKey(ciphertext: string): string {
  try {
    return decryptSecret(ciphertext, MASTER_KEY_AAD);
  } catch {
    throw new AiError(
      'ai_not_configured',
      '无法解密已保存的 API Key，请重新填写。',
      '主密钥不匹配或密钥数据损坏，请重新填写 API Key。'
    );
  }
}

export function apiKeyFingerprint(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey, 'utf8').digest('hex').slice(0, 16);
}

export function computeTestFingerprint(input: {
  baseUrl: string;
  modelId: string;
  apiKeyFingerprint: string;
  allowLocal: boolean;
}): string {
  const payload = `${input.baseUrl}\n${input.modelId}\n${input.apiKeyFingerprint}\n${
    input.allowLocal ? '1' : '0'
  }`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

// ---------- URL 策略 ----------

export type UrlValidationResult =
  | { ok: true; baseUrl: string; hostname: string }
  | { ok: false; code: 'invalid_url' | 'local_not_allowed'; message: string };

function invalidUrl(message: string): UrlValidationResult {
  return { ok: false, code: 'invalid_url', message };
}

/** 判断 IP 字面量是否属于本机/内网/链路本地地址。 */
export function isPrivateAddress(address: string): boolean {
  let value = address.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) return isPrivateAddress(mapped);
  }
  if (value === '::1' || value === '::' || value === '0:0:0:0:0:0:0:1') return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    const octets = value.split('.').map((n) => Number(n));
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = octets as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  // IPv6 唯一本地地址 fc00::/7、链路本地 fe80::/10
  const firstHextet = Number.parseInt(value.split(':')[0] ?? '', 16);
  if (Number.isFinite(firstHextet)) {
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
  }
  return false;
}

/** localhost / *.localhost / *.local 以及私网 IP 字面量。 */
export function isPrivateHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local')) return true;
  return isPrivateAddress(host);
}

/**
 * 保存、测试、真实请求共用的 URL 规范化策略。
 * 返回 origin + pathname（不含末尾斜杠、查询串、fragment、账号密码）。
 */
export function validateAndNormalizeBaseUrl(
  raw: unknown,
  allowLocal: boolean
): UrlValidationResult {
  if (typeof raw !== 'string' || !raw.trim()) {
    return invalidUrl('请填写 Base URL。');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return invalidUrl('地址格式不正确，请填写完整的 http(s) 地址。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return invalidUrl('只支持 http:// 或 https:// 地址。');
  }
  if (url.username || url.password) {
    return invalidUrl('地址不能包含用户名或密码。');
  }
  if (url.search) return invalidUrl('地址不能包含查询参数。');
  if (url.hash) return invalidUrl('地址不能包含 fragment（# 片段）。');

  let pathname = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  const completionsSuffix = '/chat/completions';
  if (pathname.endsWith(completionsSuffix)) {
    pathname = pathname.slice(0, -completionsSuffix.length).replace(/\/+$/, '');
  }
  // 仅当用户只填了根域名（无明确路径，如 https://api.deepseek.com 或 http://127.0.0.1:11434）时，
  // 才自动补齐 `/v1`；若用户已明确填写版本或代理路径（如 `/v1`、`/api/v3`、`/api/paas/v4`、`/v1beta/openai`），
  // 原样保留，避免破坏智谱/火山/Gemini/自定义中转站地址。
  if (pathname === '' || pathname === '/') {
    pathname = '/v1';
  }
  pathname = pathname.replace(/\/{2,}/g, '/');
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;

  const hostname = url.hostname;
  if (isPrivateHost(hostname) && !allowLocal) {
    return {
      ok: false,
      code: 'local_not_allowed',
      message: '该地址属于本机/内网，请先勾选「允许本机/内网地址」。',
    };
  }
  return { ok: true, baseUrl: `${url.origin}${pathname}`, hostname };
}

/** 请求前校验完整 URL（由 provider 拼接后的地址）。 */
async function assertRequestUrlAllowed(rawUrl: string, allowLocal: boolean): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AiError('invalid_url', '地址格式不支持。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AiError('invalid_url', '只支持 http:// 或 https:// 地址。');
  }
  if (url.username || url.password) {
    throw new AiError('invalid_url', '地址不能包含用户名或密码。');
  }
  if (isPrivateHost(url.hostname)) {
    if (!allowLocal) {
      throw new AiError('local_not_allowed', '该地址属于本机/内网，请先允许本机/内网地址。');
    }
    return;
  }
  if (allowLocal) return;

  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const isIpLiteral =
    /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':') || host.includes('%');
  if (isIpLiteral) return;

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new AiError('unreachable', '地址不可达。', `DNS 解析失败：${host}`);
  }
  if (addresses.length === 0) {
    throw new AiError('unreachable', '地址不可达。', `DNS 未返回可用地址：${host}`);
  }
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      throw new AiError(
        'local_not_allowed',
        '该地址解析到本机/内网，请先允许本机/内网地址。',
        `DNS 解析到内网地址：${host}`
      );
    }
  }
}

/**
 * 带策略的 fetch：redirect manual（任何 3xx 直接失败）、DNS 私网检查。
 * 所有模型请求都必须走这里。
 */
export function createGuardedFetch(options: { allowLocal: boolean; capability?: NetworkCapability }): typeof fetch {
  const capability: NetworkCapability = options.capability ?? 'remote-model';
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    await assertRequestUrlAllowed(rawUrl, options.allowLocal);
    // DESKTOP-002 §6：统一出站判定（L0–L3）。
    // `authorizeOutbound()` 是全局唯一策略入口，本处是它在 HTTP 层的唯一接入点，
    // 因此覆盖 aiProvider / aiRoutes / searchProviders / mcpClient / resourceService 全部通道。
    // 判定失败统一映射为既有错误码，保持前端文案与既有错误优先级不变：
    //   · 离线且非回环 → `desktop_offline_remote_blocked`（沿用 DESKTOP-001A 的码）
    //   · 等级未授权   → `network_level_not_granted`（本轮新增，不替换任何既有码）
    const decision = authorizeOutbound({ url: rawUrl, capability });
    if (!decision.allowed) {
      if (decision.code === 'desktop_offline_remote_blocked') {
        throw new AiError(
          'desktop_offline_remote_blocked',
          '桌面离线模式已阻止远程地址',
          decision.detail
        );
      }
      throw new AiError(
        'network_level_not_granted',
        '该联网能力尚未获得授权',
        decision.detail
      );
    }
    const response = await fetch(rawUrl, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      throw new AiError(
        'redirect_blocked',
        '地址重定向被拒绝。',
        `上游返回 HTTP ${response.status} 重定向，已拒绝跟随。`
      );
    }
    return response;
  };
}

// ---------- 错误归类与脱敏 ----------

export function redactSecrets(value: unknown, secrets: readonly string[] = []): string {
  let text =
    typeof value === 'string'
      ? value
      : value instanceof Error
        ? value.message
        : String(value ?? '');
  for (const secret of secrets) {
    if (secret && secret.length > 0) text = text.split(secret).join('[REDACTED]');
  }
  text = text.replace(
    /authorization\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi,
    'Authorization: [REDACTED]'
  );
  text = text.replace(/bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  text = text.replace(
    /(api[_-]?key|apikey)\s*["']?\s*[:=]\s*["']?[^"'\s,;}]+/gi,
    'apiKey: [REDACTED]'
  );
  text = text.replace(/sk-[A-Za-z0-9_-]{6,}/g, '[REDACTED]');
  return text.slice(0, 500);
}

function rootCauseCode(error: unknown): string | undefined {
  let current: any = error;
  for (let i = 0; i < 5 && current; i += 1) {
    if (typeof current.code === 'string') return current.code;
    current = current.cause;
  }
  return undefined;
}

function isAbortLike(error: unknown): boolean {
  const err: any = error;
  return (
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    err?.code === 'ABORT_ERR' ||
    /aborted|abort error/i.test(String(err?.message ?? ''))
  );
}

function upstreamMessage(error: APICallError): string {
  let message = error.message || '上游请求失败';
  if (error.responseBody) {
    try {
      const parsed = JSON.parse(error.responseBody) as any;
      const nested = parsed?.error?.message ?? parsed?.message;
      if (typeof nested === 'string' && nested.trim()) message = nested.trim();
    } catch {
      // 非 JSON 响应不把全文放进 detail
    }
  }
  return message.slice(0, 300);
}

export function classifyError(
  error: unknown,
  secrets: readonly string[] = []
): { code: AiErrorCode; detail: string } {
  if (error instanceof AiError) {
    return { code: error.code, detail: redactSecrets(error.detail, secrets) };
  }
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    const message = upstreamMessage(error);
    let code: AiErrorCode;
    if (status !== undefined && status >= 300 && status < 400) code = 'redirect_blocked';
    else if (status === 401 || status === 403) code = 'auth';
    else if (status === 404) code = 'model_unavailable';
    else if (status === 429) code = 'rate_limited';
    else if (status !== undefined && status >= 500) code = 'unreachable';
    else if (status !== undefined && status >= 200 && status < 300) code = 'invalid_response';
    else if (status === 400 && /model/i.test(message)) code = 'model_unavailable';
    else if (status !== undefined && status >= 400) code = 'invalid_response';
    else code = 'unreachable';
    const prefix = status !== undefined ? `HTTP ${status}：` : '';
    return { code, detail: redactSecrets(`${prefix}${message}`, secrets) };
  }
  const errorName = (error as any)?.name;
  if (
    typeof errorName === 'string' &&
    [
      'AI_InvalidResponseDataError',
      'AI_TypeValidationError',
      'AI_JSONParseError',
      'AI_EmptyResponseBodyError',
      'AI_NoContentGeneratedError',
      'InvalidResponseDataError',
      'TypeValidationError',
      'JSONParseError',
      'EmptyResponseBodyError',
      'NoContentGeneratedError',
    ].includes(errorName)
  ) {
    return { code: 'invalid_response', detail: redactSecrets(error, secrets) };
  }
  if (errorName === 'AI_NoSuchModelError' || errorName === 'NoSuchModelError') {
    return { code: 'model_unavailable', detail: redactSecrets(error, secrets) };
  }
  if (isAbortLike(error)) {
    return { code: 'timeout', detail: '请求超时，已停止等待。' };
  }
  const cause = rootCauseCode(error);
  if (cause && ['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(cause)) {
    return { code: 'unreachable', detail: redactSecrets(`连接失败：${cause}`, secrets) };
  }
  return {
    code: 'unreachable',
    detail: redactSecrets(error instanceof Error ? error.message : String(error ?? '未知错误'), secrets),
  };
}

export function getAiTimeoutMs(): number {
  return readPositiveIntEnv('SHINIAN_AI_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
}

export function getAiTestTimeoutMs(): number {
  return readPositiveIntEnv('SHINIAN_AI_TEST_TIMEOUT_MS', DEFAULT_TEST_TIMEOUT_MS);
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ---------- 设置读写 ----------

export type AiSettingsTestPublic = {
  status: string;
  testedAt: number | null;
  modelId: string | null;
  baseUrl: string | null;
  durationMs: number | null;
  errorCode: string | null;
  errorDetail: string | null;
  stale: boolean;
};

export type AiSettingsPublic = {
  id: string;
  name: string;
  baseUrl: string;
  modelId: string;
  enabled: boolean;
  allowLocal: boolean;
  hasApiKey: boolean;
  configVersion: number;
  createdAt: number;
  updatedAt: number;
  test: AiSettingsTestPublic | null;
};

export type AiSettingsResponse = {
  configured: boolean;
  config: AiSettingsPublic | null;
  masterKey: { path: string; exists: boolean };
  limits: { maxCaptureChars: number; maxConstraintChars: number; timeoutMs: number };
};

/** 登记新会话轮次时同步读取模型标识，不读取凭据，也不在占用检查和登记之间让出执行权。 */
export function getConfiguredModelId(): string | null {
  return db.select({ modelId: aiSettings.modelId }).from(aiSettings)
    .where(eq(aiSettings.id, AI_SETTINGS_ID)).get()?.modelId ?? null;
}

export async function getSettingsRow(): Promise<AiSettings | undefined> {
  const rows = await db
    .select()
    .from(aiSettings)
    .where(eq(aiSettings.id, AI_SETTINGS_ID))
    .limit(1);
  return rows[0];
}

export function publicTestOf(row: AiSettings): AiSettingsTestPublic | null {
  if (!row.testStatus) return null;
  const currentFingerprint = computeTestFingerprint({
    baseUrl: row.baseUrl,
    modelId: row.modelId,
    apiKeyFingerprint: row.apiKeyFingerprint,
    allowLocal: row.allowLocal === 1,
  });
  return {
    status: row.testStatus,
    testedAt: row.testedAt ?? null,
    modelId: row.testModelId ?? null,
    baseUrl: row.testBaseUrl ?? null,
    durationMs: row.testDurationMs ?? null,
    errorCode: row.testErrorCode ?? null,
    errorDetail: row.testErrorDetail ?? null,
    stale: row.testFingerprint !== currentFingerprint,
  };
}

export function publicConfigOf(row: AiSettings): AiSettingsPublic {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.baseUrl,
    modelId: row.modelId,
    enabled: row.enabled === 1,
    allowLocal: row.allowLocal === 1,
    hasApiKey: Boolean(row.apiKeyCiphertext),
    configVersion: row.configVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    test: publicTestOf(row),
  };
}

export async function getPublicSettings(): Promise<AiSettingsResponse> {
  const row = await getSettingsRow();
  return {
    configured: Boolean(row),
    config: row ? publicConfigOf(row) : null,
    masterKey: getMasterKeyStatus(),
    limits: {
      maxCaptureChars: MAX_CAPTURE_CHARS,
      maxConstraintChars: MAX_CONSTRAINT_CHARS,
      timeoutMs: getAiTimeoutMs(),
    },
  };
}

export type SaveAiSettingsInput = {
  name?: unknown;
  baseUrl?: unknown;
  modelId?: unknown;
  apiKey?: unknown;
  enabled?: unknown;
  allowLocal?: unknown;
};

export type SaveAiSettingsResult =
  | { ok: true; changed: boolean; row: AiSettings }
  | { ok: false; field: string; message: string };

export async function saveAiSettings(input: SaveAiSettingsInput): Promise<SaveAiSettingsResult> {
  const existing = await getSettingsRow();

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 1 || name.length > 40) {
    return { ok: false, field: 'name', message: '配置名称需为 1–40 个字符。' };
  }
  const modelId = typeof input.modelId === 'string' ? input.modelId.trim() : '';
  if (modelId.length < 1 || modelId.length > 120) {
    return { ok: false, field: 'modelId', message: 'Model ID 需为 1–120 个字符。' };
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    return { ok: false, field: 'enabled', message: 'enabled 必须是布尔值。' };
  }
  if (input.allowLocal !== undefined && typeof input.allowLocal !== 'boolean') {
    return { ok: false, field: 'allowLocal', message: 'allowLocal 必须是布尔值。' };
  }
  if (input.apiKey !== undefined && input.apiKey !== null && typeof input.apiKey !== 'string') {
    return { ok: false, field: 'apiKey', message: 'API Key 必须是字符串。' };
  }

  const allowLocal =
    typeof input.allowLocal === 'boolean'
      ? input.allowLocal
      : existing
        ? existing.allowLocal === 1
        : false;
  const enabled =
    typeof input.enabled === 'boolean' ? input.enabled : existing ? existing.enabled === 1 : true;

  const urlResult = validateAndNormalizeBaseUrl(input.baseUrl, allowLocal);
  if (!urlResult.ok) {
    return { ok: false, field: 'baseUrl', message: urlResult.message };
  }

  const rawApiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (!rawApiKey && !existing) {
    return { ok: false, field: 'apiKey', message: '首次配置必须填写 API Key。' };
  }
  if (!existing && !rawApiKey) {
    return { ok: false, field: 'apiKey', message: '首次配置必须填写 API Key。' };
  }

  const newFingerprint = rawApiKey ? apiKeyFingerprint(rawApiKey) : null;
  const keyChanged = newFingerprint !== null && newFingerprint !== existing?.apiKeyFingerprint;
  const changed =
    !existing ||
    existing.name !== name ||
    existing.baseUrl !== urlResult.baseUrl ||
    existing.modelId !== modelId ||
    (existing.enabled === 1) !== enabled ||
    (existing.allowLocal === 1) !== allowLocal ||
    keyChanged;

  if (existing && !changed) {
    return { ok: true, changed: false, row: existing };
  }

  const now = Date.now();
  if (!existing) {
    const row: typeof aiSettings.$inferInsert = {
      id: AI_SETTINGS_ID,
      name,
      baseUrl: urlResult.baseUrl,
      modelId,
      apiKeyCiphertext: encryptApiKey(rawApiKey),
      apiKeyFingerprint: apiKeyFingerprint(rawApiKey),
      enabled: enabled ? 1 : 0,
      allowLocal: allowLocal ? 1 : 0,
      configVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    await db.insert(aiSettings).values(row);
    const created = await getSettingsRow();
    return { ok: true, changed: true, row: created! };
  }

  const nextCiphertext = keyChanged ? encryptApiKey(rawApiKey) : existing.apiKeyCiphertext;
  const nextFingerprint = keyChanged ? newFingerprint! : existing.apiKeyFingerprint;
  await db
    .update(aiSettings)
    .set({
      name,
      baseUrl: urlResult.baseUrl,
      modelId,
      apiKeyCiphertext: nextCiphertext,
      apiKeyFingerprint: nextFingerprint,
      enabled: enabled ? 1 : 0,
      allowLocal: allowLocal ? 1 : 0,
      configVersion: existing.configVersion + 1,
      updatedAt: now,
    })
    .where(eq(aiSettings.id, AI_SETTINGS_ID));
  const updated = await getSettingsRow();
  return { ok: true, changed: true, row: updated! };
}

export async function deleteAiSettings(): Promise<void> {
  await db.delete(aiSettings).where(eq(aiSettings.id, AI_SETTINGS_ID));
}

export interface DiscoveredModelItem {
  readonly id: string;
  readonly name?: string;
}

export type DiscoverModelsResult =
  | {
      readonly ok: true;
      readonly baseUrl: string;
      readonly models: DiscoveredModelItem[];
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly baseUrl?: string;
    };

function extractModelItemsFromPayload(body: unknown): DiscoveredModelItem[] {
  const rawList: unknown[] = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data)
      ? ((body as { data: unknown[] }).data)
      : body && typeof body === 'object' && Array.isArray((body as { models?: unknown }).models)
        ? ((body as { models: unknown[] }).models)
        : [];
  const seen = new Set<string>();
  const items: DiscoveredModelItem[] = [];
  for (const entry of rawList) {
    if (typeof entry === 'string') {
      const id = entry.trim().replace(/^models\//, '');
      if (id && !seen.has(id)) {
        seen.add(id);
        items.push({ id });
      }
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawId = typeof rec.id === 'string' ? rec.id : typeof rec.name === 'string' ? rec.name : '';
    const id = rawId.trim().replace(/^models\//, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName = typeof rec.display_name === 'string' && rec.display_name.trim()
      ? rec.display_name.trim()
      : typeof rec.name === 'string' && rec.name.trim() && rec.name.trim() !== id
        ? rec.name.trim()
        : undefined;
    items.push(displayName ? { id, name: displayName } : { id });
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  return items;
}

/**
 * 参照常见多服务商兼容协议实现：保存前即可通过 `${baseUrl}/models` 自动拉取可用模型列表。
 * 密钥优先取表单传入，留空时自动尝试复用已加密保存的密钥；所有错误信息严格脱敏。
 */
export async function discoverModelsFromEndpoint(input: {
  baseUrl?: unknown;
  apiKey?: unknown;
  allowLocal?: unknown;
}): Promise<DiscoverModelsResult> {
  const allowLocal = input.allowLocal === true;
  const urlResult = validateAndNormalizeBaseUrl(input.baseUrl, allowLocal);
  if (!urlResult.ok) {
    return { ok: false, code: urlResult.code, message: urlResult.message };
  }

  let apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (!apiKey) {
    const existing = await getSettingsRow();
    if (existing?.apiKeyCiphertext) {
      try {
        apiKey = decryptApiKey(existing.apiKeyCiphertext);
      } catch {
        apiKey = '';
      }
    }
  }

  const isLocalTarget = isPrivateHost(urlResult.hostname);
  if (!apiKey && !isLocalTarget) {
    return {
      ok: false,
      code: 'api_key_required',
      baseUrl: urlResult.baseUrl,
      message: '尚未填写 API Key，请先填写 API Key 再获取模型列表。',
    };
  }

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const guardedFetch = createGuardedFetch({ allowLocal, capability: 'remote-model' });
    const res = await guardedFetch(`${urlResult.baseUrl}/models`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    const text = redactSecrets(await res.text().catch(() => ''), apiKey ? [apiKey] : []);
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        code: 'auth',
        baseUrl: urlResult.baseUrl,
        message: `接口拒绝了当前 API Key（HTTP ${res.status}），请检查密钥是否有效或余额是否充足。`,
      };
    }
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return {
        ok: false,
        code: 'models_not_supported',
        baseUrl: urlResult.baseUrl,
        message: `该接口未提供模型列表（HTTP ${res.status}），请直接手动输入 Model ID。`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        code: 'upstream_error',
        baseUrl: urlResult.baseUrl,
        message: `获取模型列表失败（HTTP ${res.status}）${text ? `：${text.slice(0, 180)}` : ''}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        code: 'invalid_response',
        baseUrl: urlResult.baseUrl,
        message: '接口返回的不是合法模型列表 JSON，请检查 Base URL（例如是否需要包含 /v1）。',
      };
    }
    const models = extractModelItemsFromPayload(parsed);
    if (models.length === 0) {
      return {
        ok: false,
        code: 'empty_models',
        baseUrl: urlResult.baseUrl,
        message: '接口已连通但未返回模型列表，请直接手动输入 Model ID。',
      };
    }
    return { ok: true, baseUrl: urlResult.baseUrl, models };
  } catch (err) {
    const classified = classifyError(err, apiKey ? [apiKey] : []);
    return {
      ok: false,
      code: classified.code,
      baseUrl: urlResult.baseUrl,
      message: `${errorMessageForCode(classified.code)}：${classified.detail}`,
    };
  }
}

export async function recordTestResult(
  input:
    | {
        ok: true;
        testedAt: number;
        modelId: string;
        baseUrl: string;
        durationMs: number;
        testFingerprint: string;
      }
    | {
        ok: false;
        testedAt: number;
        modelId: string;
        baseUrl: string;
        durationMs: number;
        testFingerprint: string;
        errorCode: AiErrorCode;
        errorDetail: string;
      }
): Promise<AiSettings | undefined> {
  const row = await getSettingsRow();
  if (!row) return undefined;
  await db
    .update(aiSettings)
    .set({
      testStatus: input.ok ? 'success' : 'failure',
      testedAt: input.testedAt,
      testModelId: input.modelId,
      testBaseUrl: input.baseUrl,
      testDurationMs: input.durationMs,
      testErrorCode: input.ok ? null : input.errorCode,
      testErrorDetail: input.ok ? null : input.errorDetail.slice(0, 500),
      testFingerprint: input.testFingerprint,
      updatedAt: input.testedAt,
    })
    .where(eq(aiSettings.id, AI_SETTINGS_ID));
  return getSettingsRow();
}
