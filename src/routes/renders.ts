import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireScope } from '../auth.js';
import type { Deps } from '../app.js';
import { presentFile, saveFile } from '../files.js';
import { safeFilename } from '../filetype.js';
import { ProblemError } from '../problem.js';

export const MAX_HTML_BYTES = 2 * 1024 * 1024;

const medida = z.string().regex(/^\d{1,3}(\.\d{1,2})?(px|mm|cm|in)$/, 'use um número com px, mm, cm ou in (ex.: 10mm)');

const corpo = z.object({
  html: z.string().min(1, 'informe o HTML'),
  filename: z.string().max(200).optional(),
  options: z
    .object({
      format: z.enum(['A4', 'Letter', 'Legal']).default('A4'),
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
}).strict();

export function rendersRoutes(deps: Deps): FastifyPluginAsync {
  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(deps.db));

    app.post(
      '/v1/renders',
      { preHandler: requireScope('renders:write'), bodyLimit: MAX_HTML_BYTES * 2, schema: { body: corpo } },
      async (request, reply) => {
        const { html, filename, options } = request.body;
        if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
          throw new ProblemError(413, 'html_too_large', 'O HTML passa de 2 MB. Reduza imagens embutidas.');
        }
        const { pdf, pages } = await deps.renderer.render(html, options);
        const nome = safeFilename(filename?.toLowerCase().endsWith('.pdf') ? filename : filename && `${filename}.pdf`, 'application/pdf');
        const linha = await saveFile(deps, request.client.id, pdf, 'application/pdf', nome, { source: 'render', pages });
        return reply.code(201).header('location', `/v1/files/${linha.id}`).send(await presentFile(deps, linha));
      },
    );
  };
}
