import type { Browser } from 'playwright';
import { describe, expect, it } from 'vitest';
import { ProblemError } from '../src/problem.js';
import { createChromiumRenderer, type RenderOptions } from '../src/render/renderer.js';

const OPCOES: RenderOptions = {
  format: 'A4',
  landscape: false,
  printBackground: true,
  scale: 1,
  margin: { top: '0', right: '0', bottom: '0', left: '0' },
};

/** Navegador falso cujo newContext sempre falha (ex.: Chromium sem memória ou fechado no meio). */
function navegadorQueFalha(): Browser {
  return {
    on: () => undefined,
    newContext: async () => {
      throw new Error('Target page, context or browser has been closed');
    },
    close: async () => undefined,
  } as unknown as Browser;
}

describe('renderizador: vagas do semáforo', () => {
  it('falha em newContext devolve a vaga (não vira renderer_busy depois)', async () => {
    const renderer = createChromiumRenderer({ timeoutMs: 1000, maxPages: 1, concurrency: 1, maxQueue: 0, launch: async () => navegadorQueFalha() });
    for (let i = 0; i < 5; i++) {
      const erro = await renderer.render('<p>x</p>', OPCOES).catch((e: unknown) => e);
      expect(erro).not.toBeInstanceOf(ProblemError);
      expect((erro as Error).message).toContain('has been closed');
    }
  });

  it('falha ao subir o navegador também devolve a vaga e tenta subir de novo', async () => {
    let tentativas = 0;
    const renderer = createChromiumRenderer({
      timeoutMs: 1000,
      maxPages: 1,
      concurrency: 1,
      maxQueue: 0,
      launch: async () => {
        tentativas++;
        throw new Error('executável não encontrado');
      },
    });
    for (let i = 0; i < 3; i++) await expect(renderer.render('<p>x</p>', OPCOES)).rejects.toThrow('executável não encontrado');
    expect(tentativas).toBe(3);
  });
});
