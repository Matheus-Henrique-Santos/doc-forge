import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProblemError } from '../problem.js';

export type CompressQuality = 'screen' | 'ebook' | 'printer';

export interface CompressorOptions {
  /** Executável do Ghostscript (padrão "gs"). */
  binary: string;
  timeoutMs: number;
  concurrency: number;
}

export interface CompressResult {
  pdf: Buffer;
  compressed: boolean;
  bytesBefore: number;
  bytesAfter: number;
}

export interface PdfCompressor {
  compress(pdf: Buffer, quality: CompressQuality): Promise<CompressResult>;
}

function executar(binario: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    // execFile sem shell: nenhum argumento é interpretado; o PDF vai por arquivo temporário.
    execFile(binario, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (erro, _out, stderr) => {
      if (!erro) return resolve();
      const e = erro as NodeJS.ErrnoException & { killed?: boolean };
      if (e.code === 'ENOENT') {
        return reject(new ProblemError(503, 'compressor_unavailable', 'O compressor de PDF (Ghostscript) não está instalado neste servidor.'));
      }
      if (e.killed) {
        return reject(new ProblemError(422, 'compress_timeout', `A compressão passou de ${Math.round(timeoutMs / 1000)} s.`));
      }
      reject(new ProblemError(422, 'compress_failed', 'O Ghostscript não conseguiu processar este PDF.', { reason: String(stderr).trim().slice(0, 300) }));
    });
  });
}

/**
 * Comprime com o Ghostscript (pdfwrite), reamostrando imagens conforme a qualidade:
 * screen ≈ 72 dpi, ebook ≈ 150 dpi, printer ≈ 300 dpi. -dSAFER impede o PDF de ler ou
 * escrever arquivos do servidor. Se o resultado não ficar menor, devolve o original.
 */
export function createGhostscriptCompressor(opcoes: CompressorOptions): PdfCompressor {
  let emUso = 0;
  return {
    async compress(pdf, quality) {
      if (emUso >= opcoes.concurrency) {
        throw new ProblemError(503, 'compressor_busy', 'Muitos PDFs sendo comprimidos agora. Tente de novo em instantes.', { retryAfterSeconds: 5 });
      }
      emUso++;
      let pasta: string | null = null;
      try {
        pasta = await mkdtemp(join(tmpdir(), 'docforge-gs-'));
        const entrada = join(pasta, 'entrada.pdf');
        const saida = join(pasta, 'saida.pdf');
        await writeFile(entrada, pdf);
        await executar(
          opcoes.binary,
          [
            '-dSAFER',
            '-dBATCH',
            '-dNOPAUSE',
            '-dQUIET',
            '-sDEVICE=pdfwrite',
            '-dCompatibilityLevel=1.5',
            `-dPDFSETTINGS=/${quality}`,
            '-dDetectDuplicateImages=true',
            `-sOutputFile=${saida}`,
            entrada,
          ],
          opcoes.timeoutMs,
        );
        const resultado = await readFile(saida);
        if (resultado.subarray(0, 5).toString() !== '%PDF-' || resultado.length >= pdf.length) {
          return { pdf, compressed: false, bytesBefore: pdf.length, bytesAfter: pdf.length };
        }
        return { pdf: resultado, compressed: true, bytesBefore: pdf.length, bytesAfter: resultado.length };
      } finally {
        emUso--;
        if (pasta) await rm(pasta, { recursive: true, force: true });
      }
    },
  };
}
