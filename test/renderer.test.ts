import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProblemError } from '../src/problem.js';
import { createChromiumRenderer, type PdfRenderer, type RenderOptions } from '../src/render/renderer.js';

const OPCOES: RenderOptions = {
  format: 'A4',
  landscape: false,
  printBackground: true,
  scale: 1,
  margin: { top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' },
};
const executablePath = process.env['CHROMIUM_PATH'];

let renderer: PdfRenderer;
let servidor: Server;
let acessos = 0;
let origem = '';

beforeAll(async () => {
  renderer = createChromiumRenderer({ timeoutMs: 15_000, maxPages: 50, concurrency: 2, maxQueue: 10, executablePath });
  servidor = createServer((_req, res) => {
    acessos++;
    res.end('body { background: red }');
  });
  await new Promise<void>((resolve) => servidor.listen(0, '127.0.0.1', resolve));
  origem = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await renderer?.close();
  servidor?.close();
});

describe('renderizador Chromium', () => {
  it('gera PDF com CSS moderno em 1 página', async () => {
    const html = `<!doctype html><html lang="pt-BR"><style>
      .grade { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px }
      .card { border: 1px solid #ccc; border-radius: 8px; padding: 8px }
    </style><h1>Orçamento nº 42</h1><div class="grade"><div class="card">Óleo</div><div class="card">Filtro</div><div class="card">Mão de obra</div></div>`;
    const { pdf, pages } = await renderer.render(html, OPCOES);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pages).toBe(1);
  });

  it('não acessa a rede (CSS, imagem, iframe e fontes externas)', async () => {
    acessos = 0;
    const html = `<link rel="stylesheet" href="${origem}/a.css"><style>@import url("${origem}/b.css"); @font-face { font-family: x; src: url("${origem}/f.woff2") } p { font-family: x }</style>
      <img src="${origem}/c.png"><iframe src="${origem}/d.html"></iframe><p>texto</p>`;
    const { pages } = await renderer.render(html, OPCOES);
    expect(pages).toBe(1);
    expect(acessos).toBe(0);
  });

  it('não busca prefetch nem dns-prefetch, que o Playwright não intercepta', async () => {
    acessos = 0;
    const rels = ['prefetch', 'prerender', 'preload', 'modulepreload', 'preconnect', 'dns-prefetch', 'icon', 'manifest'];
    const html = rels.map((rel) => `<link rel="${rel}" as="fetch" href="${origem}/${rel}">`).join('') + '<p>texto</p>';
    expect((await renderer.render(html, OPCOES)).pages).toBe(1);
    await new Promise((r) => setTimeout(r, 400)); // o prefetch sai depois do load
    expect(acessos).toBe(0);
  });

  it('margens maiores que a página → 422, não erro interno', async () => {
    const margin = { top: '150mm', right: '10mm', bottom: '150mm', left: '10mm' };
    await expect(renderer.render('<p>x</p>', { ...OPCOES, margin })).rejects.toMatchObject({ status: 422, code: 'invalid_margins' });
  });

  it('não executa JavaScript', async () => {
    const html = `<p>ok</p><script>for (let i = 0; i < 80; i++) document.write('<div style="break-after: page">p</div>')</script>`;
    const { pages } = await renderer.render(html, OPCOES);
    expect(pages).toBe(1);
  });

  it('recusa documento acima do limite de páginas', async () => {
    const html = '<div style="break-after: page">p</div>'.repeat(60);
    await expect(renderer.render(html, OPCOES)).rejects.toMatchObject({ status: 422, code: 'too_many_pages' });
  });

  it('respeita orientação paisagem', async () => {
    const { pdf } = await renderer.render('<p>largo</p>', { ...OPCOES, landscape: true });
    const { PDFDocument } = await import('pdf-lib');
    const pagina = (await PDFDocument.load(pdf)).getPage(0);
    expect(pagina.getWidth()).toBeGreaterThan(pagina.getHeight());
  });

  it('fila cheia → 503 renderer_busy; quem entrou termina', async () => {
    const apertado = createChromiumRenderer({ timeoutMs: 15_000, maxPages: 50, concurrency: 1, maxQueue: 0, executablePath });
    try {
      const resultados = await Promise.allSettled([apertado.render('<p>1</p>', OPCOES), apertado.render('<p>2</p>', OPCOES)]);
      const recusados = resultados.filter((r) => r.status === 'rejected');
      expect(recusados).toHaveLength(1);
      const motivo = (recusados[0] as PromiseRejectedResult).reason as ProblemError;
      expect(motivo).toBeInstanceOf(ProblemError);
      expect(motivo.code).toBe('renderer_busy');
      expect(resultados.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      // Depois de liberar, aceita de novo.
      expect((await apertado.render('<p>3</p>', OPCOES)).pages).toBe(1);
    } finally {
      await apertado.close();
    }
  });
});
