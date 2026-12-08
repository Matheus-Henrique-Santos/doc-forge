import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireScope } from '../auth.js';
import type { Deps } from '../app.js';
import { ProblemError } from '../problem.js';
import { assertPublicHost } from '../netguard.js';
import { generateSecret, WEBHOOK_EVENTS, webhooksAllowPrivate } from '../webhooks.js';

interface WebhookRow {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  created_at: Date;
}

const apresentar = (w: WebhookRow) => ({ id: w.id, url: w.url, events: w.events, active: w.active, createdAt: w.created_at.toISOString() });

export function webhooksRoutes(deps: Deps): FastifyPluginAsync {
  const { db, config } = deps;

  async function doCliente(clientId: string, id: string): Promise<WebhookRow> {
    const { rows } = await db.query<WebhookRow>('SELECT * FROM webhooks WHERE id = $1 AND client_id = $2', [id, clientId]);
    if (!rows[0]) throw new ProblemError(404, 'webhook_not_found', 'Webhook não encontrado.');
    return rows[0];
  }

  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(deps.db, deps.rateLimiter));
    const escopo = { preHandler: requireScope('renders:write') };
    const params = z.object({ id: z.uuid() });

    app.post(
      '/v1/webhooks',
      {
        ...escopo,
        schema: {
          body: z
            .object({ url: z.url({ protocol: /^https?$/ }).max(2000), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).default([...WEBHOOK_EVENTS]) })
            .strict(),
        },
      },
      async (request, reply) => {
        const { url, events } = request.body;
        if (config.APP_ENV === 'production' && !url.startsWith('https://')) {
          throw new ProblemError(422, 'insecure_webhook_url', 'Em produção o webhook precisa ser https.');
        }
        if (!webhooksAllowPrivate(config)) {
          try {
            await assertPublicHost(url);
          } catch {
            // Mesma resposta para "não resolve" e "rede privada": não serve de sonda da rede interna.
            throw new ProblemError(422, 'webhook_url_not_allowed', 'A URL do webhook precisa apontar para um endereço público na internet.');
          }
        }
        const secret = generateSecret();
        const { rows } = await db.query<WebhookRow>(
          'INSERT INTO webhooks (client_id, url, secret, events) VALUES ($1, $2, $3, $4) RETURNING *',
          [request.client.id, url, secret, [...new Set(events)]],
        );
        // O segredo aparece só aqui: guarde-o para conferir a assinatura das entregas.
        return reply.code(201).header('location', `/v1/webhooks/${rows[0]!.id}`).send({ ...apresentar(rows[0]!), secret });
      },
    );

    app.get('/v1/webhooks', escopo, async (request) => {
      const { rows } = await db.query<WebhookRow>('SELECT * FROM webhooks WHERE client_id = $1 ORDER BY created_at DESC', [request.client.id]);
      return { webhooks: rows.map(apresentar) };
    });

    app.delete('/v1/webhooks/:id', { ...escopo, schema: { params } }, async (request, reply) => {
      await doCliente(request.client.id, request.params.id);
      await db.query('UPDATE webhooks SET active = false WHERE id = $1', [request.params.id]);
      return reply.code(204).send();
    });

    app.get('/v1/webhooks/:id/deliveries', { ...escopo, schema: { params } }, async (request) => {
      await doCliente(request.client.id, request.params.id);
      const { rows } = await db.query<{
        id: string; event: string; status: string; attempts: number; next_attempt_at: Date;
        last_status: number | null; last_error: string | null; created_at: Date; delivered_at: Date | null;
      }>('SELECT * FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY created_at DESC LIMIT 50', [request.params.id]);
      return {
        deliveries: rows.map((d) => ({
          id: d.id,
          event: d.event,
          status: d.status,
          attempts: d.attempts,
          lastStatus: d.last_status,
          lastError: d.last_error,
          nextAttemptAt: d.status === 'pending' ? d.next_attempt_at.toISOString() : null,
          createdAt: d.created_at.toISOString(),
          deliveredAt: d.delivered_at?.toISOString() ?? null,
        })),
      };
    });
  };
}
