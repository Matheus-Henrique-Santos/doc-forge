import {
  concatTransformationMatrix,
  drawObject,
  PDFDocument,
  type PDFImage,
  popGraphicsState,
  pushGraphicsState,
} from 'pdf-lib';
import { ProblemError } from '../problem.js';
import { jpegOrientation, pngFitsHeader, readPng } from './image-header.js';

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

/**
 * Pixels aceitos num PNG e na soma dos PNGs de um pedido. O PDF guarda o PNG decodificado (numa thread de trabalho,
 * mas ainda com memória e CPU do processo): 40 milhões cobrem um A4 digitalizado a 600 dpi. JPEG entra como está e não precisa de limite.
 */
export const MAX_PNG_PIXELS = 40_000_000;
export const MAX_PNG_PIXELS_TOTAL = 60_000_000;

export interface ImageInput {
  bytes: Buffer;
  type: 'image/png' | 'image/jpeg';
  label: string;
}

function ilegivel(imagem: ImageInput): ProblemError {
  return new ProblemError(422, 'invalid_image', `${imagem.label} não pôde ser lido como ${imagem.type === 'image/png' ? 'PNG' : 'JPEG'}.`);
}

/** Confere todos os PNGs pelo cabeçalho antes de decodificar qualquer um. */
async function conferirPngs(imagens: ImageInput[]): Promise<void> {
  let total = 0;
  for (const imagem of imagens) {
    if (imagem.type !== 'image/png') continue;
    const png = readPng(imagem.bytes);
    if (!png) throw ilegivel(imagem);
    const pixels = png.width * png.height;
    total += pixels;
    if (pixels > MAX_PNG_PIXELS || total > MAX_PNG_PIXELS_TOTAL) {
      const limite = pixels > MAX_PNG_PIXELS ? MAX_PNG_PIXELS : MAX_PNG_PIXELS_TOTAL;
      throw new ProblemError(
        422,
        'image_too_large',
        pixels > MAX_PNG_PIXELS
          ? `${imagem.label} tem ${png.width} × ${png.height} pixels; o limite por PNG é de ${limite / 1e6} milhões.`
          : `Os PNGs do pedido somam mais de ${limite / 1e6} milhões de pixels; divida em mais de um pedido.`,
        { maxPixels: limite },
      );
    }
    if (!(await pngFitsHeader(png))) throw ilegivel(imagem);
  }
}

async function embutir(doc: PDFDocument, imagem: ImageInput): Promise<PDFImage> {
  try {
    // Cópia própria: o pdf-lib lê o ArrayBuffer inteiro, e um Buffer pequeno divide o dele com outros dados.
    const bytes = new Uint8Array(imagem.bytes);
    return imagem.type === 'image/png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  } catch {
    throw ilegivel(imagem);
  }
}

type Matriz = [a: number, b: number, c: number, d: number, e: number, f: number];

/** Leva a imagem (quadrado 1 × 1 do PDF) à área x, y, w, h já na orientação EXIF em que a foto deve ser vista. */
function posicionar(orientacao: number, x: number, y: number, w: number, h: number): Matriz {
  switch (orientacao) {
    case 2: return [-w, 0, 0, h, x + w, y]; // espelhada na horizontal
    case 3: return [-w, 0, 0, -h, x + w, y + h]; // de cabeça para baixo
    case 4: return [w, 0, 0, -h, x, y + h]; // espelhada na vertical
    case 5: return [0, -h, -w, 0, x + w, y + h]; // transposta
    case 6: return [0, -h, w, 0, x, y + h]; // precisa girar 90° para a direita
    case 7: return [0, h, w, 0, x, y]; // transposta no outro eixo
    case 8: return [0, h, -w, 0, x + w, y]; // precisa girar 90° para a esquerda
    default: return [w, 0, 0, h, x, y];
  }
}

/**
 * Uma página por imagem, na ordem recebida. Em "fit" a página tem o tamanho da imagem (96 dpi) mais a margem;
 * em A4/Letter a imagem é centralizada e reduzida ou ampliada mantendo a proporção, e a página gira para
 * paisagem quando a imagem é mais larga que alta. A orientação EXIF do JPEG é respeitada: a foto de celular sai
 * em pé, como aparece na galeria.
 */
export async function imagesToPdf(imagens: ImageInput[], opcoes: { pageSize: PageSize; margin: number }): Promise<{ pdf: Buffer; pages: number }> {
  await conferirPngs(imagens);
  const doc = await PDFDocument.create();
  const margem = opcoes.margin;
  for (const entrada of imagens) {
    const imagem = await embutir(doc, entrada);
    const orientacao = entrada.type === 'image/jpeg' ? jpegOrientation(entrada.bytes) : 1;
    const deitada = orientacao >= 5;
    const larguraPx = deitada ? imagem.height : imagem.width;
    const alturaPx = deitada ? imagem.width : imagem.height;
    let largura: number;
    let altura: number;
    if (opcoes.pageSize === 'fit') {
      const reducao = Math.min(1, (MAX_LADO_PT - 2 * margem) / (Math.max(imagem.width, imagem.height) * PX_PARA_PT));
      largura = larguraPx * PX_PARA_PT * reducao + 2 * margem;
      altura = alturaPx * PX_PARA_PT * reducao + 2 * margem;
    } else {
      const [menor, maior] = PAGINAS[opcoes.pageSize];
      [largura, altura] = larguraPx > alturaPx ? [maior, menor] : [menor, maior];
    }
    const pagina = doc.addPage([largura, altura]);
    const escala = Math.min((largura - 2 * margem) / larguraPx, (altura - 2 * margem) / alturaPx);
    const w = larguraPx * escala;
    const h = alturaPx * escala;
    pagina.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(...posicionar(orientacao, (largura - w) / 2, (altura - h) / 2, w, h)),
      drawObject(pagina.node.newXObject('Image', imagem.ref)),
      popGraphicsState(),
    );
  }
  return { pdf: Buffer.from(await doc.save()), pages: doc.getPageCount() };
}
