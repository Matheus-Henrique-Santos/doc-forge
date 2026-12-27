import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createPool, migrate, poolOptions, type Db } from '../src/db.js';
import { createMetrics } from '../src/metrics.js';

/** Prazos no banco (statement_timeout e idle_in_transaction_session_timeout): só o PostgreSQL de verdade os aplica. */
let pg: StartedPostgreSqlContainer;
let db: Db; // sem prazo: prepara bancos e observa pg_stat_activity
const abertos: Db[] = [];

function urlDe(nome?: string): string {
  const url = new URL(pg.getConnectionUri());
  if (nome) url.pathname = `/${nome}`;
  return url.toString();
}

/** Banco novo e vazio no mesmo servidor, com um pool que usa as opções dadas. */
async function bancoNovo(opcoes: Parameters<typeof createPool>[1] = {}): Promise<Db> {
  const nome = `prazo_${Math.random().toString(36).slice(2, 10)}`;
  await db.query(`CREATE DATABASE ${nome}`);
  const pool = createPool(urlDe(nome), opcoes);
  abertos.push(pool);
  return pool;
}

async function pastaCom(arquivos: Record<string, string>): Promise<string> {
  const pasta = await mkdtemp(join(tmpdir(), 'docforge-prazo-'));
  for (const [nome, sql] of Object.entries(arquivos)) await writeFile(join(pasta, nome), sql);
  return pasta;
}

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17-alpine').start();
  db = createPool(pg.getConnectionUri());
});

afterAll(async () => {
  for (const pool of abertos) await pool.end().catch(() => undefined);
  await db?.end();
  await pg?.stop();
});

describe('configuração', () => {
  const base = { DATABASE_URL: 'postgres://x', S3_ENDPOINT: 'http://s3', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' };

  it('padrão de 30 s por consulta e 60 s de transação parada; 0 desliga', () => {
    const padrao = loadConfig(base);
    expect(poolOptions(padrao)).toEqual({ statementTimeoutMs: 30_000, idleInTransactionTimeoutMs: 60_000 });
    const desligado = loadConfig({ ...base, DB_STATEMENT_TIMEOUT_MS: '0', DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '0' });
    expect(poolOptions(desligado)).toEqual({ statementTimeoutMs: 0, idleInTransactionTimeoutMs: 0 });
    expect(() => loadConfig({ ...base, DB_STATEMENT_TIMEOUT_MS: '-1' })).toThrow(/DB_STATEMENT_TIMEOUT_MS/);
  });
});

describe('prazo de consulta do pool', () => {
  it('consulta que passa do prazo é cancelada pelo banco (57014) e a conexão segue usável', async () => {
    const pool = await bancoNovo({ statementTimeoutMs: 200 });
    expect((await pool.query<{ statement_timeout: string }>('SHOW statement_timeout')).rows[0]!.statement_timeout).toBe('200ms');
    const inicio = Date.now();
    await expect(pool.query('SELECT pg_sleep(2)')).rejects.toMatchObject({ code: '57014' });
    expect(Date.now() - inicio).toBeLessThan(1500);
    expect((await pool.query('SELECT 1 AS ok')).rows[0]).toEqual({ ok: 1 });
  });

  it('sem opção (ou 0) fica o padrão do banco, sem prazo', async () => {
    for (const opcoes of [{}, { statementTimeoutMs: 0, idleInTransactionTimeoutMs: 0 }]) {
      const pool = await bancoNovo(opcoes);
      const { rows } = await pool.query<{ s: string; i: string }>(
        "SELECT current_setting('statement_timeout') AS s, current_setting('idle_in_transaction_session_timeout') AS i",
      );
      expect(rows[0]).toEqual({ s: '0', i: '0' });
    }
  });

  it('transação esquecida aberta é encerrada pelo banco e solta a trava da linha', async () => {
    const pool = await bancoNovo({ idleInTransactionTimeoutMs: 300 });
    await pool.query('CREATE TABLE t (id int PRIMARY KEY); INSERT INTO t VALUES (1)');
    const esquecida = await pool.connect();
    await esquecida.query('BEGIN');
    await esquecida.query('SELECT * FROM t WHERE id = 1 FOR UPDATE');
    await espera(800);
    await expect(esquecida.query('SELECT 1')).rejects.toThrow();
    esquecida.release(true);
    // A trava saiu com a conexão: outra transação pega a mesma linha sem esperar.
    const outra = await pool.connect();
    try {
      await outra.query('BEGIN');
      await outra.query("SET LOCAL lock_timeout = '200ms'");
      await expect(outra.query('SELECT * FROM t WHERE id = 1 FOR UPDATE')).resolves.toMatchObject({ rowCount: 1 });
      await outra.query('COMMIT');
    } finally {
      outra.release();
    }
  });
});

describe('migrations sem prazo', () => {
  it('migration mais lenta que o prazo passa, com e sem transação, e a conexão volta ao pool com o prazo', async () => {
    const pool = await bancoNovo({ statementTimeoutMs: 200 });
    const pasta = await pastaCom({
      '001_lenta.sql': 'SELECT pg_sleep(0.5); CREATE TABLE a (id int);',
      '002_lenta_fora.sql': '-- sem-transacao\nSELECT pg_sleep(0.5)',
    });
    expect(await migrate(pool, pasta)).toEqual(['001_lenta.sql', '002_lenta_fora.sql']);
    // Uma conexão só foi aberta: a da migrate, devolvida ao pool. A próxima consulta a reusa, com o prazo de volta.
    expect(pool.totalCount).toBe(1);
    expect((await pool.query<{ s: string }>("SELECT current_setting('statement_timeout') AS s")).rows[0]!.s).toBe('200ms');
    await expect(pool.query('SELECT pg_sleep(1)')).rejects.toMatchObject({ code: '57014' });
  });

  it('a 2ª réplica espera a 1ª terminar, mesmo além do prazo, em vez de falhar na trava', async () => {
    const pool = await bancoNovo({ statementTimeoutMs: 200 });
    const outraReplica = createPool(urlDe((await pool.query<{ d: string }>('SELECT current_database() AS d')).rows[0]!.d), {
      statementTimeoutMs: 200,
    });
    abertos.push(outraReplica);
    const pasta = await pastaCom({ '001_lenta.sql': 'SELECT pg_sleep(0.8); CREATE TABLE b (id int);' });
    const [primeira, segunda] = await Promise.all([migrate(pool, pasta), espera(100).then(() => migrate(outraReplica, pasta))]);
    expect([...primeira, ...segunda]).toEqual(['001_lenta.sql']);
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schema_migrations');
    expect(rows[0]!.n).toBe(1);
  });

  it('migration quebrada devolve a conexão com o prazo, sem ficar presa sem ele', async () => {
    const pool = await bancoNovo({ statementTimeoutMs: 200 });
    await expect(migrate(pool, await pastaCom({ '001_ruim.sql': 'SELECT * FROM nao_existe' }))).rejects.toThrow(/001_ruim\.sql/);
    expect((await pool.query<{ s: string }>("SELECT current_setting('statement_timeout') AS s")).rows[0]!.s).toBe('200ms');
  });
});

describe('contagem das filas do /metrics', () => {
  it('tabela travada: o banco cancela a contagem no prazo do scrape e a conexão não fica presa', async () => {
    // Sem prazo no pool: quem corta é só o SET LOCAL da contagem.
    const pool = await bancoNovo();
    await migrate(pool);
    const m = createMetrics({ db: pool, queueTimeoutMs: 300 });
    expect(await m.registry.metrics()).toMatch(/^docforge_queue_up 1/m);

    const travador = await pool.connect();
    try {
      await travador.query('BEGIN');
      await travador.query('LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE');
      const travado = createMetrics({ db: pool, queueTimeoutMs: 300 });
      const corpo = await travado.registry.metrics();
      expect(corpo).toMatch(/^docforge_queue_up 0/m);
      expect(corpo).not.toMatch(/^docforge_job_queue\{/m);
      // O banco já cancelou: nenhuma contagem segue esperando a trava, embora a tabela continue travada.
      await espera(300);
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND query LIKE '%AS jobs_due%' AND pid <> pg_backend_pid()",
      );
      expect(rows[0]!.n).toBe(0);
      const presas = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()",
      );
      expect(presas.rows[0]!.n).toBe(0);
      // O prazo foi só daquela contagem (SET LOCAL): a conexão devolvida ao pool segue sem prazo.
      expect((await pool.query<{ s: string }>("SELECT current_setting('statement_timeout') AS s")).rows[0]!.s).toBe('0');
    } finally {
      await travador.query('ROLLBACK');
      travador.release();
    }
  });
});
