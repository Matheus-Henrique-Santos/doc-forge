import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { imagesToPdf } from '../src/pdf/images.js';
import { pngRuidoso } from './support/png.js';

const png = (w: number, h: number) => ({ bytes: pngRuidoso(w, h), type: 'image/png' as const, label: 'A imagem' });

describe('imagens → PDF', () => {
  it('uma página por imagem; "fit" usa o tamanho da imagem a 96 dpi mais a margem', async () => {
    const { pdf, pages } = await imagesToPdf([png(400, 200), png(80, 120)], { pageSize: 'fit', margin: 10 });
    expect(pages).toBe(2);
    const tamanhos = (await PDFDocument.load(pdf)).getPages().map((p) => [p.getWidth(), p.getHeight()]);
    expect(tamanhos).toEqual([
      [320, 170],
      [80, 110],
    ]);
  });

  it('A4 em retrato para imagem alta e paisagem para imagem larga', async () => {
    const { pdf } = await imagesToPdf([png(100, 300), png(300, 100)], { pageSize: 'A4', margin: 36 });
    const tamanhos = (await PDFDocument.load(pdf)).getPages().map((p) => [Math.round(p.getWidth()), Math.round(p.getHeight())]);
    expect(tamanhos).toEqual([
      [595, 842],
      [842, 595],
    ]);
  });

  it('imagem gigante em "fit" não passa do limite do formato PDF', async () => {
    const { pdf } = await imagesToPdf([png(20_000, 10)], { pageSize: 'fit', margin: 0 });
    expect((await PDFDocument.load(pdf)).getPage(0).getWidth()).toBeLessThanOrEqual(14_400);
  });

  it('bytes corrompidos → 422 invalid_image', async () => {
    const quebrado = { bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), type: 'image/png' as const, label: 'A foto' };
    await expect(imagesToPdf([quebrado], { pageSize: 'fit', margin: 0 })).rejects.toMatchObject({ code: 'invalid_image', status: 422 });
    const jpegFalso = { bytes: Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2]), type: 'image/jpeg' as const, label: 'A foto' };
    await expect(imagesToPdf([jpegFalso], { pageSize: 'A4', margin: 0 })).rejects.toMatchObject({ code: 'invalid_image' });
  });
});
