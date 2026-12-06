import Handlebars from 'handlebars';
import { ProblemError } from '../problem.js';

const FUSO = 'America/Sao_Paulo';
const moeda = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const data = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, dateStyle: 'short' });
const dataHora = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, dateStyle: 'short', timeStyle: 'short' });

/** Ambiente isolado: só os helpers do serviço, sem partials e sem acesso a protótipos. */
const hb = Handlebars.create();

function argumentos(args: unknown[]): unknown[] {
  // O último argumento de um helper é sempre o objeto "options" do Handlebars.
  return args.slice(0, -1);
}

hb.registerHelper('money', (...args: unknown[]) => {
  const [centavos] = argumentos(args);
  if (typeof centavos !== 'number' || !Number.isInteger(centavos)) {
    throw new ProblemError(422, 'invalid_helper_argument', 'money espera um valor inteiro em centavos (ex.: 123456).');
  }
  return moeda.format(centavos / 100);
});

hb.registerHelper('date', (...args: unknown[]) => {
  const [valor, formato] = argumentos(args);
  const instante = typeof valor === 'string' || typeof valor === 'number' ? new Date(valor) : null;
  if (!instante || Number.isNaN(instante.getTime())) {
    throw new ProblemError(422, 'invalid_helper_argument', 'date espera uma data ISO 8601 (ex.: 2026-12-06T15:00:00Z).');
  }
  return (formato === 'datetime' ? dataHora : data).format(instante);
});

hb.registerHelper('upper', (...args: unknown[]) => String(argumentos(args)[0] ?? '').toLocaleUpperCase('pt-BR'));

/** Confere a sintaxe antes de gravar; a mensagem do Handlebars traz a linha. */
export function validateTemplate(html: string): void {
  try {
    hb.precompile(html, { strict: true });
  } catch (erro) {
    throw new ProblemError(422, 'invalid_template', `Template inválido: ${(erro as Error).message.split('\n')[0]}`);
  }
}

export function renderTemplate(html: string, css: string, dados: unknown): string {
  let corpo: string;
  try {
    corpo = hb.compile(html, { strict: true })(dados ?? {}, {
      allowProtoPropertiesByDefault: false,
      allowProtoMethodsByDefault: false,
    });
  } catch (erro) {
    if (erro instanceof ProblemError) throw erro;
    const mensagem = (erro as Error).message;
    const faltando = /"([^"]+)" not defined/.exec(mensagem);
    if (faltando) {
      throw new ProblemError(422, 'missing_variable', `A variável "${faltando[1]}" não veio nos dados.`, { variable: faltando[1] });
    }
    throw new ProblemError(422, 'invalid_template', `Não foi possível aplicar o template: ${mensagem.split('\n')[0]}`);
  }
  return css ? `<style>${css}</style>\n${corpo}` : corpo;
}
