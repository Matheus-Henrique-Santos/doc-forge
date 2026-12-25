import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireScope } from '../auth.js';
import type { AppDeps } from '../app.js';
import { ProblemError } from '../problem.js';
import { validateTemplate } from '../templates/engine.js';
import { findTemplate, presentTemplate, saveTemplate } from '../templates/store.js';

export const templateName = z.string().regex(/^[a-z0-9_-]{1,64}$/, 'use de 1 a 64 caracteres: a-z, 0-9, _ ou -');
const MAX_TEMPLATE_BYTES = 512 * 1024;

const dados = z.record(z.string(), z.unknown());

export function templatesRoutes(deps: AppDeps): FastifyPluginAsync {
  const { db } = deps;
  const naoEncontrado = (nome: string, versao?: number) =>
    new ProblemError(404, 'template_not_found', versao ? `Template ${nome} v${versao} não encontrado.` : `Template ${nome} não encontrado.`);

  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(deps.db, deps.rateLimiter));

    app.put(
      '/v1/templates/:name',
      {
        preHandler: requireScope('templates:write'),
        schema: {
          params: z.object({ name: templateName }),
          body: z.object({ html: z.string().min(1), css: z.string().default(''), sampleData: dados.optional() }).strict(),
        },
      },
      async (request, reply) => {
        const { html, css, sampleData } = request.body;
        if (Buffer.byteLength(html + css, 'utf8') > MAX_TEMPLATE_BYTES) {
          throw new ProblemError(413, 'template_too_large', 'HTML + CSS do template passam de 512 KB.');
        }
        validateTemplate(html);
        const { template, created } = await saveTemplate(db, request.client.id, request.params.name, { html, css, sampleData });
        return reply.code(created ? 201 : 200).send(presentTemplate(template));
      },
    );

    app.get(
      '/v1/templates/:name',
      { preHandler: requireScope('templates:read'), schema: { params: z.object({ name: templateName }) } },
      async (request) => {
        const t = await findTemplate(db, request.client.id, request.params.name);
        if (!t) throw naoEncontrado(request.params.name);
        return presentTemplate(t);
      },
    );

    app.get(
      '/v1/templates/:name/versions/:version',
      {
        preHandler: requireScope('templates:read'),
        schema: { params: z.object({ name: templateName, version: z.coerce.number().int().min(1).max(1_000_000) }) },
      },
      async (request) => {
        const t = await findTemplate(db, request.client.id, request.params.name, request.params.version);
        if (!t) throw naoEncontrado(request.params.name, request.params.version);
        return presentTemplate(t);
      },
    );

    app.post(
      '/v1/templates/:name/preview',
      {
        preHandler: requireScope('templates:read'),
        schema: {
          params: z.object({ name: templateName }),
          body: z.object({ data: dados.optional(), version: z.number().int().min(1).max(1_000_000).optional() }).strict().default({}),
        },
      },
      async (request, reply) => {
        const { data, version } = request.body;
        const t = await findTemplate(db, request.client.id, request.params.name, version);
        if (!t) throw naoEncontrado(request.params.name, version);
        const html = await deps.workers.renderTemplate(t.html, t.css, data ?? t.sample_data ?? {}, { trace: request.trace });
        // A prévia é HTML do próprio cliente: CSP bloqueia scripts e rede se alguém abrir no navegador.
        return reply
          .type('text/html; charset=utf-8')
          .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:")
          .header('x-template-version', String(t.version))
          .send(html);
      },
    );
  };
}
