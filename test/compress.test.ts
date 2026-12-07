import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { beforeAll, describe, expect, it } from 'vitest';
import { createGhostscriptCompressor } from '../src/pdf/compress.js';
import { pngRuidoso } from './support/png.js';

const temGhostscript = (() => {
  try {
    execFileSync('gs', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// No CI o Ghostscript é obrigatório (REQUIRE_GHOSTSCRIPT=1); localmente os testes que dependem dele são pulados.
if (process.env['REQUIRE_GHOSTSCRIPT'] === '1' && !temGhostscript) throw new Error('Ghostscript (gs) é obrigatório neste ambiente');

async function pdfComFoto(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const imagem = await doc.embedPng(pngRuidoso(1200, 1200));
  doc.addPage([595, 842]).drawImage(imagem, { x: 0, y: 121, width: 595, height: 595 });
  return Buffer.from(await doc.save());
}

async function pdfVazio(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  return Buffer.from(await doc.save({ useObjectStreams: true }));
}

describe('compressão com Ghostscript', () => {
  it.skipIf(!temGhostscript)('reduz um PDF com imagem pesada e o resultado continua legível', async () => {
    const original = await pdfComFoto();
    const r = await createGhostscriptCompressor({ binary: 'gs', timeoutMs: 60_000, concurrency: 2 }).compress(original, 'screen');
    expect(r.compressed).toBe(true);
    expect(r.bytesBefore).toBe(original.length);
    expect(r.bytesAfter).toBe(r.pdf.length);
    expect(r.bytesAfter).toBeLessThan(original.length / 2);
    expect((await PDFDocument.load(r.pdf)).getPageCount()).toBe(1);
  });

  it.skipIf(!temGhostscript)('PDF que não diminui volta igual ao original', async () => {
    const original = await pdfVazio();
    const r = await createGhostscriptCompressor({ binary: 'gs', timeoutMs: 60_000, concurrency: 2 }).compress(original, 'ebook');
    expect(r).toMatchObject({ compressed: false, bytesBefore: original.length, bytesAfter: original.length });
    expect(r.pdf.equals(original)).toBe(true);
  });
});

describe('compressão: falhas', () => {
  let lento: string;
  let quebrado: string;

  beforeAll(async () => {
    const pasta = await mkdtemp(join(tmpdir(), 'docforge-fake-gs-'));
    lento = join(pasta, 'gs-lento');
    quebrado = join(pasta, 'gs-quebrado');
    await writeFile(lento, '#!/bin/sh\nsleep 5\n');
    await writeFile(quebrado, '#!/bin/sh\necho "Error: /syntaxerror in --token--" >&2\nexit 1\n');
    await chmod(lento, 0o755);
    await chmod(quebrado, 0o755);
  });

  it('sem Ghostscript instalado → 503 compressor_unavailable', async () => {
    const c = createGhostscriptCompressor({ binary: '/nao/existe/gs', timeoutMs: 5_000, concurrency: 1 });
    await expect(c.compress(await pdfVazio(), 'ebook')).rejects.toMatchObject({ status: 503, code: 'compressor_unavailable' });
  });

  it('passou do tempo → 422 compress_timeout', async () => {
    const c = createGhostscriptCompressor({ binary: lento, timeoutMs: 1_000, concurrency: 1 });
    await expect(c.compress(await pdfVazio(), 'ebook')).rejects.toMatchObject({ status: 422, code: 'compress_timeout' });
  });

  it('erro do Ghostscript → 422 compress_failed com o motivo', async () => {
    const c = createGhostscriptCompressor({ binary: quebrado, timeoutMs: 5_000, concurrency: 1 });
    await expect(c.compress(await pdfVazio(), 'ebook')).rejects.toMatchObject({
      code: 'compress_failed',
      extra: { reason: 'Error: /syntaxerror in --token--' },
    });
  });

  it('acima da concorrência → 503 compressor_busy, e a vaga volta depois', async () => {
    const c = createGhostscriptCompressor({ binary: lento, timeoutMs: 1_000, concurrency: 1 });
    const primeiro = c.compress(await pdfVazio(), 'ebook').catch((e: unknown) => e);
    await expect(c.compress(await pdfVazio(), 'ebook')).rejects.toMatchObject({ status: 503, code: 'compressor_busy' });
    expect(await primeiro).toMatchObject({ code: 'compress_timeout' });
    await expect(c.compress(await pdfVazio(), 'ebook')).rejects.toMatchObject({ code: 'compress_timeout' });
  });
});
