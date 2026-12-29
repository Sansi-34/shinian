import { currentTenant, sqlite } from './db';

// 同一租户库可通过不同连接访问；切换目标时只撤销这个库的在途操作。
// 每次重置都作废旧信号，即使地址随后又被改回原值。
const bindings = new Map<string | object, { controller: AbortController; users: number }>();

function tenantKey() {
  return sqlite.memory ? currentTenant() : sqlite.name;
}

export async function withSyncBinding<T>(run: (binding: AbortSignal) => Promise<T>): Promise<T> {
  const key = tenantKey();
  const entry = bindings.get(key) ?? { controller: new AbortController(), users: 0 };
  bindings.set(key, entry);
  entry.users += 1;
  try {
    return await run(entry.controller.signal);
  } finally {
    entry.users -= 1;
    if (entry.users === 0 && bindings.get(key) === entry) bindings.delete(key);
  }
}

export function invalidateSyncBinding(): void {
  const key = tenantKey();
  const entry = bindings.get(key);
  bindings.delete(key);
  entry?.controller.abort(new Error('同步目标或配置已更改，已中止旧同步。'));
}
