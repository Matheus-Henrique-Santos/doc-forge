import { parentPort } from 'node:worker_threads';
import { imagesToPdf, type ImageInput, type PageSize } from '../pdf/images.js';
import { ProblemError } from '../problem.js';
import { renderTemplate } from '../templates/engine.js';
import { logBindings, parseTraceparent } from '../tracing.js';

/** Trabalho pesado em CPU que sai da thread principal para não travar as outras requisições (nem o /health). */
export type Tarefa = (
  | { tipo: 'imagesToPdf'; imagens: ImageInput[]; pageSize: PageSize; margin: number }
  | { tipo: 'renderTemplate'; html: string; css: string; dados: unknown }
) & {
  /** Trecho W3C da tarefa (filho do pedido que a gerou), posto pelo pool. */
  traceparent?: string;
};

export type Resposta =
  | { pronto: true }
  | { ok: true; valor: unknown }
  | { ok: false; problema: { status: number; code: string; detail: string; extra: Record<string, unknown> } }
  | { ok: false; mensagem: string };

/** Entre threads o Buffer chega como Uint8Array: volta a ser Buffer sem copiar. */
const comoBuffer = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

async function executar(tarefa: Tarefa): Promise<{ valor: unknown; transferir: ArrayBuffer[] }> {
  switch (tarefa.tipo) {
    case 'imagesToPdf': {
      const imagens = tarefa.imagens.map((i) => ({ ...i, bytes: comoBuffer(i.bytes) }));
      const { pdf, pages } = await imagesToPdf(imagens, { pageSize: tarefa.pageSize, margin: tarefa.margin });
      // O Buffer de imagesToPdf é dono do ArrayBuffer inteiro (Buffer.from de um Uint8Array copia): vai por transferência.
      const proprio = pdf.byteOffset === 0 && pdf.byteLength === pdf.buffer.byteLength;
      const bytes = proprio ? new Uint8Array(pdf.buffer) : new Uint8Array(pdf);
      return { valor: { pdf: bytes, pages }, transferir: [bytes.buffer as ArrayBuffer] };
    }
    case 'renderTemplate':
      return { valor: renderTemplate(tarefa.html, tarefa.css, tarefa.dados), transferir: [] };
  }
}

/**
 * Erro inesperado: só a mensagem atravessa para a thread principal, então a pilha fica registrada aqui, numa linha
 * JSON no mesmo formato do pino (level 50 = error), com o trace_id do pedido. Nada dos dados do documento vai junto.
 */
function registrarFalha(tarefa: Tarefa, erro: unknown): void {
  const trecho = parseTraceparent(tarefa.traceparent);
  const err = erro instanceof Error ? { type: erro.name, message: erro.message, stack: erro.stack } : { message: String(erro) };
  process.stderr.write(
    JSON.stringify({ level: 50, time: Date.now(), ...(trecho ? logBindings(trecho) : {}), task: tarefa.tipo, err, msg: 'falha na thread de trabalho' }) + '\n',
  );
}

parentPort?.on('message', async (tarefa: Tarefa) => {
  let resposta: Resposta;
  let transferir: ArrayBuffer[] = [];
  try {
    const feito = await executar(tarefa);
    resposta = { ok: true, valor: feito.valor };
    transferir = feito.transferir;
  } catch (erro) {
    if (erro instanceof ProblemError) {
      resposta = { ok: false, problema: { status: erro.status, code: erro.code, detail: erro.detail, extra: erro.extra } };
    } else {
      resposta = { ok: false, mensagem: erro instanceof Error ? erro.message : String(erro) };
      registrarFalha(tarefa, erro);
    }
  }
  parentPort?.postMessage(resposta, transferir);
});

// Módulos carregados: o tempo-limite das tarefas só começa a contar daqui, sem incluir a partida da thread.
parentPort?.postMessage({ pronto: true } satisfies Resposta);
