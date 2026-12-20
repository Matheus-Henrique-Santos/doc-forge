import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';

const inflar = promisify(inflateRaw);

/** Canais por tipo de cor do PNG (cinza, RGB, paleta, cinza + alfa, RGBA). */
const CANAIS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export interface PngInfo {
  width: number;
  height: number;
  /** Bytes que a imagem ocupa descomprimida, pelo que o cabeçalho declara. */
  rawBytes: number;
  /** Fluxo zlib da imagem (todos os IDAT juntos). */
  data: Buffer;
}

/**
 * Lê o cabeçalho de um PNG sem decodificar a imagem. Devolve null quando a estrutura não serve: cabeçalho
 * ausente, repetido (o segundo poderia declarar outro tamanho) ou PNG animado.
 */
export function readPng(bytes: Buffer): PngInfo | null {
  let cabecalho: Buffer | null = null;
  const dados: Buffer[] = [];
  for (let i = 8; i + 8 <= bytes.length; ) {
    const tamanho = bytes.readUInt32BE(i);
    const tipo = bytes.toString('latin1', i + 4, i + 8);
    const conteudo = bytes.subarray(i + 8, i + 8 + tamanho);
    if (tipo === 'IHDR') {
      if (cabecalho || conteudo.length < 13) return null;
      cabecalho = conteudo;
    } else if (tipo === 'acTL' || tipo === 'fcTL' || tipo === 'fdAT') {
      return null;
    } else if (tipo === 'IDAT') {
      dados.push(conteudo);
    } else if (tipo === 'IEND') {
      break;
    }
    i += 12 + tamanho;
  }
  if (!cabecalho) return null;
  const width = cabecalho.readUInt32BE(0);
  const height = cabecalho.readUInt32BE(4);
  const canais = CANAIS[cabecalho[9]!];
  if (width === 0 || height === 0 || !canais) return null;
  const rawBytes = (Math.ceil((width * canais * cabecalho[8]!) / 8) + 1) * height;
  return { width, height, rawBytes, data: Buffer.concat(dados) };
}

/**
 * Confere, fora da thread principal, que o conteúdo comprimido cabe no que o cabeçalho declara. O decodificador
 * do pdf-lib roda na thread principal e inflaria gigabytes de um PNG "bomba", parando a API inteira.
 */
export async function pngFitsHeader(png: PngInfo): Promise<boolean> {
  try {
    // O dobro cobre o entrelaçamento, que repete o byte de filtro em cada passada.
    await inflar(png.data.subarray(2), { maxOutputLength: png.rawBytes * 2 + 1024 });
    return true;
  } catch (erro) {
    // Imagem cortada no fim ainda é aceita: o decodificador completa com pixels vazios.
    return (erro as NodeJS.ErrnoException).code === 'Z_BUF_ERROR';
  }
}

/** Orientação EXIF (1 a 8) de um JPEG; 1 quando não há. Foto de celular em pé costuma vir como 6. */
export function jpegOrientation(bytes: Buffer): number {
  for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff; ) {
    const marcador = bytes[i + 1]!;
    if (marcador === 0xff) {
      i++; // preenchimento entre segmentos
      continue;
    }
    if (marcador === 0xda) return 1; // começou a imagem
    const tamanho = bytes.readUInt16BE(i + 2);
    const segmento = bytes.subarray(i + 4, i + 2 + tamanho);
    if (marcador === 0xe1 && segmento.toString('latin1', 0, 6) === 'Exif\0\0') return orientacaoTiff(segmento.subarray(6));
    i += 2 + tamanho;
  }
  return 1;
}

function orientacaoTiff(tiff: Buffer): number {
  if (tiff.length < 8) return 1;
  const ordem = tiff.toString('latin1', 0, 2);
  if (ordem !== 'II' && ordem !== 'MM') return 1;
  const u16 = (p: number) => (ordem === 'II' ? tiff.readUInt16LE(p) : tiff.readUInt16BE(p));
  const inicio = ordem === 'II' ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  if (inicio + 2 > tiff.length) return 1;
  const total = u16(inicio);
  for (let n = 0; n < total; n++) {
    const campo = inicio + 2 + n * 12;
    if (campo + 10 > tiff.length) return 1;
    if (u16(campo) === 0x0112) {
      const valor = u16(campo + 8);
      return valor >= 1 && valor <= 8 ? valor : 1;
    }
  }
  return 1;
}
