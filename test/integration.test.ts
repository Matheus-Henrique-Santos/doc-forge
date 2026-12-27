import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance } from 'fastify';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { PDFDocument } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type Deps } from '../src/app.js';
import { createClient, seedDevClient } from '../src/clients.js';
import { loadConfig, type Config } from '../src/config.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { DEV_KEY } from '../src/keys.js';
import { createChromiumRenderer, type PdfRenderer } from '../src/render/renderer.js';
import { saveFile, sweepAllExpiredFiles, sweepExpiredFiles, sweepOrphanObjects } from '../src/files.js';
import { claimJob, processJob, purgeAllJobPayloads, purgeJobPayloads, runOnce, startBackground } from '../src/jobs.js';
import { deliverDue, sign } from '../src/webhooks.js';
import { createS3Storage } from '../src/storage.js';
import { ProblemError } from '../src/problem.js';
import { pngLiso, pngRuidoso } from './support/png.js';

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
let deps: Deps;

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
  expect(await migrate(db)).toEqual(['001_init.sql', '002_render_source.sql', '003_templates.sql', '004_transform_source.sql', '005_jobs_retention.sql', '006_webhooks.sql', '007_job_backoff.sql', '008_job_lease_owner.sql', '009_job_payload_purge.sql', '010_job_traceparent.sql', '011_webhook_traceparent.sql', '012_job_client_turns.sql', '013_jobs_client_ready.sql', '014_drop_jobs_pending.sql', '015_jobs_file.sql']);
  expect(await migrate(db)).toEqual([]);
  const storage = createS3Storage(config);
  await storage.ensureBucket();
  await seedDevClient(db);
  renderer = createChromiumRenderer({ timeoutMs: 15_000, maxPages: 50, concurrency: 2, maxQueue: 10, executablePath: process.env['CHROMIUM_PATH'] });
  deps = { config, db, storage, renderer };
  app = await buildApp(deps);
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
    expect(r.json()).toMatchObject({ name: 'Matheus', scopes: ['files:read', 'files:write', 'renders:write', 'templates:read', 'templates:write', 'pdf:write', 'admin'] });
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

describe('resistência', () => {
  it('conexões encerradas pelo banco não derrubam o processo', async () => {
    const outro = createPool(config.DATABASE_URL);
    const erros: unknown[] = [];
    const ouvir = (e: unknown) => erros.push(e);
    process.on('uncaughtException', ouvir);
    try {
      const emUso = await outro.connect();
      await outro.query('SELECT 1'); // segunda conexão, que volta ociosa ao pool
      await db.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database()");
      await new Promise((r) => setTimeout(r, 300));
      await expect(emUso.query('SELECT 1')).rejects.toThrow();
      emUso.release(true);
      expect((await outro.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
      expect(erros).toEqual([]);
    } finally {
      process.off('uncaughtException', ouvir);
      await outro.end();
    }
  });

  it('texto que o PostgreSQL não guarda → 400', async () => {
    for (const payload of ['{"html":"a\\u0000b","async":true}', '{"html":"a\\ud800b","async":true}']) {
      const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: { ...auth(DEV_KEY), 'content-type': 'application/json' }, payload });
      expect(r.statusCode, payload).toBe(400);
      expect(r.json().code).toBe('invalid_request');
    }
    const fundo = `{"html":"a","x":${'['.repeat(200_000)}${']'.repeat(200_000)}}`;
    const aninhado = await app.inject({ method: 'POST', url: '/v1/renders', headers: { ...auth(DEV_KEY), 'content-type': 'application/json' }, payload: fundo });
    expect(aninhado.statusCode).toBe(400);
    const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth(DEV_KEY), payload: { template: 'recibo', version: 3_000_000_000 } });
    expect(r.statusCode).toBe(400);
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

  it('content: baixa pela API com a chave (sem passar pelo endereço público do armazenamento)', async () => {
    const r = await upload(DEV_KEY, PDF, 'Orçamento 42.pdf');
    const id = r.json().id;
    const c = await app.inject({ method: 'GET', url: `/v1/files/${id}/content`, headers: auth(DEV_KEY) });
    expect(c.statusCode).toBe(200);
    expect(c.headers['content-type']).toBe('application/pdf');
    expect(c.headers['content-disposition']).toBe("attachment; filename*=UTF-8''Or%C3%A7amento%2042.pdf");
    expect(c.headers['x-content-type-options']).toBe('nosniff');
    expect(c.headers['cache-control']).toBe('private, no-store');
    expect(c.rawPayload.equals(PDF)).toBe(true);

    const { key: outro } = await createClient(db, 'Outro', ['files:read']);
    const alheio = await app.inject({ method: 'GET', url: `/v1/files/${id}/content`, headers: auth(outro) });
    expect(alheio.statusCode).toBe(404);
    expect(alheio.json().code).toBe('file_not_found');

    const { key: semLeitura } = await createClient(db, 'SoRender', ['renders:write']);
    const proibido = await app.inject({ method: 'GET', url: `/v1/files/${id}/content`, headers: auth(semLeitura) });
    expect(proibido.statusCode).toBe(403);
    expect(proibido.json()).toMatchObject({ requiredScope: 'files:read' });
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

  it('formato A5 (recibo) gera página de 148 × 210 mm', async () => {
    const r = await render(DEV_KEY, { html: '<p>Recibo</p>', options: { format: 'A5', printBackground: true } });
    expect(r.statusCode).toBe(201);
    const c = await app.inject({ method: 'GET', url: `/v1/files/${r.json().id}/content`, headers: auth(DEV_KEY) });
    const pagina = (await PDFDocument.load(c.rawPayload)).getPage(0).getSize();
    // 148 × 210 mm ≈ 419,5 × 595,3 pt (o Chromium arredonda em polegadas); A4 seria 595 × 842.
    expect(pagina.width).toBeGreaterThan(415);
    expect(pagina.width).toBeLessThan(425);
    expect(pagina.height).toBeGreaterThan(590);
    expect(pagina.height).toBeLessThan(600);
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

describe('templates versionados', () => {
  const put = (chave: string, nome: string, payload: object) =>
    app.inject({ method: 'PUT', url: `/v1/templates/${nome}`, headers: auth(chave), payload });
  const RECIBO = {
    html: '<h1>Recibo {{numero}}</h1><p>{{cliente}}</p><p>{{money total}}</p><p>{{date emitidoEm}}</p>',
    css: 'h1 { font-family: sans-serif }',
    sampleData: { numero: 1, cliente: 'Ana', total: 123456, emitidoEm: '2026-12-07T02:30:00Z' },
  };

  it('igual → mesma versão (200); diferente → nova versão (201)', async () => {
    const a = await put(DEV_KEY, 'recibo', RECIBO);
    expect(a.statusCode).toBe(201);
    expect(a.json()).toMatchObject({ name: 'recibo', version: 1 });
    const b = await put(DEV_KEY, 'recibo', RECIBO);
    expect(b.statusCode).toBe(200);
    expect(b.json().version).toBe(1);
    const c = await put(DEV_KEY, 'recibo', { ...RECIBO, css: 'h1 { color: navy }' });
    expect(c.statusCode).toBe(201);
    expect(c.json().version).toBe(2);
    expect((await app.inject({ method: 'GET', url: '/v1/templates/recibo', headers: auth(DEV_KEY) })).json().version).toBe(2);
    const v1 = await app.inject({ method: 'GET', url: '/v1/templates/recibo/versions/1', headers: auth(DEV_KEY) });
    expect(v1.json().css).toBe(RECIBO.css);
  });

  it('gravações iguais simultâneas geram uma versão só', async () => {
    const corpo = { html: '<p>{{x}}</p>' };
    const respostas = await Promise.all(Array.from({ length: 8 }, () => put(DEV_KEY, 'concorrente', corpo)));
    expect(respostas.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(new Set(respostas.map((r) => r.json().version))).toEqual(new Set([1]));
  });

  it('422 para template com erro de sintaxe; 400 para nome inválido', async () => {
    const r = await put(DEV_KEY, 'quebrado', { html: '{{#each itens}}<p>{{nome}}</p>' });
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe('invalid_template');
    expect((await put(DEV_KEY, 'Com Espaço', { html: '<p>x</p>' })).statusCode).toBe(400);
  });

  it('prévia usa sampleData, escapa dados e responde HTML com CSP', async () => {
    await put(DEV_KEY, 'recibo', RECIBO);
    const p = await app.inject({ method: 'POST', url: '/v1/templates/recibo/preview', headers: auth(DEV_KEY), payload: {} });
    expect(p.statusCode).toBe(200);
    expect(p.headers['content-type']).toContain('text/html');
    expect(p.headers['content-security-policy']).toContain("default-src 'none'");
    expect(p.body.replace(/\u00a0/g, ' ')).toContain('R$ 1.234,56');
    expect(p.body).toContain('06/12/2026');
    const x = await app.inject({
      method: 'POST',
      url: '/v1/templates/recibo/preview',
      headers: auth(DEV_KEY),
      payload: { data: { ...RECIBO.sampleData, cliente: '<img src=x onerror=alert(1)>' } },
    });
    expect(x.body).toContain('&lt;img src&#x3D;x onerror&#x3D;alert(1)&gt;');
    expect(x.body).not.toContain('<img');
  });

  it('template que não termina a tempo → 422 template_timeout, e o pedido seguinte é atendido', async () => {
    const curto = await buildApp({ ...deps, config: { ...config, TEMPLATE_TIMEOUT_MS: 200 } });
    try {
      const laco = '{{#each l}}{{#each @root.l}}{{#each @root.l}}<i>{{this}}</i>{{/each}}{{/each}}{{/each}}';
      expect((await put(DEV_KEY, 'laco-sem-fim', { html: laco })).statusCode).toBe(201);
      const mil = { l: Array.from({ length: 1000 }, (_, i) => i) };
      const inicio = performance.now();
      const previa = await curto.inject({ method: 'POST', url: '/v1/templates/laco-sem-fim/preview', headers: auth(DEV_KEY), payload: { data: mil } });
      expect(previa.statusCode).toBe(422);
      expect(previa.json()).toMatchObject({ code: 'template_timeout', timeoutMs: 200 });
      const render = await curto.inject({ method: 'POST', url: '/v1/renders', headers: auth(DEV_KEY), payload: { template: 'laco-sem-fim', data: mil } });
      expect(render.statusCode).toBe(422);
      expect(render.json().code).toBe('template_timeout');
      expect(performance.now() - inicio).toBeLessThan(3000);

      const pequeno = await curto.inject({ method: 'POST', url: '/v1/renders', headers: auth(DEV_KEY), payload: { template: 'laco-sem-fim', data: { l: [1, 2] } } });
      expect(pequeno.statusCode).toBe(201);
      expect(pequeno.json()).toMatchObject({ pages: 1, template: { name: 'laco-sem-fim', version: 1 } });
    } finally {
      await curto.close();
    }
  });

  it('render por template grava nome e versão; variável faltando → 422', async () => {
    const v = (await put(DEV_KEY, 'recibo', RECIBO)).json().version;
    const r = await app.inject({
      method: 'POST',
      url: '/v1/renders',
      headers: auth(DEV_KEY),
      payload: { template: 'recibo', data: RECIBO.sampleData },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ filename: `recibo-v${v}.pdf`, pages: 1, template: { name: 'recibo', version: v } });

    const falta = await app.inject({
      method: 'POST',
      url: '/v1/renders',
      headers: auth(DEV_KEY),
      payload: { template: 'recibo', data: { numero: 1 } },
    });
    expect(falta.statusCode).toBe(422);
    expect(falta.json()).toMatchObject({ code: 'missing_variable', variable: 'cliente' });
  });

  it('html e template juntos → 400; data sem template → 400', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth(DEV_KEY), payload: { html: '<p>x</p>', template: 'recibo' } });
    expect(r.statusCode).toBe(400);
    const d = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth(DEV_KEY), payload: { html: '<p>x</p>', data: {} } });
    expect(d.statusCode).toBe(400);
  });

  it('isolamento: outro cliente não vê nem usa o template', async () => {
    await put(DEV_KEY, 'recibo', RECIBO);
    const { key } = await createClient(db, 'OutroSistema', ['templates:read', 'renders:write']);
    expect((await app.inject({ method: 'GET', url: '/v1/templates/recibo', headers: auth(key) })).statusCode).toBe(404);
    const r = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth(key), payload: { template: 'recibo', data: RECIBO.sampleData } });
    expect(r.statusCode).toBe(404);
    expect(r.json().code).toBe('template_not_found');
  });
});

describe('juntar, dividir e carimbar', () => {
  async function pdfCom(paginas: number, largura: number): Promise<Buffer> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < paginas; i++) doc.addPage([largura + i, 842]);
    return Buffer.from(await doc.save());
  }
  const post = (chave: string, url: string, payload: object) => app.inject({ method: 'POST', url, headers: auth(chave), payload });
  const baixar = async (url: string) => PDFDocument.load(Buffer.from(await (await fetch(url)).arrayBuffer()));

  it('junta na ordem pedida e guarda como transform', async () => {
    const a = (await upload(DEV_KEY, await pdfCom(1, 300), 'capa.pdf')).json().id;
    const b = (await upload(DEV_KEY, await pdfCom(2, 500), 'corpo.pdf')).json().id;
    const r = await post(DEV_KEY, '/v1/pdf/merge', { files: [a, b], filename: 'contrato' });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ filename: 'contrato.pdf', source: 'transform', pages: 3 });
    expect((await baixar(r.json().downloadUrl)).getPages().map((p) => p.getWidth())).toEqual([300, 500, 501]);
  });

  it('divide por faixas; faixa fora do documento → 422', async () => {
    const id = (await upload(DEV_KEY, await pdfCom(5, 100), 'laudo.pdf')).json().id;
    const r = await post(DEV_KEY, '/v1/pdf/split', { file: id, ranges: ['1-2', '5'] });
    expect(r.statusCode).toBe(201);
    expect(r.json().files.map((f: { range: string; pages: number; filename: string }) => [f.range, f.pages, f.filename])).toEqual([
      ['1-2', 2, 'laudo-p1-2.pdf'],
      ['5', 1, 'laudo-p5.pdf'],
    ]);
    const ruim = await post(DEV_KEY, '/v1/pdf/split', { file: id, ranges: ['4-9'] });
    expect(ruim.statusCode).toBe(422);
    expect(ruim.json()).toMatchObject({ code: 'invalid_range', range: '4-9' });
  });

  it('carimba com acento e mantém as páginas', async () => {
    const id = (await upload(DEV_KEY, await pdfCom(2, 595), 'orcamento.pdf')).json().id;
    const r = await post(DEV_KEY, '/v1/pdf/stamp', { file: id, text: 'CÓPIA — sem valor fiscal', position: 'diagonal' });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ filename: 'orcamento-carimbado.pdf', pages: 2 });
    expect((await baixar(r.json().downloadUrl)).getPageCount()).toBe(2);
  });

  it('imagem não é PDF; arquivo de outro cliente → 404; sem escopo → 403', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const img = (await upload(DEV_KEY, png, 'foto.png')).json().id;
    const pdf = (await upload(DEV_KEY, await pdfCom(1, 595))).json().id;
    const r = await post(DEV_KEY, '/v1/pdf/merge', { files: [pdf, img] });
    expect(r.statusCode).toBe(422);
    expect(r.json()).toMatchObject({ code: 'not_a_pdf', fileId: img });

    const { key } = await createClient(db, 'Vizinho', ['pdf:write']);
    const alheio = await post(key, '/v1/pdf/stamp', { file: pdf, text: 'meu' });
    expect(alheio.statusCode).toBe(404);
    const { key: semEscopo } = await createClient(db, 'SóLeitura', ['files:read']);
    expect((await post(semEscopo, '/v1/pdf/stamp', { file: pdf, text: 'x' })).statusCode).toBe(403);
  });
});

describe('imagens → PDF', () => {
  const post = (chave: string, payload: object) => app.inject({ method: 'POST', url: '/v1/images/to-pdf', headers: auth(chave), payload });

  it('uma página por imagem, na ordem, guardado como transform', async () => {
    const a = (await upload(DEV_KEY, pngRuidoso(400, 200), 'frente.png')).json().id;
    const b = (await upload(DEV_KEY, pngRuidoso(80, 120), 'verso.png')).json().id;
    const r = await post(DEV_KEY, { files: [a, b], filename: 'documento' });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ filename: 'documento.pdf', contentType: 'application/pdf', source: 'transform', pages: 2 });
    const doc = await PDFDocument.load(Buffer.from(await (await fetch(r.json().downloadUrl)).arrayBuffer()));
    expect(doc.getPages().map((p) => [p.getWidth(), p.getHeight()])).toEqual([
      [300, 150],
      [60, 90],
    ]);
  });

  it('PDF no lugar de imagem → 422; imagem de outro cliente → 404; sem escopo → 403', async () => {
    const pdf = (await upload(DEV_KEY, Buffer.from(await (await PDFDocument.create()).save()), 'a.pdf')).json().id;
    const img = (await upload(DEV_KEY, pngRuidoso(10, 10), 'b.png')).json().id;
    const r = await post(DEV_KEY, { files: [img, pdf] });
    expect(r.statusCode).toBe(422);
    expect(r.json()).toMatchObject({ code: 'not_an_image', fileId: pdf });

    const { key } = await createClient(db, 'Vizinho imagens', ['pdf:write']);
    expect((await post(key, { files: [img] })).statusCode).toBe(404);
    const { key: semEscopo } = await createClient(db, 'Só arquivos', ['files:write']);
    expect((await post(semEscopo, { files: [img] })).statusCode).toBe(403);
    expect((await post(DEV_KEY, { files: [img], margin: 500 })).statusCode).toBe(400);
  });

  it('/health segue respondendo rápido durante a conversão de um PNG de 35 MP', async () => {
    const id = (await upload(DEV_KEY, pngLiso(7000, 5000), 'digitalizacao.png')).json().id;
    let fim = false;
    let pior = 0;
    let respostas = 0;
    const conversao = post(DEV_KEY, { files: [id], pageSize: 'A4' }).finally(() => {
      fim = true;
    });
    while (!fim) {
      const inicio = performance.now();
      const saude = await app.inject({ method: 'GET', url: '/health' });
      expect(saude.statusCode).toBe(200);
      pior = Math.max(pior, performance.now() - inicio);
      respostas++;
      await new Promise((r) => setTimeout(r, 5));
    }
    const r = await conversao;
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ pages: 1 });
    expect(respostas).toBeGreaterThan(3);
    expect(pior).toBeLessThan(200);
  });
});

describe('comprimir PDF', () => {
  it.skipIf(process.env['REQUIRE_GHOSTSCRIPT'] !== '1')('gera arquivo novo menor e informa os tamanhos; de outro cliente → 404', async () => {
    const doc = await PDFDocument.create();
    // 500 px em 200 pt ≈ 180 dpi (cabe no limite de upload de 1 MB dos testes); "screen" reamostra para 72 dpi.
    const foto = await doc.embedPng(pngRuidoso(500, 500));
    doc.addPage([595, 842]).drawImage(foto, { x: 100, y: 300, width: 200, height: 200 });
    const original = Buffer.from(await doc.save());
    const id = (await upload(DEV_KEY, original, 'digitalizado.pdf')).json().id;

    const r = await app.inject({ method: 'POST', url: '/v1/pdf/compress', headers: auth(DEV_KEY), payload: { file: id, quality: 'screen' } });
    expect(r.statusCode).toBe(201);
    const corpo = r.json();
    expect(corpo).toMatchObject({ filename: 'digitalizado-comprimido.pdf', source: 'transform', pages: 1, compressed: true, bytesBefore: original.length });
    expect(corpo.bytesAfter).toBe(corpo.sizeBytes);
    expect(corpo.bytesAfter).toBeLessThan(original.length / 2);

    const { key } = await createClient(db, 'Vizinho compressão', ['pdf:write']);
    expect((await app.inject({ method: 'POST', url: '/v1/pdf/compress', headers: auth(key), payload: { file: id } })).statusCode).toBe(404);
  });
});

describe('render assíncrono', () => {
  const pedir = (chave: string, payload: object) =>
    app.inject({ method: 'POST', url: '/v1/renders', headers: auth(chave), payload: { ...payload, async: true } });
  const consultar = (chave: string, id: string) => app.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: auth(chave) });
  const drenar = async () => {
    while (await runOnce(deps, 60_000));
  };

  it('202 na fila → worker gera → job succeeded com o arquivo', async () => {
    await drenar();
    const r = await pedir(DEV_KEY, { html: '<h1>Pedido 7</h1>', filename: 'pedido-7' });
    expect(r.statusCode).toBe(202);
    const job = r.json();
    expect(job).toMatchObject({ status: 'queued', kind: 'render', attempts: 0, file: null, error: null });
    expect(r.headers.location).toBe(`/v1/jobs/${job.id}`);

    expect(await runOnce(deps, 60_000)).toBe(true);
    const pronto = (await consultar(DEV_KEY, job.id)).json();
    expect(pronto).toMatchObject({ status: 'succeeded', attempts: 1, error: null, file: { filename: 'pedido-7.pdf', source: 'render', pages: 1 } });
    expect(pronto.finishedAt).not.toBeNull();
  });

  it('erros de dados saem na hora; erro de render vira failed sem nova tentativa', async () => {
    const ruim = await pedir(DEV_KEY, { template: 'nao-existe', data: {} });
    expect(ruim.statusCode).toBe(404);

    const r = await pedir(DEV_KEY, { html: '<div style="break-after: page">p</div>'.repeat(60) });
    expect(r.statusCode).toBe(202);
    await drenar();
    expect((await consultar(DEV_KEY, r.json().id)).json()).toMatchObject({ status: 'failed', attempts: 1, file: null, error: { code: 'too_many_pages' } });
  });

  it('dois workers nunca pegam o mesmo trabalho; lease vencida volta para a fila', async () => {
    await drenar();
    const id = (await pedir(DEV_KEY, { html: '<p>x</p>' })).json().id;
    const [a, b] = await Promise.all([claimJob(deps, 60_000), claimJob(deps, 60_000)]);
    expect([a?.id, b?.id].filter(Boolean)).toEqual([id]);
    expect(await claimJob(deps, 60_000)).toBeUndefined();

    await db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [id]);
    expect(await claimJob(deps, 60_000)).toMatchObject({ id, attempts: 2, status: 'running' });
    await db.query("UPDATE jobs SET status = 'failed' WHERE id = $1", [id]);
  });

  it('lease vencida 3 vezes (worker cai sempre no mesmo documento) → failed com aviso, não volta para a fila', async () => {
    await drenar();
    const id = (await pedir(DEV_KEY, { html: '<p>venenoso</p>' })).json().id;
    for (let i = 1; i <= 3; i++) {
      expect(await claimJob(deps, 60_000)).toMatchObject({ id, attempts: i });
      await db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [id]);
    }
    expect(await claimJob(deps, 60_000)).toBeUndefined();
    expect(await runOnce(deps, 60_000)).toBe(false);
    const job = (await consultar(DEV_KEY, id)).json();
    expect(job).toMatchObject({ status: 'failed', attempts: 3, file: null, error: { code: 'lease_expired' } });
    expect(job.finishedAt).not.toBeNull();
    expect((await db.query('SELECT locked_until, lease_token FROM jobs WHERE id = $1', [id])).rows[0]).toEqual({ locked_until: null, lease_token: null });
  });

  it('worker que perdeu a lease não conclui: o resultado fica com o novo dono', async () => {
    await drenar();
    const id = (await pedir(DEV_KEY, { html: '<p>lento</p>' })).json().id;
    const lento = (await claimJob(deps, 60_000))!;
    await db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [id]);
    const novo = (await claimJob(deps, 60_000))!;
    expect(novo).toMatchObject({ id, attempts: 2 });
    expect(novo.lease_token).not.toBe(lento.lease_token);

    expect(await processJob(deps, lento)).toBe(false);
    expect((await consultar(DEV_KEY, id)).json()).toMatchObject({ status: 'running', file: null });
    // o PDF gerado pelo worker atrasado não fica órfão até a retenção: vence na hora
    const { rows: ultimo } = await db.query<{ vencido: boolean }>(
      'SELECT expires_at <= now() AS vencido FROM files WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1',
      [lento.client_id],
    );
    expect(ultimo[0]).toEqual({ vencido: true });

    expect(await processJob(deps, novo)).toBe(true);
    expect((await consultar(DEV_KEY, id)).json()).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('erro transitório espera o backoff antes da nova tentativa (não queima as 3 de uma vez)', async () => {
    await drenar();
    const id = (await pedir(DEV_KEY, { html: '<p>soluço</p>' })).json().id;
    const original = deps.renderer.render;
    deps.renderer.render = async () => {
      throw new ProblemError(503, 'renderer_busy', 'fila cheia');
    };
    try {
      expect(await runOnce(deps, 60_000)).toBe(true);
      expect(await runOnce(deps, 60_000)).toBe(false); // ainda não venceu o intervalo
      const { rows } = await db.query<{ status: string; attempts: number; espera: number }>(
        'SELECT status, attempts, extract(epoch FROM run_after - now())::float AS espera FROM jobs WHERE id = $1',
        [id],
      );
      expect(rows[0]).toMatchObject({ status: 'queued', attempts: 1 });
      expect(rows[0]!.espera).toBeGreaterThan(5);
    } finally {
      deps.renderer.render = original;
    }
    await db.query('UPDATE jobs SET run_after = now() WHERE id = $1', [id]);
    expect(await runOnce(deps, 60_000)).toBe(true);
    expect((await consultar(DEV_KEY, id)).json()).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('trabalho de outro cliente → 404; sem escopo → 403', async () => {
    const id = (await pedir(DEV_KEY, { html: '<p>meu</p>' })).json().id;
    const { key } = await createClient(db, 'Vizinho jobs', ['renders:write']);
    expect((await consultar(key, id)).statusCode).toBe(404);
    const { key: leitor } = await createClient(db, 'Leitor jobs', ['files:read']);
    expect((await consultar(leitor, id)).statusCode).toBe(403);
    await drenar();
  });
});

describe('retenção', () => {
  it('arquivo vencido some da API e a varredura apaga objeto e linha', async () => {
    const corpo = (await upload(DEV_KEY, PDF, 'antigo.pdf')).json();
    const dias = (Date.parse(corpo.expiresAt) - Date.parse(corpo.createdAt)) / 86_400_000;
    expect(Math.round(dias)).toBe(30);

    const { rows } = await db.query<{ storage_key: string }>("UPDATE files SET expires_at = now() - interval '1 second' WHERE id = $1 RETURNING storage_key", [corpo.id]);
    expect((await app.inject({ method: 'GET', url: `/v1/files/${corpo.id}`, headers: auth(DEV_KEY) })).statusCode).toBe(404);

    expect(await sweepExpiredFiles(deps)).toBeGreaterThanOrEqual(1);
    expect((await db.query('SELECT 1 FROM files WHERE id = $1', [corpo.id])).rowCount).toBe(0);
    await expect(deps.storage.get(rows[0]!.storage_key)).rejects.toThrow();
  });

  /** Todas as chaves do bucket, atravessando as páginas. */
  async function chaves(): Promise<string[]> {
    const todas: string[] = [];
    let next: string | undefined;
    do {
      const pagina = await deps.storage.list(next);
      todas.push(...pagina.objects.map((o) => o.key));
      next = pagina.next;
    } while (next);
    return todas;
  }

  it('INSERT que falha não deixa o objeto para trás', async () => {
    const semCliente = randomUUID(); // client_id sem linha em api_clients: o INSERT viola a chave estrangeira
    await expect(saveFile(deps, semCliente, PDF, 'application/pdf', 'perdido.pdf')).rejects.toThrow();
    expect((await chaves()).filter((k) => k.startsWith(`${semCliente}/`))).toEqual([]);
  });

  it('varredura de órfãos: apaga objeto sem linha com mais de 24 h; recente (envio em andamento), com linha ou fora do formato ficam', async () => {
    const orfao = `${randomUUID()}/${randomUUID()}`;
    await deps.storage.put(orfao, PDF, 'application/pdf');
    await deps.storage.put('backup/manual.txt', Buffer.from('não é do serviço'), 'text/plain');
    const guardado = (await upload(DEV_KEY, PDF, 'guardado.pdf')).json().id;
    const dia = 24 * 3_600_000;

    // Agora: o órfão tem segundos de vida, igual a um envio entre o put e o INSERT → fica.
    expect(await sweepOrphanObjects(deps, { idadeMinimaMs: dia })).toBe(0);
    expect(await chaves()).toContain(orfao);

    // 25 h depois: o órfão sai; arquivo com linha e chave que não é do serviço ficam.
    expect(await sweepOrphanObjects(deps, { idadeMinimaMs: dia, agora: Date.now() + 25 * 3_600_000 })).toBeGreaterThanOrEqual(1);
    const depois = await chaves();
    expect(depois).not.toContain(orfao);
    expect(depois).toContain('backup/manual.txt');
    const linha = await app.inject({ method: 'GET', url: `/v1/files/${guardado}`, headers: auth(DEV_KEY) });
    expect((await fetch(linha.json().downloadUrl)).status).toBe(200);
    await deps.storage.delete('backup/manual.txt');
  });

  it('list pagina com pageSize e deleteMany apaga em lote (inclusive chave que já não existe)', async () => {
    const prefixo = randomUUID();
    const chavesNovas = Array.from({ length: 5 }, () => `${prefixo}/${randomUUID()}`);
    for (const k of chavesNovas) await deps.storage.put(k, PDF, 'application/pdf');
    const vistas: string[] = [];
    let paginas = 0;
    let next: string | undefined;
    do {
      const pagina = await deps.storage.list(next, 2);
      expect(pagina.objects.length).toBeLessThanOrEqual(2);
      vistas.push(...pagina.objects.map((o) => o.key));
      paginas++;
      next = pagina.next;
    } while (next);
    expect(paginas).toBeGreaterThanOrEqual(3);
    for (const k of chavesNovas) expect(vistas).toContain(k);
    expect(new Set(vistas).size).toBe(vistas.length); // nenhuma chave repetida entre páginas

    expect(await deps.storage.deleteMany([...chavesNovas, `${prefixo}/${randomUUID()}`])).toEqual([]);
    expect((await chaves()).filter((k) => k.startsWith(`${prefixo}/`))).toEqual([]);
  });

  it('varredura de órfãos atravessa páginas pequenas e mede a idade pelo relógio do banco', async () => {
    const orfaos = Array.from({ length: 3 }, () => `${randomUUID()}/${randomUUID()}`);
    for (const k of orfaos) await deps.storage.put(k, PDF, 'application/pdf');
    // Sem `agora`: vale o relógio do PostgreSQL. Idade mínima negativa = qualquer objeto já gravado.
    expect(await sweepOrphanObjects(deps, { idadeMinimaMs: -60_000, pageSize: 1 })).toBeGreaterThanOrEqual(3);
    const depois = await chaves();
    for (const k of orfaos) expect(depois).not.toContain(k);
  });

  it('payload de trabalho terminado há mais do prazo é apagado em lotes; o job continua consultável', async () => {
    while (await runOnce(deps, 60_000));
    const pedir = async (html: string) =>
      (await app.inject({ method: 'POST', url: '/v1/renders', headers: auth(DEV_KEY), payload: { html, async: true } })).json().id as string;
    const antigos = [await pedir('<p>antigo 1</p>'), await pedir('<p>antigo 2</p>'), await pedir('<p>antigo 3</p>')];
    while (await runOnce(deps, 60_000));
    const recente = await pedir('<p>recente</p>');
    while (await runOnce(deps, 60_000));
    const naFila = await pedir('<p>na fila</p>');
    await db.query("UPDATE jobs SET finished_at = now() - interval '8 days' WHERE id = ANY($1::uuid[])", [antigos]);
    // A fila também fica "antiga", mas não terminou: nunca perde o payload.
    await db.query("UPDATE jobs SET created_at = now() - interval '30 days' WHERE id = $1", [naFila]);

    expect(await purgeJobPayloads(deps, 7, 2)).toBe(2);
    expect(await purgeAllJobPayloads(deps, 7, 2)).toBe(1);
    expect(await purgeAllJobPayloads(deps, 7, 2)).toBe(0);

    const { rows } = await db.query<{ id: string; payload: Record<string, unknown>; purgado: boolean }>(
      'SELECT id, payload, payload_purged_at IS NOT NULL AS purgado FROM jobs WHERE id = ANY($1::uuid[])',
      [[...antigos, recente, naFila]],
    );
    const porId = new Map(rows.map((r) => [r.id, r]));
    for (const id of antigos) expect(porId.get(id)).toMatchObject({ payload: {}, purgado: true });
    expect(porId.get(recente)).toMatchObject({ purgado: false, payload: { html: '<p>recente</p>' } });
    expect(porId.get(naFila)).toMatchObject({ purgado: false, payload: { html: '<p>na fila</p>' } });

    const job = await app.inject({ method: 'GET', url: `/v1/jobs/${antigos[0]}`, headers: auth(DEV_KEY) });
    expect(job.statusCode).toBe(200);
    expect(job.json()).toMatchObject({ status: 'succeeded', file: { source: 'render' } });
    while (await runOnce(deps, 60_000));
  });
});

describe('webhooks', () => {
  const recebidos: Array<{ headers: IncomingHttpHeaders; corpo: string }> = [];
  let respostaStatus = 204;
  const servidor = createServer((req, res) => {
    let corpo = '';
    req.on('data', (c) => (corpo += c));
    req.on('end', () => {
      recebidos.push({ headers: req.headers, corpo });
      res.writeHead(respostaStatus).end();
    });
  });
  let base = '';

  beforeAll(async () => {
    await new Promise<void>((r) => servidor.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => servidor.close(() => r())));

  const req = (chave: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: auth(chave), ...(payload ? { payload } : {}) });

  it('job concluído gera entrega assinada; 5xx fica pendente para nova tentativa', async () => {
    while (await runOnce(deps, 60_000));
    const { key } = await createClient(db, 'Sistema com webhook', ['renders:write']);
    const criado = await req(key, 'POST', '/v1/webhooks', { url: `${base}/hooks/docforge` });
    expect(criado.statusCode).toBe(201);
    const { id, secret, events } = criado.json();
    expect(secret).toMatch(/^whsec_/);
    expect(events).toEqual(['render.completed', 'render.failed']);
    expect((await req(key, 'GET', '/v1/webhooks')).json().webhooks[0]).not.toHaveProperty('secret');

    const job = (await req(key, 'POST', '/v1/renders', { html: '<p>com aviso</p>', async: true })).json();
    expect(await runOnce(deps, 60_000)).toBe(true);
    expect(await deliverDue(deps)).toBe(1);

    expect(recebidos).toHaveLength(1);
    const { headers, corpo } = recebidos[0]!;
    const evento = JSON.parse(corpo);
    expect(evento).toMatchObject({ event: 'render.completed', data: { job: { id: job.id, status: 'succeeded' } } });
    expect(evento.data.job.fileId).toEqual(expect.any(String));
    const t = Number(/t=(\d+)/.exec(String(headers['docforge-signature']))![1]);
    expect(headers['docforge-signature']).toBe(sign(secret, corpo, t));
    expect(headers['docforge-event']).toBe('render.completed');

    respostaStatus = 500;
    await req(key, 'POST', '/v1/renders', { html: '<div style="break-after: page">p</div>'.repeat(60), async: true });
    await runOnce(deps, 60_000);
    expect(await deliverDue(deps)).toBe(1);
    expect(await deliverDue(deps)).toBe(0); // a próxima tentativa fica para depois
    const entregas = (await req(key, 'GET', `/v1/webhooks/${id}/deliveries`)).json().deliveries;
    expect(entregas.map((d: { event: string; status: string; attempts: number; lastStatus: number }) => [d.event, d.status, d.attempts, d.lastStatus])).toEqual([
      ['render.failed', 'pending', 1, 500],
      ['render.completed', 'delivered', 1, 204],
    ]);
    expect(Date.parse(entregas[0].nextAttemptAt)).toBeGreaterThan(Date.now() + 20_000);

    // desativado: novos jobs não geram entrega
    expect((await req(key, 'DELETE', `/v1/webhooks/${id}`)).statusCode).toBe(204);
    await req(key, 'POST', '/v1/renders', { html: '<p>sem aviso</p>', async: true });
    await runOnce(deps, 60_000);
    expect((await db.query('SELECT count(*)::int AS n FROM webhook_deliveries WHERE webhook_id = $1', [id])).rows[0].n).toBe(2);
    // desativado: a entrega pendente antiga também não sai mais
    await db.query('UPDATE webhook_deliveries SET next_attempt_at = now() WHERE webhook_id = $1', [id]);
    const antes = recebidos.length;
    expect(await deliverDue(deps)).toBe(0);
    expect(recebidos).toHaveLength(antes);

    const { key: vizinho } = await createClient(db, 'Vizinho webhooks', ['renders:write']);
    expect((await req(vizinho, 'GET', `/v1/webhooks/${id}/deliveries`)).statusCode).toBe(404);
    expect((await req(vizinho, 'DELETE', `/v1/webhooks/${id}`)).statusCode).toBe(404);
    expect((await req(vizinho, 'POST', '/v1/webhooks', { url: 'ftp://x.test/a' })).statusCode).toBe(400);
  });

  it('webhook removido com muitas entregas pendentes não para as dos outros clientes', async () => {
    respostaStatus = 204;
    await db.query("UPDATE webhook_deliveries SET status = 'failed' WHERE status = 'pending'");
    const { key: a } = await createClient(db, 'Destino fora do ar', ['renders:write']);
    const { key: b } = await createClient(db, 'Destino saudável', ['renders:write']);
    const deA = (await req(a, 'POST', '/v1/webhooks', { url: `${base}/hooks/a` })).json().id;
    const deB = (await req(b, 'POST', '/v1/webhooks', { url: `${base}/hooks/b` })).json().id;
    const pendentes = (id: string, quantas: number, idade: string) =>
      db.query(
        `INSERT INTO webhook_deliveries (webhook_id, event, payload, next_attempt_at)
         SELECT $1, 'render.completed', '{}', now() - $3::interval FROM generate_series(1, $2)`,
        [id, quantas, idade],
      );
    await pendentes(deA, 25, '1 hour');
    await pendentes(deB, 1, '1 minute');
    // Desativado por fora da rota (como nas versões antigas): a seleção precisa ignorar sozinha.
    await db.query('UPDATE webhooks SET active = false WHERE id = $1', [deA]);
    const antes = recebidos.length;
    expect(await deliverDue(deps, 20)).toBe(1);
    expect(recebidos).toHaveLength(antes + 1);
    // Pela rota, o que faltava entregar termina como falha, com o motivo.
    expect((await req(a, 'DELETE', `/v1/webhooks/${deA}`)).statusCode).toBe(204);
    const { deliveries } = (await req(a, 'GET', `/v1/webhooks/${deA}/deliveries`)).json();
    expect(deliveries).toHaveLength(25);
    expect(deliveries[0]).toMatchObject({ status: 'failed', lastError: 'webhook removido', nextAttemptAt: null });
    await req(b, 'DELETE', `/v1/webhooks/${deB}`);
  });

  it('render travado não segura os webhooks: laços separados no worker', async () => {
    while (await runOnce(deps, 60_000));
    respostaStatus = 204;
    const { key } = await createClient(db, 'Sistema laço próprio', ['renders:write']);
    const webhookId = (await req(key, 'POST', '/v1/webhooks', { url: `${base}/hooks/laco` })).json().id;
    await db.query("UPDATE webhook_deliveries SET status = 'failed' WHERE status = 'pending'");

    let soltar: () => void = () => undefined;
    const original = deps.renderer.render;
    deps.renderer.render = async (...args) => {
      await new Promise<void>((r) => (soltar = r));
      return original(...args);
    };
    const fundo = startBackground({ ...deps, config: { ...deps.config, JOBS_POLL_MS: 50 } }, () => undefined);
    try {
      await req(key, 'POST', '/v1/renders', { html: '<p>travado</p>', async: true });
      await new Promise((r) => setTimeout(r, 300)); // o laço de jobs já pegou o trabalho e está preso nele
      expect((await db.query("SELECT count(*)::int AS n FROM jobs WHERE client_id = (SELECT client_id FROM webhooks WHERE id = $1) AND status = 'running'", [webhookId])).rows[0].n).toBe(1);

      const antes = recebidos.length;
      await db.query(
        `INSERT INTO webhook_deliveries (webhook_id, event, payload) VALUES ($1, 'render.completed', '{"createdAt": null, "data": {"job": {"id": "manual"}}}')`,
        [webhookId],
      );
      const limite = Date.now() + 5000;
      while (recebidos.length === antes && Date.now() < limite) await new Promise((r) => setTimeout(r, 50));
      expect(recebidos.length).toBe(antes + 1);
      expect(JSON.parse(recebidos.at(-1)!.corpo).data.job.id).toBe('manual');
    } finally {
      soltar();
      deps.renderer.render = original;
      await fundo.stop();
      await req(key, 'DELETE', `/v1/webhooks/${webhookId}`);
    }
  });

  it('em produção recusa rede privada no cadastro e na entrega, sem tocar no destino', async () => {
    const producao: Deps = { ...deps, config: { ...deps.config, APP_ENV: 'production', WEBHOOKS_ALLOW_PRIVATE: undefined } };
    const appProd = await buildApp(producao);
    try {
      const { key } = await createClient(db, 'Sistema SSRF', ['renders:write']);
      for (const url of ['https://127.0.0.1/x', 'https://169.254.169.254/latest/meta-data', 'https://10.0.0.5:8443/', 'https://[::1]/', 'https://localhost/']) {
        const r = await appProd.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(key), payload: { url } });
        expect(r.statusCode, url).toBe(422);
        expect(r.json().code).toBe('webhook_url_not_allowed');
      }
      // Webhook gravado antes (ou DNS trocado depois do cadastro): a entrega também é barrada no connect.
      respostaStatus = 204;
      const criado = await req(key, 'POST', '/v1/webhooks', { url: `${base}/hooks/interno` });
      await req(key, 'POST', '/v1/renders', { html: '<p>ssrf</p>', async: true });
      expect(await runOnce(deps, 60_000)).toBe(true);
      const antes = recebidos.length;
      expect(await deliverDue(producao)).toBe(1);
      expect(recebidos).toHaveLength(antes);
      const [entrega] = (await req(key, 'GET', `/v1/webhooks/${criado.json().id}/deliveries`)).json().deliveries;
      expect(entrega).toMatchObject({ status: 'pending', lastStatus: null, lastError: 'destino bloqueado: endereço de rede privada' });
    } finally {
      await appProd.close();
    }
  });
});

describe('cota por cliente', () => {
  it('429 rate_limited com Retry-After depois da rajada; outro cliente não é afetado', async () => {
    const limitado = await buildApp({ ...deps, config: { ...config, RATE_LIMIT_PER_MINUTE: 3, RATE_LIMIT_BURST: 0 } });
    try {
      const { key: a } = await createClient(db, 'Apressado', ['files:read']);
      const { key: b } = await createClient(db, 'Calmo', ['files:read']);
      const me = (chave: string) => limitado.inject({ method: 'GET', url: '/v1/me', headers: auth(chave) });
      const status = [];
      for (let i = 0; i < 3; i++) status.push((await me(a)).statusCode);
      expect(status).toEqual([200, 200, 200]);
      const r = await me(a);
      expect(r.statusCode).toBe(429);
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(r.headers['ratelimit-remaining']).toBe('0');
      expect(r.json()).toMatchObject({ status: 429, code: 'rate_limited' });
      // A cota é por cliente: o outro segue normal, e chave inválida continua 401 (não gasta cota de ninguém).
      const outro = await me(b);
      expect(outro.statusCode).toBe(200);
      expect(outro.headers['ratelimit-limit']).toBe('3');
      expect((await me('df_live_naoexiste123456')).statusCode).toBe(401);
    } finally {
      await limitado.close();
    }
  });

  it('juntar acima de MERGE_MAX_TOTAL_MB → 413 merge_too_large sem gerar arquivo', async () => {
    const pequeno = await buildApp({ ...deps, config: { ...config, MERGE_MAX_TOTAL_MB: 1 } });
    try {
      const doc = await PDFDocument.create();
      doc.addPage([595, 842]);
      // PDF válido + 600 KB de espaço depois do %%EOF: cada um passa no upload (1 MB), juntos não.
      const grande = Buffer.concat([Buffer.from(await doc.save()), Buffer.alloc(600_000, 0x20)]);
      const a = (await upload(DEV_KEY, grande, 'a.pdf')).json().id;
      const b = (await upload(DEV_KEY, grande, 'b.pdf')).json().id;
      const antes = (await db.query('SELECT count(*)::int AS n FROM files')).rows[0].n;
      const r = await pequeno.inject({ method: 'POST', url: '/v1/pdf/merge', headers: auth(DEV_KEY), payload: { files: [a, b] } });
      expect(r.statusCode).toBe(413);
      expect(r.json()).toMatchObject({ code: 'merge_too_large', maxBytes: 1024 * 1024 });
      expect(r.json().totalBytes).toBeGreaterThan(1_200_000);
      expect((await db.query('SELECT count(*)::int AS n FROM files')).rows[0].n).toBe(antes);
    } finally {
      await pequeno.close();
    }
  });

  it('imagens acima do total por pedido → 413 images_too_large', async () => {
    const pequeno = await buildApp({ ...deps, config: { ...config, MERGE_MAX_TOTAL_MB: 1 } });
    try {
      const foto = (await upload(DEV_KEY, pngRuidoso(500, 400), 'foto.png')).json().id; // ~600 KB de ruído
      const r = await pequeno.inject({ method: 'POST', url: '/v1/images/to-pdf', headers: auth(DEV_KEY), payload: { files: [foto, foto] } });
      expect(r.statusCode).toBe(413);
      expect(r.json().code).toBe('images_too_large');
    } finally {
      await pequeno.close();
    }
  });

  it('job nunca mostra arquivo de outro cliente, mesmo com file_id trocado no banco', async () => {
    const { key } = await createClient(db, 'Dono do arquivo', ['files:write', 'files:read']);
    const alheio = (await upload(key, PDF, 'segredo.pdf')).json().id;
    const devId = (await app.inject({ method: 'GET', url: '/v1/me', headers: auth(DEV_KEY) })).json().id;
    const { rows } = await db.query<{ id: string }>(
      "INSERT INTO jobs (client_id, kind, payload, status, file_id, finished_at) VALUES ($1, 'render', '{}', 'succeeded', $2, now()) RETURNING id",
      [devId, alheio],
    );
    const r = await app.inject({ method: 'GET', url: `/v1/jobs/${rows[0]!.id}`, headers: auth(DEV_KEY) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'succeeded', file: null });
  });

  it('varredura de retenção esvazia o acúmulo em lotes', async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await upload(DEV_KEY, PDF, `velho-${i}.pdf`)).json().id);
    await db.query("UPDATE files SET expires_at = now() - interval '1 day' WHERE id = ANY($1::uuid[])", [ids]);
    expect(await sweepAllExpiredFiles(deps, 2)).toBeGreaterThanOrEqual(5);
    expect((await db.query('SELECT 1 FROM files WHERE expires_at <= now()')).rowCount).toBe(0);
  });
});
