import { crc32, deflateSync } from 'node:zlib';

function bloco(tipo: string, dados: Buffer): Buffer {
  const tamanho = Buffer.alloc(4);
  tamanho.writeUInt32BE(dados.length);
  const corpo = Buffer.concat([Buffer.from(tipo, 'ascii'), dados]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(corpo));
  return Buffer.concat([tamanho, corpo, crc]);
}

/** PNG RGB com o tamanho declarado e o fluxo comprimido dados, que podem não combinar. */
export function png(largura: number, altura: number, dados: Buffer): Buffer {
  const cabecalho = Buffer.alloc(13);
  cabecalho.writeUInt32BE(largura, 0);
  cabecalho.writeUInt32BE(altura, 4);
  cabecalho.set([8, 2, 0, 0, 0], 8); // 8 bits, RGB, sem entrelaçamento
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    bloco('IHDR', cabecalho),
    bloco('IDAT', dados),
    bloco('IEND', Buffer.alloc(0)),
  ]);
}

/** PNG RGB válido de largura × altura com ruído determinístico (comprime mal, como uma foto). */
export function pngRuidoso(largura: number, altura: number, semente = 1): Buffer {
  const linhas = Buffer.alloc((largura * 3 + 1) * altura);
  let s = semente;
  for (let y = 0; y < altura; y++) {
    const inicio = y * (largura * 3 + 1);
    linhas[inicio] = 0; // filtro "none"
    for (let i = 1; i <= largura * 3; i++) {
      s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
      linhas[inicio + i] = s >>> 24;
    }
  }
  return png(largura, altura, deflateSync(linhas));
}

/** PNG RGB liso de largura × altura: arquivo pequeno, mas decodificar custa o mesmo que qualquer outro do mesmo tamanho. */
export function pngLiso(largura: number, altura: number): Buffer {
  return png(largura, altura, deflateSync(Buffer.alloc((largura * 3 + 1) * altura)));
}
