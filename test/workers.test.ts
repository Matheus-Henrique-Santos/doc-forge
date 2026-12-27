import { setImmediate as imediato, setTimeout as espera } from 'node:timers/promises';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import { createMetrics } from '../src/metrics.js';
import { ProblemError } from '../src/problem.js';
import type { Logger } from '../src/tracing.js';
import { createWorkerPool, imagensParaTransferir, type WorkerPool } from '../src/workers/pool.js';
import { pngLiso } from './support/png.js';

const abertos: WorkerPool[] = [];
function pool(opcoes: Partial<Parameters<typeof createWorkerPool>[0]> = {}): WorkerPool {
  const p = createWorkerPool({ threads: 2, maxQueue: 10, templateTimeoutMs: 2000, ...opcoes });
  abertos.push(p);
  return p;
}
afterEach(async () => {
  await Promise.all(abertos.splice(0).map((p) => p.close()));
});

/**
 * Enquanto o trabalho roda, a thread principal atende "sondas" que, como uma requisição ao /health, precisam de várias
 * voltas do laço de eventos. Devolve a sonda mais lenta e a fração do tempo em que a thread principal ficou ocupada.
 * Convertendo na própria thread (como antes), a pior sonda de um PNG de 35 MP passava de 1,5 s e a ocupação de 90%.
 */
async function sondar<T>(trabalho: () => Promise<T>): Promise<{ resultado: T; piorSondaMs: number; ocupacao: number }> {
  await espera(20);
  const antes = performance.eventLoopUtilization();
  let fim = false;
  let pior = 0;
  const tarefa = trabalho().finally(() => {
    fim = true;
  });
  while (!fim) {
    const inicio = performance.now();
    for (let i = 0; i < 5; i++) {
      await imediato();
      await espera(1);
    }
    pior = Math.max(pior, performance.now() - inicio);
  }
  const resultado = await tarefa;
  return { resultado, piorSondaMs: pior, ocupacao: performance.eventLoopUtilization(antes).utilization };
}

/** {{#each}} triplo sobre 1.000 itens = 1 bilhão de voltas: nunca termina a tempo. */
const LACO = '{{#each l}}{{#each @root.l}}{{#each @root.l}}{{this}}{{/each}}{{/each}}{{/each}}';
const mil = { l: Array.from({ length: 1000 }, (_, i) => i) };

describe('threads de trabalho', () => {
  it('WORKER_PREWARM: as threads já existem antes do 1º pedido; sem ele, sobem sob demanda', async () => {
    const quente = pool({ prewarm: true });
    expect(quente.stats()).toMatchObject({ busy: 0, idle: 2, max: 2 });
    expect(await quente.renderTemplate('<p>{{nome}}</p>', '', { nome: 'Ana' })).toContain('Ana');
    expect(quente.stats()).toMatchObject({ busy: 0, idle: 2 }); // nenhuma thread a mais

    const frio = pool();
    expect(frio.stats()).toMatchObject({ busy: 0, idle: 0 });
  });

  it('PNG de 35 MP vira PDF sem travar a thread principal', async () => {
    const p = pool();
    const imagem = { bytes: pngLiso(7000, 5000), type: 'image/png' as const, label: 'A digitalização' };
    const { resultado, piorSondaMs, ocupacao } = await sondar(() => p.imagesToPdf([imagem], { pageSize: 'A4', margin: 0 }));
    expect(resultado.pages).toBe(1);
    expect(Buffer.isBuffer(resultado.pdf)).toBe(true);
    expect((await PDFDocument.load(resultado.pdf)).getPageCount()).toBe(1);
    expect(piorSondaMs).toBeLessThan(200);
    expect(ocupacao).toBeLessThan(0.5);
  });

  it('erro de domínio volta como ProblemError com código e detalhes', async () => {
    const p = pool();
    const quebrado = { bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), type: 'image/png' as const, label: 'A foto' };
    await expect(p.imagesToPdf([quebrado], { pageSize: 'fit', margin: 0 })).rejects.toMatchObject({ status: 422, code: 'invalid_image' });
    const erro = await p.renderTemplate('<p>{{nome}}</p>', '', {}).catch((e: unknown) => e);
    expect(erro).toBeInstanceOf(ProblemError);
    expect(erro).toMatchObject({ status: 422, code: 'missing_variable', extra: { variable: 'nome' } });
    expect(await p.renderTemplate('<p>{{money v}}</p>', 'p{color:red}', { v: 1234 })).toMatch(/^<style>p{color:red}<\/style>\n<p>R\$\s12,34<\/p>$/);
  });

  it('template em laço estoura o tempo, a thread é encerrada e a próxima tarefa roda', async () => {
    const p = pool({ threads: 1, templateTimeoutMs: 200 });
    const inicio = performance.now();
    const { resultado: erro, piorSondaMs } = await sondar(() => p.renderTemplate(LACO, '', mil).catch((e: unknown) => e));
    expect(erro).toMatchObject({ status: 422, code: 'template_timeout', extra: { timeoutMs: 200 } });
    // Inclui a partida da thread a partir do .ts; o tempo-limite em si só conta depois dela.
    expect(performance.now() - inicio).toBeLessThan(3000);
    expect(piorSondaMs).toBeLessThan(200);
    expect(await p.renderTemplate('<b>{{upper x}}</b>', '', { x: 'ok' })).toBe('<b>OK</b>');
  });

  it('tarefa na fila atrás de um laço roda depois que ele é cortado', async () => {
    const p = pool({ threads: 1, templateTimeoutMs: 300 });
    const laco = p.renderTemplate(LACO, '', mil).catch((e: unknown) => e);
    const depois = p.renderTemplate('{{a}}', '', { a: 'depois' });
    expect(await laco).toMatchObject({ code: 'template_timeout' });
    expect(await depois).toBe('depois');
  });

  it('fila cheia → 503 workers_busy com retryAfterSeconds', async () => {
    const p = pool({ threads: 1, maxQueue: 1, templateTimeoutMs: 300 });
    const rodando = p.renderTemplate(LACO, '', mil).catch((e: unknown) => e);
    const naFila = p.renderTemplate('{{a}}', '', { a: 1 });
    await expect(p.renderTemplate('{{a}}', '', { a: 2 })).rejects.toMatchObject({ status: 503, code: 'workers_busy', extra: { retryAfterSeconds: 2 } });
    expect(await rodando).toMatchObject({ code: 'template_timeout' });
    expect(await naFila).toBe('1');
  });

  it('tarefa que estoura o heap da thread volta 422 worker_out_of_memory e a próxima roda numa thread nova', async () => {
    const p = pool({ threads: 1, maxMemoryMb: 64, templateTimeoutMs: 30_000 });
    // 2.000 × 2.000 = 4 milhões de pedaços de texto: muito além de 64 MB de heap, e bem antes do tempo-limite.
    const gigante = '{{#each l}}{{#each @root.l}}{{this}}-xxxxxxxxxxxxxxxx{{/each}}{{/each}}';
    const dados = { l: Array.from({ length: 2000 }, (_, i) => i) };
    const estouro = p.renderTemplate(gigante, '', dados).catch((e: unknown) => e);
    // Na fila atrás da que vai morrer: roda na thread que substitui a perdida.
    const depois = p.renderTemplate('{{a}}', '', { a: 'depois' });
    const erro = await estouro;
    expect(await depois).toBe('depois');
    expect(erro).toBeInstanceOf(ProblemError);
    expect(erro).toMatchObject({ status: 422, code: 'worker_out_of_memory', extra: { maxMemoryMb: 64 } });
    expect(await p.renderTemplate('<b>{{upper x}}</b>', '', { x: 'ok' })).toBe('<b>OK</b>');
  });

  it('tarefa que espera thread livre além do prazo sai da fila com 503 e nunca chega a rodar', async () => {
    const p = pool({ threads: 1, templateTimeoutMs: 1500, queueTimeoutMs: 200 });
    const rodando = p.renderTemplate(LACO, '', mil).catch((e: unknown) => e);
    const inicio = performance.now();
    const erro = await p.renderTemplate('{{a}}', '', { a: 1 }).catch((e: unknown) => e);
    expect(performance.now() - inicio).toBeLessThan(1000);
    expect(erro).toMatchObject({ status: 503, code: 'workers_busy', extra: { retryAfterSeconds: 2, queueTimeoutMs: 200 } });
    expect(await rodando).toMatchObject({ code: 'template_timeout' });
    // A que saiu por prazo não ocupou a thread: a próxima roda logo depois do laço.
    expect(await p.renderTemplate('{{a}}', '', { a: 'livre' })).toBe('livre');
  });

  it('close() recusa tarefas novas na hora e espera as que estão rodando ou na fila', async () => {
    const p = createWorkerPool({ threads: 2, maxQueue: 10, templateTimeoutMs: 2000 });
    const imagem = { bytes: pngLiso(4000, 3000), type: 'image/png' as const, label: 'A foto' };
    let terminou = false;
    const conversao = p.imagesToPdf([imagem], { pageSize: 'fit', margin: 0 }).then((r) => {
      terminou = true;
      return r;
    });
    const naFila = p.renderTemplate('{{a}}', '', { a: 'na fila' });
    await new Promise((r) => setTimeout(r, 20));
    const fechando = p.close();
    await expect(p.renderTemplate('{{a}}', '', { a: 1 })).rejects.toMatchObject({ status: 503, code: 'shutting_down' });
    await fechando;
    expect(terminou).toBe(true);
    expect(await naFila).toBe('na fila');
    expect((await conversao).pages).toBe(1);
  });
});

describe('rastreio e métricas das threads', () => {
  const PAI = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', sampled: true };

  function registrador() {
    const linhas: Array<Record<string, unknown>> = [];
    const gravar = (level: string) => (obj: object, msg: string) => linhas.push({ level, ...obj, msg });
    const log: Logger = { info: gravar('info'), warn: gravar('warn'), error: gravar('error'), child: () => log };
    return { linhas, log };
  }

  it('erro inesperado dentro da thread vai para o log com a pilha e o trace_id do pedido', async () => {
    const { linhas, log } = registrador();
    const p = pool({ log });
    // bytes ausente: TypeError dentro da thread, não um erro de dados previsto.
    const imagem = { bytes: undefined as unknown as Buffer, type: 'image/png' as const, label: 'quebrada' };
    const erro = await p.imagesToPdf([imagem], { pageSize: 'A4', margin: 0 }, { trace: PAI }).catch((e: unknown) => e);
    expect(erro).not.toBeInstanceOf(ProblemError);
    // A pilha da thread chega na thread principal (o "erro não tratado" do app a registra também).
    expect((erro as Error).stack).toContain('tarefas.ts');
    expect(linhas).toHaveLength(1);
    expect(linhas[0]).toMatchObject({ level: 'error', msg: 'falha na thread de trabalho', trace_id: PAI.traceId, task: 'imagesToPdf' });
    expect(linhas[0]!['span_id']).toMatch(/^[0-9a-f]{16}$/);
    expect(linhas[0]!['span_id']).not.toBe(PAI.spanId);
    expect(String((linhas[0]!['err'] as Error).stack)).toContain('TypeError');
    // A thread segue servindo.
    expect(await p.renderTemplate('{{a}}', '', { a: 'ok' })).toBe('ok');
  });

  it('logger que lança não deixa a tarefa sem resposta nem trava o close()', async () => {
    const explode = () => {
      throw new Error('logger quebrado');
    };
    const log: Logger = { info: explode, warn: explode, error: explode, child: () => log };
    const p = createWorkerPool({ threads: 1, maxQueue: 10, templateTimeoutMs: 200, log });
    await expect(p.renderTemplate(LACO, '', mil)).rejects.toMatchObject({ code: 'template_timeout' });
    // Erro inesperado dentro da thread (o log dele também lança).
    const quebrada = { bytes: undefined as unknown as Buffer, type: 'image/png' as const, label: 'quebrada' };
    await expect(p.imagesToPdf([quebrada], { pageSize: 'A4', margin: 0 })).rejects.toThrow();
    await p.close();
  });

  it('template cortado pelo tempo vira aviso com o trace_id e conta na métrica', async () => {
    const { linhas, log } = registrador();
    const metrics = createMetrics();
    const p = pool({ templateTimeoutMs: 200, metrics, log });
    await expect(p.renderTemplate(LACO, '', mil, { trace: PAI })).rejects.toMatchObject({ code: 'template_timeout' });
    expect(await p.renderTemplate('{{a}}', '', { a: 'ok' }, { trace: PAI })).toBe('ok');
    expect(linhas).toHaveLength(1);
    expect(linhas[0]).toMatchObject({ level: 'warn', trace_id: PAI.traceId, task: 'renderTemplate', result: 'template_timeout' });
    const corpo = await metrics.registry.metrics();
    expect(corpo).toMatch(/^docforge_worker_tasks_total\{task="renderTemplate",result="template_timeout"\} 1/m);
    expect(corpo).toMatch(/^docforge_worker_tasks_total\{task="renderTemplate",result="ok"\} 1/m);
    expect(corpo).toMatch(/^docforge_worker_task_duration_seconds_count\{task="renderTemplate"\} 2/m);
  });

  it('erro de dados da thread conta pelo code e não vira aviso', async () => {
    const { linhas, log } = registrador();
    const metrics = createMetrics();
    const p = pool({ metrics, log });
    await expect(p.renderTemplate('{{falta}}', '', {})).rejects.toMatchObject({ code: 'missing_variable' });
    expect(linhas).toHaveLength(0);
    expect(await metrics.registry.metrics()).toMatch(/^docforge_worker_tasks_total\{task="renderTemplate",result="missing_variable"\} 1/m);
  });

  it('stats mostra threads ocupadas e tarefas na fila', async () => {
    const p = pool({ threads: 1, templateTimeoutMs: 300 });
    expect(p.stats()).toEqual({ busy: 0, idle: 0, queued: 0, max: 1 });
    const laco = p.renderTemplate(LACO, '', mil).catch(() => undefined);
    const naFila = p.renderTemplate('{{a}}', '', { a: 1 });
    expect(p.stats()).toMatchObject({ busy: 1, queued: 1 });
    await laco;
    await naFila;
    await espera(20);
    expect(p.stats()).toMatchObject({ busy: 0, queued: 0 });
  });
});

describe('imagens vão para a thread sem cópia', () => {
  /** PNG num ArrayBuffer só dele, como o que o storage devolve para arquivos maiores que um bloco do pool do Node. */
  const dona = (largura: number, altura: number): Buffer => {
    const png = pngLiso(largura, altura);
    const propria = new Uint8Array(png.byteLength);
    propria.set(png);
    return Buffer.from(propria.buffer);
  };
  const opcoes = { pageSize: 'fit' as const, margin: 0 };

  it('imagem dona do buffer vai por transferência: quem chamou fica com os bytes vazios', async () => {
    const p = pool();
    const bytes = dona(400, 300);
    expect(bytes.byteLength).toBeGreaterThan(0);
    const { pdf, pages } = await p.imagesToPdf([{ bytes, type: 'image/png', label: 'A foto' }], opcoes);
    expect(pages).toBe(1);
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);
    expect(bytes.byteLength).toBe(0); // desanexado: a memória foi para a thread, não copiada
    expect(bytes.buffer.byteLength).toBe(0);
  });

  it('Buffer pequeno do pool do Node é copiado: os vizinhos no mesmo bloco ficam intactos', async () => {
    const p = pool();
    const pequena = Buffer.from(pngLiso(2, 2)); // < 4 KB: mora num bloco compartilhado do pool
    const vizinho = Buffer.from('vizinho intacto');
    expect(pequena.buffer).toBe(vizinho.buffer); // mesmo bloco de memória
    const tamanho = pequena.byteLength;
    expect((await p.imagesToPdf([{ bytes: pequena, type: 'image/png', label: 'O ícone' }], opcoes)).pages).toBe(1);
    expect(vizinho.toString()).toBe('vizinho intacto');
    expect(pequena.byteLength).toBe(tamanho);
    expect(pequena.buffer.byteLength).toBeGreaterThan(0);
  });

  it('fatia de um buffer maior é copiada e o buffer de origem segue inteiro', () => {
    const origem = Buffer.concat([Buffer.alloc(16, 1), dona(10, 10), Buffer.alloc(16, 2)]);
    const fatia = origem.subarray(16, origem.byteLength - 16);
    const { imagens, transferir } = imagensParaTransferir([{ bytes: fatia, type: 'image/png', label: 'A fatia' }]);
    expect(transferir).toHaveLength(1);
    expect(transferir[0]).not.toBe(origem.buffer);
    expect(imagens[0]!.bytes.equals(fatia)).toBe(true);
    expect(imagens[0]!.bytes.buffer).toBe(transferir[0]);
  });

  it('a mesma imagem duas vezes no pedido vira 2 páginas, sem erro de transferência repetida', async () => {
    const p = pool();
    const imagem = { bytes: dona(60, 40), type: 'image/png' as const, label: 'A foto' };
    expect(imagensParaTransferir([imagem, imagem]).transferir).toHaveLength(1);
    expect((await p.imagesToPdf([imagem, imagem], opcoes)).pages).toBe(2);
  });

  it('imagem já entregue a outra tarefa: o pedido falha e a thread segue atendendo', async () => {
    const p = pool({ threads: 1 });
    const imagem = { bytes: dona(60, 40), type: 'image/png' as const, label: 'A foto' };
    await p.imagesToPdf([imagem], opcoes);
    await expect(p.imagesToPdf([imagem], opcoes)).rejects.toThrow();
    expect(p.stats()).toMatchObject({ busy: 0, queued: 0 });
    expect(await p.renderTemplate('{{a}}', '', { a: 'ok' })).toBe('ok');
  });
});
