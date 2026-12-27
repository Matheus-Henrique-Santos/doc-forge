import { Worker } from 'node:worker_threads';
import type { ImageInput, PageSize } from '../pdf/images.js';
import type { Metrics, WorkerStats } from '../metrics.js';
import { ProblemError } from '../problem.js';
import { childSpan, formatTraceparent, logBindings, type Logger, type Trace } from '../tracing.js';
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
  /** Cria as `threads` já na montagem do pool, em vez de no 1º pedido (padrão: sob demanda). */
  prewarm?: boolean;
  /** Tarefas por resultado, duração, threads ocupadas e fila em docforge_worker_*. */
  metrics?: Metrics;
  /** Tarefa interrompida (tempo, memória, thread que caiu) vira uma linha de aviso com o trace_id do pedido. */
  log?: Logger;
}

/** Rastreio do pedido que gerou a tarefa: a tarefa abre um trecho filho dele, que vai junto para a thread. */
export interface TaskContext {
  trace?: Trace | undefined;
}

export interface WorkerPool {
  /**
   * As imagens passam para a thread por transferência, sem cópia: depois da chamada os bytes de quem chamou ficam
   * vazios (ArrayBuffer desanexado) e não devem ser usados. Imagem que divide memória com outros Buffers é copiada antes.
   */
  imagesToPdf(imagens: ImageInput[], opcoes: { pageSize: PageSize; margin: number }, contexto?: TaskContext): Promise<{ pdf: Buffer; pages: number }>;
  renderTemplate(html: string, css: string, dados: unknown, contexto?: TaskContext): Promise<string>;
  /** Threads ocupadas/livres e tarefas esperando, para as métricas. */
  stats(): WorkerStats;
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
  /** Memória que vai junto da tarefa por transferência (postMessage com transferList), sem cópia. */
  transferir: ArrayBuffer[];
  trecho: Trace;
  desde: number;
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

/**
 * Prepara as imagens para irem à thread sem a cópia do postMessage. A imagem dona do ArrayBuffer inteiro vai como está,
 * por transferência. A que divide memória (Buffer pequeno do pool do Node, fatia de um buffer maior) é copiada uma vez
 * para um buffer próprio: transferir a memória dela desanexaria os outros Buffers do processo que vivem no mesmo bloco.
 * A mesma imagem repetida entra uma vez só na lista (transferir duas vezes o mesmo ArrayBuffer é DataCloneError).
 */
export function imagensParaTransferir(imagens: ImageInput[]): { imagens: ImageInput[]; transferir: ArrayBuffer[] } {
  const transferir = new Set<ArrayBuffer>();
  const saida = imagens.map((imagem) => {
    const bytes: unknown = imagem.bytes;
    // Entrada fora do formato segue como veio: a thread acusa o erro, com a pilha e o trace_id, como antes.
    if (!(bytes instanceof Uint8Array)) return imagem;
    const memoria = bytes.buffer;
    const dona = memoria instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === memoria.byteLength;
    if (dona) {
      transferir.add(memoria);
      return imagem;
    }
    const copia = new Uint8Array(bytes.byteLength);
    copia.set(bytes);
    transferir.add(copia.buffer);
    return { ...imagem, bytes: comoBuffer(copia) };
  });
  return { imagens: saida, transferir: [...transferir] };
}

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

  function entregar(t: Trabalhador, resultado: { valor: unknown } | { erro: Error }, avisar = true): void {
    const p = t.atual;
    if (!p) return;
    if (t.timer) clearTimeout(t.timer);
    t.atual = null;
    t.timer = null;
    try {
      registrar(p, 'erro' in resultado ? resultado.erro : null, avisar);
    } catch {
      // Métrica ou log com problema nunca deixa a tarefa sem resposta (nem o close() esperando para sempre).
    }
    if ('erro' in resultado) p.reject(resultado.erro);
    else p.resolve(resultado.valor);
    terminou();
  }

  /**
   * Conta a tarefa e, se ela foi interrompida (tempo, memória, thread que caiu), deixa aviso no log com o trace_id do
   * pedido. Erro de dados que a própria thread devolveu (422 de template, imagem inválida) não é aviso.
   */
  function registrar(p: Pendente, erro: Error | null, avisar = true): void {
    const resultado = erro === null ? 'ok' : erro instanceof ProblemError ? erro.code : 'error';
    opcoes.metrics?.workerTasks.inc({ task: p.tarefa.tipo, result: resultado });
    opcoes.metrics?.workerTaskDuration.observe({ task: p.tarefa.tipo }, (performance.now() - p.desde) / 1000);
    const interrompida =
      erro !== null &&
      (!(erro instanceof ProblemError) || erro.status >= 500 || erro.code === 'template_timeout' || erro.code === 'worker_out_of_memory');
    if (avisar && interrompida) {
      const campos = { ...logBindings(p.trecho), task: p.tarefa.tipo, result: resultado };
      // Erro do próprio worker (thread que caiu) leva a pilha; tempo e memória estourados são aviso.
      if (erro instanceof ProblemError) opcoes.log?.warn({ ...campos, detail: erro.message }, 'tarefa da thread de trabalho interrompida');
      else opcoes.log?.error({ ...campos, err: erro }, 'tarefa da thread de trabalho interrompida');
    }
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
      else {
        // Erro inesperado dentro da thread: a pilha vem junto e vai para o log com o trace_id da tarefa.
        const erro = Object.assign(new Error(r.mensagem), r.pilha ? { stack: r.pilha } : {});
        try {
          if (t.atual) opcoes.log?.error({ ...logBindings(t.atual.trecho), task: t.atual.tarefa.tipo, err: erro }, 'falha na thread de trabalho');
        } catch {
          // Logger com problema nunca deixa a tarefa sem resposta.
        }
        entregar(t, { erro }, false);
      }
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
      // Thread ociosa (ex.: pré-aquecida) que caiu ao carregar: sem tarefa para levar o erro, fica o aviso.
      if (!t.atual && codigo !== 0 && !fechando && todos.has(t)) opcoes.log?.warn({ code: codigo }, 'thread de trabalho ociosa saiu; outra sobe no próximo pedido');
      todos.delete(t);
      const i = livres.indexOf(t);
      if (i >= 0) livres.splice(i, 1);
      entregar(t, { erro: new Error(`a thread de trabalho saiu com código ${codigo}`) });
      bombear();
    });
    todos.add(t);
    return t;
  }

  // Threads criadas já no início (WORKER_PREWARM): o 1º pedido não paga a subida da thread e do código dela.
  if (opcoes.prewarm) {
    try {
      for (let i = 0; i < opcoes.threads; i++) livres.push(criar());
    } catch (erro) {
      opcoes.log?.warn({ err: erro }, 'não foi possível pré-aquecer as threads de trabalho; elas sobem no 1º pedido');
    }
    for (const t of livres) t.worker.unref();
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
    try {
      t.worker.postMessage(p.tarefa, p.transferir);
    } catch (erro) {
      // Mensagem que não pôde ser enviada (ex.: memória já desanexada): a tarefa falha e a thread segue livre.
      entregar(t, { erro: erro instanceof Error ? erro : new Error(String(erro)) });
      if (todos.has(t)) {
        livres.push(t);
        bombear();
      }
    }
  }

  function bombear(): void {
    while (fila.length > 0 && (livres.length > 0 || todos.size < opcoes.threads)) despachar(fila.shift()!);
    for (const t of livres) t.worker.unref();
  }

  function executar<T>(
    tarefa: Tarefa,
    contexto: TaskContext | undefined,
    timeoutMs: number | null = null,
    aoEstourar: (() => ProblemError) | null = null,
    transferir: ArrayBuffer[] = [],
  ): Promise<T> {
    if (fechando) return Promise.reject(new ProblemError(503, 'shutting_down', 'O serviço está reiniciando. Tente de novo em instantes.', { retryAfterSeconds: 5 }));
    const ocupadas = todos.size - livres.length;
    if (livres.length === 0 && todos.size >= opcoes.threads && fila.length >= opcoes.maxQueue) {
      opcoes.metrics?.workerTasks.inc({ task: tarefa.tipo, result: 'workers_busy' });
      return Promise.reject(
        new ProblemError(503, 'workers_busy', `Muitos documentos sendo processados agora (${ocupadas} em andamento). Tente de novo em instantes.`, {
          retryAfterSeconds: 2,
        }),
      );
    }
    abertas++;
    // A thread recebe o trecho da tarefa: o que ela registrar no log sai com o mesmo trace_id do pedido.
    const trecho = childSpan(contexto?.trace ?? null);
    const mensagem: Tarefa = { ...tarefa, traceparent: formatTraceparent(trecho) };
    return new Promise<T>((resolve, reject) => {
      const p: Pendente = {
        tarefa: mensagem,
        transferir,
        trecho,
        desde: performance.now(),
        timeoutMs,
        aoEstourar,
        resolve: resolve as (v: unknown) => void,
        reject,
        espera: null,
      };
      fila.push(p);
      bombear();
      if (!fila.includes(p)) return;
      // Esperou demais por uma thread: sai da fila sem nunca ocupar uma, e o cliente tenta de novo depois.
      p.espera = setTimeout(() => {
        const i = fila.indexOf(p);
        if (i < 0) return;
        fila.splice(i, 1);
        p.espera = null;
        const erro = new ProblemError(503, 'workers_busy', `Nenhuma thread de trabalho ficou livre em ${(queueTimeoutMs / 1000).toLocaleString('pt-BR')} s. Tente de novo em instantes.`, {
          retryAfterSeconds: 2,
          queueTimeoutMs,
        });
        try {
          registrar(p, erro, false); // esperar demais na fila é lotação (503), não tarefa interrompida
        } catch {
          // idem entregar()
        }
        p.reject(erro);
        terminou();
      }, queueTimeoutMs);
      p.espera.unref();
    });
  }

  return {
    async imagesToPdf(imagens, { pageSize, margin }, contexto) {
      const entrada = imagensParaTransferir(imagens);
      const r = await executar<{ pdf: Uint8Array; pages: number }>(
        { tipo: 'imagesToPdf', imagens: entrada.imagens, pageSize, margin },
        contexto,
        null,
        null,
        entrada.transferir,
      );
      return { pdf: comoBuffer(r.pdf), pages: r.pages };
    },
    renderTemplate(html, css, dados, contexto) {
      const limite = opcoes.templateTimeoutMs;
      return executar<string>({ tipo: 'renderTemplate', html, css, dados }, contexto, limite, () =>
        new ProblemError(
          422,
          'template_timeout',
          `Aplicar o template aos dados passou de ${(limite / 1000).toLocaleString('pt-BR')} s. Confira blocos {{#each}} aninhados sobre listas grandes.`,
          { timeoutMs: limite },
        ),
      );
    },
    stats() {
      const ocupadas = [...todos].filter((t) => t.atual !== null).length;
      return { busy: ocupadas, idle: livres.length, queued: fila.length, max: opcoes.threads };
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
