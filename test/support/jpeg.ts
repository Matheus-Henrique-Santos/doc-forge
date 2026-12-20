/**
 * JPEG só com os cabeçalhos que importam aqui: EXIF (orientação) e SOF0 (tamanho). O PDF guarda o arquivo como
 * está, sem decodificar, então não precisa de imagem de verdade.
 */
export function exifJpeg(largura: number, altura: number, orientacao: number): Buffer {
  const segmento = (marcador: number, dados: Buffer) => {
    const cabecalho = Buffer.from([0xff, marcador, 0, 0]);
    cabecalho.writeUInt16BE(dados.length + 2, 2);
    return Buffer.concat([cabecalho, dados]);
  };
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientacao, 18);
  const sof = Buffer.from([8, 0, 0, 0, 0, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]);
  sof.writeUInt16BE(altura, 1);
  sof.writeUInt16BE(largura, 3);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segmento(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])),
    segmento(0xc0, sof),
    Buffer.from([0xff, 0xd9]),
  ]);
}
