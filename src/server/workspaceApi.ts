import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from 'fastify';
import { z } from 'zod';
import { sqlite } from '../db/db';

export const resourceId = z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/);
export const idParams = z.strictObject({ id: resourceId });
export const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const operationId = z.string().trim().min(1).max(200);
export const timeMs = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const pageInput = {
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(100)).optional(),
  offset: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(1_000_000)).optional(),
};
export const empty = z.strictObject({});

export class WorkspaceError extends Error {
  constructor(readonly status: number, readonly error: string, readonly details: Record<string, unknown> = {}) {
    super(error);
  }
}

export function required<T>(row: T | undefined | null, error: string): T {
  if (row == null) throw new WorkspaceError(404, error);
  return row;
}

export function assertRevision(currentRevision: number, expectedRevision: number): void {
  if (currentRevision !== expectedRevision) throw new WorkspaceError(409, 'revision_conflict', { currentRevision });
}

export function fingerprint(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

type Receipt = { target_type: string; request_fingerprint: string; response_json: string };

export function readReceipt<T>(key: string, kind: string, hash: string): T | null {
  const row = sqlite.prepare('SELECT * FROM mutation_receipts WHERE operation_key = ?').get(key) as Receipt | undefined;
  if (!row) return null;
  if (row.target_type !== kind || row.request_fingerprint !== hash) throw new WorkspaceError(409, 'operation_id_conflict');
  return JSON.parse(row.response_json) as T;
}

export function writeReceipt(key: string, kind: string, hash: string, result: unknown): void {
  sqlite.prepare(`INSERT INTO mutation_receipts
    (operation_key,target_type,request_fingerprint,response_json,created_at) VALUES (?,?,?,?,?)`)
    .run(key, kind, hash, JSON.stringify(result), Date.now());
}

export function page<T>(rows: T[], limit: number, offset: number) {
  return { items: rows.slice(0, limit), limit, offset, nextOffset: rows.length > limit ? offset + limit : null };
}

export function route(
  app: FastifyInstance,
  method: HTTPMethods,
  url: string,
  handler: (req: FastifyRequest, reply: FastifyReply) => unknown,
): void {
  app.route({
    method, url,
    async handler(req, reply) {
      try {
        return await handler(req, reply);
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.code(400).send({
            error: 'invalid_request',
            issues: error.issues.map(({ path, code }) => ({ path, code })),
          });
        }
        if (error instanceof WorkspaceError) return reply.code(error.status).send({ error: error.error, ...error.details });
        req.log.error({ method, route: url }, 'workspace request failed');
        return reply.code(500).send({ error: 'internal_error' });
      }
    },
  });
}
