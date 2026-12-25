import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { PDFDocument } from 'pdf-lib';
import { z } from 'zod';
import { authenticate, requireScope } from '../auth.js';
import type { AppDeps } from '../app.js';
import { findFile, presentFile, saveFile, type FileRow } from '../files.js';
import { safeFilename } from '../filetype.js';
import { createGhostscriptCompressor } from '../pdf/compress.js';
import type { ImageInput } from '../pdf/images.js';
import { loadPdf, mergePdfs, splitPdf, stampPdf } from '../pdf/tools.js';
import { ProblemError } from '../problem.js';

const nomePdf = (nome: string | undefined, padrao: string) =>
  safeFilename(nome ? (nome.toLowerCase().endsWith('.pdf') ? nome : `${nome}.pdf`) : padrao, 'application/pdf');

export function pdfRoutes(deps: AppDeps): FastifyPluginAsync {
  const { db, storage } = deps;
  const compressor = createGhostscriptCompressor({
    binary: deps.config.GHOSTSCRIPT_PATH,
    timeoutMs: deps.config.COMPRESS_TIMEOUT_MS,
    concurrency: deps.config.COMPRESS_CONCURRENCY,
  });

  /** Carrega um PDF do próprio cliente; de outro cliente ou inexistente → 404. */
  async function linhaDoCliente(clientId: string, id: string): Promise<FileRow> {
    const linha = await findFile(db, clientId, id);
    if (!linha) throw new ProblemError(404, 'file_not_found', `Arquivo ${id} não encontrado.`, { fileId: id });
    return linha;
  }

  async function carregar(clientId: string, id: string): Promise<{ linha: FileRow; doc: PDFDocument; bytes: Buffer }> {
    const linha = await linhaDoCliente(clientId, id);
    if (linha.content_type !== 'application/pdf') {
      throw new ProblemError(422, 'not_a_pdf', `O arquivo ${id} é ${linha.content_type}, não PDF.`, { fileId: id });
    }
    const bytes = await storage.get(linha.storage_key);
    return { linha, doc: await loadPdf(bytes, `O arquivo ${id}`), bytes };
  }

  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(deps.db, deps.rateLimiter));
    const escopo = { preHandler: requireScope('pdf:write') };

    app.post(
      '/v1/pdf/merge',
      {
        ...escopo,
        schema: { body: z.object({ files: z.array(z.uuid()).min(2).max(20), filename: z.string().max(200).optional() }).strict() },
      },
      async (request, reply) => {
        // Soma conferida pelos metadados antes de baixar qualquer byte do armazenamento.
        const linhas = [];
        for (const id of request.body.files) linhas.push(await linhaDoCliente(request.client.id, id));
        const total = linhas.reduce((soma, l) => soma + Number(l.size_bytes), 0);
        const maximo = deps.config.MERGE_MAX_TOTAL_MB * 1024 * 1024;
        if (total > maximo) {
          throw new ProblemError(413, 'merge_too_large', `Os arquivos somam ${(total / 1048576).toFixed(1)} MB; o limite para juntar é ${deps.config.MERGE_MAX_TOTAL_MB} MB.`, {
            totalBytes: total,
            maxBytes: maximo,
          });
        }
        const docs = [];
        for (const id of request.body.files) docs.push((await carregar(request.client.id, id)).doc);
        const { pdf, pages } = await mergePdfs(docs);
        const linha = await saveFile(deps, request.client.id, pdf, 'application/pdf', nomePdf(request.body.filename, 'juntado.pdf'), {
          source: 'transform',
          pages,
        });
        return reply.code(201).header('location', `/v1/files/${linha.id}`).send(await presentFile(deps, linha));
      },
    );

    app.post(
      '/v1/pdf/split',
      { ...escopo, schema: { body: z.object({ file: z.uuid(), ranges: z.array(z.string().max(11)).min(1).max(50) }).strict() } },
      async (request, reply) => {
        const { linha, doc } = await carregar(request.client.id, request.body.file);
        const base = linha.filename.replace(/\.pdf$/i, '');
        const partes = await splitPdf(doc, request.body.ranges);
        const arquivos = [];
        for (const parte of partes) {
          const salvo = await saveFile(deps, request.client.id, parte.pdf, 'application/pdf', nomePdf(`${base}-p${parte.range}`, 'parte.pdf'), {
            source: 'transform',
            pages: parte.pages,
          });
          arquivos.push({ range: parte.range, ...(await presentFile(deps, salvo)) });
        }
        return reply.code(201).send({ files: arquivos });
      },
    );

    app.post(
      '/v1/pdf/stamp',
      {
        ...escopo,
        schema: {
          body: z
            .object({
              file: z.uuid(),
              text: z.string().trim().min(1).max(200),
              position: z.enum(['header', 'footer', 'diagonal']).default('footer'),
              filename: z.string().max(200).optional(),
            })
            .strict(),
        },
      },
      async (request, reply) => {
        const { linha, doc } = await carregar(request.client.id, request.body.file);
        const { pdf, pages } = await stampPdf(doc, request.body.text, request.body.position);
        const padrao = linha.filename.replace(/\.pdf$/i, '') + '-carimbado.pdf';
        const salvo = await saveFile(deps, request.client.id, pdf, 'application/pdf', nomePdf(request.body.filename, padrao), {
          source: 'transform',
          pages,
        });
        return reply.code(201).header('location', `/v1/files/${salvo.id}`).send(await presentFile(deps, salvo));
      },
    );

    app.post(
      '/v1/pdf/compress',
      {
        ...escopo,
        schema: {
          body: z
            .object({
              file: z.uuid(),
              quality: z.enum(['screen', 'ebook', 'printer']).default('ebook'),
              filename: z.string().max(200).optional(),
            })
            .strict(),
        },
      },
      async (request, reply) => {
        const { linha, doc, bytes } = await carregar(request.client.id, request.body.file);
        const resultado = await compressor.compress(bytes, request.body.quality);
        const padrao = linha.filename.replace(/\.pdf$/i, '') + '-comprimido.pdf';
        const salvo = await saveFile(deps, request.client.id, resultado.pdf, 'application/pdf', nomePdf(request.body.filename, padrao), {
          source: 'transform',
          pages: doc.getPageCount(),
        });
        return reply
          .code(201)
          .header('location', `/v1/files/${salvo.id}`)
          .send({
            ...(await presentFile(deps, salvo)),
            compressed: resultado.compressed,
            bytesBefore: resultado.bytesBefore,
            bytesAfter: resultado.bytesAfter,
          });
      },
    );

    app.post(
      '/v1/images/to-pdf',
      {
        ...escopo,
        schema: {
          body: z
            .object({
              files: z.array(z.uuid()).min(1).max(50),
              pageSize: z.enum(['fit', 'A4', 'Letter']).default('fit'),
              margin: z.number().min(0).max(72).default(0),
              filename: z.string().max(200).optional(),
            })
            .strict(),
        },
      },
      async (request, reply) => {
        // Como no merge: tudo vai para a memória, então a soma é conferida antes de baixar.
        const linhas: Array<{ linha: FileRow; type: ImageInput['type'] }> = [];
        for (const id of request.body.files) {
          const linha = await linhaDoCliente(request.client.id, id);
          if (linha.content_type !== 'image/png' && linha.content_type !== 'image/jpeg') {
            throw new ProblemError(422, 'not_an_image', `O arquivo ${id} é ${linha.content_type}, não PNG/JPEG.`, { fileId: id });
          }
          linhas.push({ linha, type: linha.content_type });
        }
        const total = linhas.reduce((soma, l) => soma + Number(l.linha.size_bytes), 0);
        const maximo = deps.config.MERGE_MAX_TOTAL_MB * 1024 * 1024;
        if (total > maximo) {
          throw new ProblemError(413, 'images_too_large', `As imagens somam ${(total / 1048576).toFixed(1)} MB; o limite por pedido é ${deps.config.MERGE_MAX_TOTAL_MB} MB.`, {
            totalBytes: total,
            maxBytes: maximo,
          });
        }
        const imagens: ImageInput[] = [];
        for (const { linha, type } of linhas) imagens.push({ bytes: await storage.get(linha.storage_key), type, label: `O arquivo ${linha.id}` });
        const { pdf, pages } = await deps.workers.imagesToPdf(
          imagens,
          { pageSize: request.body.pageSize, margin: request.body.margin },
          { trace: request.trace },
        );
        const salvo = await saveFile(deps, request.client.id, pdf, 'application/pdf', nomePdf(request.body.filename, 'imagens.pdf'), {
          source: 'transform',
          pages,
        });
        return reply.code(201).header('location', `/v1/files/${salvo.id}`).send(await presentFile(deps, salvo));
      },
    );
  };
}
