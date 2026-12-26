import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient } from '../src/clients.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { claimJob, enqueueRender, type RenderPayload } from '../src/jobs.js';

/** Fila justa entre clientes: só o PostgreSQL de verdade (a ordem e o SKIP LOCKED são dele); nada é renderizado. */
let pg: StartedPostgreSqlContainer;
let db: Db;
let outraReplica: Db;

const payload: RenderPayload = {
  html: '<p>x</p>',
  options: { format: 'A4', landscape: false, printBackground: true, scale: 1, margin: { top: '0', right: '0', bottom: '0', left: '0' } },
  filename: 'x.pdf',
  template: null,
};

async function cliente(nome: string): Promise<string> {
  return (await createClient(db, `${nome} ${Math.random()}`, ['renders:write'])).client.id;
}

async function enfileirar(clientId: string, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await enqueueRender({ db } as never, clientId, payload)).id);
  return ids;
}

/** Pega `n` trabalhos em sequência (um worker drenando) e devolve de qual cliente veio cada um. */
async function pegar(n: number, base: Db = db): Promise<string[]> {
  const donos: string[] = [];
  for (let i = 0; i < n; i++) {
    const job = await claimJob({ db: base }, 60_000);
    if (!job) break;
    donos.push(job.client_id);
  }
  return donos;
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17-alpine').start();
  db = createPool(pg.getConnectionUri());
  outraReplica = createPool(pg.getConnectionUri());
  await migrate(db);
});

beforeEach(async () => {
  await db.query("UPDATE jobs SET status = 'failed' WHERE status IN ('queued', 'running')");
});

afterAll(async () => {
  await db?.end();
  await outraReplica?.end();
  await pg?.stop();
});

describe('fila justa entre clientes', () => {
  it('cliente com 20 na fila não segura o avulso de outro: o avulso sai na 2ª pega', async () => {
    const lote = await cliente('lote');
    const avulso = await cliente('avulso');
    await enfileirar(lote, 20);
    await enfileirar(avulso, 1);

    expect(await pegar(3)).toEqual([lote, avulso, lote]);
  });

  it('dois clientes com fila: as pegas alternam e, dentro do cliente, sai o mais antigo', async () => {
    const a = await cliente('a');
    const b = await cliente('b');
    const idsA = await enfileirar(a, 4);
    const idsB = await enfileirar(b, 4);

    const pegos: { id: string; client_id: string }[] = [];
    for (let i = 0; i < 8; i++) pegos.push((await claimJob({ db }, 60_000))!);
    const donos = pegos.map((j) => j.client_id);
    for (let i = 1; i < donos.length; i++) expect(donos[i]).not.toBe(donos[i - 1]);
    expect(pegos.filter((j) => j.client_id === a).map((j) => j.id)).toEqual(idsA);
    expect(pegos.filter((j) => j.client_id === b).map((j) => j.id)).toEqual(idsB);
    expect(await claimJob({ db }, 60_000)).toBeUndefined();
  });

  it('cliente que nunca foi atendido entra antes de quem já foi, mesmo chegando depois', async () => {
    const antigo = await cliente('antigo');
    await enfileirar(antigo, 3);
    expect(await pegar(1)).toEqual([antigo]);

    const novo = await cliente('novo');
    await enfileirar(novo, 1);
    expect(await pegar(2)).toEqual([novo, antigo]);
  });

  it('lease vencida entra no rodízio como qualquer trabalho', async () => {
    const a = await cliente('a');
    const b = await cliente('b');
    const [caiu] = await enfileirar(a, 1);
    expect((await claimJob({ db }, 60_000))!.id).toBe(caiu);
    await enfileirar(a, 1);
    await enfileirar(b, 1);
    await db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [caiu]);

    // a acabou de ser atendido: b primeiro, depois o trabalho que caiu (mais antigo de a), com nova tentativa
    const primeiro = (await claimJob({ db }, 60_000))!;
    const segundo = (await claimJob({ db }, 60_000))!;
    expect(primeiro.client_id).toBe(b);
    expect(segundo).toMatchObject({ id: caiu, attempts: 2, status: 'running' });
  });

  it('trabalho esperando nova tentativa (run_after no futuro) não ganha a vez nem trava o rodízio', async () => {
    const a = await cliente('a');
    const b = await cliente('b');
    const [esperando] = await enfileirar(a, 1);
    await db.query("UPDATE jobs SET run_after = now() + interval '1 hour' WHERE id = $1", [esperando]);
    const [pronto] = await enfileirar(b, 1);
    expect((await claimJob({ db }, 60_000))!.id).toBe(pronto);
    expect(await claimJob({ db }, 60_000)).toBeUndefined();
    const { rows } = await db.query('SELECT 1 FROM job_client_turns WHERE client_id = $1', [a]);
    expect(rows).toHaveLength(0);
  });

  it('duas réplicas pegando juntas nunca levam o mesmo trabalho', async () => {
    const a = await cliente('a');
    const b = await cliente('b');
    const todos = [...(await enfileirar(a, 10)), ...(await enfileirar(b, 10))];

    const pegos: string[] = [];
    await Promise.all(
      [db, outraReplica].map(async (base) => {
        for (;;) {
          const job = await claimJob({ db: base }, 60_000);
          if (!job) return;
          pegos.push(job.id);
        }
      }),
    );
    expect(pegos).toHaveLength(todos.length);
    expect(new Set(pegos)).toEqual(new Set(todos));
  });

  it('a vez fica gravada por cliente (uma linha só, atualizada a cada pega)', async () => {
    const a = await cliente('a');
    await enfileirar(a, 2);
    await pegar(1);
    const { rows: r1 } = await db.query<{ t: Date }>('SELECT last_claimed_at AS t FROM job_client_turns WHERE client_id = $1', [a]);
    await pegar(1);
    const { rows: r2 } = await db.query<{ t: Date }>('SELECT last_claimed_at AS t FROM job_client_turns WHERE client_id = $1', [a]);
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(1);
    expect(r2[0]!.t.getTime()).toBeGreaterThan(r1[0]!.t.getTime());
  });

  it('a pega trava só o trabalho que leva: com ela aberta, a outra réplica trava na hora todos os outros', async () => {
    const a = await cliente('a');
    const b = await cliente('b');
    const todos = [...(await enfileirar(a, 3)), ...(await enfileirar(b, 3))];

    const aberta = await db.connect();
    const outra = await outraReplica.connect();
    try {
      await aberta.query('BEGIN');
      const pego = (await claimJob({ db: aberta as unknown as Db }, 60_000))!;
      expect(pego.client_id).toBe(a);
      // NOWAIT: qualquer outra linha travada pela pega ainda aberta derrubaria esta consulta na hora
      const { rows } = await outra.query('SELECT id FROM jobs WHERE id = ANY ($1::uuid[]) AND id <> $2 FOR UPDATE NOWAIT', [
        todos,
        pego.id,
      ]);
      expect(rows).toHaveLength(todos.length - 1);
    } finally {
      await aberta.query('ROLLBACK');
      aberta.release();
      outra.release();
    }
  });

  it('cliente sem trabalho pronto (só running de lease válida) é pulado mesmo na frente da vez', async () => {
    const ocupado = await cliente('ocupado');
    const comFila = await cliente('com fila');
    const [rodando] = await enfileirar(ocupado, 1);
    expect((await claimJob({ db }, 60_000))!.id).toBe(rodando);
    const [pronto] = await enfileirar(comFila, 1);
    // ocupado fica na frente da vez: só a lease válida o impede de ser pego de novo
    await db.query("UPDATE job_client_turns SET last_claimed_at = now() - interval '1 hour' WHERE client_id = $1", [ocupado]);
    await db.query('INSERT INTO job_client_turns (client_id, last_claimed_at) VALUES ($1, now())', [comFila]);
    expect((await claimJob({ db }, 60_000))!.id).toBe(pronto);
    expect(await claimJob({ db }, 60_000)).toBeUndefined();
    const { rows } = await db.query<{ attempts: number }>('SELECT attempts FROM jobs WHERE id = $1', [rodando]);
    expect(rows[0]!.attempts).toBe(1);
  });

  it('lease vencida sem tentativas sobrando não é pega (vira failed pela varredura)', async () => {
    const a = await cliente('a');
    const [esgotado] = await enfileirar(a, 1);
    await db.query(
      "UPDATE jobs SET status = 'running', attempts = 3, locked_until = now() - interval '1 second' WHERE id = $1",
      [esgotado],
    );
    expect(await claimJob({ db }, 60_000)).toBeUndefined();
  });

  it('entre clientes nunca atendidos, o cadastrado antes vai primeiro', async () => {
    const primeiro = await cliente('primeiro');
    const segundo = await cliente('segundo');
    await enfileirar(segundo, 1);
    await enfileirar(primeiro, 1);
    expect(await pegar(2)).toEqual([primeiro, segundo]);
  });

  it('cliente cuja única pendência é uma lease vencida também é achado e pego', async () => {
    const a = await cliente('a');
    const [caiu] = await enfileirar(a, 1);
    expect((await claimJob({ db }, 60_000))!.id).toBe(caiu);
    await db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [caiu]);
    expect(await claimJob({ db }, 60_000)).toMatchObject({ id: caiu, attempts: 2, status: 'running' });
  });
});
