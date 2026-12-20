import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { jpegOrientation } from '../src/pdf/image-header.js';
import { imagesToPdf } from '../src/pdf/images.js';
import { exifJpeg } from './support/jpeg.js';
import { png, pngRuidoso } from './support/png.js';

const entrada = (bytes: Buffer, type: 'image/png' | 'image/jpeg' = 'image/png') => ({ bytes, type, label: 'A imagem' });
const opcoes = { pageSize: 'fit', margin: 0 } as const;

describe('PNG que não cabe na memória', () => {
  it('recusa pelo cabeçalho, sem decodificar', async () => {
    const inicio = performance.now();
    await expect(imagesToPdf([entrada(png(30_000, 30_000, Buffer.alloc(10)))], opcoes)).rejects.toMatchObject({ status: 422, code: 'image_too_large' });
    expect(performance.now() - inicio).toBeLessThan(500);
  });

  it('recusa quando a soma dos PNGs do pedido passa do limite', async () => {
    // 5 × 25 milhões: cada um cabe, os cinco não.
    const grande = entrada(png(5_000, 5_000, deflateSync(Buffer.alloc(5_000 * 15_001))));
    await expect(imagesToPdf(Array(5).fill(grande), opcoes)).rejects.toMatchObject({ code: 'image_too_large' });
  });

  it('recusa conteúdo que infla além do que o cabeçalho declara', async () => {
    const bomba = png(10, 10, deflateSync(Buffer.alloc(50_000_000)));
    await expect(imagesToPdf([entrada(bomba)], opcoes)).rejects.toMatchObject({ code: 'invalid_image' });
  });

  it('recusa segundo cabeçalho com outro tamanho', async () => {
    const pequeno = png(10, 10, deflateSync(Buffer.alloc(310)));
    const enorme = png(30_000, 30_000, Buffer.alloc(0)).subarray(8, 33);
    const duplo = Buffer.concat([pequeno.subarray(0, 33), enorme, pequeno.subarray(33)]);
    await expect(imagesToPdf([entrada(duplo)], opcoes)).rejects.toMatchObject({ code: 'invalid_image' });
  });

  it('PNG comum continua passando', async () => {
    expect((await imagesToPdf([entrada(pngRuidoso(40, 30))], opcoes)).pages).toBe(1);
  });
});

/** Operador "cm" que posiciona a imagem na página. */
async function matriz(pdf: Buffer): Promise<number[]> {
  const doc = await PDFDocument.load(pdf);
  const conteudo = doc.getPage(0).node.Contents()!;
  const fluxos = 'asArray' in conteudo ? conteudo.asArray().map((r) => doc.context.lookup(r)) : [conteudo];
  const texto = fluxos.map((f) => Buffer.from(decodePDFRawStream(f as PDFRawStream).decode()).toString('latin1')).join('\n');
  return /([-\d. ]+) cm/.exec(texto)![1]!.trim().split(/\s+/).map(Number);
}

describe('JPEG', () => {
  it('foto de celular com orientação EXIF 6 sai em pé', async () => {
    const foto = exifJpeg(400, 300, 6);
    expect(jpegOrientation(foto)).toBe(6);
    const { pdf } = await imagesToPdf([entrada(foto, 'image/jpeg')], opcoes);
    const pagina = (await PDFDocument.load(pdf)).getPage(0);
    expect([pagina.getWidth(), pagina.getHeight()]).toEqual([225, 300]);
    // Topo da imagem (0,1) → lado direito da página; canto inferior esquerdo (0,0) → alto à esquerda.
    expect(await matriz(pdf)).toEqual([0, -300, 225, 0, 0, 300]);
    expect(pagina.node.Resources()!.get(PDFName.of('XObject'))).toBeDefined();
  });

  it('as 8 orientações enchem a página sem sair dela', async () => {
    for (let o = 1; o <= 8; o++) {
      const { pdf } = await imagesToPdf([entrada(exifJpeg(400, 300, o), 'image/jpeg')], opcoes);
      const pagina = (await PDFDocument.load(pdf)).getPage(0);
      const [a, b, c, d, e, f] = (await matriz(pdf)) as [number, number, number, number, number, number];
      const xs = [e, a + e, c + e, a + c + e];
      const ys = [f, b + f, d + f, b + d + f];
      expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], `orientação ${o}`).toEqual([0, pagina.getWidth(), 0, pagina.getHeight()]);
    }
  });

  it('EXIF quebrado ou ausente vale como orientação normal', () => {
    expect(jpegOrientation(exifJpeg(4, 3, 9))).toBe(1);
    expect(jpegOrientation(exifJpeg(4, 3, 6).subarray(0, 30))).toBe(1);
    expect(jpegOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff]))).toBe(1);
    expect(jpegOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0]))).toBe(1);
  });

  it('JPEG pequeno num Buffer que divide memória com outros dados', async () => {
    const foto = exifJpeg(40, 30, 1);
    const compartilhado = Buffer.concat([Buffer.alloc(64, 1), foto, Buffer.alloc(64, 2)]).subarray(64, 64 + foto.length);
    expect((await imagesToPdf([entrada(compartilhado, 'image/jpeg')], opcoes)).pages).toBe(1);
  });
});
