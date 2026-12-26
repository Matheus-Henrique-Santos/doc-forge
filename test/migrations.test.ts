import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, migrate, type Db } from '../src/db.js';

/** Runner de migrations e índices da fila: só o PostgreSQL de verdade (transação e CONCURRENTLY são dele). */
let pg: StartedPostgreSqlContainer;
let db: Db;

async function indicesDeJobs(base: Db): Promise<string[]> {
  const { rows } = await base.query<{ indexname: string }>(
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'jobs' ORDER BY indexname",
  );
  return rows.map((r) => r.indexname);
}

/** Banco novo, vazio, no mesmo servidor: cada caso do runner começa sem schema_migrations. */
async function bancoNovo(): Promise<Db> {
  const nome = `mig_${Math.random().toString(36).slice(2, 10)}`;
  await db.query(`CREATE DATABASE ${nome}`);
  const url = new URL(pg.getConnectionUri());
  url.pathname = `/${nome}`;
  return createPool(url.toString());
}

async function pastaCom(arquivos: Record<string, string>): Promise<string> {
  const pasta = await mkdtemp(join(tmpdir(), 'docforge-mig-'));
  for (const [nome, sql] of Object.entries(arquivos)) await writeFile(join(pasta, nome), sql);
  return pasta;
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17-alpine').start();
  db = createPool(pg.getConnectionUri());
  await migrate(db);
});

afterAll(async () => {
  await db?.end();
  await pg?.stop();
});

describe('índices da fila', () => {
  it('jobs_pending sai; os que a pega, as métricas e as varreduras usam ficam', async () => {
    expect(await indicesDeJobs(db)).toEqual([
      'jobs_client',
      'jobs_client_ready',
      'jobs_due',
      'jobs_payload_purge',
      'jobs_pkey',
      'jobs_running_lease',
    ]);
  });

  it('rodar de novo não aplica nada', async () => {
    expect(await migrate(db)).toEqual([]);
  });
});

describe('migration fora de transação (-- sem-transacao)', () => {
  const concorrente = 'CREATE INDEX CONCURRENTLY IF NOT EXISTS t_nome ON t (nome);\n';

  it('roda CREATE INDEX CONCURRENTLY e registra a migration', async () => {
    const base = await bancoNovo();
    try {
      const pasta = await pastaCom({
        '001_t.sql': 'CREATE TABLE t (id int PRIMARY KEY, nome text);',
        '002_idx.sql': `-- sem-transacao\n-- índice sem travar a tabela\n${concorrente}`,
      });
      expect(await migrate(base, pasta)).toEqual(['001_t.sql', '002_idx.sql']);
      const { rows } = await base.query("SELECT 1 FROM pg_indexes WHERE indexname = 't_nome'");
      expect(rows).toHaveLength(1);
      expect(await migrate(base, pasta)).toEqual([]);
    } finally {
      await base.end();
    }
  });

  it('sem a marca na 1ª linha roda em transação, e o CONCURRENTLY é recusado', async () => {
    const base = await bancoNovo();
    try {
      const pasta = await pastaCom({
        '001_t.sql': 'CREATE TABLE t (id int PRIMARY KEY, nome text);',
        '002_idx.sql': `-- índice\n-- sem-transacao\n${concorrente}`,
      });
      await expect(migrate(base, pasta)).rejects.toThrow(/002_idx\.sql falhou: .*transaction block/);
      const { rows } = await base.query('SELECT name FROM schema_migrations ORDER BY name');
      expect(rows.map((r) => r.name)).toEqual(['001_t.sql']);
    } finally {
      await base.end();
    }
  });

  it('falhou → não fica registrada, e a próxima subida roda de novo', async () => {
    const base = await bancoNovo();
    try {
      const pasta = await pastaCom({
        '001_t.sql': 'CREATE TABLE t (id int PRIMARY KEY, nome text);',
        '002_idx.sql': '-- sem-transacao\nCREATE INDEX CONCURRENTLY IF NOT EXISTS t_outro ON t (nao_existe);\n',
      });
      await expect(migrate(base, pasta)).rejects.toThrow(/002_idx\.sql falhou: .*nao_existe/);
      const antes = await base.query('SELECT name FROM schema_migrations ORDER BY name');
      expect(antes.rows.map((r) => r.name)).toEqual(['001_t.sql']);

      await writeFile(join(pasta, '002_idx.sql'), `-- sem-transacao\r\n${concorrente}`);
      expect(await migrate(base, pasta)).toEqual(['002_idx.sql']);
    } finally {
      await base.end();
    }
  });
});
