import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { IncomingMessage } from 'node:http';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { createMetrics, type Metrics } from './metrics.js';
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
import { createRateLimiter, type RateLimiter } from './ratelimit.js';
import { childSpan, logBindings, parseTraceparent, type Logger, type Trace } from './tracing.js';
import { createWorkerPool, type WorkerPool } from './workers/pool.js';
import { z } from 'zod';

declare module 'fastify' {
  interface FastifyRequest {
    /** Trecho desta requisição: filho do `traceparent` recebido ou raiz de um rastreio novo. */
    trace: Trace;
  }
}

// Mensagens de validação em português (zod 4). Campo ausente ganha uma frase direta em vez de
// "esperava um texto, recebeu undefined"; o resto vem do locale pt-BR do próprio zod.
z.config({
  ...z.locales.ptBR(),
  customError: (issue) => (issue.code === 'invalid_type' && issue.input === undefined ? 'Campo obrigatório.' : undefined),
});

export interface Deps {
  config: Config;
  db: Db;
  storage: Storage;
  renderer: PdfRenderer;
  /** Opcional: sem ele o app cria um a partir de RATE_LIMIT_PER_MINUTE/RATE_LIMIT_BURST. */
  rateLimiter?: RateLimiter;
  /** Opcional: sem ele o app cria um a partir de WORKER_THREADS/WORKER_MAX_QUEUE/TEMPLATE_TIMEOUT_MS e o fecha no close(). */
  workers?: WorkerPool;
  /** Opcional: sem ele o app cria um registro próprio (o `serve` passa o mesmo do listener de /metrics). */
  metrics?: Metrics;
  /** Logger dos laços de fundo (fila e webhooks); o `serve` passa o do app. Sem ele, os laços não registram linhas. */
  log?: Logger;
}

/** Deps depois de completadas pelo buildApp. */
export type AppDeps = Deps & { rateLimiter: RateLimiter; workers: WorkerPool; metrics: Metrics };

/** O trecho nasce junto com o logger da requisição, para que até a 1ª linha ("incoming request") tenha o trace_id. */
const trechos = new WeakMap<IncomingMessage, Trace>();
function trechoDe(raw: IncomingMessage): Trace {
  let trecho = trechos.get(raw);
  if (!trecho) {
    trecho = childSpan(parseTraceparent(raw.headers.traceparent));
    trechos.set(raw, trecho);
  }
  return trecho;
}

/** Níveis de aninhamento aceitos no JSON: muito acima de qualquer uso, e longe de estourar a pilha adiante. */
const MAX_PROFUNDIDADE = 100;

/** Confere chaves e valores do JSON recebido, sem recursão; multipart (corpo ausente aqui) tem tratamento próprio. */
function problemaNoCorpo(corpo: unknown): string | null {
  const pendentes: Array<[valor: unknown, nivel: number]> = [[corpo, 0]];
  for (let atual = pendentes.pop(); atual; atual = pendentes.pop()) {
    const [valor, nivel] = atual;
    if (typeof valor === 'string') {
      if (valor.includes('\0') || !valor.isWellFormed()) return 'O corpo tem um texto com caractere nulo (\\u0000) ou Unicode incompleto.';
    } else if (valor !== null && typeof valor === 'object' && !Buffer.isBuffer(valor)) {
      if (nivel >= MAX_PROFUNDIDADE) return `O corpo tem mais de ${MAX_PROFUNDIDADE} níveis de aninhamento.`;
      const lista = Array.isArray(valor);
      for (const [chave, item] of Object.entries(valor)) {
        if (!lista) pendentes.push([chave, nivel]);
        pendentes.push([item, nivel + 1]);
      }
    }
  }
  return null;
}

export async function buildApp(
  depsEntrada: Deps,
  opcoes: { logger?: boolean | { stream: NodeJS.WritableStream } } = {},
): Promise<FastifyInstance> {
  const config = depsEntrada.config;
  const metrics = depsEntrada.metrics ?? createMetrics({ db: depsEntrada.db });
  const app = Fastify({
    logger: opcoes.logger
      ? { level: 'info', redact: ['req.headers.authorization'], ...(typeof opcoes.logger === 'object' ? { stream: opcoes.logger.stream } : {}) }
      : false,
    bodyLimit: 1024 * 1024,
    childLoggerFactory: (logger, bindings, opcoesDoLog, raw) =>
      logger.child({ ...bindings, ...logBindings(trechoDe(raw as IncomingMessage)) }, opcoesDoLog),
  }).withTypeProvider<ZodTypeProvider>();
  const deps: AppDeps = {
    ...depsEntrada,
    metrics,
    rateLimiter: depsEntrada.rateLimiter ?? createRateLimiter({ perMinute: config.RATE_LIMIT_PER_MINUTE, burst: config.RATE_LIMIT_BURST }),
    workers:
      depsEntrada.workers ??
      createWorkerPool({
        threads: config.WORKER_THREADS,
        maxQueue: config.WORKER_MAX_QUEUE,
        templateTimeoutMs: config.TEMPLATE_TIMEOUT_MS,
        maxMemoryMb: config.WORKER_MAX_MEMORY_MB,
        queueTimeoutMs: config.WORKER_QUEUE_TIMEOUT_MS,
        prewarm: config.WORKER_PREWARM,
        metrics,
        log: app.log,
      }),
  };
  metrics.attachWorkers(() => deps.workers.stats());

  app.decorateRequest('trace', null as unknown as Trace);
  app.addHook('onRequest', async (request) => {
    request.trace = trechoDe(request.raw);
  });
  app.addHook('onResponse', async (request, reply) => {
    metrics.httpDuration.observe(
      { method: request.method, route: request.routeOptions.url ?? 'other', status_code: String(reply.statusCode) },
      reply.elapsedTime / 1000,
    );
  });

  // close() espera as requisições em andamento e só então encerra as threads (as tarefas delas já terminaram).
  if (!depsEntrada.workers) app.addHook('onClose', () => deps.workers.close());

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(multipart, {
    limits: { fileSize: deps.config.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 5, parts: 6 },
  });

  // O PostgreSQL recusa U+0000 e, em jsonb, surrogate solto: sem isto o pedido viraria um 500.
  app.addHook('preValidation', async (request) => {
    const problema = problemaNoCorpo(request.body);
    if (problema) throw new ProblemError(400, 'invalid_request', problema);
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
    if (erro.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return sendProblem(reply, new ProblemError(415, 'unsupported_media_type', 'Envie o corpo como application/json.'));
    }
    if (erro.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || erro.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || erro instanceof SyntaxError) {
      return sendProblem(reply, new ProblemError(400, 'invalid_request', 'O corpo não é um JSON válido.'));
    }
    if (erro.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return sendProblem(reply, new ProblemError(413, 'payload_too_large', 'O corpo da requisição é grande demais.'));
    }
    const status = erro.statusCode ?? 500;
    if (status < 500) {
      return sendProblem(reply, new ProblemError(status, 'invalid_request', erro.message));
    }
    request.log.error({ err: erro }, 'erro não tratado');
    // O trace_id acha no log a linha com o erro, sem expor o detalhe a quem chamou.
    return sendProblem(
      reply,
      new ProblemError(500, 'internal_error', 'Erro interno. Tente de novo mais tarde.', { trace_id: request.trace.traceId }),
    );
  });

  await registerOpenApi(app);
  await app.register(healthRoutes(deps));
  await app.register(meRoutes(deps));
  await app.register(filesRoutes(deps));
  await app.register(rendersRoutes(deps));
  await app.register(templatesRoutes(deps));
  await app.register(pdfRoutes(deps));
  await app.register(webhooksRoutes(deps));
  return app;
}

const TAGS: Array<[prefixo: string, tag: string]> = [
  ['/v1/files', 'Arquivos'],
  ['/v1/renders', 'Render'],
  ['/v1/jobs', 'Render'],
  ['/v1/templates', 'Templates'],
  ['/v1/pdf', 'PDF'],
  ['/v1/images', 'PDF'],
  ['/v1/webhooks', 'Webhooks'],
  ['/v1/me', 'Conta'],
];

const SUCESSO: Record<string, Record<string, string>> = {
  'POST /v1/files': { 201: 'Arquivo guardado' },
  'POST /v1/renders': { 201: 'PDF gerado e guardado', 202: 'Na fila (com "async": true); acompanhe em /v1/jobs/{id}' },
  'PUT /v1/templates/:name': { 200: 'Conteúdo igual: mesma versão', 201: 'Nova versão criada' },
  'POST /v1/templates/:name/preview': { 200: 'HTML aplicado aos dados (text/html)' },
  'POST /v1/pdf/merge': { 201: 'PDF novo' },
  'POST /v1/pdf/split': { 201: 'Um PDF por faixa' },
  'POST /v1/pdf/stamp': { 201: 'PDF novo' },
  'POST /v1/pdf/compress': { 201: 'PDF novo (compressed, bytesBefore, bytesAfter)' },
  'POST /v1/images/to-pdf': { 201: 'PDF novo' },
  'POST /v1/webhooks': { 201: 'Webhook criado (secret só nesta resposta)' },
  'DELETE /v1/webhooks/:id': { 204: 'Desativado' },
};
const ERROS: Record<string, string> = {
  400: 'Requisição inválida (`invalid_request`, com `errors`)',
  401: 'Sem chave ou chave inválida',
  403: 'A chave não tem o escopo exigido',
  404: 'Não existe ou é de outro cliente',
  422: 'Regra violada (ver `code`)',
  429: 'Limite de requisições do cliente atingido (`rate_limited`, com Retry-After)',
  503: 'Ocupado ou encerrando (`renderer_busy`, `compressor_busy`, `workers_busy`, `shutting_down`; com `retryAfterSeconds`)',
};
const PROBLEMA = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    code: { type: 'string' },
    detail: { type: 'string' },
    trace_id: { type: 'string', description: 'Só no 500: o `trace_id` da linha de log com o erro' },
  },
  required: ['status', 'code', 'detail'],
};

/** OpenAPI 3.1 gerado dos schemas zod das rotas: GET /openapi.json e Swagger UI em /docs. */
async function registerOpenApi(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'doc-forge',
        version: '0.1.0',
        description: 'API de documentos: HTML/template → PDF, juntar, dividir, carimbar, comprimir, imagens → PDF, fila e webhooks.',
      },
      components: {
        securitySchemes: {
          chave: { type: 'http', scheme: 'bearer', description: 'Chave de API `df_…` (em desenvolvimento: `df_dev_matheus_123`).' },
        },
      },
      security: [{ chave: [] }],
      tags: [...new Set(TAGS.map(([, tag]) => tag))].map((name) => ({ name })),
    },
    transform: (entrada) => {
      const gerado = jsonSchemaTransform(entrada) as { schema?: Record<string, unknown>; url: string };
      const url = gerado.url;
      const schema: Record<string, unknown> = { ...(gerado.schema ?? {}) };
      const tag = TAGS.find(([prefixo]) => url.startsWith(prefixo))?.[1];
      if (tag) schema['tags'] = [tag];
      if (url === '/health') {
        schema['security'] = [];
      } else if (url.startsWith('/v1/') && !schema['response']) {
        const metodo = String(entrada.route.method);
        const sucesso = SUCESSO[`${metodo} ${url}`] ?? { 200: 'OK' };
        const respostas: Record<string, unknown> = {};
        for (const [status, descricao] of Object.entries(sucesso)) {
          respostas[status] =
            status === '204'
              ? { description: descricao, type: 'null' }
              : url.endsWith('/preview')
                ? { description: descricao, content: { 'text/html': { schema: { type: 'string' } } } }
                : url.endsWith('/content')
                  ? {
                      description: 'Conteúdo do arquivo (PDF, PNG ou JPEG, conforme contentType)',
                      content: Object.fromEntries(
                        ['application/pdf', 'image/png', 'image/jpeg'].map((tipo) => [tipo, { schema: { type: 'string', format: 'binary' } }]),
                      ),
                    }
                  : { description: descricao, type: 'object' };
        }
        for (const [status, descricao] of Object.entries(ERROS)) respostas[status] = { description: descricao, content: { 'application/problem+json': { schema: PROBLEMA } } };
        schema['response'] = respostas;
      }
      if (url === '/v1/files' && entrada.route.method === 'POST') {
        // A rota lê o multipart sem schema do Fastify; aqui só documentamos o formato.
        schema['consumes'] = ['multipart/form-data'];
        schema['body'] = { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' } } };
      }
      return { schema, url };
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
}
