import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db.js';
import type { PdfRenderer } from '../src/render/renderer.js';
import type { Storage } from '../src/storage.js';

const config = loadConfig({ DATABASE_URL: 'postgres://x', S3_ENDPOINT: 'http://s3', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' });

function montar(opcoes: { bancoNoAr: boolean; armazenamentoNoAr: boolean }) {
  const db = {
    query: async () => {
      if (!opcoes.bancoNoAr) throw new Error('ECONNREFUSED');
      return { rows: [] };
    },
  } as unknown as Db;
  const storage: Storage = {
    put: async () => undefined,
    get: async () => Buffer.alloc(0),
    delete: async () => undefined,
    signedDownloadUrl: async () => 'http://s3/x',
    ping: async () => opcoes.armazenamentoNoAr,
    ensureBucket: async () => undefined,
    deleteMany: async () => [],
    list: async () => ({ objects: [] }),
  };
  const renderer: PdfRenderer = {
    render: async () => ({ pdf: Buffer.from('%PDF-1.4'), pages: 1 }),
    close: async () => undefined,
  };
  return buildApp({ config, db, storage, renderer }, { logger: process.env['DBG'] === '1' });
}

describe('app sem dependências reais', () => {
  it('health 503 e indica o que caiu', async () => {
    const app = await montar({ bancoNoAr: false, armazenamentoNoAr: true });
    const r = await app.inject({ method: 'GET', url: '/health' });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ status: 'degraded', database: 'down', storage: 'up' });

    const s3 = await (await montar({ bancoNoAr: true, armazenamentoNoAr: false })).inject({ method: 'GET', url: '/health' });
    expect(s3.statusCode).toBe(503);
    expect(s3.json().storage).toBe('down');
  });

  it('formato de chave inválido nem chega ao banco', async () => {
    const app = await montar({ bancoNoAr: false, armazenamentoNoAr: true });
    const r = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer xyz' } });
    expect(r.statusCode).toBe(401);
  });

  it('chave desconhecida → 401; erro inesperado → 500 sem vazar detalhe', async () => {
    const ok = await montar({ bancoNoAr: true, armazenamentoNoAr: true });
    const r = await ok.inject({ method: 'GET', url: '/v1/files/9b2f6a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b', headers: { authorization: 'Bearer df_live_abcdefghijkl' } });
    expect(r.statusCode).toBe(401);

    const fora = await montar({ bancoNoAr: false, armazenamentoNoAr: true });
    const e = await fora.inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer df_live_abcdefghijkl' } });
    expect(e.statusCode).toBe(500);
    expect(e.json()).toMatchObject({ code: 'internal_error' });
    expect(e.body).not.toContain('ECONNREFUSED');
  });

  it('OpenAPI 3.1 lista as rotas com a chave Bearer; Swagger UI em /docs', async () => {
    const app = await montar({ bancoNoAr: true, armazenamentoNoAr: true });
    const r = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(r.statusCode).toBe(200);
    const spec = r.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.components.securitySchemes.chave).toMatchObject({ type: 'http', scheme: 'bearer' });
    for (const rota of [
      '/v1/files',
      '/v1/files/{id}',
      '/v1/files/{id}/content',
      '/v1/renders',
      '/v1/jobs/{id}',
      '/v1/templates/{name}',
      '/v1/pdf/merge',
      '/v1/pdf/compress',
      '/v1/images/to-pdf',
      '/v1/webhooks',
      '/v1/webhooks/{id}/deliveries',
    ]) {
      expect(spec.paths, rota).toHaveProperty([rota]);
    }
    expect(spec.paths['/health'].get.security).toEqual([]);
    expect(spec.paths['/v1/pdf/compress'].post.tags).toEqual(['PDF']);
    expect(spec.paths['/v1/renders'].post.requestBody.content['application/json'].schema.properties).toHaveProperty('async');
    expect(spec.paths['/v1/files'].post.requestBody.content).toHaveProperty('multipart/form-data');
    expect(spec.paths).not.toHaveProperty('/openapi.json');
    expect(Object.keys(spec.paths['/v1/renders'].post.responses)).toEqual(expect.arrayContaining(['201', '202', '401', '422']));
    expect(spec.paths['/v1/webhooks/{id}'].delete.responses).toHaveProperty('204');
    const previa = spec.paths['/v1/templates/{name}/preview'].post.responses['200'].content;
    expect(previa).toEqual({ 'text/html': { schema: { type: 'string' } } });
    expect(spec.paths['/v1/pdf/merge'].post.responses['404'].content).toHaveProperty(['application/problem+json']);
    expect(spec.paths['/v1/files/{id}/content'].get.responses['200'].content['application/pdf']).toEqual({ schema: { type: 'string', format: 'binary' } });

    const docs = await app.inject({ method: 'GET', url: '/docs/' });
    expect(docs.statusCode).toBe(200);
    expect(docs.headers['content-type']).toContain('text/html');
  });
});


describe('erros de entrada em português', () => {
  const cliente = { id: '9b2f6a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b', name: 'Teste', scopes: ['admin'], active: true };
  async function montarAutenticado() {
    const db = { query: async () => ({ rows: [cliente] }) } as unknown as Db;
    const storage = {} as Storage;
    const renderer = {} as PdfRenderer;
    return buildApp({ config, db, storage, renderer });
  }
  const auth = { authorization: 'Bearer df_live_abcdefghijkl' };

  it('validação do corpo vem em PT-BR, por campo', async () => {
    const app = await montarAutenticado();
    const r = await app.inject({ method: 'PUT', url: '/v1/templates/recibo', headers: auth, payload: { css: 42 } });
    expect(r.statusCode).toBe(400);
    const corpo = r.json();
    expect(corpo.code).toBe('invalid_request');
    const mensagens = Object.fromEntries(corpo.errors.map((e: { field: string; message: string }) => [e.field, e.message]));
    expect(mensagens['html']).toBe('Campo obrigatório.');
    expect(mensagens['css']).toMatch(/esperava/i);
    expect(r.body).not.toMatch(/expected|invalid input|required/i);

    const fora = await app.inject({ method: 'POST', url: '/v1/renders', headers: auth, payload: { html: '<p>x</p>', options: { scale: 5 } } });
    expect(fora.statusCode).toBe(400);
    expect(fora.json().errors[0]).toMatchObject({ field: 'options.scale' });
    expect(fora.json().errors[0].message).toMatch(/grande demais/i);
  });

  it('JSON quebrado → 400 e tipo de conteúdo errado → 415, ambos em PT-BR', async () => {
    const app = await montarAutenticado();
    const quebrado = await app.inject({ method: 'POST', url: '/v1/renders', headers: { ...auth, 'content-type': 'application/json' }, payload: '{"html": ' });
    expect(quebrado.statusCode).toBe(400);
    expect(quebrado.json()).toMatchObject({ code: 'invalid_request', detail: 'O corpo não é um JSON válido.' });

    const texto = await app.inject({ method: 'POST', url: '/v1/renders', headers: { ...auth, 'content-type': 'application/xml' }, payload: '<html/>' });
    expect(texto.statusCode).toBe(415);
    expect(texto.json()).toMatchObject({ code: 'unsupported_media_type', detail: 'Envie o corpo como application/json.' });
  });
});
