import { parentPort } from 'node:worker_threads';
import { imagesToPdf, type ImageInput, type PageSize } from '../pdf/images.js';
import { ProblemError } from '../problem.js';
import { renderTemplate } from '../templates/engine.js';

/** Trabalho pesado em CPU que sai da thread principal para não travar as outras requisições (nem o /health). */
export type Tarefa =
  | { tipo: 'imagesToPdf'; imagens: ImageInput[]; pageSize: PageSize; margin: number }
  | { tipo: 'renderTemplate'; html: string; css: string; dados: unknown };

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

parentPort?.on('message', async (tarefa: Tarefa) => {
  let resposta: Resposta;
  let transferir: ArrayBuffer[] = [];
  try {
    const feito = await executar(tarefa);
    resposta = { ok: true, valor: feito.valor };
    transferir = feito.transferir;
  } catch (erro) {
    resposta =
      erro instanceof ProblemError
        ? { ok: false, problema: { status: erro.status, code: erro.code, detail: erro.detail, extra: erro.extra } }
        : { ok: false, mensagem: erro instanceof Error ? erro.message : String(erro) };
  }
  parentPort?.postMessage(resposta, transferir);
});

// Módulos carregados: o tempo-limite das tarefas só começa a contar daqui, sem incluir a partida da thread.
parentPort?.postMessage({ pronto: true } satisfies Resposta);
