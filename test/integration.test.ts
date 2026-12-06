import { createHash } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance } from 'fastify';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createClient, seedDevClient } from '../src/clients.js';
import { loadConfig, type Config } from '../src/config.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { DEV_KEY } from '../src/keys.js';
import { createChromiumRenderer, type PdfRenderer } from '../src/render/renderer.js';
import { createS3Storage } from '../src/storage.js';

// RustFS: armazenamento S3-compatível (Apache-2.0); o mesmo do compose.
const S3_IMAGE = 'rustfs/rustfs:1.0.7';
const S3_USER = 'docforge';
const S3_SECRET = 'docforge-test-secret';

let pg: StartedPostgreSqlContainer;
let s3: StartedTestContainer;
let db: Db;
let app: FastifyInstance;
let config: Config;
let renderer: PdfRenderer;

function upload(chave: string, conteudo: Buffer, nome = 'doc.pdf', campo = 'file') {
  const fronteira = '----docforge' + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([
    Buffer.from(
      `--${fronteira}\r\nContent-Disposition: form-data; name="${campo}"; filename="${nome}"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    ),
    conteudo,
    Buffer.from(`\r\n--${fronteira}--\r\n`),
  ]);
  return app.inject({
    method: 'POST',
    url: '/v1/files',
    payload,
    headers: { ...auth(chave), 'content-type': `multipart/form-data; boundary=${fronteira}` },
  });
}

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const auth = (chave: string) => ({ authorization: `Bearer ${chave}` });

beforeAll(async () => {
  [pg, s3] = await Promise.all([
    new PostgreSqlContainer('postgres:17-alpine').start(),
    new GenericContainer(S3_IMAGE)
      .withEnvironment({ RUSTFS_ACCESS_KEY: S3_USER, RUSTFS_SECRET_KEY: S3_SECRET })
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp('/health', 9000).forStatusCode(200))
      .start(),
  ]);
  config = loadConfig({
    APP_ENV: 'test',
    DATABASE_URL: pg.getConnectionUri(),
    S3_ENDPOINT: `http://${s3.getHost()}:${s3.getMappedPort(9000)}`,
    S3_ACCESS_KEY: S3_USER,
    S3_SECRET_KEY: S3_SECRET,
    S3_BUCKET: 'doc-forge-test',
    MAX_UPLOAD_MB: '1',
  });
  db = createPool(config.DATABASE_URL);
  expect(await migrate(db)).toEqual(['001_init.sql', '002_render_source.sql']);
  expect(await migrate(db)).toEqual([]);
  const storage = createS3Storage(config);
  await storage.ensureBucket();
  await seedDevClient(db);
  renderer = createChromiumRenderer({ timeoutMs: 15_000, maxPages: 50, concurrency: 2, maxQueue: 10, executablePath: process.env['CHROMIUM_PATH'] });
  app = await buildApp({ config, db, storage, renderer });
});

afterAll(async () => {
  await app?.close();
  await renderer?.close();
  await db?.end();
  await Promise.all([pg?.stop(), s3?.stop()]);
});

describe('saúde e autenticação', () => {
  it('health com banco e armazenamento no ar', async () => {
    const r = await app.inject({ method: 'GET', url: '/health' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ status: 'ok', database: 'up', storage: 'up' });
  });

  it('seed dev é idempotente', async () => {
    expect(await seedDevClient(db)).toBe(false);
    const { rows } = await db.query("SELECT count(*)::int AS n FROM api_clients WHERE name = 'Matheus'");
    expect(rows[0].n).toBe(1);
  });

  it('GET /v1/me com a chave dev', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(DEV_KEY) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ name: 'Matheus', scopes: ['files:read', 'files:write', 'renders:write', 'admin'] });
  });

  it.each([
    ['sem cabeçalho', {}],
    ['esquema errado', { authorization: `Basic ${DEV_KEY}` }],
    ['chave inexistente', auth('df_live_naoexiste123456')],
  ])('401 problem+json: %s', async (_nome, headers) => {
    const r = await app.inject({ method: 'GET', url: '/v1/me', headers });
    expect(r.statusCode).toBe(401);
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect(r.json()).toMatchObject({ status: 401, code: 'unauthorized' });
  });

  it('chave desativada → 401', async () => {
    const { client, key } = await createClient(db, 'Antigo', ['files:read']);
    await db.query('UPDATE api_clients SET active = false WHERE id = $1', [client.id]);
    const r = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(key) });
    expect(r.statusCode).toBe(401);
  });
});

describe('arquivos', () => {
  it('upload → metadados → URL assinada baixa o mesmo conteúdo', async () => {
    const r = await upload(DEV_KEY, PDF, 'Orçamento 42.pdf');
    expect(r.statusCode).toBe(201);
    const corpo = r.json();
    const sha = createHash('sha256').update(PDF).digest('hex');
    expect(corpo).toMatchObject({ filename: 'Orçamento 42.pdf', contentType: 'application/pdf', sizeBytes: PDF.length, sha256: sha });
    expect(r.headers['location']).toBe(`/v1/files/${corpo.id}`);

    const g = await app.inject({ method: 'GET', url: `/v1/files/${corpo.id}`, headers: auth(DEV_KEY) });
    expect(g.statusCode).toBe(200);
    const download = await fetch(g.json().downloadUrl);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toContain("filename*=UTF-8''Or%C3%A7amento%2042.pdf");
    const baixado = Buffer.from(await download.arrayBuffer());
    expect(createHash('sha256').update(baixado).digest('hex')).toBe(sha);
  });

  it('URL assinada adulterada é recusada pelo armazenamento', async () => {
    const r = await upload(DEV_KEY, PDF);
    const url = new URL(r.json().downloadUrl);
    url.searchParams.set('X-Amz-Expires', '604800');
    expect((await fetch(url)).status).toBe(403);
  });

  it('isolamento: outro cliente recebe 404', async () => {
    const r = await upload(DEV_KEY, PDF);
    const { key } = await createClient(db, 'Torque', ['files:read', 'files:write']);
    const g = await app.inject({ method: 'GET', url: `/v1/files/${r.json().id}`, headers: auth(key) });
    expect(g.statusCode).toBe(404);
    expect(g.json().code).toBe('file_not_found');
  });

  it('escopo: só leitura não envia', async () => {
    const { key } = await createClient(db, 'Leitor', ['files:read']);
    const r = await upload(key, PDF);
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ code: 'forbidden', requiredScope: 'files:write' });
  });

  it('415 para tipo não suportado, mesmo com nome .pdf', async () => {
    const r = await upload(DEV_KEY, Buffer.from('<html></html>'), 'falso.pdf');
    expect(r.statusCode).toBe(415);
    expect(r.json().code).toBe('unsupported_file_type');
    const { rows } = await db.query("SELECT count(*)::int AS n FROM files WHERE filename = 'falso.pdf'");
    expect(rows[0].n).toBe(0);
  });

  it('413 acima do limite', async () => {
    const grande = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(1024 * 1024 + 10, 0x20)]);
    const r = await upload(DEV_KEY, grande);
    expect(r.statusCode).toBe(413);
    expect(r.json().code).toBe('file_too_large');
  });

  it('400 sem o campo file, 415 sem multipart, 400 com id inválido', async () => {
    const semCampo = await upload(DEV_KEY, PDF, 'a.pdf', 'outro');
    expect(semCampo.statusCode).toBe(400);
    expect(semCampo.json().code).toBe('missing_file');

    const json = await app.inject({ method: 'POST', url: '/v1/files', headers: auth(DEV_KEY), payload: { a: 1 } });
    expect(json.statusCode).toBe(415);

    const idRuim = await app.inject({ method: 'GET', url: '/v1/files/nao-e-uuid', headers: auth(DEV_KEY) });
    expect(idRuim.statusCode).toBe(400);
    expect(idRuim.json().code).toBe('invalid_request');
  });

  it('rota desconhecida → 404 problem+json', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/nada' });
    expect(r.statusCode).toBe(404);
    expect(r.json().code).toBe('not_found');
  });
});

describe('renderização HTML → PDF', () => {
  const render = (chave: string, payload: unknown) =>
    app.inject({ method: 'POST', url: '/v1/renders', headers: auth(chave), payload: payload as object });

  it('gera o PDF, guarda como arquivo e devolve a URL assinada', async () => {
    const r = await render(DEV_KEY, { html: '<h1>Recibo</h1><p>R$ 1.234,56</p>', filename: 'recibo-42', options: { format: 'A4' } });
    expect(r.statusCode).toBe(201);
    const corpo = r.json();
    expect(corpo).toMatchObject({ filename: 'recibo-42.pdf', contentType: 'application/pdf', source: 'render', pages: 1 });
    const baixado = Buffer.from(await (await fetch(corpo.downloadUrl)).arrayBuffer());
    expect(baixado.subarray(0, 5).toString()).toBe('%PDF-');
    expect(createHash('sha256').update(baixado).digest('hex')).toBe(corpo.sha256);

    const g = await app.inject({ method: 'GET', url: `/v1/files/${corpo.id}`, headers: auth(DEV_KEY) });
    expect(g.json()).toMatchObject({ source: 'render', pages: 1 });
  });

  it('nome padrão e opções padrão', async () => {
    const r = await render(DEV_KEY, { html: '<p>x</p>' });
    expect(r.statusCode).toBe(201);
    expect(r.json().filename).toBe('arquivo.pdf');
  });

  it('400 para opções inválidas e campos desconhecidos', async () => {
    const margem = await render(DEV_KEY, { html: '<p>x</p>', options: { margin: { top: '1vh' } } });
    expect(margem.statusCode).toBe(400);
    expect(margem.json().code).toBe('invalid_request');
    expect(JSON.stringify(margem.json().errors)).toContain('margin');
    expect((await render(DEV_KEY, { html: '<p>x</p>', javascript: true })).statusCode).toBe(400);
    expect((await render(DEV_KEY, { html: '' })).statusCode).toBe(400);
  });

  it('413 para HTML acima de 2 MB', async () => {
    const r = await render(DEV_KEY, { html: 'a'.repeat(2 * 1024 * 1024 + 1) });
    expect(r.statusCode).toBe(413);
    expect(r.json().code).toBe('html_too_large');
  });

  it('422 para documento longo demais, sem gravar arquivo', async () => {
    const antes = (await db.query("SELECT count(*)::int AS n FROM files WHERE source = 'render'")).rows[0].n;
    const r = await render(DEV_KEY, { html: '<div style="break-after: page">p</div>'.repeat(60) });
    expect(r.statusCode).toBe(422);
    expect(r.json()).toMatchObject({ code: 'too_many_pages', pages: 60, maxPages: 50 });
    expect((await db.query("SELECT count(*)::int AS n FROM files WHERE source = 'render'")).rows[0].n).toBe(antes);
  });

  it('403 sem o escopo renders:write', async () => {
    const { key } = await createClient(db, 'SóArquivos', ['files:read', 'files:write']);
    const r = await render(key, { html: '<p>x</p>' });
    expect(r.statusCode).toBe(403);
    expect(r.json().requiredScope).toBe('renders:write');
  });
});
