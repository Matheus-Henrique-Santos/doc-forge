import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { loadPdf, mergePdfs, parseRange, splitPdf, stampPdf } from '../src/pdf/tools.js';

async function pdfCom(paginas: number, largura = 595): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < paginas; i++) doc.addPage([largura + i, 842]);
  return PDFDocument.load(await doc.save());
}

/** O pdf-lib escreve o texto desenhado em hexadecimal. */
const hex = (texto: string) => Buffer.from(texto, 'latin1').toString('hex').toUpperCase();

/** Todos os objetos do arquivo em texto, com os fluxos descomprimidos: o que um curioso acharia dentro dele. */
async function conteudoBruto(pdf: Buffer): Promise<string> {
  const doc = await PDFDocument.load(pdf);
  return doc.context
    .enumerateIndirectObjects()
    .map(([, objeto]) => {
      if (!(objeto instanceof PDFRawStream)) return textos(objeto.toString());
      const bytes = Buffer.from(objeto.contents);
      return objeto.dict.get(PDFName.of('Filter')) ? inflateSync(bytes).toString('latin1') : bytes.toString('latin1');
    })
    .join('\n');
}

/** Valores de campo podem estar em UTF-16 hexadecimal (<FEFF0041…>). */
function textos(objeto: string): string {
  return objeto.replace(/<FEFF([0-9A-F]*)>/gi, (_, h: string) => Buffer.from(h, 'hex').swap16().toString('utf16le'));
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

  it('página dividida não carrega o conteúdo das que ficaram de fora', async () => {
    const original = await PDFDocument.create();
    const fonte = await original.embedFont(StandardFonts.Helvetica);
    const [sumario, segredo] = [original.addPage([300, 300]), original.addPage([300, 300])];
    sumario.drawText('SUMARIO', { x: 10, y: 200, font: fonte });
    segredo.drawText('SEGREDO', { x: 10, y: 200, font: fonte });
    // Link do sumário para a página 2, como um editor de texto gera.
    const link = original.context.register(
      original.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 50, 50], Dest: [segredo.ref, 'Fit'] }),
    );
    sumario.node.set(PDFName.of('Annots'), original.context.obj([link]));
    // Formulário que continua na página 2: os campos se conhecem pelo pai em comum.
    const formulario = original.getForm();
    const nome = formulario.createTextField('cliente.nome');
    nome.setText('Ana');
    nome.addToPage(sumario, { x: 10, y: 10, width: 80, height: 20 });
    const senha = formulario.createTextField('cliente.senha');
    senha.setText('CONFIDENCIAL');
    senha.addToPage(segredo, { x: 10, y: 10, width: 80, height: 20 });

    const doc = await PDFDocument.load(await original.save({ useObjectStreams: false }));
    const [um, dois, tudo] = await splitPdf(doc, ['1', '2', '1-2']);
    const texto = (pdf: Buffer) => conteudoBruto(pdf);
    expect(await texto(um!.pdf)).toContain(hex('SUMARIO'));
    expect(await texto(um!.pdf)).toContain('Ana');
    expect(await texto(um!.pdf)).not.toContain(hex('SEGREDO'));
    expect(await texto(um!.pdf)).not.toContain('CONFIDENCIAL');
    // A faixa seguinte sai do documento intacto.
    expect(await texto(dois!.pdf)).toContain(hex('SEGREDO'));
    expect(await texto(dois!.pdf)).not.toContain(hex('SUMARIO'));
    expect(tudo!.pages).toBe(2);
    expect(await texto(tudo!.pdf)).toContain('CONFIDENCIAL');
  });

  it('recursos divididos por todas as páginas não levam as imagens das outras', async () => {
    for (const onde of ['na página', 'herdado do documento', 'dentro de um formulário']) {
      const original = await PDFDocument.create();
      const ctx = original.context;
      // Fluxo comum no lugar dos pixels: o que importa é quais objetos vão para o arquivo novo.
      const imagem = (marca: string) =>
        ctx.register(ctx.stream(marca, { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
      const recursos = ctx.register(ctx.obj({ XObject: { I1: imagem('FOTO-UM'), I2: imagem('FOTO-DOIS') } }));
      const formulario = (nome: string) =>
        ctx.register(ctx.flateStream(`/${nome} Do`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], Resources: recursos }));
      const paginas = ['I1', 'I2', ''].map((nome) => {
        const { node } = original.addPage([100, 100]);
        const direto = onde !== 'dentro de um formulário';
        if (nome) node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(direto ? `q 9 0 0 9 0 0 cm /${nome} Do Q` : '/F0 Do')));
        node.delete(PDFName.of('Resources'));
        if (onde === 'na página') node.set(PDFName.of('Resources'), recursos);
        if (!direto && nome) node.set(PDFName.of('Resources'), ctx.obj({ XObject: { F0: formulario(nome) } }));
        return node;
      });
      if (onde === 'herdado do documento') paginas[0]!.Parent()!.set(PDFName.of('Resources'), recursos);

      const doc = await PDFDocument.load(await original.save());
      const brutos = await Promise.all((await splitPdf(doc, ['1', '2', '3', '1-2'])).map((p) => conteudoBruto(p.pdf)));
      const fotos = brutos.map((b) => [b.includes('FOTO-UM'), b.includes('FOTO-DOIS')]);
      expect(fotos, onde).toEqual([[true, false], [false, true], [false, false], [true, true]]);
    }
  });

  it('conteúdo com filtro que não lemos mantém os recursos, para a página não perder nada', async () => {
    const original = await PDFDocument.create();
    const ctx = original.context;
    const foto = ctx.register(ctx.stream('FOTO-UM', { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1 }));
    const { node } = original.addPage([100, 100]);
    node.set(PDFName.of('Resources'), ctx.obj({ XObject: { I1: foto } }));
    node.set(PDFName.of('Contents'), ctx.register(ctx.stream('2F493120446F>', { Filter: 'ASCIIHexDecode' })));
    const [parte] = await splitPdf(await PDFDocument.load(await original.save()), ['1']);
    const doc = await PDFDocument.load(parte!.pdf);
    const objetos = doc.context.enumerateIndirectObjects().map(([, o]) => (o instanceof PDFRawStream ? Buffer.from(o.contents).toString('latin1') : ''));
    expect(objetos).toContain('FOTO-UM');
  });

  it('imagem usada por máscara, sem ser citada na página, não some', async () => {
    const original = await PDFDocument.create();
    const ctx = original.context;
    const foto = ctx.register(ctx.stream('FOTO-UM', { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1 }));
    const mascara = ctx.register(ctx.stream('/I1 Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9] }));
    const { node } = original.addPage([100, 100]);
    node.set(PDFName.of('Resources'), ctx.obj({ XObject: { I1: foto }, ExtGState: { G0: { SMask: { S: 'Luminosity', G: mascara } } } }));
    node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/G0 gs 0 0 9 9 re f')));
    const [parte] = await splitPdf(await PDFDocument.load(await original.save()), ['1']);
    expect(await conteudoBruto(parte!.pdf)).toContain('FOTO-UM');
  });

  it('conteúdo que infla muito não prende a API, nem com várias faixas', async () => {
    for (const trecho of ['/a ', '0 0 m ']) {
      const original = await PDFDocument.create();
      const { node } = original.addPage([100, 100]);
      node.set(PDFName.of('Contents'), original.context.register(original.context.flateStream(trecho.repeat(95_000_000 / trecho.length))));
      const doc = await PDFDocument.load(await original.save());
      const inicio = performance.now();
      expect(await splitPdf(doc, Array(50).fill('1'))).toHaveLength(50);
      expect(performance.now() - inicio, trecho).toBeLessThan(3000);
    }
  });

  it('formulários que citam uns aos outros não prendem a API', async () => {
    const original = await PDFDocument.create();
    const ctx = original.context;
    const nomes = Array.from({ length: 400 }, (_, i) => `F${i}`);
    const conteudo = nomes.map((n) => `/${n} Do`).join(' ');
    const refs = nomes.map(() => ctx.nextRef());
    const recursos = ctx.register(ctx.obj({ XObject: Object.fromEntries(nomes.map((n, i) => [n, refs[i]!])) }));
    refs.forEach((ref) => ctx.assign(ref, ctx.flateStream(conteudo, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], Resources: recursos })));
    const { node } = original.addPage([100, 100]);
    node.set(PDFName.of('Resources'), recursos);
    node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(conteudo)));
    const doc = await PDFDocument.load(await original.save());
    const inicio = performance.now();
    expect(await splitPdf(doc, Array(50).fill('1'))).toHaveLength(50);
    expect(performance.now() - inicio).toBeLessThan(10_000);
  }, 60_000);

  it('anotações malformadas em página fora da faixa não impedem a divisão', async () => {
    const original = await PDFDocument.create();
    original.addPage([100, 100]);
    original.addPage([100, 100]).node.set(PDFName.of('Annots'), original.context.obj({ Estranho: true }));
    const doc = await PDFDocument.load(await original.save());
    expect((await splitPdf(doc, ['1']))[0]!.pages).toBe(1);
  });

  it('limita o total de páginas', async () => {
    const grande = await pdfCom(300);
    await expect(mergePdfs([grande, grande])).rejects.toMatchObject({ code: 'too_many_pages', extra: { pages: 600 } });
  });
});
