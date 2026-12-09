/**
 * Cliente do doc-forge sem dependências: usa fetch, FormData e Web Crypto do runtime
 * (Node 20+, Bun, Deno, edge). Erros da API viram DocForgeError com o `code` do problem+json.
 */

export type PageFormat = 'A4' | 'A5' | 'Letter' | 'Legal';

export interface RenderOptions {
  format?: PageFormat;
  landscape?: boolean;
  printBackground?: boolean;
  scale?: number;
  margin?: { top?: string; right?: string; bottom?: string; left?: string };
}

export type RenderRequest =
  | { html: string; filename?: string; options?: RenderOptions }
  | { template: string; version?: number; data?: Record<string, unknown>; filename?: string; options?: RenderOptions };

export interface FileInfo {
  id: string;
  filename: string;
  contentType: 'application/pdf' | 'image/png' | 'image/jpeg';
  sizeBytes: number;
  sha256: string;
  source: string;
  pages: number | null;
  template: { name: string; version: number } | null;
  createdAt: string;
  expiresAt: string;
  downloadUrl: string;
  downloadUrlExpiresAt: string;
}

export interface Job {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  attempts: number;
  createdAt: string;
  finishedAt: string | null;
  file: FileInfo | null;
  error: { code: string; detail: string } | null;
}

export interface Template {
  name: string;
  version: number;
  html: string;
  css: string;
  sampleData: Record<string, unknown> | null;
  createdAt: string;
}

export interface CompressResult extends FileInfo {
  compressed: boolean;
  bytesBefore: number;
  bytesAfter: number;
}

export type WebhookEventName = 'render.completed' | 'render.failed';

export interface Webhook {
  id: string;
  url: string;
  events: WebhookEventName[];
  active: boolean;
  createdAt: string;
}

export interface WebhookDelivery {
  id: string;
  event: WebhookEventName;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

/** Corpo que o doc-forge envia ao webhook (o mesmo texto que foi assinado). */
export interface WebhookEvent {
  id: string;
  event: WebhookEventName;
  createdAt: string;
  data: { job: { id: string; status: Job['status']; fileId: string | null; error: Job['error'] } };
}

export interface DocForgeOptions {
  /** Chave df_… criada com `create-client` (ou df_dev_matheus_123 no ambiente local). */
  apiKey: string;
  /** Padrão: http://localhost:8100 */
  baseUrl?: string;
  /** Tempo máximo de cada requisição (padrão 90 s; a compressão pode levar até 60 s). */
  timeoutMs?: number;
  /** Para testes ou runtimes sem fetch global. */
  fetch?: typeof fetch;
}

/** Resposta de erro da API (application/problem+json, RFC 9457). */
export class DocForgeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(`doc-forge ${status} ${code}: ${detail}`);
    this.name = 'DocForgeError';
  }

  /** Vale tentar de novo mais tarde (fila cheia, serviço fora, falha de rede)? */
  get retryable(): boolean {
    return this.status === 0 || this.status === 503 || this.status === 502 || this.status === 504 || this.status === 429;
  }
}

type Binary = Blob | Uint8Array | ArrayBuffer;

export class DocForge {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: DocForgeOptions) {
    if (!options.apiKey) throw new Error('Informe a apiKey do doc-forge.');
    this.baseUrl = (options.baseUrl ?? 'http://localhost:8100').replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 90_000;
  }

  me(): Promise<{ id: string; name: string; scopes: string[] }> {
    return this.request('GET', '/v1/me');
  }

  /** Envia um PDF, PNG ou JPEG (o tipo é conferido pelo conteúdo no servidor). */
  uploadFile(content: Binary, filename: string): Promise<FileInfo> {
    const form = new FormData();
    const blob =
      content instanceof Blob ? content : new Blob([content instanceof ArrayBuffer ? new Uint8Array(content) : new Uint8Array(content)]);
    form.append('file', blob, filename);
    return this.request('POST', '/v1/files', form);
  }

  getFile(id: string): Promise<FileInfo> {
    return this.request('GET', `/v1/files/${encodeURIComponent(id)}`);
  }

  /** Baixa o conteúdo pela URL assinada (não envia a chave de API). */
  async download(file: Pick<FileInfo, 'downloadUrl'>): Promise<Uint8Array> {
    const resposta = await this.fetchImpl(file.downloadUrl, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!resposta.ok) throw new DocForgeError(resposta.status, 'download_failed', 'Não foi possível baixar o arquivo (URL expirada?).');
    return new Uint8Array(await resposta.arrayBuffer());
  }

  /**
   * Baixa o conteúdo pela própria API (GET /v1/files/{id}/content, com a chave).
   * Use quando a URL assinada aponta para um endereço que este processo não alcança.
   */
  async content(id: string): Promise<Uint8Array> {
    return (await this.send<Uint8Array>('GET', `/v1/files/${encodeURIComponent(id)}/content`, undefined, 'bytes')).body;
  }

  /** Gera o PDF na hora (HTML ou template) e devolve o arquivo salvo. */
  render(request: RenderRequest): Promise<FileInfo> {
    return this.request('POST', '/v1/renders', { ...request, async: false });
  }

  /** Coloca o render na fila; acompanhe com getJob/waitForJob ou receba o webhook. */
  renderAsync(request: RenderRequest): Promise<Job> {
    return this.request('POST', '/v1/renders', { ...request, async: true });
  }

  getJob(id: string): Promise<Job> {
    return this.request('GET', `/v1/jobs/${encodeURIComponent(id)}`);
  }

  /** Consulta o trabalho até terminar. Falha do job vira DocForgeError com o código do erro. */
  async waitForJob(id: string, { intervalMs = 1000, timeoutMs = 120_000 } = {}): Promise<Job & { file: FileInfo }> {
    const limite = Date.now() + timeoutMs;
    for (;;) {
      const job = await this.getJob(id);
      if (job.status === 'succeeded' && job.file) return job as Job & { file: FileInfo };
      if (job.status === 'failed') {
        throw new DocForgeError(422, job.error?.code ?? 'job_failed', job.error?.detail ?? 'O render falhou.', { job });
      }
      if (Date.now() + intervalMs > limite) throw new DocForgeError(504, 'job_timeout', `O trabalho ${id} não terminou a tempo.`);
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  /** Cria a versão nova do template; conteúdo igual ao da última versão não cria versão (created = false). */
  async putTemplate(
    name: string,
    template: { html: string; css?: string; sampleData?: Record<string, unknown> },
  ): Promise<{ template: Template; created: boolean }> {
    const { body, status } = await this.send<Template>('PUT', `/v1/templates/${encodeURIComponent(name)}`, template);
    return { template: body, created: status === 201 };
  }

  getTemplate(name: string, version?: number): Promise<Template> {
    const caminho = `/v1/templates/${encodeURIComponent(name)}` + (version ? `/versions/${version}` : '');
    return this.request('GET', caminho);
  }

  /** HTML final do template com os dados (ou com o sampleData). */
  previewTemplate(name: string, input: { data?: Record<string, unknown>; version?: number } = {}): Promise<string> {
    return this.request('POST', `/v1/templates/${encodeURIComponent(name)}/preview`, input, 'text');
  }

  merge(files: string[], filename?: string): Promise<FileInfo> {
    return this.request('POST', '/v1/pdf/merge', { files, filename });
  }

  /** Faixas como "1-3" ou "5"; devolve um arquivo por faixa. */
  async split(file: string, ranges: string[]): Promise<Array<FileInfo & { range: string }>> {
    const r = await this.request<{ files: Array<FileInfo & { range: string }> }>('POST', '/v1/pdf/split', { file, ranges });
    return r.files;
  }

  stamp(file: string, text: string, position: 'header' | 'footer' | 'diagonal' = 'footer', filename?: string): Promise<FileInfo> {
    return this.request('POST', '/v1/pdf/stamp', { file, text, position, filename });
  }

  compress(file: string, quality: 'screen' | 'ebook' | 'printer' = 'ebook', filename?: string): Promise<CompressResult> {
    return this.request('POST', '/v1/pdf/compress', { file, quality, filename });
  }

  imagesToPdf(files: string[], options: { pageSize?: 'fit' | 'A4' | 'Letter'; margin?: number; filename?: string } = {}): Promise<FileInfo> {
    return this.request('POST', '/v1/images/to-pdf', { files, ...options });
  }

  /** O segredo (whsec_…) só vem nesta resposta: guarde-o para verificar as entregas. */
  createWebhook(url: string, events?: WebhookEventName[]): Promise<Webhook & { secret: string }> {
    return this.request('POST', '/v1/webhooks', { url, events });
  }

  async listWebhooks(): Promise<Webhook[]> {
    return (await this.request<{ webhooks: Webhook[] }>('GET', '/v1/webhooks')).webhooks;
  }

  async deleteWebhook(id: string): Promise<void> {
    await this.request('DELETE', `/v1/webhooks/${encodeURIComponent(id)}`);
  }

  async listDeliveries(webhookId: string): Promise<WebhookDelivery[]> {
    return (await this.request<{ deliveries: WebhookDelivery[] }>('GET', `/v1/webhooks/${encodeURIComponent(webhookId)}/deliveries`))
      .deliveries;
  }

  private async request<T>(method: string, path: string, body?: unknown, as: 'json' | 'text' | 'bytes' = 'json'): Promise<T> {
    return (await this.send<T>(method, path, body, as)).body;
  }

  private async send<T>(method: string, path: string, body?: unknown, as: 'json' | 'text' | 'bytes' = 'json'): Promise<{ body: T; status: number }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.options.apiKey}`, accept: as === 'bytes' ? '*/*' : 'application/json' };
    let payload: RequestInit['body'];
    if (body instanceof FormData) {
      payload = body;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let resposta: Response;
    try {
      resposta = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // Sem resposta HTTP (DNS, conexão recusada, timeout): status 0, sempre retryable.
      const timeout = e instanceof Error && e.name === 'TimeoutError';
      throw new DocForgeError(
        0,
        timeout ? 'timeout' : 'network_error',
        timeout ? `sem resposta em ${this.timeoutMs} ms` : e instanceof Error ? e.message : String(e),
        { cause: e },
      );
    }
    if (!resposta.ok) {
      const texto = await resposta.text();
      let problema: Record<string, unknown> = {};
      try {
        problema = JSON.parse(texto) as Record<string, unknown>;
      } catch {
        // corpo não-JSON (proxy, HTML de erro): segue com o texto como detalhe
      }
      throw new DocForgeError(
        resposta.status,
        typeof problema.code === 'string' ? problema.code : 'http_error',
        typeof problema.detail === 'string' ? problema.detail : texto.slice(0, 300) || resposta.statusText,
        problema,
      );
    }
    if (resposta.status === 204) return { body: undefined as T, status: 204 };
    const resultado =
      as === 'bytes' ? new Uint8Array(await resposta.arrayBuffer()) : as === 'text' ? await resposta.text() : await resposta.json();
    return { body: resultado as T, status: resposta.status };
  }
}

export class WebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Comparação em tempo constante (não revela em que posição a assinatura difere). */
function iguais(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diferenca = 0;
  for (let i = 0; i < a.length; i++) diferenca |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diferenca === 0;
}

/** Assina como o servidor: "t=<unix>,v1=<hex HMAC-SHA256(segredo, `${t}.${corpo}`)>". Útil em testes. */
export async function signWebhook(secret: string, rawBody: string, timestamp: number): Promise<string> {
  const chave = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const assinatura = await crypto.subtle.sign('HMAC', chave, encoder.encode(`${timestamp}.${rawBody}`));
  return `t=${timestamp},v1=${hex(assinatura)}`;
}

/**
 * Confere o cabeçalho DocForge-Signature contra o corpo CRU recebido (não o JSON re-serializado)
 * e devolve o evento. Recusa assinatura errada e timestamp fora da tolerância (padrão ±5 min),
 * o que impede reenviar uma entrega antiga capturada.
 */
export async function verifyWebhook(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string,
  { toleranceSeconds = 300, now = () => Date.now() }: { toleranceSeconds?: number; now?: () => number } = {},
): Promise<WebhookEvent> {
  if (!signatureHeader) throw new WebhookSignatureError('Cabeçalho DocForge-Signature ausente.');
  const partes = new Map(
    signatureHeader.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as const;
    }),
  );
  const t = Number(partes.get('t'));
  const v1 = partes.get('v1');
  if (!Number.isInteger(t) || !v1) throw new WebhookSignatureError('Cabeçalho DocForge-Signature malformado.');
  if (Math.abs(Math.floor(now() / 1000) - t) > toleranceSeconds) {
    throw new WebhookSignatureError('Assinatura fora da janela de tempo aceita.');
  }
  const esperado = (await signWebhook(secret, rawBody, t)).split('v1=')[1]!;
  if (!iguais(esperado, v1.toLowerCase())) throw new WebhookSignatureError('Assinatura não confere.');
  return JSON.parse(rawBody) as WebhookEvent;
}
