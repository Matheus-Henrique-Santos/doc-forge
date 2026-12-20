import { degrees, PDFArray, PDFDict, PDFDocument, PDFName, PDFNull, type PDFObject, PDFPageLeaf, PDFRef, rgb, StandardFonts } from 'pdf-lib';
import { ProblemError } from '../problem.js';
import { criarEnxugador } from './resources.js';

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

/**
 * Troca por null, até a cópia terminar, o que as páginas pedidas alcançam e não lhes pertence: as outras páginas,
 * as anotações delas e os campos de formulário que só existem nelas. O copyPages segue toda referência da página
 * copiada: um link de sumário, ou um formulário que continua em outra página, levaria para dentro do arquivo novo
 * um conteúdo invisível que o cliente pediu para separar.
 */
function esconderPaginasFora(doc: PDFDocument, pedidas: Set<number>): () => void {
  const paginas = doc.getPages();
  const anotacoes = (indice: number) => {
    const lista = paginas[indice]!.node.lookup(PDFName.of('Annots')); // arquivo malformado: pode não ser uma lista
    return lista instanceof PDFArray ? lista.asArray() : [];
  };
  const manter = new Set<PDFObject>([...pedidas].flatMap((i) => [paginas[i]!.ref, ...anotacoes(i)]));
  const esconder = new Set<PDFObject>();
  for (const i of paginas.keys()) {
    if (!pedidas.has(i)) [paginas[i]!.ref, ...anotacoes(i)].forEach((o) => esconder.add(o));
  }
  // Campos: ficam os ancestrais das anotações mantidas; os outros filhos deles guardam valores de outras páginas.
  const ancestrais = new Set<PDFDict>();
  for (const anotacao of [...manter]) {
    let no = doc.context.lookup(anotacao);
    while (no instanceof PDFDict && !(no instanceof PDFPageLeaf)) {
      const pai = no.get(PDFName.of('Parent'));
      no = pai && doc.context.lookup(pai);
      if (!pai || !(no instanceof PDFDict) || ancestrais.has(no)) break;
      manter.add(pai);
      ancestrais.add(no);
    }
  }
  for (const campo of ancestrais) {
    const filhos = campo.lookup(PDFName.of('Kids'));
    if (filhos instanceof PDFArray) filhos.asArray().forEach((f) => esconder.add(f));
  }
  const originais = new Map<PDFRef, PDFObject>();
  for (const ref of esconder) {
    const objeto = ref instanceof PDFRef && !manter.has(ref) ? doc.context.lookup(ref) : undefined;
    if (objeto) originais.set(ref as PDFRef, objeto);
  }
  for (const ref of originais.keys()) doc.context.assign(ref, PDFNull);
  return () => originais.forEach((objeto, ref) => doc.context.assign(ref, objeto));
}

export async function splitPdf(doc: PDFDocument, faixas: string[]): Promise<Array<{ range: string; pdf: Buffer; pages: number }>> {
  const indices = faixas.map((f) => parseRange(f, doc.getPageCount()));
  conferirTotal(indices.reduce((soma, i) => soma + i.length, 0));
  const partes = [];
  const enxugar = criarEnxugador(doc);
  for (const [n, lista] of indices.entries()) {
    const saida = await PDFDocument.create();
    const devolver = [esconderPaginasFora(doc, new Set(lista)), enxugar(lista)];
    try {
      (await saida.copyPages(doc, lista)).forEach((p) => saida.addPage(p));
    } finally {
      devolver.forEach((desfazer) => desfazer());
    }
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
