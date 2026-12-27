import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import type pg from 'pg';
import type { Db } from './db.js';

/**
 * Métricas Prometheus do serviço. Rótulos só com valores de um conjunto fechado (tipo de trabalho, código de erro,
 * rota como modelo, tarefa da thread, evento): nunca id de cliente, chave, arquivo, job, template ou dado pessoal.
 */
export interface Metrics {
  registry: Registry;
  httpDuration: Histogram<'method' | 'route' | 'status_code'>;
  jobs: Counter<'kind' | 'result'>;
  jobDuration: Histogram<'kind' | 'outcome'>;
  workerTasks: Counter<'task' | 'result'>;
  workerTaskDuration: Histogram<'task'>;
  deliveries: Counter<'event' | 'result'>;
  deliveryDuration: Histogram<'result'>;
  deliveriesInFlight: Gauge;
  /** Liga os medidores das threads de trabalho ao pool que o app criou (o pool nasce depois das métricas). */
  attachWorkers(stats: () => WorkerStats): void;
}

export interface WorkerStats {
  /** Threads com tarefa agora. */
  busy: number;
  /** Threads criadas e paradas, esperando tarefa. */
  idle: number;
  /** Tarefas esperando uma thread livre. */
  queued: number;
  /** Teto de threads (WORKER_THREADS). */
  max: number;
}

/** Contagem das filas no banco é cacheada: vários Prometheus (ou um scrape a cada segundo) não viram uma consulta cada. */
const CACHE_FILA_MS = 5000;

/**
 * Teto de espera pela contagem das filas: banco lento, fora ou pool esgotado não pode segurar o scrape inteiro
 * (as métricas sumiriam justo no incidente). Estourou → docforge_queue_up 0 e as filas saem da resposta.
 */
const TIMEOUT_FILA_MS = 1500;

/** Conexão pendurada em TCP morto pode nunca responder: depois disso a consulta presa é abandonada. */
const ABANDONAR_CONSULTA_MS = 30_000;

interface LinhaFilas {
  jobs_due: string;
  jobs_scheduled: string;
  jobs_running: string;
  jobs_oldest: number | null;
  webhooks_due: string;
  webhooks_scheduled: string;
}

interface Filas {
  em: number;
  jobsDue: number;
  jobsScheduled: number;
  jobsRunning: number;
  jobsOldestDue: number;
  webhooksDue: number;
  webhooksScheduled: number;
}

export function createMetrics(opcoes: { db?: Db; defaults?: boolean; queueTimeoutMs?: number } = {}): Metrics {
  const registry = new Registry();
  // Métricas do processo (CPU, memória, event loop, GC): só no `serve`. Nos testes, vários apps no mesmo processo.
  if (opcoes.defaults) collectDefaultMetrics({ register: registry, prefix: 'docforge_' });

  const httpDuration = new Histogram({
    name: 'docforge_http_request_duration_seconds',
    help: 'Duração das requisições HTTP por método, rota (modelo, sem ids) e status.',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [registry],
  });
  const jobs = new Counter({
    name: 'docforge_jobs_total',
    help:
      'Tentativas de trabalho da fila por tipo e resultado: succeeded, retry (volta para a fila), lease_lost (outro worker ' +
      'assumiu), lease_expired (interrompido demais) ou o code do erro que o fez falhar (ex.: render_timeout, internal_error).',
    labelNames: ['kind', 'result'] as const,
    registers: [registry],
  });
  const jobDuration = new Histogram({
    name: 'docforge_job_duration_seconds',
    help: 'Duração de cada tentativa de trabalho da fila, por tipo e desfecho (succeeded, failed, retry, lease_lost).',
    labelNames: ['kind', 'outcome'] as const,
    buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120],
    registers: [registry],
  });
  const workerTasks = new Counter({
    name: 'docforge_worker_tasks_total',
    help: 'Tarefas das threads de trabalho por tipo (imagesToPdf, renderTemplate) e resultado (ok, error ou o code do erro).',
    labelNames: ['task', 'result'] as const,
    registers: [registry],
  });
  const workerTaskDuration = new Histogram({
    name: 'docforge_worker_task_duration_seconds',
    help: 'Duração das tarefas nas threads de trabalho, da entrada na fila do pool até a resposta.',
    labelNames: ['task'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });
  const deliveries = new Counter({
    name: 'docforge_webhook_delivery_attempts_total',
    help: 'Tentativas de entrega de webhook por evento e resultado (delivered, retry, failed).',
    labelNames: ['event', 'result'] as const,
    registers: [registry],
  });
  const deliveryDuration = new Histogram({
    name: 'docforge_webhook_delivery_duration_seconds',
    help: 'Duração de cada tentativa de entrega de webhook, por resultado.',
    labelNames: ['result'] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const deliveriesInFlight = new Gauge({
    name: 'docforge_webhook_deliveries_in_flight',
    help: 'Entregas de webhook em andamento neste processo.',
    registers: [registry],
  });

  let lerPool: (() => WorkerStats) | null = null;
  new Gauge({
    name: 'docforge_worker_threads',
    help: 'Threads de trabalho deste processo: busy (com tarefa), idle (criadas, paradas) e max (WORKER_THREADS).',
    labelNames: ['state'] as const,
    registers: [registry],
    collect() {
      this.reset();
      if (!lerPool) return;
      const s = lerPool();
      this.set({ state: 'busy' }, s.busy);
      this.set({ state: 'idle' }, s.idle);
      this.set({ state: 'max' }, s.max);
    },
  });
  new Gauge({
    name: 'docforge_worker_queue',
    help: 'Tarefas esperando uma thread de trabalho livre neste processo (passou de WORKER_MAX_QUEUE → 503 workers_busy).',
    registers: [registry],
    collect() {
      this.reset();
      if (lerPool) this.set(lerPool().queued);
    },
  });

  const db = opcoes.db;
  if (db) {
    let lido: Filas | null = null;
    let consulta: Promise<Filas> | null = null;
    let consultaDesde = 0;
    const prazo = opcoes.queueTimeoutMs ?? TIMEOUT_FILA_MS;
    const prazoNoBanco = Math.max(1, Math.trunc(prazo));
    // Todos os medidores das filas saem de uma consulta só (o scrape chama os collect() ao mesmo tempo). Uma consulta
    // presa não é repetida a cada scrape: os seguintes esperam a mesma, até o prazo, sem empilhar conexões.
    const ler = async (): Promise<Filas> => {
      if (lido && Date.now() - lido.em < CACHE_FILA_MS) return lido;
      if (consulta && Date.now() - consultaDesde > ABANDONAR_CONSULTA_MS) consulta = null;
      if (!consulta) consultaDesde = Date.now();
      const atual = (consulta ??= (async () => {
        // Cada subconsulta usa um índice parcial (jobs_due, jobs_running_lease, webhook_deliveries_due): só pendentes,
        // sem varrer o histórico de trabalhos e entregas. O SET LOCAL dá à contagem o mesmo prazo do scrape no banco:
        // tabela travada ou banco lento → o banco cancela e a conexão volta ao pool, em vez de seguir presa depois que
        // o scrape desistiu. As duas instruções vão numa mensagem só (transação implícita): o prazo acaba com ela.
        const resultados = (await db.query(
          `SET LOCAL statement_timeout = ${prazoNoBanco};
           SELECT (SELECT count(*) FROM jobs WHERE status = 'queued' AND run_after <= now()) AS jobs_due,
                  (SELECT count(*) FROM jobs WHERE status = 'queued' AND run_after > now()) AS jobs_scheduled,
                  (SELECT count(*) FROM jobs WHERE status = 'running') AS jobs_running,
                  (SELECT EXTRACT(EPOCH FROM now() - min(run_after))::float8 FROM jobs
                    WHERE status = 'queued' AND run_after <= now()) AS jobs_oldest,
                  (SELECT count(*) FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now()) AS webhooks_due,
                  (SELECT count(*) FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at > now()) AS webhooks_scheduled`,
        )) as unknown as [unknown, pg.QueryResult<LinhaFilas>];
        const l = resultados[1].rows[0]!;
        lido = {
          em: Date.now(),
          jobsDue: Number(l.jobs_due),
          jobsScheduled: Number(l.jobs_scheduled),
          jobsRunning: Number(l.jobs_running),
          jobsOldestDue: l.jobs_oldest ?? 0,
          webhooksDue: Number(l.webhooks_due),
          webhooksScheduled: Number(l.webhooks_scheduled),
        };
        return lido;
      })().finally(() => {
        if (consulta === atual) consulta = null;
      }));
      let timer: NodeJS.Timeout | undefined;
      const estouro = new Promise<never>((_, rejeitar) => {
        timer = setTimeout(() => rejeitar(new Error(`contagem das filas passou de ${prazo} ms`)), prazo);
        timer.unref();
      });
      try {
        return await Promise.race([atual, estouro]);
      } finally {
        clearTimeout(timer);
      }
    };
    new Gauge({
      name: 'docforge_job_queue',
      help:
        'Trabalhos da fila no banco (todas as réplicas veem o mesmo valor: use max, não sum): due (vencidos, esperando ' +
        'worker), scheduled (nova tentativa agendada) e running (pegos por um worker).',
      labelNames: ['state'] as const,
      registers: [registry],
      async collect() {
        this.reset();
        try {
          const f = await ler();
          this.set({ state: 'due' }, f.jobsDue);
          this.set({ state: 'scheduled' }, f.jobsScheduled);
          this.set({ state: 'running' }, f.jobsRunning);
        } catch {
          // Banco fora: a série some (melhor que um número velho); docforge_queue_up diz o motivo.
        }
      },
    });
    new Gauge({
      name: 'docforge_job_queue_oldest_due_seconds',
      help: 'Há quantos segundos o trabalho vencido mais antigo espera um worker (0 = nenhum).',
      registers: [registry],
      async collect() {
        this.reset();
        try {
          this.set((await ler()).jobsOldestDue);
        } catch {
          // idem
        }
      },
    });
    new Gauge({
      name: 'docforge_webhook_queue',
      help: 'Entregas de webhook pendentes no banco: due (vencidas) e scheduled (nova tentativa agendada ou em andamento). Use max, não sum.',
      labelNames: ['state'] as const,
      registers: [registry],
      async collect() {
        this.reset();
        try {
          const f = await ler();
          this.set({ state: 'due' }, f.webhooksDue);
          this.set({ state: 'scheduled' }, f.webhooksScheduled);
        } catch {
          // idem
        }
      },
    });
    new Gauge({
      name: 'docforge_queue_up',
      help: '1 se a última leitura das filas no banco funcionou, 0 se falhou.',
      registers: [registry],
      async collect() {
        try {
          await ler();
          this.set(1);
        } catch {
          this.set(0);
        }
      },
    });
  }

  return {
    registry,
    httpDuration,
    jobs,
    jobDuration,
    workerTasks,
    workerTaskDuration,
    deliveries,
    deliveryDuration,
    deliveriesInFlight,
    attachWorkers(stats) {
      lerPool = stats;
    },
  };
}

/** `METRICS_ADDR` no formato `[host]:porta` (`:9464`, `127.0.0.1:9464`, `[::1]:9464`). */
export function parseMetricsAddr(valor: string): { host: string; port: number } {
  const partes = /^(?:\[([0-9a-fA-F:.]+)\]|([^:\s[\]]*)):(\d{1,5})$/.exec(valor.trim());
  const porta = partes ? Number(partes[3]) : NaN;
  if (!partes || porta > 65535) throw new Error(`METRICS_ADDR inválido: "${valor}" (use :9464 ou 127.0.0.1:9464)`);
  return { host: partes[1] ?? (partes[2] || '0.0.0.0'), port: porta };
}

/**
 * Listener separado só com GET/HEAD /metrics: a porta não é publicada no compose nem passa pelo proxy da API,
 * e quem raspa não precisa (nem deve ter) chave de cliente.
 */
export async function startMetricsServer(
  registry: Registry,
  endereco: string,
  aoFalhar: (erro: Error) => void = () => undefined,
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const { host, port } = parseMetricsAddr(endereco);
  const server = createServer((request, response) => {
    const caminho = (request.url ?? '').split('?', 1)[0];
    if (caminho !== '/metrics') {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('use /metrics\n');
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }
    registry
      .metrics()
      .then((texto) => {
        response.writeHead(200, { 'content-type': registry.contentType });
        response.end(request.method === 'HEAD' ? undefined : texto);
      })
      .catch(() => response.writeHead(500).end());
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      // Depois de escutar, erro do listener (ex.: EMFILE no accept) vai para o log em vez de derrubar o processo.
      server.off('error', reject);
      server.on('error', aoFalhar);
      resolve();
    });
  });
  return {
    server,
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
