import { Worker } from 'node:worker_threads';
import type { ImageInput, PageSize } from '../pdf/images.js';
import { ProblemError } from '../problem.js';
import type { Resposta, Tarefa } from './tarefas.js';

export interface WorkerPoolOptions {
  /** Threads no máximo (criadas sob demanda; as ociosas não seguram o processo). */
  threads: number;
  /** Tarefas esperando além das que estão rodando; passou disso → 503 workers_busy. */
  maxQueue: number;
  /** Tempo máximo para aplicar um template; estourou → a thread é encerrada e o pedido recebe template_timeout. */
  templateTimeoutMs: number;
  /** Teto do heap de cada thread (MB). Estourou → a thread morre, é trocada, e a tarefa recebe 422 worker_out_of_memory. */
  maxMemoryMb?: number;
  /** Tempo máximo esperando uma thread livre; passou disso → a tarefa sai da fila com 503 workers_busy. */
  queueTimeoutMs?: number;
}

export interface WorkerPool {
  imagesToPdf(imagens: ImageInput[], opcoes: { pageSize: PageSize; margin: number }): Promise<{ pdf: Buffer; pages: number }>;
  renderTemplate(html: string, css: string, dados: unknown): Promise<string>;
  /** Para de aceitar tarefas, espera as que estão na fila e rodando e encerra as threads. */
  close(): Promise<void>;
}

/**
 * Rodando do código-fonte (testes com Vitest) a entrada é o .ts: o Node remove os tipos e um gancho de resolução
 * acha o .ts dos imports escritos com .js. Do build (dist/), é o .js compilado, sem nada disso.
 */
const DO_FONTE = import.meta.url.endsWith('.ts');
const ENTRADA = new URL(DO_FONTE ? './tarefas.ts' : './tarefas.js', import.meta.url);
const GANCHO_TS = `import { registerHooks } from 'node:module';
registerHooks({ resolve(especificador, contexto, proximo) {
  try { return proximo(especificador, contexto); } catch (erro) {
    if (erro?.code !== 'ERR_MODULE_NOT_FOUND' || !/^\\.\\.?\\/.*\\.js$/.test(especificador)) throw erro;
    return proximo(especificador.slice(0, -3) + '.ts', contexto);
  }
} });`;
const EXEC_ARGV = DO_FONTE
  ? ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', `data:text/javascript,${encodeURIComponent(GANCHO_TS)}`]
  : [];

interface Pendente {
  tarefa: Tarefa;
  timeoutMs: number | null;
  aoEstourar: (() => ProblemError) | null;
  resolve: (valor: unknown) => void;
  reject: (erro: Error) => void;
  /** Prazo de espera na fila; desligado quando a tarefa ganha uma thread. */
  espera: NodeJS.Timeout | null;
}

interface Trabalhador {
  worker: Worker;
  atual: Pendente | null;
  timer: NodeJS.Timeout | null;
  pronto: boolean;
}

const comoBuffer = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export function createWorkerPool(opcoes: WorkerPoolOptions): WorkerPool {
  const maxMemoryMb = opcoes.maxMemoryMb ?? 512;
  const queueTimeoutMs = opcoes.queueTimeoutMs ?? 30_000;
  const todos = new Set<Trabalhador>();
  const livres: Trabalhador[] = [];
  const fila: Pendente[] = [];
  let abertas = 0;
  let fechando = false;
  const aoEsvaziar: Array<() => void> = [];

  function terminou(): void {
    abertas--;
    if (abertas === 0) for (const avisar of aoEsvaziar.splice(0)) avisar();
  }

  function entregar(t: Trabalhador, resultado: { valor: unknown } | { erro: Error }): void {
    const p = t.atual;
    if (!p) return;
    if (t.timer) clearTimeout(t.timer);
    t.atual = null;
    t.timer = null;
    if ('erro' in resultado) p.reject(resultado.erro);
    else p.resolve(resultado.valor);
    terminou();
  }

  function criar(): Trabalhador {
    const worker = new Worker(ENTRADA, { execArgv: EXEC_ARGV, resourceLimits: { maxOldGenerationSizeMb: maxMemoryMb } });
    const t: Trabalhador = { worker, atual: null, timer: null, pronto: false };
    worker.on('message', (r: Resposta) => {
      if ('pronto' in r) {
        t.pronto = true;
        if (t.atual) iniciar(t, t.atual);
        return;
      }
      if (r.ok) entregar(t, { valor: r.valor });
      else if ('problema' in r) entregar(t, { erro: new ProblemError(r.problema.status, r.problema.code, r.problema.detail, r.problema.extra) });
      else entregar(t, { erro: new Error(r.mensagem) });
      if (todos.has(t)) {
        livres.push(t);
        bombear();
      }
    });
    // Sem memória a thread não volta: o 'exit' que vem em seguida a tira do conjunto e a fila segue numa nova.
    worker.on('error', (erro: NodeJS.ErrnoException) =>
      entregar(t, {
        erro:
          erro.code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? new ProblemError(
                422,
                'worker_out_of_memory',
                `Processar o documento precisou de mais de ${maxMemoryMb} MB de memória. Envie menos dados ou divida o pedido.`,
                { maxMemoryMb },
              )
            : erro,
      }),
    );
    // Resposta que não pôde ser lida: a tarefa falha, e a thread continua servindo as próximas.
    worker.on('messageerror', (erro) => {
      entregar(t, { erro });
      if (todos.has(t)) {
        livres.push(t);
        bombear();
      }
    });
    worker.on('exit', (codigo) => {
      todos.delete(t);
      const i = livres.indexOf(t);
      if (i >= 0) livres.splice(i, 1);
      entregar(t, { erro: new Error(`a thread de trabalho saiu com código ${codigo}`) });
      bombear();
    });
    todos.add(t);
    return t;
  }

  function despachar(p: Pendente): void {
    if (p.espera) clearTimeout(p.espera);
    p.espera = null;
    let t: Trabalhador;
    try {
      t = livres.pop() ?? criar();
    } catch (erro) {
      // Thread que nem chegou a ser criada: a tarefa já saiu da fila e não pode ficar sem resposta.
      p.reject(erro instanceof Error ? erro : new Error(String(erro)));
      terminou();
      return;
    }
    t.atual = p;
    t.worker.ref();
    if (t.pronto) iniciar(t, p);
  }

  function iniciar(t: Trabalhador, p: Pendente): void {
    if (p.timeoutMs !== null && p.aoEstourar) {
      const estourou = p.aoEstourar;
      t.timer = setTimeout(() => {
        // A thread pode estar num laço sem fim: só encerrá-la libera a CPU. A fila segue numa thread nova.
        todos.delete(t);
        entregar(t, { erro: estourou() });
        void t.worker.terminate();
        bombear();
      }, p.timeoutMs);
    }
    t.worker.postMessage(p.tarefa);
  }

  function bombear(): void {
    while (fila.length > 0 && (livres.length > 0 || todos.size < opcoes.threads)) despachar(fila.shift()!);
    for (const t of livres) t.worker.unref();
  }

  function executar<T>(tarefa: Tarefa, timeoutMs: number | null = null, aoEstourar: (() => ProblemError) | null = null): Promise<T> {
    if (fechando) return Promise.reject(new ProblemError(503, 'shutting_down', 'O serviço está reiniciando. Tente de novo em instantes.', { retryAfterSeconds: 5 }));
    const ocupadas = todos.size - livres.length;
    if (livres.length === 0 && todos.size >= opcoes.threads && fila.length >= opcoes.maxQueue) {
      return Promise.reject(
        new ProblemError(503, 'workers_busy', `Muitos documentos sendo processados agora (${ocupadas} em andamento). Tente de novo em instantes.`, {
          retryAfterSeconds: 2,
        }),
      );
    }
    abertas++;
    return new Promise<T>((resolve, reject) => {
      const p: Pendente = { tarefa, timeoutMs, aoEstourar, resolve: resolve as (v: unknown) => void, reject, espera: null };
      fila.push(p);
      bombear();
      if (!fila.includes(p)) return;
      // Esperou demais por uma thread: sai da fila sem nunca ocupar uma, e o cliente tenta de novo depois.
      p.espera = setTimeout(() => {
        const i = fila.indexOf(p);
        if (i < 0) return;
        fila.splice(i, 1);
        p.espera = null;
        p.reject(
          new ProblemError(503, 'workers_busy', `Nenhuma thread de trabalho ficou livre em ${(queueTimeoutMs / 1000).toLocaleString('pt-BR')} s. Tente de novo em instantes.`, {
            retryAfterSeconds: 2,
            queueTimeoutMs,
          }),
        );
        terminou();
      }, queueTimeoutMs);
      p.espera.unref();
    });
  }

  return {
    async imagesToPdf(imagens, { pageSize, margin }) {
      const r = await executar<{ pdf: Uint8Array; pages: number }>({ tipo: 'imagesToPdf', imagens, pageSize, margin });
      return { pdf: comoBuffer(r.pdf), pages: r.pages };
    },
    renderTemplate(html, css, dados) {
      const limite = opcoes.templateTimeoutMs;
      return executar<string>({ tipo: 'renderTemplate', html, css, dados }, limite, () =>
        new ProblemError(
          422,
          'template_timeout',
          `Aplicar o template aos dados passou de ${(limite / 1000).toLocaleString('pt-BR')} s. Confira blocos {{#each}} aninhados sobre listas grandes.`,
          { timeoutMs: limite },
        ),
      );
    },
    async close() {
      fechando = true;
      if (abertas > 0) await new Promise<void>((r) => aoEsvaziar.push(r));
      await Promise.all([...todos].map((t) => t.worker.terminate()));
      todos.clear();
      livres.length = 0;
    },
  };
}
