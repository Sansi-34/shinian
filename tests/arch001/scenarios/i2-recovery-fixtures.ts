import { NOW, closeHarness } from '../_harness.ts';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type Database from 'better-sqlite3';

const dbMod = await import('../../../src/db/db.ts');
const syncMod = await import('../../../src/server/syncEngineService.ts');
const attemptWrites = await import('../../../src/db/attemptWrites.ts');

const TOKEN = 'shn_synthetic_arch001i2_recovery_http_token';
const activeServers = new Set<http.Server>();

after(async () => {
  for (const srv of [...activeServers]) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    activeServers.delete(srv);
  }
  closeHarness();
});

interface MockPullPushHooks {
  onPull?: (
    cursor: number,
    limit: number,
    realResult: ReturnType<typeof syncMod.pullSyncChanges>,
  ) => unknown;
  onPush?: (
    changes: Parameters<typeof syncMod.applyClientPush>[0],
    runReal: () => ReturnType<typeof syncMod.applyClientPush>,
  ) => { drop?: boolean; body?: unknown; statusCode?: number };
}

export async function startDualTenantServer(
  tenantB: Database.Database,
  hooks: MockPullPushHooks = {},
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/agent/v1/sync/pull') {
      const cursor = Number(url.searchParams.get('cursor') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '200');
      const real = dbMod.runWithTenant(tenantB, () => syncMod.pullSyncChanges(cursor, limit));
      const result = hooks.onPull ? hooks.onPull(cursor, limit, real) : real;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/agent/v1/sync/push') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            changes: Parameters<typeof syncMod.applyClientPush>[0];
          };
          const runReal = () => dbMod.runWithTenant(tenantB, () => syncMod.applyClientPush(body.changes ?? []));
          if (hooks.onPush) {
            const out = hooks.onPush(body.changes ?? [], runReal);
            if (out.drop) {
              req.socket.destroy();
              return;
            }
            res.writeHead(out.statusCode ?? 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out.body ?? {}));
            return;
          }
          const result = runReal();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  activeServers.add(server);
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

export async function closeServer(server: http.Server): Promise<void> {
  activeServers.delete(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export function configureClient(conn: Database.Database, baseUrl: string, resetCursors = true): void {
  dbMod.runWithTenant(conn, () => {
    syncMod.updateSyncRemoteConfig({
      enabled: true,
      serverUrl: baseUrl,
      token: TOKEN,
      allowLocal: true,
      deviceName: 'Device-A',
      resetCursors,
    });
  });
}

export function insertCap(conn: Database.Database, id: string, rawText: string, rev = 1, ts = NOW): void {
  conn
    .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, rawText, 'thought', rev, ts, ts);
}

export function seedAttempt(
  conn: Database.Database,
  capId: string,
  attId: string,
  state: 'todo' | 'in_progress' | 'done' | 'interrupted' | 'cancelled' = 'done',
  resultText: string | null = null,
): void {
  insertCap(conn, capId, `母念头 ${capId}`, 1, NOW);
  attemptWrites.insertAttempt({
    id: attId,
    captureId: capId,
    step: `实践步骤 ${attId}`,
    state,
    resultText,
    origin: 'manual',
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

type AttSnap = { id: string; state: string; revision: number; result_text: string | null; step: string };
export function readAttempt(conn: Database.Database, id: string): AttSnap | null {
  return (conn.prepare('SELECT id, state, revision, result_text, step FROM attempts WHERE id = ?').get(id) as AttSnap | undefined) ?? null;
}
