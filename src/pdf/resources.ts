import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, type PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';

/**
 * Conteúdo lido por pedido, nomes distintos por fluxo e nomes procurados por pedido (formulários que citam uns aos
 * outros multiplicam as buscas). Tudo roda na thread principal: o que passar disso fica com todos os recursos, para um
 * arquivo hostil não prender a API.
 */
const MAX_LIDO = 20 * 1024 * 1024;
const MAX_NOMES = 10_000;
const MAX_BUSCAS = 200_000;

const RECURSOS = PDFName.of('Resources');
/** Os tipos de recurso que carregam conteúdo visível: imagens e formulários, e padrões de preenchimento. */
const CATEGORIAS = [PDFName.of('XObject'), PDFName.of('Pattern')];

/**
 * Devolve uma função que dá a cada página pedida só as imagens que o conteúdo dela cita, até ser desfeita. Geradores
 * como o FPDF usam um dicionário de recursos para o documento inteiro, e copiar uma página levaria junto as imagens
 * de todas. Na dúvida (filtro incomum, dados corrompidos, imagem usada por fonte ou máscara) a página mantém todos os
 * recursos, para não sumir nada. O que já foi lido vale para todas as faixas do mesmo pedido.
 */
export function criarEnxugador(doc: PDFDocument): (indices: number[]) => () => void {
  const lidos = new Map<PDFRawStream, Set<PDFName> | null>();
  let saldo = MAX_LIDO;
  let buscas = MAX_BUSCAS;

  /** Todo nome citado no conteúdo, seja qual for o operador: sobrar nome só mantém um recurso a mais. */
  const ler = (fluxo: PDFRawStream): Set<PDFName> | null => {
    const filtro = fluxo.dict.lookup(PDFName.of('Filter'));
    const unico = filtro instanceof PDFArray && filtro.size() === 1 ? filtro.lookup(0) : filtro;
    let bytes = Buffer.from(fluxo.contents);
    if (unico === PDFName.of('FlateDecode') && !fluxo.dict.has(PDFName.of('DecodeParms'))) {
      try {
        bytes = inflateSync(bytes, { maxOutputLength: Math.max(1, saldo) });
      } catch (erro) {
        // Estourou o limite: a tentativa já custou o saldo inteiro.
        if ((erro as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') saldo = 0;
        return null;
      }
    } else if (unico) {
      return null;
    }
    if (bytes.length > saldo) return null;
    saldo -= bytes.length;
    const nomes = new Set<string>();
    for (const [, nome] of bytes.toString('latin1').matchAll(/\/([^\s\0/<>[\](){}%]+)/g)) {
      nomes.add(nome!);
      if (nomes.size > MAX_NOMES) return null;
    }
    return new Set([...nomes].map((n) => PDFName.of(n)));
  };

  const nomesCitados = (fluxo: PDFRawStream) => {
    if (!lidos.has(fluxo)) lidos.set(fluxo, ler(fluxo));
    const nomes = lidos.get(fluxo)!;
    buscas -= (nomes?.size ?? 0) + 1;
    return buscas > 0 ? nomes : null;
  };

  return (indices) => enxugarPaginas(doc, indices, nomesCitados);
}

/** Fonte Type3 e máscara podem desenhar uma imagem da página sem que o conteúdo dela a cite. */
function citaPorFora(recursos: PDFDict): boolean {
  const algum = (categoria: string, teste: (item: PDFDict) => boolean) => {
    const itens = recursos.lookup(PDFName.of(categoria));
    return itens instanceof PDFDict && itens.keys().some((nome) => {
      const item = itens.lookup(nome);
      return item instanceof PDFDict && teste(item);
    });
  };
  return (
    algum('Font', (fonte) => fonte.lookup(PDFName.of('Subtype')) === PDFName.of('Type3') && !fonte.has(RECURSOS)) ||
    algum('ExtGState', (estado) => estado.lookup(PDFName.of('SMask')) instanceof PDFDict)
  );
}

function enxugarPaginas(doc: PDFDocument, indices: number[], nomesCitados: (fluxo: PDFRawStream) => Set<PDFName> | null): () => void {
  const desfazer: Array<() => void> = [];
  const vistos = new Set<PDFRawStream>();

  const trocar = (dono: PDFDict, novo: PDFDict) => {
    const antigo = dono.get(RECURSOS);
    dono.set(RECURSOS, novo);
    desfazer.push(() => (antigo ? dono.set(RECURSOS, antigo) : dono.delete(RECURSOS)));
  };

  /** Recursos só com o citado em `fluxos`; null quando algum não pôde ser lido. */
  const enxugar = (recursos: PDFDict, fluxos: PDFRawStream[]): PDFDict | null => {
    if (citaPorFora(recursos)) return null;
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
      // Formulário ou padrão sem recursos próprios usa os da página; com eles, há leitores que caem nos da página
      // quando falta algum. O que ele cita conta nos dois casos.
      for (const categoria of CATEGORIAS) {
        const itens = recursos.lookup(categoria);
        if (!(itens instanceof PDFDict)) continue;
        for (const nome of nomes) {
          const item = itens.lookup(nome);
          if (!(item instanceof PDFRawStream) || item.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) continue;
          if (item.dict.has(RECURSOS)) enxugarFluxo(item);
          pendentes.push(item);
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
