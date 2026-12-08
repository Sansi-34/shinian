/**
 * src/client/v2/desktop/draftStore.ts
 * Vault 隔离的编辑草稿保护与未保存离开提醒：
 *  - 使用 sessionStorage 按 vaultId + scopeKey 隔离暂存，避免不同工作空间草稿互相串扰；
 *  - 单条草稿设合理长度与数量保护，提交或显式放弃后立即清除；
 *  - 提供 useUnsavedWarning(dirty) 在存在未保存编辑时挂载原生 beforeunload 防误关窗口丢字。
 */
import { useEffect } from 'react';

const DRAFT_PREFIX = 'shinian.draft.v1:';
const MAX_DRAFT_BYTES = 32_000;

export interface StoredDraft<T = string> {
  value: T;
  updatedAt: number;
}

function makeKey(vaultId: string | null | undefined, scopeKey: string): string {
  const safeVault = (vaultId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${DRAFT_PREFIX}${safeVault}:${scopeKey}`;
}

export function readDraft<T = string>(
  vaultId: string | null | undefined,
  scopeKey: string
): StoredDraft<T> | null {
  try {
    const raw = sessionStorage.getItem(makeKey(vaultId, scopeKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredDraft<T>;
    if (!parsed || typeof parsed !== 'object' || !('value' in parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeDraft<T = string>(
  vaultId: string | null | undefined,
  scopeKey: string,
  value: T
): void {
  try {
    const payload = JSON.stringify({ value, updatedAt: Date.now() } satisfies StoredDraft<T>);
    if (payload.length > MAX_DRAFT_BYTES) return;
    sessionStorage.setItem(makeKey(vaultId, scopeKey), payload);
  } catch {
    /* sessionStorage 满或禁用时静默降级，不中断编辑 */
  }
}

export function clearDraft(vaultId: string | null | undefined, scopeKey: string): void {
  try {
    sessionStorage.removeItem(makeKey(vaultId, scopeKey));
  } catch {
    /* ignore */
  }
}

/** 清理某个 Vault 在当前会话中的所有暂存草稿（切换工作空间时调用，避免跨 Vault 残留） */
export function clearVaultDrafts(vaultId: string | null | undefined): void {
  try {
    const prefix = `${DRAFT_PREFIX}${(vaultId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_')}:`;
    const toRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(prefix)) toRemove.push(k);
    }
    for (const k of toRemove) sessionStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}

/** 存在未保存修改时注册 beforeunload 保护，防止误关闭应用窗口丢失编辑内容 */
export function useUnsavedWarning(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);
}
