import multipart from '@fastify/multipart';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { ProblemError, sendProblem } from './problem.js';
import { filesRoutes } from './routes/files.js';
import { healthRoutes } from './routes/health.js';
import { meRoutes } from './routes/me.js';
import { rendersRoutes } from './routes/renders.js';
import { templatesRoutes } from './routes/templates.js';
import { pdfRoutes } from './routes/pdf.js';
import { webhooksRoutes } from './routes/webhooks.js';
import type { PdfRenderer } from './render/renderer.js';
import type { Storage } from './storage.js';

export interface Deps {
  config: Config;
  db: Db;
  storage: Storage;
  renderer: PdfRenderer;
}

export async function buildApp(deps: Deps, opcoes: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opcoes.logger ? { level: 'info', redact: ['req.headers.authorization'] } : false,
    bodyLimit: 1024 * 1024,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(multipart, {
    limits: { fileSize: deps.config.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 5, parts: 6 },
  });

  app.setNotFoundHandler((request, reply) =>
    sendProblem(reply, new ProblemError(404, 'not_found', `Rota ${request.method} ${request.url} não existe.`)),
  );

  app.setErrorHandler((erro: FastifyError, request, reply) => {
    if (erro instanceof ProblemError) return sendProblem(reply, erro);
    if (erro.validation) {
      const campos = erro.validation.map((v) => ({
        field: v.instancePath.replace(/^\//, '').replaceAll('/', '.') || String(v.params?.['missingProperty'] ?? ''),
        message: v.message ?? 'inválido',
      }));
      return sendProblem(reply, new ProblemError(400, 'invalid_request', 'Requisição inválida.', { errors: campos }));
    }
    if (erro.code === 'FST_REQ_FILE_TOO_LARGE') {
      return sendProblem(
        reply,
        new ProblemError(413, 'file_too_large', `O arquivo passa de ${deps.config.MAX_UPLOAD_MB} MB.`),
      );
    }
    if (erro.code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') {
      return sendProblem(
        reply,
        new ProblemError(415, 'unsupported_media_type', 'Envie o arquivo como multipart/form-data no campo "file".'),
      );
    }
    if (erro.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return sendProblem(reply, new ProblemError(413, 'payload_too_large', 'O corpo da requisição é grande demais.'));
    }
    const status = erro.statusCode ?? 500;
    if (status < 500) {
      return sendProblem(reply, new ProblemError(status, 'invalid_request', erro.message));
    }
    request.log.error({ err: erro }, 'erro não tratado');
    return sendProblem(reply, new ProblemError(500, 'internal_error', 'Erro interno. Tente de novo mais tarde.'));
  });

  await app.register(healthRoutes(deps));
  await app.register(meRoutes(deps));
  await app.register(filesRoutes(deps));
  await app.register(rendersRoutes(deps));
  await app.register(templatesRoutes(deps));
  await app.register(pdfRoutes(deps));
  await app.register(webhooksRoutes(deps));
  return app;
}
