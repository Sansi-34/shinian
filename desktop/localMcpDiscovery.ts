import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function endpoint(port: number, pid: number, updatedAt: number) {
  const host = 'http://127.0.0.1:' + port;
  return { mcpUrl: host + '/mcp', restBaseUrl: host + '/api/agent/v1',
    openApiUrl: host + '/api/agent/v1/openapi.json', port, pid, updatedAt };
}

function isStale(text: string): boolean {
  const { port, pid, updatedAt } = JSON.parse(text);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 ||
      !Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(updatedAt) || updatedAt <= 0) return false;
  if (text !== JSON.stringify(endpoint(port, pid, updatedAt), null, 2) + '\n') return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** 仅发布无凭据的本机地址。其他实例的记录、未知内容和目录联接均保留。 */
export function createLocalMcpDiscovery(home: string) {
  const file = path.join(home, '.shinian-mcp-endpoint.json');
  let published: string | null = null;
  return (port: number | null): void => {
    if (port === null && published === null) return;
    try {
      let old: string | null = null;
      try {
        const entry = fs.lstatSync(file);
        if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size > 4096) return;
        old = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
      }
      if (port === null) {
        if (old !== null && old === published) fs.unlinkSync(file);
        published = null;
        return;
      }
      if (old !== null && old !== published && !isStale(old)) return;
      const next = JSON.stringify(endpoint(port, process.pid, Date.now()), null, 2) + '\n';
      if (next === published && old === published) return;
      if (old === null) {
        fs.writeFileSync(file, next, { flag: 'wx', mode: 0o600 });
      } else {
        const temp = file + '.' + randomUUID();
        fs.writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
        try {
          if (fs.readFileSync(file, 'utf8') !== old) return;
          fs.renameSync(temp, file);
        } finally {
          try { fs.unlinkSync(temp); } catch { /* 文件已移动 */ }
        }
      }
      published = next;
    } catch {
      // 端口发现是可选能力，失败不阻塞启动或退出。
    }
  };
}
