import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export type Db = pg.Pool;

const pastaMigrations = fileURLToPath(new URL('../migrations/', import.meta.url));

export function createPool(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  // Banco reiniciado ou conexão encerrada por ele: sem quem ouça o erro, o Node derruba o processo inteiro. O
  // pool descarta a conexão sozinho e abre outra na próxima consulta; as em uso devolvem o erro a quem consulta.
  const avisar = (erro: Error) => console.error(`banco: conexão perdida (${erro.message})`);
  pool.on('error', avisar);
  pool.on('connect', (cliente) => cliente.on('error', () => undefined));
  return pool;
}

/** Aplica, em ordem e uma única vez, os arquivos migrations/NNN_*.sql. */
export async function migrate(db: Db): Promise<string[]> {
  const cliente = await db.connect();
  try {
    await cliente.query('SELECT pg_advisory_lock(728391)');
    await cliente.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await cliente.query<{ name: string }>('SELECT name FROM schema_migrations');
    const aplicadas = new Set(rows.map((r) => r.name));
    const arquivos = (await readdir(pastaMigrations)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
    const novas: string[] = [];
    for (const arquivo of arquivos) {
      if (aplicadas.has(arquivo)) continue;
      const sql = await readFile(pastaMigrations + arquivo, 'utf8');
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
    cliente.release();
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
