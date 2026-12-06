import type { FastifyPluginAsync } from 'fastify';
import { authenticate } from '../auth.js';
import type { Deps } from '../app.js';

export function meRoutes({ db }: Deps): FastifyPluginAsync {
  return async (app) => {
    app.get('/v1/me', { onRequest: authenticate(db) }, async (request) => ({
      id: request.client.id,
      name: request.client.name,
      scopes: request.client.scopes,
    }));
  };
}
