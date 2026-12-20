import { chromium, type Browser, type BrowserContext } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import { ProblemError } from '../problem.js';

export interface RenderOptions {
  format: 'A4' | 'A5' | 'Letter' | 'Legal';
  landscape: boolean;
  printBackground: boolean;
  scale: number;
  margin: { top: string; right: string; bottom: string; left: string };
}

export interface RenderResult {
  pdf: Buffer;
  pages: number;
}

export interface PdfRenderer {
  render(html: string, options: RenderOptions): Promise<RenderResult>;
  close(): Promise<void>;
}

export interface RendererLimits {
  timeoutMs: number;
  maxPages: number;
  concurrency: number;
  maxQueue: number;
  executablePath?: string | undefined;
  /** Só para testes: substitui o chromium.launch (ex.: navegador falso que falha). */
  launch?: () => Promise<Browser>;
}

/** Todo acesso passa por um proxy que não existe, inclusive loopback e os que o route() do Playwright não vê. */
const SEM_REDE = ['--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>'];

/** Semáforo simples com fila limitada: acima dela o pedido é recusado na hora. */
class Semaforo {
  private emUso = 0;
  private readonly fila: Array<() => void> = [];

  constructor(
    private readonly limite: number,
    private readonly maxFila: number,
  ) {}

  async adquirir(): Promise<() => void> {
    if (this.emUso >= this.limite) {
      if (this.fila.length >= this.maxFila) {
        throw new ProblemError(503, 'renderer_busy', 'Muitos documentos sendo gerados agora. Tente de novo em instantes.', {
          retryAfterSeconds: 5,
        });
      }
      await new Promise<void>((resolve) => this.fila.push(resolve));
    } else {
      this.emUso++;
    }
    let liberado = false;
    return () => {
      if (liberado) return;
      liberado = true;
      const proximo = this.fila.shift();
      if (proximo) proximo();
      else this.emUso--;
    };
  }
}

/**
 * Renderiza HTML em PDF com Chromium headless, isolado: JavaScript desligado e toda
 * requisição de rede abortada (o HTML precisa trazer CSS e imagens embutidos ou em data: URI). O bloqueio tem três
 * camadas porque o route() sozinho não vê tudo: um <link rel="prefetch"> passava por ele e chegava à rede interna.
 */
export function createChromiumRenderer(limites: RendererLimits): PdfRenderer {
  let navegador: Promise<Browser> | null = null;
  const semaforo = new Semaforo(limites.concurrency, limites.maxQueue);

  const obterNavegador = (): Promise<Browser> => {
    if (!navegador) {
      navegador = (limites.launch ? limites.launch() : chromium.launch({ executablePath: limites.executablePath, args: SEM_REDE })).then((b) => {
        b.on('disconnected', () => {
          navegador = null;
        });
        return b;
      });
      navegador.catch(() => {
        navegador = null;
      });
    }
    return navegador;
  };

  return {
    async render(html, opcoes) {
      const liberar = await semaforo.adquirir();
      // Qualquer falha antes do try/finally abaixo (navegador não sobe, newContext falha por falta de
      // memória ou navegador fechado) precisa devolver a vaga; senão o semáforo encolhe até travar tudo.
      let contexto: BrowserContext;
      try {
        const browser = await obterNavegador();
        contexto = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block', offline: true });
      } catch (erro) {
        liberar();
        throw erro;
      }
      let estourou = false;
      const relogio = setTimeout(() => {
        estourou = true;
        void contexto.close();
      }, limites.timeoutMs);
      try {
        await contexto.route('**/*', (rota) => rota.abort('blockedbyclient'));
        const pagina = await contexto.newPage();
        await pagina.setContent(html, { waitUntil: 'load', timeout: limites.timeoutMs });
        const pdf = await pagina.pdf({
          format: opcoes.format,
          landscape: opcoes.landscape,
          printBackground: opcoes.printBackground,
          scale: opcoes.scale,
          margin: opcoes.margin,
          preferCSSPageSize: true,
        });
        const pages = (await PDFDocument.load(pdf, { updateMetadata: false })).getPageCount();
        if (pages > limites.maxPages) {
          throw new ProblemError(422, 'too_many_pages', `O documento tem ${pages} páginas; o limite é ${limites.maxPages}.`, {
            pages,
            maxPages: limites.maxPages,
          });
        }
        return { pdf, pages };
      } catch (erro) {
        if (estourou) {
          throw new ProblemError(422, 'render_timeout', `A renderização passou de ${limites.timeoutMs / 1000} s.`);
        }
        if (/content area is empty|invalid print parameters/i.test((erro as Error).message)) {
          throw new ProblemError(422, 'invalid_margins', 'As margens não deixam espaço para o conteúdo na página.');
        }
        throw erro;
      } finally {
        clearTimeout(relogio);
        await contexto.close().catch(() => undefined);
        liberar();
      }
    },
    async close() {
      const atual = navegador;
      navegador = null;
      if (atual) await (await atual.catch(() => null))?.close();
    },
  };
}
