import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { loadPdf, mergePdfs, parseRange, splitPdf, stampPdf } from '../src/pdf/tools.js';

async function pdfCom(paginas: number, largura = 595): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < paginas; i++) doc.addPage([largura + i, 842]);
  return PDFDocument.load(await doc.save());
}

describe('ferramentas de PDF', () => {
  it('junta na ordem pedida', async () => {
    const { pdf, pages } = await mergePdfs([await pdfCom(1, 300), await pdfCom(2, 500)]);
    expect(pages).toBe(3);
    const larguras = (await PDFDocument.load(pdf)).getPages().map((p) => p.getWidth());
    expect(larguras).toEqual([300, 500, 501]);
  });

  it('interpreta faixas de página', () => {
    expect(parseRange('1-3', 5)).toEqual([0, 1, 2]);
    expect(parseRange(' 5 ', 5)).toEqual([4]);
    for (const ruim of ['0', '6', '3-2', 'a', '1-', '1,2', '']) {
      expect(() => parseRange(ruim, 5)).toThrow(expect.objectContaining({ code: 'invalid_range' }));
    }
  });

  it('divide em um PDF por faixa', async () => {
    const partes = await splitPdf(await pdfCom(5, 100), ['1-2', '5']);
    expect(partes.map((p) => [p.range, p.pages])).toEqual([
      ['1-2', 2],
      ['5', 1],
    ]);
    expect((await PDFDocument.load(partes[1]!.pdf)).getPage(0).getWidth()).toBe(104);
  });

  it('carimba todas as páginas, aceitando acentos', async () => {
    for (const posicao of ['header', 'footer', 'diagonal'] as const) {
      const { pdf, pages } = await stampPdf(await pdfCom(2), 'CÓPIA — não é documento fiscal', posicao);
      expect(pages).toBe(2);
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    }
    await expect(stampPdf(await pdfCom(1), 'carimbo 🚀', 'footer')).rejects.toMatchObject({ code: 'unsupported_characters' });
  });

  it('recusa o que não é PDF', async () => {
    await expect(loadPdf(Buffer.from('%PDF-1.4 lixo'), 'O arquivo')).rejects.toMatchObject({ code: 'not_a_pdf' });
  });

  it('limita o total de páginas', async () => {
    const grande = await pdfCom(300);
    await expect(mergePdfs([grande, grande])).rejects.toMatchObject({ code: 'too_many_pages', extra: { pages: 600 } });
  });
});
