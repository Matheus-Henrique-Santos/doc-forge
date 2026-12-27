import { z } from 'zod';
import { parseMetricsAddr } from './metrics.js';

const booleano = z
  .enum(['true', 'false', '1', '0', ''])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

/** Maior atraso que o setInterval do Node aceita; acima disso ele vira 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

const esquema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8100),
  HOST: z.string().default('0.0.0.0'),
  APP_ENV: z.enum(['local', 'test', 'production']).default('production'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL é obrigatória'),
  /** Prazo de cada consulta no banco (statement_timeout da conexão); estourou → o banco cancela. 0 desliga. As migrations rodam sem prazo. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).max(3_600_000).default(30_000),
  /** Transação aberta e parada há mais que isso → o banco encerra a conexão e solta as travas dela. 0 desliga. */
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(0).max(3_600_000).default(60_000),
  AUTO_MIGRATE: booleano,
  DEV_SEED: booleano,
  S3_ENDPOINT: z.url('S3_ENDPOINT deve ser uma URL'),
  S3_PUBLIC_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().min(3).default('doc-forge'),
  S3_ACCESS_KEY: z.string().min(1, 'S3_ACCESS_KEY é obrigatória'),
  S3_SECRET_KEY: z.string().min(1, 'S3_SECRET_KEY é obrigatória'),
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(100).default(20),
  SIGNED_URL_TTL: z.coerce.number().int().min(60).max(86_400).default(900),
  RENDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  RENDER_MAX_PAGES: z.coerce.number().int().min(1).max(1000).default(50),
  RENDER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  RENDER_MAX_QUEUE: z.coerce.number().int().min(0).max(200).default(10),
  CHROMIUM_PATH: z.string().min(1).optional(),
  FILE_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  RETENTION_SWEEP_MS: z.coerce.number().int().min(1000).max(MAX_TIMER_MS).default(3_600_000),
  /** Dias depois do fim de um trabalho até apagar o payload dele (o HTML do documento); o resto do job fica. */
  JOB_PAYLOAD_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(7),
  /** Intervalo da varredura de objetos sem registro no banco (lista o bucket inteiro). */
  ORPHAN_SWEEP_MS: z.coerce.number().int().min(60_000).max(MAX_TIMER_MS).default(21_600_000),
  /** Idade mínima, em horas, para um objeto sem registro ser apagado (protege envios em andamento). */
  ORPHAN_MIN_AGE_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  JOBS_POLL_MS: z.coerce.number().int().min(50).max(60_000).default(1000),
  JOBS_LEASE_MS: z.coerce.number().int().min(5000).default(120_000),
  GHOSTSCRIPT_PATH: z.string().min(1).default('gs'),
  COMPRESS_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(60_000),
  /** Padrão: liberado fora de production (servidor local em dev/testes), bloqueado em production. */
  WEBHOOKS_ALLOW_PRIVATE: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
  COMPRESS_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  /** Entregas de webhook enviadas ao mesmo tempo (laço próprio, separado da fila de renders). */
  WEBHOOK_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  /** Requisições por minuto por cliente (token bucket em memória, por processo); 0 desliga. */
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).max(100_000).default(600),
  /** Rajada máxima (fichas do balde); 0 = igual ao limite por minuto. */
  RATE_LIMIT_BURST: z.coerce.number().int().min(0).max(100_000).default(0),
  /** Soma máxima dos arquivos de entrada de um POST /v1/pdf/merge ou /v1/images/to-pdf. */
  MERGE_MAX_TOTAL_MB: z.coerce.number().int().min(1).max(1000).default(100),
  /** Threads que convertem imagens em PDF e aplicam templates, fora da thread que atende as requisições. */
  WORKER_THREADS: z.coerce.number().int().min(1).max(16).default(2),
  /** Tarefas esperando uma thread livre; passou disso → 503 workers_busy. */
  WORKER_MAX_QUEUE: z.coerce.number().int().min(0).max(500).default(20),
  /** Tempo máximo para aplicar um template aos dados; estourou → a thread é encerrada e o pedido recebe 422 template_timeout. */
  TEMPLATE_TIMEOUT_MS: z.coerce.number().int().min(50).max(60_000).default(2000),
  /** Teto do heap de cada thread de trabalho; estourou → a thread é trocada e o pedido recebe 422 worker_out_of_memory. */
  WORKER_MAX_MEMORY_MB: z.coerce.number().int().min(64).max(8192).default(512),
  /** Sobe as WORKER_THREADS já no start (o 1º pedido não espera a thread carregar). Desligue com false. */
  WORKER_PREWARM: z
    .enum(['true', 'false', '1', '0', ''])
    .default('true')
    .transform((v) => v !== 'false' && v !== '0'),
  /** Tempo máximo esperando uma thread livre; passou disso → 503 workers_busy. */
  WORKER_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(100).max(600_000).default(30_000),
  /** GET /metrics (Prometheus) num listener à parte, ex.: ":9464". Vazio = desligado. */
  METRICS_ADDR: z
    .string()
    .default('')
    .refine((v) => {
      if (v === '') return true;
      try {
        parseMetricsAddr(v);
        return true;
      } catch {
        return false;
      }
    }, 'use [host]:porta, ex.: :9464 ou 127.0.0.1:9464'),
});

export type Config = z.infer<typeof esquema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const resultado = esquema.safeParse(env);
  if (!resultado.success) {
    const detalhes = resultado.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`configuração inválida: ${detalhes}`);
  }
  const config = resultado.data;
  if (config.DEV_SEED && config.APP_ENV === 'production') {
    throw new Error('DEV_SEED=true é recusado com APP_ENV=production (a chave dev é pública)');
  }
  return config;
}
