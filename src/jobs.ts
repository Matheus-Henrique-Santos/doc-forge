import type { Deps } from './app.js';
import { LOCK_ORPHAN_SWEEP, LOCK_RETENTION_SWEEP, withTryAdvisoryLock } from './db.js';
import { presentFile, saveFile, sweepAllExpiredFiles, sweepOrphanObjects, type FileRow } from './files.js';
import { ProblemError } from './problem.js';
import type { RenderOptions } from './render/renderer.js';
import { childSpan, formatTraceparent, logBindings, parseTraceparent, type Trace } from './tracing.js';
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
  /** Trecho W3C da requisição que pediu o trabalho; cada tentativa abre um trecho filho dele. */
  traceparent: string | null;
  created_at: Date;
  finished_at: Date | null;
}

export const MAX_ATTEMPTS = 3;

/**
 * Rastreio do trabalho: o da requisição que o pediu ou, para trabalho sem traceparent (gravado antes da migration
 * 010), um trace_id fixo tirado do próprio id (o uuid tem 32 dígitos hexa): todas as tentativas ficam no mesmo rastreio.
 */
export function jobTrace(job: Pick<JobRow, 'id' | 'traceparent'>): Trace {
  return parseTraceparent(job.traceparent) ?? { traceId: job.id.replaceAll('-', '').toLowerCase(), spanId: '1'.repeat(16), sampled: true };
}

/** Espera antes da próxima tentativa de um job: 10 s, 40 s (dobra duas vezes por falha, teto de 10 min). */
export function jobRetryDelaySeconds(tentativas: number): number {
  return Math.min(10 * 4 ** Math.max(0, tentativas - 1), 600);
}

export async function renderAndSave(deps: Deps, clientId: string, p: RenderPayload): Promise<FileRow> {
  const { pdf, pages } = await deps.renderer.render(p.html, p.options);
  return saveFile(deps, clientId, pdf, 'application/pdf', p.filename, { source: 'render', pages, template: p.template });
}

export async function enqueueRender(deps: Deps, clientId: string, payload: RenderPayload, trace?: Trace): Promise<JobRow> {
  const { rows } = await deps.db.query<JobRow>(
    "INSERT INTO jobs (client_id, kind, payload, traceparent) VALUES ($1, 'render', $2, $3) RETURNING *",
    [clientId, JSON.stringify(payload), trace ? formatTraceparent(trace) : null],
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
 * file_id, error, finished_at, traceparent). `evento` é uma expressão SQL do tipo text; NULL não agenda nada.
 * `rastreio` é o traceparent gravado na entrega (cada tentativa de envio abre um trecho filho dele).
 */
function agendarWebhooks(evento: string, rastreio = 'j.traceparent'): string {
  return `INSERT INTO webhook_deliveries (webhook_id, event, payload, traceparent)
     SELECT w.id, ${evento},
            jsonb_build_object('createdAt', j.finished_at,
              'data', jsonb_build_object('job', jsonb_build_object('id', j.id, 'status', j.status, 'fileId', j.file_id, 'error', j.error))),
            ${rastreio}
       FROM j JOIN webhooks w ON w.client_id = j.client_id AND w.active AND ${evento} = ANY (w.events)
      WHERE ${evento} IS NOT NULL`;
}

/**
 * Pega o próximo trabalho: na fila, ou "running" com a lease vencida (o processo que o pegou caiu)
 * e ainda com tentativas sobrando. SKIP LOCKED faz dois workers nunca pegarem o mesmo; cada pega
 * gera um lease_token novo, exigido para concluir.
 *
 * Fila justa: o trabalho vem do cliente atendido há mais tempo (job_client_turns; quem nunca foi atendido entra
 * primeiro, e entre esses o cadastrado antes) e, dentro dele, do mais antigo. A vez do cliente é gravada na mesma
 * instrução: com dois clientes na fila as pegas alternam, e quem despeja centenas de renders não segura o documento
 * avulso de outro. Com várias réplicas o rodízio é aproximado: as que pegam no mesmo instante leem a mesma vez e podem
 * atender o mesmo cliente uma vez cada (nunca o mesmo trabalho); as pegas seguintes já vão para os outros clientes.
 *
 * O cliente é escolhido primeiro: `ativos` salta pelo índice jobs_client_ready só pelos clientes com trabalho
 * pendente (cadastrados sem trabalho não custam nada), a ordem é só sobre eles, e o LATERAL lê o trabalho pronto mais
 * antigo de um cliente por vez até achar um livre. Assim a pega não ordena todas as prontas a cada vez e só trava a
 * linha que leva (o LIMIT de fora para no primeiro cliente com trabalho; ORDER BY que cite p.* travaria um trabalho
 * de cada cliente). Pronto = queued com run_after vencido, ou running com a lease vencida e tentativas sobrando; nos
 * dois run_after <= now(): a pega não mexe em run_after e só a nova tentativa (de volta a queued) o põe no futuro.
 */
export async function claimJob(deps: Pick<Deps, 'db'>, leaseMs: number): Promise<JobRow | undefined> {
  const { rows } = await deps.db.query<JobRow>(
    `WITH RECURSIVE ativos AS (
       -- clientes com trabalho pendente, saltando pelo índice jobs_client_ready (um passo por cliente)
       (SELECT client_id FROM jobs WHERE status IN ('queued', 'running') ORDER BY client_id LIMIT 1)
       UNION ALL
       SELECT (SELECT j.client_id FROM jobs j WHERE j.status IN ('queued', 'running') AND j.client_id > a.client_id
                ORDER BY j.client_id LIMIT 1)
         FROM ativos a WHERE a.client_id IS NOT NULL),
     proximo AS (
       SELECT p.id FROM (
           SELECT c.id, t.last_claimed_at, c.created_at FROM ativos a JOIN api_clients c ON c.id = a.client_id
             LEFT JOIN job_client_turns t ON t.client_id = c.id
            ORDER BY t.last_claimed_at NULLS FIRST, c.created_at, c.id) c
         CROSS JOIN LATERAL (
           SELECT j.id FROM jobs j
            WHERE j.client_id = c.id AND j.status IN ('queued', 'running') AND j.run_after <= now()
              AND (j.status = 'queued' OR (j.locked_until < now() AND j.attempts < $2))
            ORDER BY j.run_after, j.created_at
            LIMIT 1
            FOR UPDATE OF j SKIP LOCKED) p
        ORDER BY c.last_claimed_at NULLS FIRST, c.created_at, c.id
        LIMIT 1),
     pego AS (
       UPDATE jobs SET status = 'running', attempts = attempts + 1, lease_token = gen_random_uuid(),
              locked_until = now() + make_interval(secs => $1::double precision / 1000)
        WHERE id = (SELECT id FROM proximo)
        RETURNING *),
     vez AS (
       INSERT INTO job_client_turns (client_id, last_claimed_at)
       SELECT client_id, clock_timestamp() FROM pego
       ON CONFLICT (client_id) DO UPDATE
         SET last_claimed_at = GREATEST(job_client_turns.last_claimed_at, EXCLUDED.last_claimed_at))
     SELECT * FROM pego`,
    [leaseMs, MAX_ATTEMPTS],
  );
  return rows[0];
}

/**
 * Trabalho venenoso: a lease venceu de novo e as tentativas acabaram (o worker cai ou trava sempre no
 * mesmo documento). Vira failed com aviso por webhook, em vez de ser pego para sempre. Devolve quantos.
 */
export async function failExhaustedLeases(deps: Pick<Deps, 'db' | 'metrics' | 'log'>): Promise<number> {
  const { rows } = await deps.db.query<{ id: string; kind: string; attempts: number; traceparent: string | null }>(
    `WITH j AS (
       UPDATE jobs SET status = 'failed', locked_until = NULL, lease_token = NULL, finished_at = now(),
              error = jsonb_build_object('code', 'lease_expired',
                        'detail', 'O processamento foi interrompido ' || attempts || ' vezes sem terminar.')
        WHERE id IN (SELECT id FROM jobs WHERE status = 'running' AND locked_until < now() AND attempts >= $1
                      FOR UPDATE SKIP LOCKED)
        RETURNING id, client_id, kind, status, file_id, error, finished_at, attempts, traceparent),
     w AS (${agendarWebhooks(
       "'render.failed'::text",
       // Trabalho sem rastreio gravado: o mesmo trace_id derivado do id que o log usa (jobTrace).
       "COALESCE(j.traceparent, '00-' || replace(j.id::text, '-', '') || '-1111111111111111-01')",
     )})
     SELECT id, kind, attempts, traceparent FROM j`,
    [MAX_ATTEMPTS],
  );
  for (const job of rows) {
    deps.metrics?.jobs.inc({ kind: job.kind, result: 'lease_expired' });
    deps.log?.warn(
      { ...logBindings(childSpan(jobTrace(job))), job_id: job.id, kind: job.kind, attempt: job.attempts, code: 'lease_expired' },
      'trabalho interrompido demais: marcado como falho',
    );
  }
  return rows.length;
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
  trecho: Trace,
): Promise<boolean> {
  const evento = campos.status === 'succeeded' ? 'render.completed' : campos.status === 'failed' ? 'render.failed' : null;
  const { rows } = await deps.db.query<{ n: number }>(
    `WITH j AS (
       UPDATE jobs SET status = $2, file_id = COALESCE($3, file_id), error = $4, locked_until = NULL, lease_token = NULL,
              finished_at = CASE WHEN $5::text IS NOT NULL THEN now() ELSE NULL END,
              run_after = now() + make_interval(secs => $6)
        WHERE id = $1 AND status = 'running' AND lease_token = $7
        RETURNING id, client_id, status, file_id, error, finished_at),
     w AS (${agendarWebhooks('$5::text', '$8::text')})
     SELECT count(*)::int AS n FROM j`,
    [
      job.id,
      campos.status,
      campos.fileId ?? null,
      campos.error ? JSON.stringify(campos.error) : null,
      evento,
      campos.retryInSeconds ?? 0,
      job.lease_token,
      formatTraceparent(trecho),
    ],
  );
  return (rows[0]?.n ?? 0) > 0;
}

/**
 * Executa um trabalho já pego. Erro de domínio (422 etc.) não melhora tentando de novo; erro inesperado
 * tenta até 3 vezes. Devolve false se a lease foi perdida no meio (o resultado deste worker é descartado).
 */
export async function processJob(deps: Deps, job: JobRow): Promise<boolean> {
  // Cada tentativa é um trecho filho do pedido: o log do worker e o webhook saem com o trace_id de quem pediu.
  const trecho = childSpan(jobTrace(job));
  const log = deps.log?.child({ ...logBindings(trecho), job_id: job.id, kind: job.kind, attempt: job.attempts });
  const inicio = performance.now();
  const medir = (resultado: string, desfecho: 'succeeded' | 'failed' | 'retry' | 'lease_lost', dono: boolean): boolean => {
    const final = dono ? resultado : 'lease_lost';
    const segundos = (performance.now() - inicio) / 1000;
    deps.metrics?.jobs.inc({ kind: job.kind, result: final });
    deps.metrics?.jobDuration.observe({ kind: job.kind, outcome: dono ? desfecho : 'lease_lost' }, segundos);
    if (!dono) log?.warn({ duration_ms: Math.round(segundos * 1000) }, 'trabalho assumido por outro worker: resultado descartado');
    return dono;
  };
  const falhou = async (erro: unknown): Promise<boolean> => {
    if (erro instanceof ProblemError && erro.status < 500) {
      const dono = await concluir(deps, job, { status: 'failed', error: { code: erro.code, detail: erro.detail } }, trecho);
      if (dono) log?.warn({ code: erro.code }, 'trabalho falhou');
      return medir(erro.code, 'failed', dono);
    } else if (job.attempts >= MAX_ATTEMPTS) {
      const code = erro instanceof ProblemError ? erro.code : 'internal_error';
      const dono = await concluir(deps, job, { status: 'failed', error: { code, detail: `Falhou após ${job.attempts} tentativas.` } }, trecho);
      if (dono) log?.error({ err: erro, code }, 'trabalho falhou depois de todas as tentativas');
      return medir(code, 'failed', dono);
    } else {
      const espera = jobRetryDelaySeconds(job.attempts);
      const dono = await concluir(deps, job, { status: 'queued', retryInSeconds: espera }, trecho);
      if (dono) log?.warn({ err: erro, retry_in_seconds: espera }, 'trabalho volta para a fila');
      return medir('retry', 'retry', dono);
    }
  };
  let arquivo: FileRow;
  try {
    arquivo = await renderAndSave(deps, job.client_id, job.payload);
  } catch (erro) {
    return falhou(erro);
  }
  let dono: boolean;
  try {
    dono = await concluir(deps, job, { status: 'succeeded', fileId: arquivo.id }, trecho);
  } catch (erro) {
    // Erro ambíguo (ex.: a conexão caiu): a instrução pode ter sido gravada antes de a resposta se perder. Relê o job:
    // concluído com este arquivo = sucesso de verdade (o webhook já saiu com ele). Senão o PDF sem dono vence e o
    // trabalho segue a regra de erro inesperado, em vez de esperar a lease vencer sem deixar rastro.
    const { rows } = await deps.db
      .query<{ status: string; file_id: string | null }>('SELECT status, file_id FROM jobs WHERE id = $1', [job.id])
      .catch(() => ({ rows: [] as Array<{ status: string; file_id: string | null }> }));
    if (rows[0]?.status === 'succeeded' && rows[0].file_id === arquivo.id) {
      log?.info({ duration_ms: Math.round(performance.now() - inicio), pages: arquivo.pages, err: erro }, 'trabalho concluído');
      return medir('succeeded', 'succeeded', true);
    }
    await vencerSemDono(deps, arquivo.id);
    return falhou(erro);
  }
  // Outro worker assumiu: o arquivo gerado aqui não é referenciado por ninguém; vence agora e a varredura de retenção apaga.
  if (!dono) await vencerSemDono(deps, arquivo.id);
  else log?.info({ duration_ms: Math.round(performance.now() - inicio), pages: arquivo.pages }, 'trabalho concluído');
  return medir('succeeded', 'succeeded', dono);
}

/** Vence um PDF gerado por uma tentativa descartada, só se nenhum trabalho apontar para ele. */
async function vencerSemDono(deps: Pick<Deps, 'db'>, fileId: string): Promise<void> {
  await deps.db
    .query('UPDATE files SET expires_at = now() WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM jobs WHERE file_id = $1)', [fileId])
    .catch(() => undefined);
}

/** Processa um trabalho, se houver. Devolve true se processou (útil para drenar a fila nos testes). */
export async function runOnce(deps: Deps, leaseMs: number): Promise<boolean> {
  await failExhaustedLeases(deps);
  const job = await claimJob(deps, leaseMs);
  if (!job) return false;
  await processJob(deps, job);
  return true;
}

type LogFn = (msg: string, erro?: unknown) => void;

/** Resultado de uma rodada de varredura: rodou, outra réplica estava varrendo, ou falhou (já no log). */
export type SweepStatus = 'ran' | 'skipped' | 'error';

/**
 * Retenção (arquivos vencidos e payloads antigos) sob a trava LOCK_RETENTION_SWEEP: com várias réplicas, só uma varre
 * por rodada; as outras recebem 'skipped' sem esperar. Erros vão para o log, não sobem.
 */
export async function runRetentionSweep(deps: Pick<Deps, 'db' | 'storage'>, dias: number, parar: () => boolean, log: LogFn): Promise<SweepStatus> {
  let falhou = false;
  try {
    const r = await withTryAdvisoryLock(deps.db, LOCK_RETENTION_SWEEP, async (perdida) => {
      // Trava perdida (a conexão dela caiu): outra réplica pode estar varrendo; para antes do próximo lote.
      const pararOuPerdida = () => parar() || perdida.aborted;
      try {
        const n = await sweepAllExpiredFiles(deps, 100, pararOuPerdida, (recusados) =>
          log(`retenção: ${recusados} arquivo(s) vencido(s) recusado(s) pelo armazenamento; ficam para a próxima rodada`),
        );
        if (n) log(`retenção: ${n} arquivo(s) vencido(s) apagado(s)`);
      } catch (erro) {
        falhou = true;
        log('falha na varredura de retenção', erro);
      }
      try {
        const p = await purgeAllJobPayloads(deps, dias, 500, pararOuPerdida);
        if (p) log(`retenção: payload de ${p} trabalho(s) antigo(s) apagado(s)`);
      } catch (erro) {
        falhou = true;
        log('falha ao apagar payloads antigos', erro);
      }
    });
    if (!r.ran) return 'skipped';
    if (r.lost) {
      log('retenção interrompida: a conexão que segurava a trava caiu; a próxima rodada continua');
      return 'error';
    }
    return falhou ? 'error' : 'ran';
  } catch (erro) {
    log('falha na varredura de retenção', erro);
    return 'error';
  }
}

/** Varredura de objetos órfãos sob a trava LOCK_ORPHAN_SWEEP (uma réplica por vez), com quantos apagou quando rodou. */
export async function runOrphanSweep(
  deps: Pick<Deps, 'db' | 'storage'>,
  opcoes: Parameters<typeof sweepOrphanObjects>[1],
  log: LogFn,
): Promise<{ status: SweepStatus; apagados: number }> {
  try {
    const r = await withTryAdvisoryLock(deps.db, LOCK_ORPHAN_SWEEP, (perdida) =>
      sweepOrphanObjects(deps, { ...opcoes, parar: () => opcoes.parar?.() === true || perdida.aborted }),
    );
    if (!r.ran) return { status: 'skipped', apagados: 0 };
    if (r.lost) {
      log(`varredura de objetos órfãos interrompida: a conexão que segurava a trava caiu (${r.value} apagado(s) antes)`);
      return { status: 'error', apagados: r.value };
    }
    if (r.value) log(`armazenamento: ${r.value} objeto(s) sem registro apagado(s)`);
    return { status: 'ran', apagados: r.value };
  } catch (erro) {
    log('falha na varredura de objetos órfãos', erro);
    return { status: 'error', apagados: 0 };
  }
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
    varrendo ??= runRetentionSweep(deps, JOB_PAYLOAD_RETENTION_DAYS, () => parado, log)
      .then(() => undefined)
      .finally(() => {
        varrendo = null;
      });
  };
  const varrerOrfaos = () => {
    varrendoOrfaos ??= runOrphanSweep(deps, { idadeMinimaMs: ORPHAN_MIN_AGE_HOURS * 3_600_000, parar: () => parado }, log)
      .then(() => undefined)
      .finally(() => {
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
