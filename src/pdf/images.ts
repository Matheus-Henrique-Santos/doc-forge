import { PDFDocument, type PDFImage } from 'pdf-lib';
import { ProblemError } from '../problem.js';

export type PageSize = 'fit' | 'A4' | 'Letter';

/** Tamanhos em pontos (1/72 pol.), retrato. */
const PAGINAS: Record<Exclude<PageSize, 'fit'>, [number, number]> = {
  A4: [595.28, 841.89],
  Letter: [612, 792],
};

/** Pixels → pontos assumindo 96 dpi (o que o navegador e o celular mostram como "tamanho real"). */
const PX_PARA_PT = 72 / 96;
/** Maior lado aceito pelo formato PDF (200 polegadas). */
const MAX_LADO_PT = 14_400;

export interface ImageInput {
  bytes: Buffer;
  type: 'image/png' | 'image/jpeg';
  label: string;
}

async function embutir(doc: PDFDocument, imagem: ImageInput): Promise<PDFImage> {
  try {
    return imagem.type === 'image/png' ? await doc.embedPng(imagem.bytes) : await doc.embedJpg(imagem.bytes);
  } catch {
    throw new ProblemError(422, 'invalid_image', `${imagem.label} não pôde ser lido como ${imagem.type === 'image/png' ? 'PNG' : 'JPEG'}.`);
  }
}

/**
 * Uma página por imagem, na ordem recebida. Em "fit" a página tem o tamanho da imagem (96 dpi) mais a margem;
 * em A4/Letter a imagem é centralizada e reduzida ou ampliada mantendo a proporção, e a página gira para
 * paisagem quando a imagem é mais larga que alta.
 */
export async function imagesToPdf(imagens: ImageInput[], opcoes: { pageSize: PageSize; margin: number }): Promise<{ pdf: Buffer; pages: number }> {
  const doc = await PDFDocument.create();
  const margem = opcoes.margin;
  for (const entrada of imagens) {
    const imagem = await embutir(doc, entrada);
    let largura: number;
    let altura: number;
    if (opcoes.pageSize === 'fit') {
      const reducao = Math.min(1, (MAX_LADO_PT - 2 * margem) / (Math.max(imagem.width, imagem.height) * PX_PARA_PT));
      largura = imagem.width * PX_PARA_PT * reducao + 2 * margem;
      altura = imagem.height * PX_PARA_PT * reducao + 2 * margem;
    } else {
      const [menor, maior] = PAGINAS[opcoes.pageSize];
      [largura, altura] = imagem.width > imagem.height ? [maior, menor] : [menor, maior];
    }
    const pagina = doc.addPage([largura, altura]);
    const escala = Math.min((largura - 2 * margem) / imagem.width, (altura - 2 * margem) / imagem.height);
    const w = imagem.width * escala;
    const h = imagem.height * escala;
    pagina.drawImage(imagem, { x: (largura - w) / 2, y: (altura - h) / 2, width: w, height: h });
  }
  return { pdf: Buffer.from(await doc.save()), pages: doc.getPageCount() };
}
