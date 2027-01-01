import { randomUUID } from 'node:crypto';
import { sqlite } from './db';
import { WORKSPACE_MISMATCH } from '../core/syncConnection';

const WORKSPACE_KEY = 'sync_workspace_id_v1';

function setting(key: string): string | null {
  const row = sqlite.prepare('SELECT value FROM workspace_settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function remember(key: string, value: string) {
  sqlite.prepare('INSERT OR IGNORE INTO workspace_settings (key, value, updated_at) VALUES (?, ?, ?)')
    .run(key, value, Date.now());
}

export function existingWorkspaceId() {
  return setting(WORKSPACE_KEY);
}

export function getSyncWorkspaceId(): string {
  const id = existingWorkspaceId();
  if (id) return id;
  remember(WORKSPACE_KEY, 'ws_' + randomUUID());
  return setting(WORKSPACE_KEY)!;
}

// 在配置提交时换代，普通同步、刷新统计、读取状态不会使另一个设置窗口失效。
const BINDING_KEY = 'sync_binding_generation_v1';
export const currentSyncBindingId = () => setting(BINDING_KEY) ?? getSyncWorkspaceId();

export function rotateSyncBindingId() {
  sqlite.prepare(`INSERT INTO workspace_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(BINDING_KEY, randomUUID(), Date.now());
}

const pinKey = (url: string) => 'sync_remote_workspace_v1:' + url;
export const pinnedWorkspace = (url: string | null) => url ? setting(pinKey(url)) : null;

export function pinWorkspace(url: string, id: string) {
  remember(pinKey(url), id);
  if (pinnedWorkspace(url) !== id) throw new Error(WORKSPACE_MISMATCH);
}
