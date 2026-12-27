import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '../src/clients.js';
import { sweepAllExpiredFiles, sweepOrphanObjects } from '../src/files.js';
import { createPool, migrate, withTryAdvisoryLock, LOCK_ORPHAN_SWEEP, LOCK_RETENTION_SWEEP, type Db } from '../src/db.js';
import { runOrphanSweep, runRetentionSweep } from '../src/jobs.js';
import type { Storage, StoredObject } from '../src/storage.js';

/**
 * Varreduras com várias réplicas: só uma varre por vez (trava consultiva), as outras pulam a rodada. O bucket é um
 * armazenamento em memória com páginas pequenas; o banco é PostgreSQL de verdade (a trava é dele).
 */
let pg: StartedPostgreSqlContainer;
let db: Db;
let outraReplica: Db; // pool separado = outra conexão, como uma segunda instância do serviço

/** Bucket em memória; `listar` pode ser segurado para simular uma varredura demorada. */
function bucket() {
  const objetos = new Map<string, StoredObject>();
  const apagados: string[] = [];
  let segurar: Promise<void> | null = null;
  const storage: Storage = {
    put: async (key) => void objetos.set(key, { key, lastModified: new Date(Date.now() - 48 * 3_600_000) }),
    get: async () => Buffer.alloc(0),
    delete: async (key) => {
      objetos.delete(key);
      apagados.push(key);
    },
    deleteMany: async (keys) => {
      for (const k of keys) {
        objetos.delete(k);
        apagados.push(k);
      }
      return [];
    },
    signedDownloadUrl: async (key) => `http://s3.test/${key}`,
    ping: async () => true,
    ensureBucket: async () => undefined,
    list: async (next, pageSize = 1000) => {
      if (segurar) await segurar;
      // Como o S3: o token continua depois da última chave vista (apagar o que já foi listado não pula ninguém).
      const restantes = [...objetos.values()].sort((a, b) => a.key.localeCompare(b.key)).filter((o) => !next || o.key > next);
      const pagina = restantes.slice(0, pageSize);
      return restantes.length > pageSize ? { objects: pagina, next: pagina.at(-1)!.key } : { objects: pagina };
    },
  };
  return {
    storage,
    apagados,
    segurarListagem() {
      let soltar!: () => void;
      segurar = new Promise<void>((r) => (soltar = r));
      return () => {
        segurar = null;
        soltar();
      };
    },
  };
}

const semLog = () => undefined;

/** Grava `n` arquivos já vencidos (linhas em `files`) de um cliente novo; devolve os ids. */
async function semearVencidos(n: number): Promise<string[]> {
  const { client } = await createClient(db, `retenção ${randomUUID()}`, ['files:write']);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO files (id, client_id, filename, content_type, size_bytes, sha256, storage_key, source, expires_at)
       VALUES ($1, $2, 'a.pdf', 'application/pdf', 1, $3, $4, 'upload', now() - interval '1 hour')`,
      [id, client.id, 'a'.repeat(64), `${client.id}/${id}`],
    );
    ids.push(id);
  }
  return ids;
}

async function restantes(ids: string[]): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM files WHERE id = ANY($1::uuid[])', [ids]);
  return rows.map((r) => r.id);
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17-alpine').start();
  db = createPool(pg.getConnectionUri());
  outraReplica = createPool(pg.getConnectionUri());
  await migrate(db);
});

afterAll(async () => {
  await db?.end();
  await outraReplica?.end();
  await pg?.stop();
});

describe('varredura com várias réplicas', () => {
  it('duas réplicas varrendo órfãos juntas: só uma apaga, a outra pula a rodada', async () => {
    const b = bucket();
    const orfaos = Array.from({ length: 5 }, () => `${randomUUID()}/${randomUUID()}`);
    for (const k of orfaos) await b.storage.put(k, Buffer.alloc(0), 'application/pdf');
    const soltar = b.segurarListagem();
    const opcoes = { idadeMinimaMs: 24 * 3_600_000, pageSize: 2 };
    const primeira = runOrphanSweep({ db, storage: b.storage }, opcoes, semLog);
    // Espera a 1ª pegar a trava (ela está parada na listagem) antes de a 2ª tentar.
    for (let i = 0; i < 100; i++) {
      const { rows } = await outraReplica.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = $1", [LOCK_ORPHAN_SWEEP]);
      if (rows[0].n > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await runOrphanSweep({ db: outraReplica, storage: b.storage }, opcoes, semLog)).toEqual({ status: 'skipped', apagados: 0 });
    soltar();
    expect(await primeira).toEqual({ status: 'ran', apagados: 5 });
    expect(b.apagados.sort()).toEqual([...orfaos].sort()); // cada órfão apagado uma vez só
    // Trava solta: a rodada seguinte, em qualquer réplica, roda (e não acha mais nada).
    expect(await runOrphanSweep({ db: outraReplica, storage: b.storage }, opcoes, semLog)).toEqual({ status: 'ran', apagados: 0 });
  });

  it('retenção pula a rodada quando outra réplica segura a trava, e roda depois', async () => {
    const b = bucket();
    const vencidos = await semearVencidos(3);
    let status: string | undefined;
    await withTryAdvisoryLock(outraReplica, LOCK_RETENTION_SWEEP, async () => {
      status = await runRetentionSweep({ db, storage: b.storage }, 7, () => false, semLog);
    });
    expect(status).toBe('skipped');
    expect(await restantes(vencidos)).toHaveLength(3); // quem pulou não apagou nada
    expect(await runRetentionSweep({ db, storage: b.storage }, 7, () => false, semLog)).toBe('ran');
    expect(await restantes(vencidos)).toEqual([]);
  });

  it('chave que o S3 recusa fica com a linha e não trava a retenção dos outros vencidos', async () => {
    const b = bucket();
    const vencidos = await semearVencidos(5);
    const { rows } = await db.query<{ storage_key: string }>('SELECT storage_key FROM files WHERE id = ANY($1::uuid[]) ORDER BY expires_at, id', [vencidos]);
    // Recusa sempre as 2 primeiras (permissão, object lock): com lote 2, antes a rodada parava no 1º lote.
    const recusar = new Set(rows.slice(0, 2).map((r) => r.storage_key));
    const deleteMany = b.storage.deleteMany;
    b.storage.deleteMany = async (keys) => {
      await deleteMany(keys.filter((k) => !recusar.has(k)));
      return keys.filter((k) => recusar.has(k));
    };
    let avisadas = 0;
    expect(await sweepAllExpiredFiles({ db, storage: b.storage }, 2, () => false, (n) => (avisadas = n))).toBe(3);
    expect(avisadas).toBe(2);
    const sobrou = await db.query<{ storage_key: string }>('SELECT storage_key FROM files WHERE id = ANY($1::uuid[])', [vencidos]);
    expect(new Set(sobrou.rows.map((r) => r.storage_key))).toEqual(recusar);
  });

  it('idade do órfão pelo relógio do banco: relógio da réplica adiantado não apaga objeto recente', async () => {
    const b = bucket();
    const recente = `${randomUUID()}/${randomUUID()}`;
    await b.storage.put(recente, Buffer.alloc(0), 'application/pdf');
    const objeto = (await b.storage.list()).objects.find((o) => o.key === recente)!;
    objeto.lastModified = new Date(); // gravado agora
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 48 * 3_600_000); // relógio desta réplica 2 dias à frente
    try {
      expect(await sweepOrphanObjects({ db, storage: b.storage }, { idadeMinimaMs: 24 * 3_600_000 })).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect((await b.storage.list()).objects.map((o) => o.key)).toContain(recente);
  });

  it('erro dentro da varredura solta a trava (a conexão volta ao pool) e vai para o log', async () => {
    const b = bucket();
    b.storage.list = async () => {
      throw new Error('S3 fora do ar (teste)');
    };
    const avisos: string[] = [];
    expect(await runOrphanSweep({ db, storage: b.storage }, { idadeMinimaMs: 0 }, (m) => avisos.push(m))).toEqual({ status: 'error', apagados: 0 });
    expect(avisos).toContain('falha na varredura de objetos órfãos');
    const { rows } = await db.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = $1", [LOCK_ORPHAN_SWEEP]);
    expect(rows[0].n).toBe(0);
  });

  it('conexão da trava que cai interrompe a retenção antes do próximo lote; a rodada seguinte continua', async () => {
    await sweepAllExpiredFiles({ db, storage: bucket().storage }); // limpa vencidos de outros testes
    const b = bucket();
    const vencidos = await semearVencidos(250);
    const deleteMany = b.storage.deleteMany;
    let lotes = 0;
    b.storage.deleteMany = async (keys) => {
      lotes++;
      if (lotes === 1) {
        // Failover, rede ou um DBA: a conexão que segura a trava cai no meio do 1º lote.
        await outraReplica.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = $1", [LOCK_RETENTION_SWEEP]);
        await new Promise((r) => setTimeout(r, 300));
      }
      return deleteMany(keys);
    };
    const avisos: string[] = [];
    expect(await runRetentionSweep({ db, storage: b.storage }, 7, () => false, (m) => avisos.push(m))).toBe('error');
    // O lote em andamento termina (objetos e linhas juntos); o seguinte não começa sem a trava.
    expect(lotes).toBe(1);
    expect(await restantes(vencidos)).toHaveLength(150);
    expect(avisos).toContain('retenção interrompida: a conexão que segurava a trava caiu; a próxima rodada continua');
    // A conexão caída foi descartada: a trava está livre e a próxima rodada termina o serviço.
    expect(await runRetentionSweep({ db, storage: b.storage }, 7, () => false, semLog)).toBe('ran');
    expect(await restantes(vencidos)).toEqual([]);
  });

  it('conexão da trava que cai interrompe a varredura de órfãos antes da próxima página', async () => {
    const b = bucket();
    const orfaos = Array.from({ length: 6 }, () => `${randomUUID()}/${randomUUID()}`);
    for (const k of orfaos) await b.storage.put(k, Buffer.alloc(0), 'application/pdf');
    const deleteMany = b.storage.deleteMany;
    let paginas = 0;
    b.storage.deleteMany = async (keys) => {
      paginas++;
      await outraReplica.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = $1", [LOCK_ORPHAN_SWEEP]);
      await new Promise((r) => setTimeout(r, 300));
      return deleteMany(keys);
    };
    const avisos: string[] = [];
    expect(await runOrphanSweep({ db, storage: b.storage }, { idadeMinimaMs: 0, pageSize: 2 }, (m) => avisos.push(m))).toEqual({
      status: 'error',
      apagados: 2,
    });
    expect(paginas).toBe(1);
    expect(avisos.some((m) => m.startsWith('varredura de objetos órfãos interrompida'))).toBe(true);
    const { rows } = await db.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = $1", [LOCK_ORPHAN_SWEEP]);
    expect(rows[0].n).toBe(0);
  });
});
