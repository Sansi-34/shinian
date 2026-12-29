import { z } from 'zod';

export const WORKSPACE_HEADER = 'x-shinian-workspace-id';

export const WORKSPACE_MISMATCH = '云端工作空间与原绑定不一致。已停止同步，请核对服务器和工作空间。';

export type ConnectionDraft = {
  serverUrl?: string | null;
  token?: string | null;
  allowLocal?: boolean;
};

type Saved = { server_url: string | null; token_cipher: string | null; allow_local: number };

export function normalizeServerOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('请填写完整的同步服务器地址。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
      || parsed.search || parsed.hash || /[\\?#]/.test(raw)) {
    throw new Error('请填写 http 或 https 服务地址，去掉账号、密码、查询参数和锚点。');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export function checkedToken(raw: string): string {
  const token = raw.trim();
  if (!/^shn_[a-zA-Z0-9_-]{20,296}$/.test(token)) {
    throw new Error('同步令牌格式应为拾念签发的 shn_… 设备令牌。');
  }
  return token;
}

export function resolveTarget(saved: Saved, draft: ConnectionDraft) {
  const url = draft.serverUrl === undefined ? saved.server_url : draft.serverUrl?.trim();
  const serverUrl = url ? normalizeServerOrigin(url) : null;
  const changed = serverUrl !== saved.server_url;
  const allowLocal = draft.allowLocal ?? (!changed && saved.allow_local === 1);
  return { serverUrl, changed, allowLocal };
}

export function resolveCredentials(saved: Saved, draft: ConnectionDraft, decrypt: (cipher: string) => string) {
  const { serverUrl, changed, allowLocal } = resolveTarget(saved, draft);
  if (!serverUrl) throw new Error('尚未配置云端同步服务器地址，请先填写服务器 URL。');
  let token = draft.token?.trim();
  if (!token && changed) throw new Error('服务器地址已变更，请填写新服务器签发的设备令牌。');
  if (!token && saved.token_cipher) {
    try {
      token = decrypt(saved.token_cipher);
    } catch {
      throw new Error('无法读取已保存的设备令牌，请重新填写。');
    }
  }
  if (!token) throw new Error('尚未配置云端同步令牌，请填写设备令牌。');
  return { serverUrl, token: checkedToken(token), allowLocal };
}

export class SyncAccessError extends Error {}

/** 绑定后的每次读写均携带预期工作空间。服务端先核验再写入，客户端先核验再结算。 */
export function bindSyncFetch(guarded: typeof fetch, workspaceId: string | null): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (workspaceId) headers.set(WORKSPACE_HEADER, workspaceId);
    const res = await guarded(input, { ...init, headers });
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new SyncAccessError(res.status === 401
        ? '设备令牌已失效或已撤销，请重新配对。'
        : '设备权限不足，请在云端检查读写和同步授权。');
    }
    if (workspaceId && (res.status === 409 || (res.ok && res.headers.get(WORKSPACE_HEADER) !== workspaceId))) {
      await res.body?.cancel();
      throw new SyncAccessError(WORKSPACE_MISMATCH);
    }
    return res;
  };
}

const statusSchema = z.object({
  protocolVersion: z.literal('shinian-sync-v1'),
  workspaceId: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/).optional(),
  canPush: z.boolean().optional(),
  latestSeq: z.number().int().nonnegative(),
  counts: z.record(z.string(), z.number().int().nonnegative()).optional(),
});

export async function requestSyncStatus(
  guarded: typeof fetch,
  serverUrl: string,
  token: string,
  workspaceId: string | null,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(12_000);
  const res = await guarded(serverUrl + '/api/agent/v1/sync/status', {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error('远端返回 HTTP ' + res.status);
  }
  const status = statusSchema.safeParse(await res.json().catch(() => null));
  if (!status.success) throw new Error('此地址未返回有效的拾念同步状态，请核对服务版本和地址。');
  const data = status.data;
  if (data.workspaceId !== (res.headers.get(WORKSPACE_HEADER) ?? undefined) ||
      (workspaceId && data.workspaceId !== workspaceId)) throw new Error(WORKSPACE_MISMATCH);
  return data;
}
