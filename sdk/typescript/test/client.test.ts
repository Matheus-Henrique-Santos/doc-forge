import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DocForge, DocForgeError, signWebhook, verifyWebhook, WebhookSignatureError } from '../src/index.js';

interface Chamada {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(respostas: Array<{ status: number; body?: unknown; type?: string }>) {
  const chamadas: Chamada[] = [];
  const impl = (async (url: string | URL, init: RequestInit = {}) => {
    const corpo = init.body;
    chamadas.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof corpo === 'string' ? JSON.parse(corpo) : corpo,
    });
    const r = respostas.shift() ?? { status: 500, body: { code: 'sem_resposta' } };
    const texto = r.body === undefined ? null : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return new Response(texto, { status: r.status, headers: { 'content-type': r.type ?? 'application/json' } });
  }) as typeof fetch;
  return { impl, chamadas };
}

const arquivo = {
  id: '6f1c1d3e-0000-4000-8000-000000000001',
  filename: 'orcamento.pdf',
  contentType: 'application/pdf',
  pages: 1,
  downloadUrl: 'http://localhost:8106/bucket/x?sig=1',
};

describe('DocForge', () => {
  it('envia a chave como Bearer e o corpo JSON do render síncrono', async () => {
    const { impl, chamadas } = fakeFetch([{ status: 201, body: arquivo }]);
    const df = new DocForge({ apiKey: 'df_teste', baseUrl: 'http://api.local/', fetch: impl });
    const f = await df.render({ template: 'recibo', data: { total: 990 } });
    expect(f.id).toBe(arquivo.id);
    expect(chamadas[0]).toMatchObject({
      url: 'http://api.local/v1/renders',
      method: 'POST',
      headers: { authorization: 'Bearer df_teste', 'content-type': 'application/json' },
      body: { template: 'recibo', data: { total: 990 }, async: false },
    });
  });

  it('converte problem+json em DocForgeError com code e detail', async () => {
    const { impl } = fakeFetch([
      { status: 422, type: 'application/problem+json', body: { status: 422, code: 'missing_variable', detail: 'Falta "total".' } },
    ]);
    const df = new DocForge({ apiKey: 'df_teste', fetch: impl });
    const erro = await df.render({ template: 'recibo', data: {} }).catch((e: unknown) => e);
    expect(erro).toBeInstanceOf(DocForgeError);
    expect(erro).toMatchObject({ status: 422, code: 'missing_variable', detail: 'Falta "total".', retryable: false });
  });

  it('erro sem JSON (proxy) ainda vira DocForgeError e 503 é retryable', async () => {
    const { impl } = fakeFetch([{ status: 503, type: 'text/html', body: '<h1>Bad gateway</h1>' }]);
    const erro = (await new DocForge({ apiKey: 'k', fetch: impl }).me().catch((e: unknown) => e)) as DocForgeError;
    expect(erro.code).toBe('http_error');
    expect(erro.retryable).toBe(true);
  });

  it('falha de rede e timeout viram DocForgeError status 0 e retryable', async () => {
    const recusada: typeof fetch = async () => {
      throw new TypeError('fetch failed');
    };
    const erro = (await new DocForge({ apiKey: 'k', fetch: recusada }).me().catch((e: unknown) => e)) as DocForgeError;
    expect(erro).toBeInstanceOf(DocForgeError);
    expect(erro).toMatchObject({ status: 0, code: 'network_error', detail: 'fetch failed', retryable: true });

    const lenta: typeof fetch = async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const t = (await new DocForge({ apiKey: 'k', fetch: lenta, timeoutMs: 50 }).me().catch((e: unknown) => e)) as DocForgeError;
    expect(t).toMatchObject({ status: 0, code: 'timeout', retryable: true });
  });

  it('upload vai em multipart no campo file', async () => {
    const { impl, chamadas } = fakeFetch([{ status: 201, body: arquivo }]);
    await new DocForge({ apiKey: 'k', fetch: impl }).uploadFile(new TextEncoder().encode('%PDF-1.4'), 'a.pdf');
    const form = chamadas[0]!.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect((form.get('file') as File).name).toBe('a.pdf');
    expect(chamadas[0]!.headers['content-type']).toBeUndefined();
  });

  it('putTemplate diz se criou versão nova (201) ou reaproveitou (200)', async () => {
    const tpl = { name: 'recibo', version: 1, html: '<h1>{{n}}</h1>', css: '', sampleData: null, createdAt: '' };
    const { impl } = fakeFetch([
      { status: 201, body: tpl },
      { status: 200, body: tpl },
    ]);
    const df = new DocForge({ apiKey: 'k', fetch: impl });
    expect((await df.putTemplate('recibo', { html: tpl.html })).created).toBe(true);
    expect((await df.putTemplate('recibo', { html: tpl.html })).created).toBe(false);
  });

  it('prévia devolve o HTML como texto', async () => {
    const { impl, chamadas } = fakeFetch([{ status: 200, type: 'text/html', body: '<h1>Recibo 7</h1>' }]);
    const html = await new DocForge({ apiKey: 'k', fetch: impl }).previewTemplate('recibo');
    expect(html).toBe('<h1>Recibo 7</h1>');
    expect(chamadas[0]!.url).toBe('http://localhost:8100/v1/templates/recibo/preview');
  });

  it('waitForJob consulta até succeeded e lança o erro do job quando falha', async () => {
    const base = { id: 'j1', kind: 'render', attempts: 1, createdAt: '', finishedAt: null, error: null };
    const { impl } = fakeFetch([
      { status: 200, body: { ...base, status: 'queued', file: null } },
      { status: 200, body: { ...base, status: 'succeeded', file: arquivo } },
      { status: 200, body: { ...base, status: 'failed', file: null, error: { code: 'too_many_pages', detail: '60 > 50' } } },
    ]);
    const df = new DocForge({ apiKey: 'k', fetch: impl });
    expect((await df.waitForJob('j1', { intervalMs: 1 })).file.id).toBe(arquivo.id);
    await expect(df.waitForJob('j1', { intervalMs: 1 })).rejects.toMatchObject({ code: 'too_many_pages' });
  });

  it('split devolve a lista e deleteWebhook aceita 204', async () => {
    const { impl, chamadas } = fakeFetch([{ status: 201, body: { files: [{ ...arquivo, range: '1' }] } }, { status: 204 }]);
    const df = new DocForge({ apiKey: 'k', fetch: impl });
    expect((await df.split('f', ['1']))[0]!.range).toBe('1');
    await expect(df.deleteWebhook('w/1')).resolves.toBeUndefined();
    expect(chamadas[1]).toMatchObject({ method: 'DELETE', url: 'http://localhost:8100/v1/webhooks/w%2F1' });
  });

  it('content baixa pela API com a chave; 404 vira DocForgeError', async () => {
    const { impl, chamadas } = fakeFetch([
      { status: 200, type: 'application/pdf', body: '%PDF-1.7' },
      { status: 404, body: { code: 'file_not_found', detail: 'Arquivo não encontrado.' } },
    ]);
    const df = new DocForge({ apiKey: 'k', fetch: impl });
    expect(new TextDecoder().decode(await df.content('f/1'))).toBe('%PDF-1.7');
    expect(chamadas[0]).toMatchObject({ method: 'GET', url: 'http://localhost:8100/v1/files/f%2F1/content' });
    expect(chamadas[0]!.headers.authorization).toBe('Bearer k');
    await expect(df.content('f2')).rejects.toMatchObject({ status: 404, code: 'file_not_found' });
  });

  it('download usa a URL assinada sem a chave de API', async () => {
    const { impl, chamadas } = fakeFetch([{ status: 200, type: 'application/pdf', body: '%PDF-1.4' }]);
    const bytes = await new DocForge({ apiKey: 'k', fetch: impl }).download(arquivo);
    expect(new TextDecoder().decode(bytes)).toBe('%PDF-1.4');
    expect(chamadas[0]!.headers.authorization).toBeUndefined();
  });
});

describe('verifyWebhook', () => {
  const segredo = 'whsec_teste';
  const corpo = JSON.stringify({ id: 'd1', event: 'render.completed', createdAt: '2026-12-06T22:00:00Z', data: { job: { id: 'j1', status: 'succeeded', fileId: 'f1', error: null } } });
  const agora = 1_765_000_000_000;
  const t = Math.floor(agora / 1000);
  // Mesma fórmula do servidor (src/webhooks.ts): HMAC-SHA256(segredo, `${t}.${corpo}`) em hex.
  const doServidor = `t=${t},v1=${createHmac('sha256', segredo).update(`${t}.${corpo}`).digest('hex')}`;

  it('signWebhook produz exatamente o cabeçalho do servidor', async () => {
    expect(await signWebhook(segredo, corpo, t)).toBe(doServidor);
  });

  it('aceita a assinatura do servidor e devolve o evento', async () => {
    const evento = await verifyWebhook(corpo, doServidor, segredo, { now: () => agora + 60_000 });
    expect(evento.data.job.fileId).toBe('f1');
  });

  it('recusa corpo alterado, segredo errado, cabeçalho ausente e entrega antiga', async () => {
    const opcoes = { now: () => agora };
    await expect(verifyWebhook(corpo.replace('f1', 'f2'), doServidor, segredo, opcoes)).rejects.toBeInstanceOf(WebhookSignatureError);
    await expect(verifyWebhook(corpo, doServidor, 'whsec_outro', opcoes)).rejects.toThrow('não confere');
    await expect(verifyWebhook(corpo, undefined, segredo, opcoes)).rejects.toThrow('ausente');
    await expect(verifyWebhook(corpo, 'v1=abc', segredo, opcoes)).rejects.toThrow('malformado');
    await expect(verifyWebhook(corpo, doServidor, segredo, { now: () => agora + 301_000 })).rejects.toThrow('janela');
  });
});
