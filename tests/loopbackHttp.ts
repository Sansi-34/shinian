import { once } from 'node:events';
import type { Server } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { listenForHttp } from '../src/core/loopbackHttp.ts';

export function listenFixture(server: Server): Promise<void> {
  return listenForHttp('127.0.0.1', 0, options => once(server.listen(options), 'listening'));
}

export function listenFastifyFixture(app: FastifyInstance): Promise<void> {
  return listenForHttp('127.0.0.1', 0, options => app.listen(options));
}
