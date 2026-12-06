import type { FastifyPluginAsync } from 'fastify';
import { ping } from '../db.js';
import type { Deps } from '../app.js';

export function healthRoutes({ db, storage }: Deps): FastifyPluginAsync {
  return async (app) => {
    app.get('/health', async (_request, reply) => {
      const [banco, armazenamento] = await Promise.all([ping(db), storage.ping()]);
      const ok = banco && armazenamento;
      return reply.code(ok ? 200 : 503).send({
        status: ok ? 'ok' : 'degraded',
        database: banco ? 'up' : 'down',
        storage: armazenamento ? 'up' : 'down',
      });
    });
  };
}
