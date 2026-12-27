import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export type Db = pg.Pool;

const pastaMigrations = fileURLToPath(new URL('../migrations/', import.meta.url));

export interface PoolOptions {
  /** statement_timeout de cada conexão, em ms: consulta presa é cancelada pelo banco e a conexão volta ao pool. 0 ou ausente = sem prazo. */
  statementTimeoutMs?: number;
  /** idle_in_transaction_session_timeout, em ms: transação esquecida aberta não segura travas para sempre. 0 ou ausente = sem prazo. */
  idleInTransactionTimeoutMs?: number;
}

/** Pool com as opções de prazo lidas da configuração (DB_STATEMENT_TIMEOUT_MS, DB_IDLE_IN_TRANSACTION_TIMEOUT_MS). */
export function poolOptions(config: { DB_STATEMENT_TIMEOUT_MS: number; DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: number }): PoolOptions {
  return { statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS, idleInTransactionTimeoutMs: config.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS };
}

export function createPool(url: string, opcoes: PoolOptions = {}): Db {
  // Os prazos vão nos parâmetros de abertura da conexão: valem para toda consulta dela, sem SET por consulta, e o
  // RESET das migrations volta para eles. 0 não é enviado (fica o padrão do banco, sem prazo).
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    ...(opcoes.statementTimeoutMs ? { statement_timeout: opcoes.statementTimeoutMs } : {}),
    ...(opcoes.idleInTransactionTimeoutMs ? { idle_in_transaction_session_timeout: opcoes.idleInTransactionTimeoutMs } : {}),
  });
  // Banco reiniciado ou conexão encerrada por ele: sem quem ouça o erro, o Node derruba o processo inteiro. O
  // pool descarta a conexão sozinho e abre outra na próxima consulta; as em uso devolvem o erro a quem consulta.
  const avisar = (erro: Error) => console.error(`banco: conexão perdida (${erro.message})`);
  pool.on('error', avisar);
  pool.on('connect', (cliente) => cliente.on('error', () => undefined));
  return pool;
}

/**
 * Marca, na 1ª linha do arquivo, a migration que roda fora de transação: CREATE/DROP INDEX CONCURRENTLY não roda
 * dentro de uma. O arquivo deve ter UM comando só (vários viram uma transação implícita) e ser seguro de repetir
 * (IF EXISTS / IF NOT EXISTS): se o processo cair entre o comando e o registro, a próxima subida roda de novo.
 */
const SEM_TRANSACAO = /^--\s*sem-transacao\s*$/;

/**
 * CREATE INDEX CONCURRENTLY que cai no meio (processo morto, cancelado, deadlock) deixa o índice criado e marcado
 * INVALID: o banco o mantém a cada escrita mas nunca o usa, e o IF NOT EXISTS da nova tentativa o pula. Antes de
 * rodar uma migration fora de transação, descarta os índices inválidos deste schema que ela cita (fora dos
 * comentários), para a nova tentativa criá-los de novo. Índice inválido que ela não cita fica como está. Sem
 * corrida com outra migration: o runner segura a trava 728391.
 */
async function descartarIndicesInvalidos(cliente: pg.PoolClient, sql: string): Promise<string[]> {
  const semComentarios = sql.replace(/--.*$/gm, '');
  const { rows } = await cliente.query<{ nome: string }>(
    `SELECT c.relname AS nome FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT i.indisvalid AND n.nspname = current_schema()`,
  );
  const citados = rows
    .map((r) => r.nome)
    .filter((nome) => new RegExp(`(^|[^\\w$])${nome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w$])`, 'i').test(semComentarios));
  for (const nome of citados) await cliente.query(`DROP INDEX CONCURRENTLY IF EXISTS ${cliente.escapeIdentifier(nome)}`);
  return citados;
}

/**
 * Aplica, em ordem e uma única vez, os arquivos migrations/NNN_*.sql. Roda sem o prazo de consulta do pool: a espera
 * pela trava enquanto outra réplica migra e um CREATE INDEX CONCURRENTLY numa tabela grande podem levar minutos. A
 * conexão volta ao pool com o prazo normal (RESET).
 */
export async function migrate(db: Db, pasta = pastaMigrations): Promise<string[]> {
  const cliente = await db.connect();
  let semPrazo = false;
  try {
    await cliente.query('SET statement_timeout = 0');
    semPrazo = true;
    await cliente.query('SELECT pg_advisory_lock(728391)');
    await cliente.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await cliente.query<{ name: string }>('SELECT name FROM schema_migrations');
    const aplicadas = new Set(rows.map((r) => r.name));
    const arquivos = (await readdir(pasta)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
    const novas: string[] = [];
    for (const arquivo of arquivos) {
      if (aplicadas.has(arquivo)) continue;
      const sql = await readFile(join(pasta, arquivo), 'utf8');
      if (SEM_TRANSACAO.test(sql.split('\n', 1)[0]!)) {
        try {
          for (const nome of await descartarIndicesInvalidos(cliente, sql)) {
            console.warn(`migration ${arquivo}: índice inválido ${nome} (tentativa anterior interrompida) descartado para criar de novo`);
          }
          await cliente.query(sql);
        } catch (erro) {
          throw new Error(`migration ${arquivo} falhou: ${(erro as Error).message}`);
        }
        await cliente.query('INSERT INTO schema_migrations (name) VALUES ($1)', [arquivo]);
        novas.push(arquivo);
        continue;
      }
      await cliente.query('BEGIN');
      try {
        await cliente.query(sql);
        await cliente.query('INSERT INTO schema_migrations (name) VALUES ($1)', [arquivo]);
        await cliente.query('COMMIT');
      } catch (erro) {
        await cliente.query('ROLLBACK');
        throw new Error(`migration ${arquivo} falhou: ${(erro as Error).message}`);
      }
      novas.push(arquivo);
    }
    return novas;
  } finally {
    await cliente.query('SELECT pg_advisory_unlock(728391)').catch(() => undefined);
    // Sem o RESET a conexão voltaria ao pool sem prazo; se ele falhar, ela é descartada.
    let quebrada = false;
    if (semPrazo) await cliente.query('RESET statement_timeout').catch(() => (quebrada = true));
    cliente.release(quebrada);
  }
}

export async function ping(db: Db): Promise<boolean> {
  try {
    await db.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

/** Chaves das travas consultivas das varreduras (a 728391 é a das migrations). */
export const LOCK_RETENTION_SWEEP = 728392;
export const LOCK_ORPHAN_SWEEP = 728393;

/**
 * Roda `fn` só se conseguir a trava consultiva `chave` (pg_try_advisory_lock, de sessão): com várias réplicas, só
 * uma varre por vez e as outras pulam a rodada (`{ ran: false }`) sem esperar. A trava fica numa conexão separada
 * enquanto `fn` usa o pool à vontade; se essa conexão cair, o banco solta a trava sozinho.
 */
export async function withTryAdvisoryLock<T>(
  db: Db,
  chave: number,
  fn: (perdida: AbortSignal) => Promise<T>,
): Promise<{ ran: true; value: T; lost: boolean } | { ran: false }> {
  const cliente = await db.connect();
  // A trava vive na sessão desta conexão: se ela cai (pg_terminate_backend, failover, rede), a trava some no banco
  // e outra réplica pode começar a varrer. `perdida` avisa quem está varrendo para parar antes do próximo lote; o
  // ouvinte de 'error' também impede que a queda de uma conexão emprestada derrube o processo.
  const perda = new AbortController();
  const aoPerder = () => perda.abort();
  cliente.on('error', aoPerder);
  cliente.on('end', aoPerder);
  // Só a conexão cuja consulta da trava falhou (ou que caiu) é descartada (fechá-la solta a trava no banco); um erro
  // de `fn` depois do unlock devolve ao pool uma conexão saudável.
  let quebrada = false;
  try {
    let ok = false;
    try {
      const { rows } = await cliente.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [chave]);
      ok = rows[0]?.ok === true;
    } catch (erro) {
      quebrada = true;
      throw erro;
    }
    if (!ok) return { ran: false };
    try {
      const value = await fn(perda.signal);
      return { ran: true, value, lost: perda.signal.aborted };
    } finally {
      if (!perda.signal.aborted) {
        try {
          await cliente.query('SELECT pg_advisory_unlock($1)', [chave]);
        } catch {
          quebrada = true;
        }
      }
    }
  } finally {
    cliente.off('error', aoPerder);
    cliente.off('end', aoPerder);
    cliente.release(quebrada || perda.signal.aborted);
  }
}
