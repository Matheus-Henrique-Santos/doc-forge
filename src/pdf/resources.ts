import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, type PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';

/** Descompressão total por pedido; o que passar disso fica como está, para um arquivo hostil não prender a API. */
const MAX_DESCOMPRIMIDO = 100 * 1024 * 1024;

const RECURSOS = PDFName.of('Resources');
/** Os tipos de recurso que carregam conteúdo visível: imagens e formulários, e padrões de preenchimento. */
const CATEGORIAS = [PDFName.of('XObject'), PDFName.of('Pattern')];

/**
 * Dá a cada página pedida só as imagens que o conteúdo dela cita, até a função devolvida desfazer. Geradores como o
 * FPDF usam um dicionário de recursos para o documento inteiro, e copiar uma página levaria junto as imagens de todas.
 * Conteúdo que não dá para ler (filtro incomum, dados corrompidos) mantém todos os recursos, para não sumir nada.
 */
export function enxugarRecursos(doc: PDFDocument, indices: number[]): () => void {
  const desfazer: Array<() => void> = [];
  const vistos = new Set<PDFRawStream>();
  let saldo = MAX_DESCOMPRIMIDO;

  const trocar = (dono: PDFDict, novo: PDFDict) => {
    const antigo = dono.get(RECURSOS);
    dono.set(RECURSOS, novo);
    desfazer.push(() => (antigo ? dono.set(RECURSOS, antigo) : dono.delete(RECURSOS)));
  };

  /** Todo nome citado no conteúdo, seja qual for o operador: sobrar nome só mantém um recurso a mais. */
  const nomesCitados = (fluxo: PDFRawStream): Set<PDFName> | null => {
    const filtro = fluxo.dict.lookup(PDFName.of('Filter'));
    const unico = filtro instanceof PDFArray && filtro.size() === 1 ? filtro.lookup(0) : filtro;
    let bytes = Buffer.from(fluxo.contents);
    if (unico === PDFName.of('FlateDecode') && !fluxo.dict.has(PDFName.of('DecodeParms'))) {
      try {
        bytes = inflateSync(bytes, { maxOutputLength: Math.max(1, saldo) });
      } catch {
        return null;
      }
      saldo -= bytes.length;
    } else if (unico) {
      return null;
    }
    const nomes = bytes.toString('latin1').matchAll(/\/([^\s/<>[\](){}%]+)/g);
    return new Set([...nomes].map((m) => PDFName.of(m[1]!)));
  };

  /** Recursos só com o citado em `fluxos`; null quando algum não pôde ser lido. */
  const enxugar = (recursos: PDFDict, fluxos: PDFRawStream[]): PDFDict | null => {
    const citados = new Set<PDFName>();
    const pendentes = [...fluxos];
    const lidos = new Set<PDFRawStream>();
    const usados = new Map<PDFName, PDFDict>();
    for (let fluxo = pendentes.pop(); fluxo; fluxo = pendentes.pop()) {
      if (lidos.has(fluxo)) continue;
      lidos.add(fluxo);
      const nomes = nomesCitados(fluxo);
      if (!nomes) return null;
      nomes.forEach((n) => citados.add(n));
      // Formulário ou padrão sem recursos próprios usa os de quem o chama: o que ele cita também conta.
      for (const categoria of CATEGORIAS) {
        const itens = recursos.lookup(categoria);
        if (!(itens instanceof PDFDict)) continue;
        for (const nome of nomes) {
          const item = itens.lookup(nome);
          if (!(item instanceof PDFRawStream) || item.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) continue;
          if (item.dict.has(RECURSOS)) enxugarFluxo(item);
          else pendentes.push(item);
        }
      }
    }
    for (const categoria of CATEGORIAS) {
      const itens = recursos.lookup(categoria);
      if (!(itens instanceof PDFDict)) continue;
      const restantes = doc.context.obj({});
      for (const [nome, valor] of itens.entries()) if (citados.has(nome)) restantes.set(nome, valor);
      usados.set(categoria, restantes);
    }
    const novo = recursos.clone();
    usados.forEach((itens, categoria) => novo.set(categoria, itens));
    return novo;
  };

  const enxugarFluxo = (fluxo: PDFRawStream) => {
    if (vistos.has(fluxo)) return;
    vistos.add(fluxo);
    const recursos = fluxo.dict.lookup(RECURSOS);
    const novo = recursos instanceof PDFDict ? enxugar(recursos, [fluxo]) : null;
    if (novo) trocar(fluxo.dict, novo);
  };

  for (const i of new Set(indices)) {
    const { node } = doc.getPage(i);
    const recursos = doc.context.lookup(node.getInheritableAttribute(RECURSOS));
    const conteudo = node.lookup(PDFName.of('Contents'));
    const fluxos = conteudo instanceof PDFArray ? conteudo.asArray().map((r) => doc.context.lookup(r)) : conteudo ? [conteudo] : [];
    if (!(recursos instanceof PDFDict) || !fluxos.every((f) => f instanceof PDFRawStream)) continue;
    const novo = enxugar(recursos, fluxos as PDFRawStream[]);
    if (novo) trocar(node, novo);
  }
  return () => desfazer.reverse().forEach((f) => f());
}
