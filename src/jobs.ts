import type { Deps } from './app.js';
import { presentFile, saveFile, sweepExpiredFiles, type FileRow } from './files.js';
import { ProblemError } from './problem.js';
import type { RenderOptions } from './render/renderer.js';
import { deliverDue } from './webhooks.js';

/** Tudo o que o worker precisa para gerar o PDF: o template já foi aplicado na hora do pedido. */
export interface RenderPayload {
  html: string;
  options: RenderOptions;
  filename: string;
  template: { name: string; version: number } | null;
}

export interface JobRow {
  id: string;
  client_id: string;
  kind: 'render';
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  payload: RenderPayload;
  attempts: number;
  file_id: string | null;
  error: { code: string; detail: string } | null;
  created_at: Date;
  finished_at: Date | null;
}

export const MAX_ATTEMPTS = 3;

/** Espera antes da próxima tentativa de um job: 10 s, 40 s (dobra duas vezes por falha, teto de 10 min). */
export function jobRetryDelaySeconds(tentativas: number): number {
  return Math.min(10 * 4 ** Math.max(0, tentativas - 1), 600);
}

export async function renderAndSave(deps: Deps, clientId: string, p: RenderPayload): Promise<FileRow> {
  const { pdf, pages } = await deps.renderer.render(p.html, p.options);
  return saveFile(deps, clientId, pdf, 'application/pdf', p.filename, { source: 'render', pages, template: p.template });
}

export async function enqueueRender(deps: Deps, clientId: string, payload: RenderPayload): Promise<JobRow> {
  const { rows } = await deps.db.query<JobRow>(
    "INSERT INTO jobs (client_id, kind, payload) VALUES ($1, 'render', $2) RETURNING *",
    [clientId, JSON.stringify(payload)],
  );
  return rows[0]!;
}

export async function findJob(deps: Pick<Deps, 'db'>, clientId: string, id: string): Promise<JobRow | undefined> {
  const { rows } = await deps.db.query<JobRow>('SELECT * FROM jobs WHERE id = $1 AND client_id = $2', [id, clientId]);
  return rows[0];
}

export async function presentJob(deps: Deps, job: JobRow) {
  let file = null;
  if (job.file_id) {
    const { rows } = await deps.db.query<FileRow>('SELECT * FROM files WHERE id = $1 AND expires_at > now()', [job.file_id]);
    if (rows[0]) file = await presentFile(deps, rows[0]);
  }
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    attempts: job.attempts,
    createdAt: job.created_at.toISOString(),
    finishedAt: job.finished_at?.toISOString() ?? null,
    file,
    error: job.error,
  };
}

/**
 * Pega o próximo trabalho: na fila, ou "running" com a lease vencida (o processo que o pegou caiu).
 * SKIP LOCKED faz dois workers nunca pegarem o mesmo.
 */
export async function claimJob(deps: Pick<Deps, 'db'>, leaseMs: number): Promise<JobRow | undefined> {
  const { rows } = await deps.db.query<JobRow>(
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_until = now() + make_interval(secs => $1::double precision / 1000)
      WHERE id = (
        SELECT id FROM jobs
         WHERE (status = 'queued' AND run_after <= now()) OR (status = 'running' AND locked_until < now())
         ORDER BY run_after, created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
      RETURNING *`,
    [leaseMs],
  );
  return rows[0];
}

/**
 * Grava o resultado e, se o trabalho terminou, agenda os webhooks do cliente na MESMA instrução
 * (CTE): ou os dois acontecem, ou nenhum — não há job concluído sem aviso nem aviso sem job.
 */
async function concluir(deps: Pick<Deps, 'db'>, id: string, campos: { status: JobRow['status']; fileId?: string; error?: JobRow['error']; retryInSeconds?: number }) {
  const evento = campos.status === 'succeeded' ? 'render.completed' : campos.status === 'failed' ? 'render.failed' : null;
  await deps.db.query(
    `WITH j AS (
       UPDATE jobs SET status = $2, file_id = COALESCE($3, file_id), error = $4, locked_until = NULL,
              finished_at = CASE WHEN $5::text IS NOT NULL THEN now() ELSE NULL END,
              run_after = now() + make_interval(secs => $6)
        WHERE id = $1
        RETURNING id, client_id, status, file_id, error, finished_at)
     INSERT INTO webhook_deliveries (webhook_id, event, payload)
     SELECT w.id, $5::text,
            jsonb_build_object('createdAt', j.finished_at,
              'data', jsonb_build_object('job', jsonb_build_object('id', j.id, 'status', j.status, 'fileId', j.file_id, 'error', j.error)))
       FROM j JOIN webhooks w ON w.client_id = j.client_id AND w.active AND $5::text = ANY (w.events)
      WHERE $5::text IS NOT NULL`,
    [id, campos.status, campos.fileId ?? null, campos.error ? JSON.stringify(campos.error) : null, evento, campos.retryInSeconds ?? 0],
  );
}

/** Executa um trabalho já pego. Erro de domínio (422 etc.) não melhora tentando de novo; erro inesperado tenta até 3 vezes. */
export async function processJob(deps: Deps, job: JobRow): Promise<void> {
  try {
    const arquivo = await renderAndSave(deps, job.client_id, job.payload);
    await concluir(deps, job.id, { status: 'succeeded', fileId: arquivo.id });
  } catch (erro) {
    if (erro instanceof ProblemError && erro.status < 500) {
      await concluir(deps, job.id, { status: 'failed', error: { code: erro.code, detail: erro.detail } });
    } else if (job.attempts >= MAX_ATTEMPTS) {
      await concluir(deps, job.id, {
        status: 'failed',
        error: { code: erro instanceof ProblemError ? erro.code : 'internal_error', detail: `Falhou após ${job.attempts} tentativas.` },
      });
    } else {
      await concluir(deps, job.id, { status: 'queued', retryInSeconds: jobRetryDelaySeconds(job.attempts) });
    }
  }
}

/** Processa um trabalho, se houver. Devolve true se processou (útil para drenar a fila nos testes). */
export async function runOnce(deps: Deps, leaseMs: number): Promise<boolean> {
  const job = await claimJob(deps, leaseMs);
  if (!job) return false;
  await processJob(deps, job);
  return true;
}

/** Worker no próprio processo da API: consulta a fila e varre arquivos vencidos de tempos em tempos. */
export function startBackground(deps: Deps, log: (msg: string, erro?: unknown) => void): { stop(): Promise<void> } {
  const { JOBS_POLL_MS, JOBS_LEASE_MS, RETENTION_SWEEP_MS } = deps.config;
  let parado = false;
  let ciclo: Promise<void> = Promise.resolve();

  const laco = async () => {
    while (!parado) {
      try {
        while (!parado && (await runOnce(deps, JOBS_LEASE_MS)));
      } catch (erro) {
        log('falha ao processar a fila', erro);
      }
      try {
        while (!parado && (await deliverDue(deps)) > 0);
      } catch (erro) {
        log('falha ao entregar webhooks', erro);
      }
      await new Promise((r) => setTimeout(r, JOBS_POLL_MS));
    }
  };
  ciclo = laco();

  const varrer = async () => {
    try {
      const n = await sweepExpiredFiles(deps);
      if (n) log(`retenção: ${n} arquivo(s) vencido(s) apagado(s)`);
    } catch (erro) {
      log('falha na varredura de retenção', erro);
    }
  };
  void varrer();
  const timer = setInterval(() => void varrer(), RETENTION_SWEEP_MS);
  timer.unref();

  return {
    async stop() {
      parado = true;
      clearInterval(timer);
      await ciclo;
    },
  };
}
