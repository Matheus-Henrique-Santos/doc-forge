#!/usr/bin/env node
// Validação local do doc-forge: `./dev.sh validate` ou `.\dev.ps1 Validate`.
// Os PDFs gerados ficam em validacao/<data>/ para abrir e conferir.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { client, main, waitFor } from './runner.mjs';

// PNG de 4x2 pixels.
const PHOTO = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAI0lEQVR4nGNwnDY56vl++3kX41Z/ZOD0eXBtV1DJjrbIw34ArVsNRk2NXWAAAAAASUVORK5CYII=',
  'base64',
);
const QUOTE = `<style>body{font-family:sans-serif}.g{display:grid;grid-template-columns:1fr 1fr}</style>
<h1>Orçamento 42</h1><div class="g"><p>Troca de óleo</p><p>R$ 120,00</p><p>Filtro</p><p>R$ 35,00</p></div>`;

const upload = (api, name, content, type, status = [200, 201]) => {
  const body = new FormData();
  body.append('file', new Blob([content], { type }), name);
  return api('POST', '/v1/files', { body, status });
};
const DONE = [200, 201];

/** Baixa pela URL assinada (sem a chave), confere que é PDF e guarda na pasta da validação. */
async function keepPdf({ anonymous, save }, file, name) {
  const { bytes } = await anonymous('GET', file.downloadUrl);
  assert.equal(bytes.toString('latin1', 0, 5), '%PDF-');
  save(name, bytes);
}

const flows = [
  {
    name: 'Saúde (banco e armazenamento), contrato OpenAPI e Swagger UI',
    async run({ anonymous }) {
      const { json: health } = await anonymous('GET', '/health');
      assert.deepEqual([health.database, health.storage], ['up', 'up']);
      const { json } = await anonymous('GET', '/openapi.json');
      assert.ok(json.paths['/v1/renders'], 'o contrato não traz /v1/renders');
      await anonymous('GET', '/docs/');
      return `${Object.keys(json.paths).length} rotas`;
    },
  },
  {
    name: 'Chave dev identifica o Matheus; sem chave, 401',
    async run({ api, anonymous }) {
      assert.equal((await api('GET', '/v1/me')).json.name, 'Matheus');
      assert.equal((await anonymous('GET', '/v1/me', { status: 401 })).json.code, 'unauthorized');
    },
  },
  {
    name: 'Envia um arquivo, baixa pela URL assinada e recusa PDF falso',
    async run({ api, anonymous }) {
      const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');
      const { json: file } = await upload(api, 'orcamento.pdf', pdf, 'application/pdf');
      const { bytes } = await anonymous('GET', file.downloadUrl);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
      const fake = await upload(api, 'falso.pdf', '<html>não sou pdf</html>', 'application/pdf', 415);
      assert.equal(fake.json.code, 'unsupported_file_type');
    },
  },
  {
    name: 'Converte HTML em PDF',
    async run(context) {
      const body = { html: QUOTE, filename: 'orcamento-42', options: { format: 'A4' } };
      const { json } = await context.api('POST', '/v1/renders', { body, status: DONE });
      assert.equal(json.pages, 1);
      await keepPdf(context, json, 'orcamento-42.pdf');
      context.state.quote = json.id;
    },
  },
  {
    name: 'Gera um recibo a partir de template e recusa variável faltando',
    async run(context) {
      const { api, state } = context;
      const template = { html: '<h1>Recibo {{numero}}</h1><p>{{cliente}}: {{money total}}</p>', sampleData: { numero: 7, cliente: 'Ana', total: 123456 } };
      await api('PUT', '/v1/templates/validate-recibo', { body: template, status: DONE });
      const preview = await api('POST', '/v1/templates/validate-recibo/preview', { body: {} });
      assert.match(preview.bytes.toString('utf8'), /Recibo 7/);
      const { json } = await api('POST', '/v1/renders', { body: { template: 'validate-recibo', data: { numero: 8, cliente: 'Bia', total: 990 } }, status: DONE });
      await keepPdf(context, json, 'recibo-8.pdf');
      const missing = await api('POST', '/v1/renders', { body: { template: 'validate-recibo', data: {} }, status: 422 });
      assert.equal(missing.json.code, 'missing_variable');
      state.receipt = json.id;
    },
  },
  {
    name: 'Junta, carimba e divide PDFs',
    async run(context) {
      const { api, need } = context;
      const { json: merged } = await api('POST', '/v1/pdf/merge', { body: { files: [need('quote'), need('receipt')], filename: 'pacote' }, status: DONE });
      assert.equal(merged.pages, 2);
      const { json: stamped } = await api('POST', '/v1/pdf/stamp', { body: { file: merged.id, text: 'CÓPIA', position: 'diagonal' }, status: DONE });
      await keepPdf(context, stamped, 'pacote-carimbado.pdf');
      const { json: split } = await api('POST', '/v1/pdf/split', { body: { file: merged.id, ranges: ['1', '2'] }, status: DONE });
      assert.deepEqual(split.files.map((file) => file.pages), [1, 1]);
    },
  },
  {
    name: 'Transforma imagens em PDF e comprime',
    async run(context) {
      const { api } = context;
      const { json: photo } = await upload(api, 'foto.png', PHOTO, 'image/png');
      const { json: album } = await api('POST', '/v1/images/to-pdf', { body: { files: [photo.id, photo.id], pageSize: 'A4', margin: 36 }, status: DONE });
      assert.equal(album.pages, 2);
      const { json: small } = await api('POST', '/v1/pdf/compress', { body: { file: album.id, quality: 'screen' }, status: DONE });
      assert.ok(small.bytesAfter <= small.bytesBefore, `${small.bytesBefore} → ${small.bytesAfter} bytes`);
      await keepPdf(context, small, 'imagens-comprimido.pdf');
    },
  },
  {
    name: 'Render assíncrono pela fila',
    async run(context) {
      const { api } = context;
      const { json: job } = await api('POST', '/v1/renders', { body: { html: '<h1>Fila</h1>', filename: 'fila', async: true }, status: 202 });
      const done = await waitFor(async () => {
        const { json } = await api('GET', `/v1/jobs/${job.id}`);
        assert.equal(json.status, 'succeeded', `o job ficou em "${json.status}"`);
        return json;
      });
      assert.equal(done.file.filename, 'fila.pdf');
    },
  },
];

await main({
  service: 'doc-forge',
  defaults: { baseUrl: 'http://localhost:8100', key: 'df_dev_matheus_123' },
  flows,
  makeContext: ({ baseUrl, key }) => ({
    anonymous: client(baseUrl),
    api: client(baseUrl, { Authorization: `Bearer ${key}` }),
  }),
});
