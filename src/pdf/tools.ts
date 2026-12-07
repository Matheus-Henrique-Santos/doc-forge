import { degrees, PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { ProblemError } from '../problem.js';

export const MAX_TOTAL_PAGES = 500;

export async function loadPdf(bytes: Buffer, rotulo: string): Promise<PDFDocument> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (erro) {
    if ((erro as Error).name === 'EncryptedPDFError' || /encrypted/i.test((erro as Error).message)) {
      throw new ProblemError(422, 'encrypted_pdf', `${rotulo} é protegido por senha; remova a proteção antes.`);
    }
    throw new ProblemError(422, 'not_a_pdf', `${rotulo} não pôde ser lido como PDF.`);
  }
  // O pdf-lib é tolerante: um arquivo truncado pode "abrir" sem nenhuma página.
  let paginas = 0;
  try {
    paginas = doc.getPageCount();
  } catch {
    // estrutura de páginas ausente ou corrompida
  }
  if (paginas === 0) throw new ProblemError(422, 'not_a_pdf', `${rotulo} não tem páginas legíveis.`);
  return doc;
}

function conferirTotal(paginas: number): void {
  if (paginas > MAX_TOTAL_PAGES) {
    throw new ProblemError(422, 'too_many_pages', `O resultado teria ${paginas} páginas; o limite é ${MAX_TOTAL_PAGES}.`, {
      pages: paginas,
      maxPages: MAX_TOTAL_PAGES,
    });
  }
}

export async function mergePdfs(documentos: PDFDocument[]): Promise<{ pdf: Buffer; pages: number }> {
  conferirTotal(documentos.reduce((soma, d) => soma + d.getPageCount(), 0));
  const saida = await PDFDocument.create();
  for (const doc of documentos) {
    const paginas = await saida.copyPages(doc, doc.getPageIndices());
    paginas.forEach((p) => saida.addPage(p));
  }
  return { pdf: Buffer.from(await saida.save()), pages: saida.getPageCount() };
}

/** "1-3" → [0,1,2]; "5" → [4]. Páginas contadas a partir de 1, como o usuário vê. */
export function parseRange(faixa: string, total: number): number[] {
  const m = /^(\d{1,4})(?:-(\d{1,4}))?$/.exec(faixa.trim());
  const inicio = m ? Number(m[1]) : NaN;
  const fim = m ? Number(m[2] ?? m[1]) : NaN;
  if (!m || inicio < 1 || fim < inicio || fim > total) {
    throw new ProblemError(422, 'invalid_range', `Faixa "${faixa}" inválida para um PDF de ${total} página(s).`, { range: faixa });
  }
  return Array.from({ length: fim - inicio + 1 }, (_, i) => inicio - 1 + i);
}

export async function splitPdf(doc: PDFDocument, faixas: string[]): Promise<Array<{ range: string; pdf: Buffer; pages: number }>> {
  const indices = faixas.map((f) => parseRange(f, doc.getPageCount()));
  conferirTotal(indices.reduce((soma, i) => soma + i.length, 0));
  const partes = [];
  for (const [n, lista] of indices.entries()) {
    const saida = await PDFDocument.create();
    (await saida.copyPages(doc, lista)).forEach((p) => saida.addPage(p));
    partes.push({ range: faixas[n]!.trim(), pdf: Buffer.from(await saida.save()), pages: lista.length });
  }
  return partes;
}

export type StampPosition = 'header' | 'footer' | 'diagonal';

export async function stampPdf(doc: PDFDocument, texto: string, posicao: StampPosition): Promise<{ pdf: Buffer; pages: number }> {
  const fonte = await doc.embedFont(StandardFonts.HelveticaBold);
  try {
    fonte.encodeText(texto);
  } catch {
    throw new ProblemError(422, 'unsupported_characters', 'O texto do carimbo tem caracteres fora do Latin-1 (ex.: emoji).');
  }
  for (const pagina of doc.getPages()) {
    const { width, height } = pagina.getSize();
    if (posicao === 'diagonal') {
      const tamanho = Math.min(60, (Math.hypot(width, height) * 0.7) / Math.max(1, texto.length) / 0.6);
      const largura = fonte.widthOfTextAtSize(texto, tamanho);
      const angulo = Math.atan2(height, width);
      pagina.drawText(texto, {
        x: width / 2 - (largura / 2) * Math.cos(angulo),
        y: height / 2 - (largura / 2) * Math.sin(angulo),
        size: tamanho,
        font: fonte,
        color: rgb(0.8, 0.1, 0.1),
        opacity: 0.25,
        rotate: degrees((angulo * 180) / Math.PI),
      });
    } else {
      const tamanho = 9;
      const largura = fonte.widthOfTextAtSize(texto, tamanho);
      pagina.drawText(texto, {
        x: Math.max(12, (width - largura) / 2),
        y: posicao === 'header' ? height - 20 : 12,
        size: tamanho,
        font: fonte,
        color: rgb(0.35, 0.35, 0.35),
      });
    }
  }
  return { pdf: Buffer.from(await doc.save()), pages: doc.getPageCount() };
}
