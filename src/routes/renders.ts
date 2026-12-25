import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireScope } from '../auth.js';
import type { AppDeps } from '../app.js';
import { presentFile } from '../files.js';
import { enqueueRender, findJob, presentJob, renderAndSave } from '../jobs.js';
import { safeFilename } from '../filetype.js';
import { ProblemError } from '../problem.js';
import { findTemplate } from '../templates/store.js';
import { templateName } from './templates.js';

export const MAX_HTML_BYTES = 2 * 1024 * 1024;

const medida = z.string().regex(/^\d{1,3}(\.\d{1,2})?(px|mm|cm|in)$/, 'use um número com px, mm, cm ou in (ex.: 10mm)');

const corpo = z.object({
  html: z.string().min(1, 'informe o HTML').optional(),
  template: templateName.optional(),
  version: z.number().int().min(1).max(1_000_000).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  filename: z.string().max(200).optional(),
  async: z.boolean().default(false),
  options: z
    .object({
      format: z.enum(['A4', 'A5', 'Letter', 'Legal']).default('A4'),
      landscape: z.boolean().default(false),
      printBackground: z.boolean().default(true),
      scale: z.number().min(0.1).max(2).default(1),
      margin: z
        .object({ top: medida.default('10mm'), right: medida.default('10mm'), bottom: medida.default('10mm'), left: medida.default('10mm') })
        .strict()
        .default({ top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' }),
    })
    .strict()
    .default({
      format: 'A4',
      landscape: false,
      printBackground: true,
      scale: 1,
      margin: { top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' },
    }),
})
  .strict()
  .refine((c) => (c.html === undefined) !== (c.template === undefined), {
    message: 'envie html OU template (um dos dois)',
    path: ['html'],
  })
  .refine((c) => c.template !== undefined || (c.version === undefined && c.data === undefined), {
    message: 'version e data só valem com template',
    path: ['template'],
  });

export function rendersRoutes(deps: AppDeps): FastifyPluginAsync {
  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(deps.db, deps.rateLimiter));

    app.post(
      '/v1/renders',
      { preHandler: requireScope('renders:write'), bodyLimit: MAX_HTML_BYTES * 2, schema: { body: corpo } },
      async (request, reply) => {
        const { filename, options } = request.body;
        let html = request.body.html ?? '';
        let origem: { name: string; version: number } | null = null;
        if (request.body.template) {
          const t = await findTemplate(deps.db, request.client.id, request.body.template, request.body.version);
          if (!t) throw new ProblemError(404, 'template_not_found', `Template ${request.body.template} não encontrado.`);
          html = await deps.workers.renderTemplate(t.html, t.css, request.body.data ?? {}, { trace: request.trace });
          origem = { name: t.name, version: t.version };
        }
        if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
          throw new ProblemError(413, 'html_too_large', 'O HTML passa de 2 MB. Reduza imagens embutidas.');
        }
        const base = filename ?? (origem ? `${origem.name}-v${origem.version}` : undefined);
        const nome = safeFilename(base?.toLowerCase().endsWith('.pdf') ? base : base && `${base}.pdf`, 'application/pdf');
        const pedido = { html, options, filename: nome, template: origem };
        if (request.body.async) {
          // Erros de dados (template, variável, tamanho) já saíram acima; o worker só gera e guarda.
          const job = await enqueueRender(deps, request.client.id, pedido, request.trace);
          return reply.code(202).header('location', `/v1/jobs/${job.id}`).send(await presentJob(deps, job));
        }
        const linha = await renderAndSave(deps, request.client.id, pedido);
        return reply.code(201).header('location', `/v1/files/${linha.id}`).send(await presentFile(deps, linha));
      },
    );

    app.get(
      '/v1/jobs/:id',
      { preHandler: requireScope('renders:write'), schema: { params: z.object({ id: z.uuid() }) } },
      async (request) => {
        const job = await findJob(deps, request.client.id, request.params.id);
        if (!job) throw new ProblemError(404, 'job_not_found', 'Trabalho não encontrado.');
        return presentJob(deps, job);
      },
    );
  };
}
