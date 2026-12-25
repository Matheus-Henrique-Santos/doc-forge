import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type Deps } from '../src/app.js';
import { createClient } from '../src/clients.js';
import { loadConfig } from '../src/config.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { claimJob, processJob, runOnce } from '../src/jobs.js';
import { createMetrics, startMetricsServer, type Metrics } from '../src/metrics.js';
import type { PdfRenderer } from '../src/render/renderer.js';
import type { Storage } from '../src/storage.js';
import type { TaskContext, WorkerPool } from '../src/workers/pool.js';
import { pngLiso } from './support/png.js';
import { parseTraceparent, type Logger, type Trace } from '../src/tracing.js';
import { deliverDue } from '../src/webhooks.js';

/**
 * Rastreio e métricas de ponta a ponta com PostgreSQL real; armazenamento e Chromium são falsos (o caminho deles já é
 * coberto pelo integration.test.ts): aqui o que importa é o trace_id atravessar pedido → fila → worker → webhook.
 */
let pg: StartedPostgreSqlContainer;
let db: Db;
let app: FastifyInstance;
let metrics: Metrics;
let deps: Deps;
let chave: string;
let receptor: Server;
let urlReceptor: string;
let armazenamentoQuebrado = false;
let renderFalha: Error | null = null;
const recebidos: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
/** Linhas JSON do pino do app e do logger dos laços de fundo. */
const linhas: Array<Record<string, unknown>> = [];

const PAI_TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const PAI_SPAN = '00f067aa0ba902b7';
const PAI = `00-${PAI_TRACE}-${PAI_SPAN}-01`;
const auth = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${chave}`, ...extra });

function loggerDeTeste(base: Record<string, unknown> = {}): Logger {
  const gravar = (level: string) => (obj: object, msg: string) => linhas.push({ level, ...base, ...obj, msg });
  return { info: gravar('info'), warn: gravar('warn'), error: gravar('error'), child: (b) => loggerDeTeste({ ...base, ...b }) };
}

const objetos = new Map<string, Buffer>();
const storage: Storage = {
  put: async (chaveObjeto, corpo) => {
    if (armazenamentoQuebrado) throw new Error('S3 fora do ar (teste)');
    objetos.set(chaveObjeto, corpo);
  },
  get: async (chaveObjeto) => objetos.get(chaveObjeto) ?? Buffer.alloc(0),
  delete: async (chaveObjeto) => void objetos.delete(chaveObjeto),
  deleteMany: async (chaves) => {
    for (const c of chaves) objetos.delete(c);
    return [];
  },
  signedDownloadUrl: async (chaveObjeto) => `http://s3.test/${chaveObjeto}`,
  ping: async () => true,
  ensureBucket: async () => undefined,
  list: async () => ({ objects: [] }),
};
const renderer: PdfRenderer = {
  render: async () => {
    if (renderFalha) throw renderFalha;
    return { pdf: Buffer.from('%PDF-1.4\n%%EOF\n'), pages: 1 };
  },
  close: async () => undefined,
};

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17-alpine').start();
  db = createPool(pg.getConnectionUri());
  await migrate(db);
  const config = loadConfig({
    APP_ENV: 'test',
    DATABASE_URL: pg.getConnectionUri(),
    S3_ENDPOINT: 'http://s3.test',
    S3_ACCESS_KEY: 'a',
    S3_SECRET_KEY: 'b',
    WORKER_THREADS: '1',
  });
  metrics = createMetrics({ db });
  deps = { config, db, storage, renderer, metrics, log: loggerDeTeste() };
  const saida = new Writable({
    write(pedaco, _codificacao, pronto) {
      for (const linha of String(pedaco).split('\n').filter(Boolean)) linhas.push(JSON.parse(linha));
      pronto();
    },
  });
  app = await buildApp(deps, { logger: { stream: saida } });
  await app.ready();
  chave = (await createClient(db, 'Oficina Rastreio', ['files:read', 'files:write', 'renders:write', 'templates:read', 'templates:write', 'pdf:write'])).key;
  receptor = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      recebidos.push({ headers: req.headers, body });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((ok) => receptor.listen(0, '127.0.0.1', ok));
  urlReceptor = `http://127.0.0.1:${(receptor.address() as AddressInfo).port}/docforge`;
  const w = await app.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(), payload: { url: urlReceptor } });
  expect(w.statusCode).toBe(201);
});

afterAll(async () => {
  await app?.close();
  await new Promise<void>((ok) => (receptor ? receptor.close(() => ok()) : ok()));
  await db?.end();
  await pg?.stop();
});

async function drenarFila(): Promise<void> {
  while (await runOnce(deps, 60_000));
}

describe('rastreio W3C', () => {
  it('continua o traceparent recebido em toda linha de log da requisição', async () => {
    linhas.length = 0;
    const r = await app.inject({ method: 'GET', url: '/v1/me', headers: auth({ traceparent: PAI }) });
    expect(r.statusCode).toBe(200);
    const doPedido = linhas.filter((l) => l['reqId'] !== undefined);
    expect(doPedido.map((l) => l['msg'])).toEqual(expect.arrayContaining(['incoming request', 'request completed']));
    for (const l of doPedido) {
      expect(l['trace_id']).toBe(PAI_TRACE);
      expect(l['span_id']).toMatch(/^[0-9a-f]{16}$/);
      expect(l['span_id']).not.toBe(PAI_SPAN);
    }
  });

  it('traceparent inválido (maiúsculas, zerado, versão ff) começa rastreio novo', async () => {
    for (const ruim of [PAI.toUpperCase(), `00-${'0'.repeat(32)}-${PAI_SPAN}-01`, `ff-${PAI_TRACE}-${PAI_SPAN}-01`, 'lixo']) {
      linhas.length = 0;
      await app.inject({ method: 'GET', url: '/v1/me', headers: auth({ traceparent: ruim }) });
      const ids = new Set(linhas.filter((l) => l['reqId'] !== undefined).map((l) => l['trace_id']));
      expect(ids.size).toBe(1);
      const [id] = [...ids];
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect(id).not.toBe(PAI_TRACE);
    }
  });

  it('500 devolve o trace_id da linha de log que tem o erro', async () => {
    linhas.length = 0;
    armazenamentoQuebrado = true;
    try {
      const fronteira = '----df';
      const r = await app.inject({
        method: 'POST',
        url: '/v1/files',
        headers: auth({ traceparent: PAI, 'content-type': `multipart/form-data; boundary=${fronteira}` }),
        payload:
          `--${fronteira}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\n` +
          `%PDF-1.4\n%%EOF\n\r\n--${fronteira}--\r\n`,
      });
      expect(r.statusCode).toBe(500);
      expect(r.json()).toMatchObject({ code: 'internal_error', trace_id: PAI_TRACE });
      expect(JSON.stringify(r.json())).not.toContain('S3 fora do ar');
      const erro = linhas.find((l) => l['msg'] === 'erro não tratado');
      expect(erro?.['trace_id']).toBe(PAI_TRACE);
    } finally {
      armazenamentoQuebrado = false;
    }
  });

  it('render assíncrono: o worker e o webhook continuam o rastreio de quem pediu', async () => {
    linhas.length = 0;
    recebidos.length = 0;
    const r = await app.inject({
      method: 'POST',
      url: '/v1/renders',
      headers: auth({ traceparent: PAI }),
      payload: { html: '<h1>Fila</h1>', async: true },
    });
    expect(r.statusCode).toBe(202);
    const jobId = r.json().id as string;
    const { rows } = await db.query<{ traceparent: string }>('SELECT traceparent FROM jobs WHERE id = $1', [jobId]);
    expect(parseTraceparent(rows[0]!.traceparent)?.traceId).toBe(PAI_TRACE);

    await drenarFila();
    const concluido = linhas.find((l) => l['msg'] === 'trabalho concluído');
    expect(concluido).toMatchObject({ trace_id: PAI_TRACE, job_id: jobId, kind: 'render', attempt: 1, pages: 1 });

    expect(await deliverDue(deps)).toBe(1);
    expect(recebidos).toHaveLength(1);
    const recebido = parseTraceparent(recebidos[0]!.headers['traceparent']);
    expect(recebido?.traceId).toBe(PAI_TRACE);
    expect(recebido?.sampled).toBe(true);
    // Trecho próprio da tentativa: nem o do pedido, nem o do worker.
    expect(recebido?.spanId).not.toBe(PAI_SPAN);
    expect(recebido?.spanId).not.toBe(concluido?.['span_id']);
    expect(JSON.parse(recebidos[0]!.body)).toMatchObject({ event: 'render.completed', data: { job: { id: jobId, status: 'succeeded' } } });

    const entregue = linhas.find((l) => l['msg'] === 'webhook entregue');
    expect(entregue).toMatchObject({ trace_id: PAI_TRACE, span_id: recebido?.spanId, event: 'render.completed', status: 204, attempt: 1 });
    expect(JSON.stringify(entregue)).not.toContain(urlReceptor);
  });

  it('tentativa que falha loga com o rastreio e volta para a fila', async () => {
    linhas.length = 0;
    renderFalha = new Error('Chromium caiu (teste)');
    try {
      const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth({ traceparent: PAI }), payload: { html: '<p>x</p>', async: true } });
      expect(r.statusCode).toBe(202);
      expect(await runOnce(deps, 60_000)).toBe(true);
      expect(linhas.find((l) => l['msg'] === 'trabalho volta para a fila')).toMatchObject({ trace_id: PAI_TRACE, attempt: 1, retry_in_seconds: 10 });
    } finally {
      renderFalha = null;
      // Não deixa o trabalho reagendado atrapalhar os próximos testes.
      await db.query("UPDATE jobs SET status = 'failed', finished_at = now() WHERE status = 'queued'");
    }
  });

  it('template aplicado na thread de trabalho com o trecho do pedido', async () => {
    const put = await app.inject({ method: 'PUT', url: '/v1/templates/recibo', headers: auth(), payload: { html: '<p>{{n}}</p>' } });
    expect([200, 201]).toContain(put.statusCode);
    const antes = await valor('docforge_worker_tasks_total', { task: 'renderTemplate', result: 'ok' });
    const r = await app.inject({ method: 'POST', url: '/v1/templates/recibo/preview', headers: auth({ traceparent: PAI }), payload: { data: { n: 7 } } });
    expect(r.statusCode).toBe(200);
    expect(await valor('docforge_worker_tasks_total', { task: 'renderTemplate', result: 'ok' })).toBe(antes + 1);
  });

  it('as três rotas que usam as threads entregam o trecho da requisição ao pool', async () => {
    const vistos: Array<{ tarefa: string; trace: Trace | undefined }> = [];
    const guardar = (tarefa: string, contexto?: TaskContext) => vistos.push({ tarefa, trace: contexto?.trace });
    const falso: WorkerPool = {
      imagesToPdf: async (_i, _o, contexto) => (guardar('imagesToPdf', contexto), { pdf: Buffer.from('%PDF-1.4\n%%EOF\n'), pages: 1 }),
      renderTemplate: async (html, _c, _d, contexto) => (guardar('renderTemplate', contexto), html),
      stats: () => ({ busy: 0, idle: 0, queued: 0, max: 1 }),
      close: async () => undefined,
    };
    const espiao = await buildApp({ ...deps, metrics: createMetrics(), workers: falso });
    try {
      expect([200, 201]).toContain(
        (await espiao.inject({ method: 'PUT', url: '/v1/templates/recibo', headers: auth(), payload: { html: '<p>{{n}}</p>' } })).statusCode,
      );
      const h = auth({ traceparent: PAI });
      const fronteira = '----df';
      const up = await espiao.inject({
        method: 'POST',
        url: '/v1/files',
        headers: { ...auth(), 'content-type': `multipart/form-data; boundary=${fronteira}` },
        payload: Buffer.concat([
          Buffer.from(`--${fronteira}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`),
          pngLiso(4, 4),
          Buffer.from(`\r\n--${fronteira}--\r\n`),
        ]),
      });
      expect(up.statusCode).toBe(201);
      expect((await espiao.inject({ method: 'POST', url: '/v1/templates/recibo/preview', headers: h, payload: {} })).statusCode).toBe(200);
      expect((await espiao.inject({ method: 'POST', url: '/v1/renders', headers: h, payload: { template: 'recibo', data: { n: 1 } } })).statusCode).toBe(201);
      expect((await espiao.inject({ method: 'POST', url: '/v1/images/to-pdf', headers: h, payload: { files: [up.json().id] } })).statusCode).toBe(201);
    } finally {
      await espiao.close();
    }
    expect(vistos.map((v) => v.tarefa)).toEqual(['renderTemplate', 'renderTemplate', 'imagesToPdf']);
    for (const v of vistos) expect(v.trace?.traceId).toBe(PAI_TRACE);
  });

  it('template cortado pelo tempo: o aviso da thread tem o trace_id da requisição', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: '/v1/templates/laco',
      headers: auth(),
      payload: { html: '{{#each l}}{{#each @root.l}}{{#each @root.l}}{{this}}{{/each}}{{/each}}{{/each}}' },
    });
    expect([200, 201]).toContain(put.statusCode);
    const saida = new Writable({
      write(pedaco, _codificacao, pronto) {
        for (const linha of String(pedaco).split('\n').filter(Boolean)) linhas.push(JSON.parse(linha));
        pronto();
      },
    });
    const curto = await buildApp({ ...deps, metrics: createMetrics(), config: { ...deps.config, TEMPLATE_TIMEOUT_MS: 100 } }, { logger: { stream: saida } });
    try {
      linhas.length = 0;
      const dados = { l: Array.from({ length: 1000 }, (_, i) => i) };
      const r = await curto.inject({ method: 'POST', url: '/v1/templates/laco/preview', headers: auth({ traceparent: PAI }), payload: { data: dados } });
      expect(r.json()).toMatchObject({ code: 'template_timeout' });
      expect(linhas.find((l) => l['msg'] === 'tarefa da thread de trabalho interrompida')).toMatchObject({
        trace_id: PAI_TRACE,
        task: 'renderTemplate',
        result: 'template_timeout',
      });
    } finally {
      await curto.close();
    }
  });

  it('PDF gerado mas resultado não gravado: o arquivo vence, o trabalho volta para a fila e o log tem o rastreio', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth({ traceparent: PAI }), payload: { html: '<p>z</p>', async: true } });
    const job = await claimJob(deps, 60_000);
    expect(job?.id).toBe(r.json().id);
    let falhar = true;
    const instavel = {
      query: (texto: string, params?: unknown[]) => {
        if (falhar && typeof texto === 'string' && texto.includes('WITH j AS') && params?.[1] === 'succeeded') {
          falhar = false;
          return Promise.reject(new Error('Connection terminated unexpectedly'));
        }
        return db.query(texto, params);
      },
    } as unknown as Db;
    linhas.length = 0;
    const antes = await valor('docforge_jobs_total', { kind: 'render', result: 'retry' });
    expect(await processJob({ ...deps, db: instavel }, job!)).toBe(true);
    expect(falhar).toBe(false);
    expect(await valor('docforge_jobs_total', { kind: 'render', result: 'retry' })).toBe(antes + 1);
    expect(linhas.find((l) => l['msg'] === 'trabalho volta para a fila')).toMatchObject({ trace_id: PAI_TRACE, job_id: job!.id });
    const { rows } = await db.query<{ status: string; file_id: string | null }>('SELECT status, file_id FROM jobs WHERE id = $1', [job!.id]);
    expect(rows[0]).toEqual({ status: 'queued', file_id: null });
    const vencidos = await db.query("SELECT count(*)::int AS n FROM files WHERE expires_at <= now() AND source = 'render'");
    expect(vencidos.rows[0].n).toBeGreaterThanOrEqual(1);
    await db.query("UPDATE jobs SET status = 'failed', finished_at = now() WHERE id = $1", [job!.id]);
  });

  it('resultado gravado mas resposta perdida: conta como concluído e não vence o PDF', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth({ traceparent: PAI }), payload: { html: '<p>w</p>', async: true } });
    const job = await claimJob(deps, 60_000);
    expect(job?.id).toBe(r.json().id);
    let falhar = true;
    const instavel = {
      query: async (texto: string, params?: unknown[]) => {
        const resultado = await db.query(texto, params);
        if (falhar && typeof texto === 'string' && texto.includes('WITH j AS') && params?.[1] === 'succeeded') {
          falhar = false;
          throw new Error('Connection terminated unexpectedly');
        }
        return resultado;
      },
    } as unknown as Db;
    linhas.length = 0;
    const antes = await valor('docforge_jobs_total', { kind: 'render', result: 'succeeded' });
    expect(await processJob({ ...deps, db: instavel }, job!)).toBe(true);
    expect(falhar).toBe(false);
    expect(await valor('docforge_jobs_total', { kind: 'render', result: 'succeeded' })).toBe(antes + 1);
    expect(linhas.find((l) => l['msg'] === 'trabalho concluído')).toMatchObject({ trace_id: PAI_TRACE, job_id: job!.id });
    expect(linhas.some((l) => String(l['msg']).includes('outro worker'))).toBe(false);
    const { rows } = await db.query<{ status: string; vivo: boolean }>(
      'SELECT j.status, f.expires_at > now() AS vivo FROM jobs j JOIN files f ON f.id = j.file_id WHERE j.id = $1',
      [job!.id],
    );
    expect(rows[0]).toEqual({ status: 'succeeded', vivo: true });
    await db.query("DELETE FROM webhook_deliveries WHERE status = 'pending'");
  });

  it('trabalho pego por outro worker conta lease_lost e não loga como concluído', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth(), payload: { html: '<p>y</p>', async: true } });
    const job = await claimJob(deps, 60_000);
    expect(job?.id).toBe(r.json().id);
    await db.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [job!.id]);
    linhas.length = 0;
    const antes = await valor('docforge_jobs_total', { kind: 'render', result: 'lease_lost' });
    expect(await processJob(deps, job!)).toBe(false);
    expect(await valor('docforge_jobs_total', { kind: 'render', result: 'lease_lost' })).toBe(antes + 1);
    expect(linhas.some((l) => l['msg'] === 'trabalho concluído')).toBe(false);
    await db.query("UPDATE jobs SET status = 'failed', finished_at = now(), locked_until = NULL WHERE id = $1", [job!.id]);
  });
});

async function texto(): Promise<string> {
  return metrics.registry.metrics();
}

/** Valor de uma série (0 se ainda não existe). */
async function valor(nome: string, rotulos: Record<string, string> = {}): Promise<number> {
  const metrica = (await metrics.registry.getSingleMetric(nome)?.get()) as { values: Array<{ labels: Record<string, unknown>; value: number }> } | undefined;
  const linha = metrica?.values.find((v) => Object.entries(rotulos).every(([k, x]) => v.labels[k] === x));
  return linha?.value ?? 0;
}

describe('métricas Prometheus', () => {
  it('contam jobs, entregas e latência por rota modelo, sem id de cliente, job ou arquivo', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth(), payload: { html: '<p>m</p>', async: true } });
    const jobId = r.json().id as string;
    const sucessos = await valor('docforge_jobs_total', { kind: 'render', result: 'succeeded' });
    await drenarFila();
    await deliverDue(deps);
    expect(await valor('docforge_jobs_total', { kind: 'render', result: 'succeeded' })).toBe(sucessos + 1);
    const corpo = await texto();
    expect(corpo).toMatch(/^docforge_webhook_delivery_attempts_total\{event="render.completed",result="delivered"\} [1-9]/m);
    expect(corpo).toMatch(/^docforge_job_duration_seconds_count\{kind="render",outcome="succeeded"\} [1-9]/m);
    expect(corpo).toMatch(/^docforge_http_request_duration_seconds_count\{method="GET",route="\/v1\/me",status_code="200"\} [1-9]/m);
    expect(corpo).toMatch(/^docforge_http_request_duration_seconds_count\{method="POST",route="\/v1\/renders",status_code="202"\} [1-9]/m);
    expect(corpo).toMatch(/^docforge_webhook_deliveries_in_flight 0/m);
    expect(corpo).toMatch(/^docforge_worker_threads\{state="max"\} 1/m);
    expect(corpo).toMatch(/^docforge_worker_queue 0/m);
    expect(corpo).toMatch(/^docforge_queue_up 1/m);

    const { rows } = await db.query<{ id: string; client_id: string; file_id: string }>('SELECT id, client_id, file_id FROM jobs WHERE id = $1', [jobId]);
    for (const id of [rows[0]!.id, rows[0]!.client_id, rows[0]!.file_id, chave]) expect(corpo).not.toContain(id);
  });

  it('rota inexistente vira "other", não o caminho pedido', async () => {
    await app.inject({ method: 'GET', url: '/v1/nao-existe/123e4567', headers: auth() });
    const corpo = await texto();
    expect(corpo).toMatch(/route="other",status_code="404"/);
    expect(corpo).not.toContain('123e4567');
  });

  it('fila no banco: vencidos, agendados e em andamento, com o mais antigo', async () => {
    const isolado = createMetrics({ db });
    const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth(), payload: { html: '<p>f</p>', async: true } });
    await db.query("UPDATE jobs SET run_after = now() - interval '42 seconds' WHERE id = $1", [r.json().id]);
    const corpo = await isolado.registry.metrics();
    expect(corpo).toMatch(/^docforge_job_queue\{state="due"\} 1/m);
    expect(corpo).toMatch(/^docforge_job_queue\{state="running"\} 0/m);
    const antigo = Number(/^docforge_job_queue_oldest_due_seconds (\S+)/m.exec(corpo)?.[1]);
    expect(antigo).toBeGreaterThanOrEqual(41);
    expect(antigo).toBeLessThan(120);
    await drenarFila();
  });

  it('banco travado não segura o scrape: a fila some e queue_up vai a 0', async () => {
    const travado = { query: () => new Promise(() => undefined) } as unknown as Db;
    const m = createMetrics({ db: travado, queueTimeoutMs: 100 });
    const inicio = Date.now();
    const corpo = await m.registry.metrics();
    expect(Date.now() - inicio).toBeLessThan(1000);
    expect(corpo).toMatch(/^docforge_queue_up 0/m);
    expect(corpo).not.toMatch(/^docforge_job_queue\{/m);
  });

  it('listener separado: só GET/HEAD /metrics, e a API pública não expõe /metrics', async () => {
    const servidor = await startMetricsServer(metrics.registry, '127.0.0.1:0');
    try {
      const base = `http://127.0.0.1:${servidor.port}`;
      const ok = await fetch(`${base}/metrics`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-type')).toContain('text/plain');
      expect(await ok.text()).toContain('docforge_jobs_total');
      expect((await fetch(`${base}/`)).status).toBe(404);
      expect((await fetch(`${base}/metrics`, { method: 'POST' })).status).toBe(405);
    } finally {
      await servidor.close();
    }
    expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(404);
  });
});
