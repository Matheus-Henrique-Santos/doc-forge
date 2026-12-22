import type { Deps } from './app.js';
import { presentFile, saveFile, sweepAllExpiredFiles, sweepOrphanObjects, type FileRow } from './files.js';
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
  lease_token: string | null;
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

/**
 * Apaga o payload (HTML do documento) de até `lote` trabalhos terminados há mais de `dias`; status, arquivo, erro e
 * datas ficam. SKIP LOCKED: duas instâncias varrendo juntas não disputam as mesmas linhas.
 */
export async function purgeJobPayloads(deps: Pick<Deps, 'db'>, dias: number, lote = 500): Promise<number> {
  const { rowCount } = await deps.db.query(
    `UPDATE jobs SET payload = '{}'::jsonb, payload_purged_at = now()
      WHERE id IN (
        SELECT id FROM jobs
         WHERE status IN ('succeeded', 'failed') AND payload_purged_at IS NULL
           AND finished_at < now() - make_interval(days => $1)
         ORDER BY finished_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED)`,
    [dias, lote],
  );
  return rowCount ?? 0;
}

/** Repete purgeJobPayloads em lotes até não sobrar nenhum (ou até `parar`). */
export async function purgeAllJobPayloads(deps: Pick<Deps, 'db'>, dias: number, lote = 500, parar: () => boolean = () => false): Promise<number> {
  let total = 0;
  while (!parar()) {
    const n = await purgeJobPayloads(deps, dias, lote);
    total += n;
    if (n < lote) break;
  }
  return total;
}

export async function findJob(deps: Pick<Deps, 'db'>, clientId: string, id: string): Promise<JobRow | undefined> {
  const { rows } = await deps.db.query<JobRow>('SELECT * FROM jobs WHERE id = $1 AND client_id = $2', [id, clientId]);
  return rows[0];
}

export async function presentJob(deps: Deps, job: JobRow) {
  let file = null;
  if (job.file_id) {
    // Filtra pelo dono do job: mesmo com um file_id errado gravado, nunca expõe arquivo de outro cliente.
    const { rows } = await deps.db.query<FileRow>('SELECT * FROM files WHERE id = $1 AND client_id = $2 AND expires_at > now()', [
      job.file_id,
      job.client_id,
    ]);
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
 * Agenda os webhooks do cliente para os jobs devolvidos pela CTE `j` (colunas id, client_id, status,
 * file_id, error, finished_at). `evento` é uma expressão SQL do tipo text; NULL não agenda nada.
 */
function agendarWebhooks(evento: string): string {
  return `INSERT INTO webhook_deliveries (webhook_id, event, payload)
     SELECT w.id, ${evento},
            jsonb_build_object('createdAt', j.finished_at,
              'data', jsonb_build_object('job', jsonb_build_object('id', j.id, 'status', j.status, 'fileId', j.file_id, 'error', j.error)))
       FROM j JOIN webhooks w ON w.client_id = j.client_id AND w.active AND ${evento} = ANY (w.events)
      WHERE ${evento} IS NOT NULL`;
}

/**
 * Pega o próximo trabalho: na fila, ou "running" com a lease vencida (o processo que o pegou caiu)
 * e ainda com tentativas sobrando. SKIP LOCKED faz dois workers nunca pegarem o mesmo; cada pega
 * gera um lease_token novo, exigido para concluir.
 */
export async function claimJob(deps: Pick<Deps, 'db'>, leaseMs: number): Promise<JobRow | undefined> {
  const { rows } = await deps.db.query<JobRow>(
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, lease_token = gen_random_uuid(),
            locked_until = now() + make_interval(secs => $1::double precision / 1000)
      WHERE id = (
        SELECT id FROM jobs
         WHERE (status = 'queued' AND run_after <= now())
            OR (status = 'running' AND locked_until < now() AND attempts < $2)
         ORDER BY run_after, created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
      RETURNING *`,
    [leaseMs, MAX_ATTEMPTS],
  );
  return rows[0];
}

/**
 * Trabalho venenoso: a lease venceu de novo e as tentativas acabaram (o worker cai ou trava sempre no
 * mesmo documento). Vira failed com aviso por webhook, em vez de ser pego para sempre. Devolve quantos.
 */
export async function failExhaustedLeases(deps: Pick<Deps, 'db'>): Promise<number> {
  const { rows } = await deps.db.query<{ n: number }>(
    `WITH j AS (
       UPDATE jobs SET status = 'failed', locked_until = NULL, lease_token = NULL, finished_at = now(),
              error = jsonb_build_object('code', 'lease_expired',
                        'detail', 'O processamento foi interrompido ' || attempts || ' vezes sem terminar.')
        WHERE id IN (SELECT id FROM jobs WHERE status = 'running' AND locked_until < now() AND attempts >= $1
                      FOR UPDATE SKIP LOCKED)
        RETURNING id, client_id, status, file_id, error, finished_at),
     w AS (${agendarWebhooks("'render.failed'::text")})
     SELECT count(*)::int AS n FROM j`,
    [MAX_ATTEMPTS],
  );
  return rows[0]?.n ?? 0;
}

/**
 * Grava o resultado e, se o trabalho terminou, agenda os webhooks do cliente na MESMA instrução
 * (CTE): ou os dois acontecem, ou nenhum — não há job concluído sem aviso nem aviso sem job.
 * Só vale para quem ainda é dono da lease; devolve false se outro worker já assumiu o trabalho.
 */
async function concluir(
  deps: Pick<Deps, 'db'>,
  job: Pick<JobRow, 'id' | 'lease_token'>,
  campos: { status: JobRow['status']; fileId?: string; error?: JobRow['error']; retryInSeconds?: number },
): Promise<boolean> {
  const evento = campos.status === 'succeeded' ? 'render.completed' : campos.status === 'failed' ? 'render.failed' : null;
  const { rows } = await deps.db.query<{ n: number }>(
    `WITH j AS (
       UPDATE jobs SET status = $2, file_id = COALESCE($3, file_id), error = $4, locked_until = NULL, lease_token = NULL,
              finished_at = CASE WHEN $5::text IS NOT NULL THEN now() ELSE NULL END,
              run_after = now() + make_interval(secs => $6)
        WHERE id = $1 AND status = 'running' AND lease_token = $7
        RETURNING id, client_id, status, file_id, error, finished_at),
     w AS (${agendarWebhooks('$5::text')})
     SELECT count(*)::int AS n FROM j`,
    [job.id, campos.status, campos.fileId ?? null, campos.error ? JSON.stringify(campos.error) : null, evento, campos.retryInSeconds ?? 0, job.lease_token],
  );
  return (rows[0]?.n ?? 0) > 0;
}

/**
 * Executa um trabalho já pego. Erro de domínio (422 etc.) não melhora tentando de novo; erro inesperado
 * tenta até 3 vezes. Devolve false se a lease foi perdida no meio (o resultado deste worker é descartado).
 */
export async function processJob(deps: Deps, job: JobRow): Promise<boolean> {
  try {
    const arquivo = await renderAndSave(deps, job.client_id, job.payload);
    const dono = await concluir(deps, job, { status: 'succeeded', fileId: arquivo.id });
    // Outro worker assumiu: o arquivo gerado aqui não é referenciado por ninguém; vence agora e a varredura de retenção apaga.
    if (!dono) await deps.db.query('UPDATE files SET expires_at = now() WHERE id = $1', [arquivo.id]);
    return dono;
  } catch (erro) {
    if (erro instanceof ProblemError && erro.status < 500) {
      return concluir(deps, job, { status: 'failed', error: { code: erro.code, detail: erro.detail } });
    } else if (job.attempts >= MAX_ATTEMPTS) {
      return concluir(deps, job, {
        status: 'failed',
        error: { code: erro instanceof ProblemError ? erro.code : 'internal_error', detail: `Falhou após ${job.attempts} tentativas.` },
      });
    } else {
      return concluir(deps, job, { status: 'queued', retryInSeconds: jobRetryDelaySeconds(job.attempts) });
    }
  }
}

/** Processa um trabalho, se houver. Devolve true se processou (útil para drenar a fila nos testes). */
export async function runOnce(deps: Deps, leaseMs: number): Promise<boolean> {
  await failExhaustedLeases(deps);
  const job = await claimJob(deps, leaseMs);
  if (!job) return false;
  await processJob(deps, job);
  return true;
}

/** Worker no próprio processo da API: consulta a fila e varre arquivos vencidos de tempos em tempos. */
export function startBackground(deps: Deps, log: (msg: string, erro?: unknown) => void): { stop(): Promise<void> } {
  const { JOBS_POLL_MS, JOBS_LEASE_MS, RETENTION_SWEEP_MS, JOB_PAYLOAD_RETENTION_DAYS, ORPHAN_SWEEP_MS, ORPHAN_MIN_AGE_HOURS } = deps.config;
  let parado = false;
  let ciclo: Promise<void> = Promise.resolve();

  const esperar = () => new Promise((r) => setTimeout(r, JOBS_POLL_MS));

  // Dois laços independentes: um render lento (até RENDER_TIMEOUT_MS) não atrasa os webhooks,
  // e um destino de webhook lento (até 10 s por entrega) não atrasa a fila de trabalhos.
  const lacoJobs = async () => {
    while (!parado) {
      try {
        while (!parado && (await runOnce(deps, JOBS_LEASE_MS)));
      } catch (erro) {
        log('falha ao processar a fila', erro);
      }
      await esperar();
    }
  };
  const lacoWebhooks = async () => {
    while (!parado) {
      try {
        while (!parado && (await deliverDue(deps, deps.config.WEBHOOK_CONCURRENCY * 5)) > 0);
      } catch (erro) {
        log('falha ao entregar webhooks', erro);
      }
      await esperar();
    }
  };
  ciclo = Promise.all([lacoJobs(), lacoWebhooks()]).then(() => undefined);

  // Cada varredura pula o disparo se a anterior ainda roda (listar um bucket grande pode passar do intervalo).
  let varrendo: Promise<void> | null = null;
  let varrendoOrfaos: Promise<void> | null = null;
  const varrer = () => {
    varrendo ??= (async () => {
      try {
        const n = await sweepAllExpiredFiles(deps, 100, () => parado);
        if (n) log(`retenção: ${n} arquivo(s) vencido(s) apagado(s)`);
      } catch (erro) {
        log('falha na varredura de retenção', erro);
      }
      try {
        const p = await purgeAllJobPayloads(deps, JOB_PAYLOAD_RETENTION_DAYS, 500, () => parado);
        if (p) log(`retenção: payload de ${p} trabalho(s) antigo(s) apagado(s)`);
      } catch (erro) {
        log('falha ao apagar payloads antigos', erro);
      }
    })().finally(() => {
      varrendo = null;
    });
  };
  const varrerOrfaos = () => {
    varrendoOrfaos ??= (async () => {
      try {
        const n = await sweepOrphanObjects(deps, { idadeMinimaMs: ORPHAN_MIN_AGE_HOURS * 3_600_000, parar: () => parado });
        if (n) log(`armazenamento: ${n} objeto(s) sem registro apagado(s)`);
      } catch (erro) {
        log('falha na varredura de objetos órfãos', erro);
      }
    })().finally(() => {
      varrendoOrfaos = null;
    });
  };
  varrer();
  varrerOrfaos();
  const timer = setInterval(varrer, RETENTION_SWEEP_MS);
  timer.unref();
  const timerOrfaos = setInterval(varrerOrfaos, ORPHAN_SWEEP_MS);
  timerOrfaos.unref();

  return {
    async stop() {
      parado = true;
      clearInterval(timer);
      clearInterval(timerOrfaos);
      // Espera as varreduras em curso (param no próximo lote) antes de quem chamou fechar o banco.
      await Promise.all([ciclo, varrendo, varrendoOrfaos]);
    },
  };
}
