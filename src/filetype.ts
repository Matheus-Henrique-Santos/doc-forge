export type AllowedType = 'application/pdf' | 'image/png' | 'image/jpeg';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Detecta o tipo pelo conteúdo (magic bytes), nunca pelo nome ou pelo Content-Type enviado. */
export function detectType(conteudo: Buffer): AllowedType | null {
  // %PDF- pode vir depois de lixo inicial em PDFs reais; o padrão permite até 1024 bytes antes.
  const inicio = conteudo.subarray(0, 1024).indexOf('%PDF-');
  if (inicio !== -1) return 'application/pdf';
  if (conteudo.length >= 8 && conteudo.subarray(0, 8).equals(PNG)) return 'image/png';
  if (conteudo.length >= 3 && conteudo[0] === 0xff && conteudo[1] === 0xd8 && conteudo[2] === 0xff) return 'image/jpeg';
  return null;
}

/** Nome seguro para exibir/baixar: sem caminho, sem controle, até 200 caracteres. */
export function safeFilename(nome: string | undefined, tipo: AllowedType): string {
  const base = (nome ?? '').split(/[\\/]/).pop() ?? '';
  const limpo = base.replace(/[\u0000-\u001f\u007f"]/g, '').trim().slice(0, 200);
  if (limpo) return limpo;
  return { 'application/pdf': 'arquivo.pdf', 'image/png': 'imagem.png', 'image/jpeg': 'imagem.jpg' }[tipo];
}
