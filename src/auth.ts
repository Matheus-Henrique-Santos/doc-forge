import type { FastifyReply, FastifyRequest } from 'fastify';
import { findClientByKey, type ApiClient } from './clients.js';
import type { Db } from './db.js';
import { isKeyFormat, type Scope } from './keys.js';
import { ProblemError } from './problem.js';
import type { RateLimiter } from './ratelimit.js';

declare module 'fastify' {
  interface FastifyRequest {
    client: ApiClient;
  }
}

export function authenticate(db: Db, limiter?: RateLimiter) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const cabecalho = request.headers.authorization ?? '';
    const [esquema, chave] = cabecalho.split(' ', 2);
    if (esquema?.toLowerCase() !== 'bearer' || !chave || !isKeyFormat(chave)) {
      throw new ProblemError(401, 'unauthorized', 'Envie a chave de API no cabeçalho Authorization: Bearer df_...');
    }
    const cliente = await findClientByKey(db, chave);
    if (!cliente || !cliente.active) {
      throw new ProblemError(401, 'unauthorized', 'Chave de API inválida ou desativada.');
    }
    request.client = cliente;
    if (limiter?.enabled) {
      const r = limiter.take(cliente.id);
      reply.header('ratelimit-limit', r.limit).header('ratelimit-remaining', r.remaining);
      if (!r.allowed) {
        reply.header('retry-after', r.retryAfterSeconds);
        throw new ProblemError(429, 'rate_limited', `Limite de requisições atingido; tente de novo em ${r.retryAfterSeconds} s.`, {
          retryAfterSeconds: r.retryAfterSeconds,
        });
      }
    }
  };
}

export function requireScope(escopo: Scope) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const { scopes } = request.client;
    if (!scopes.includes(escopo) && !scopes.includes('admin')) {
      throw new ProblemError(403, 'forbidden', `A chave não tem o escopo ${escopo}.`, { requiredScope: escopo });
    }
  };
}
