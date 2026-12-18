// Motor da validação local: roda os fluxos em ordem contra a API de pé, mostra ✓/✗ e grava
// relatorio.md, resultado.json e os arquivos gerados em validacao/<AAAA-MM-DD_HHmm>/ (fora do Git).
// Só usa a biblioteca padrão do Node 20+.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Um fluxo anterior falhou e este depende dele: não conta como falha própria. */
export class NotRun extends Error {}

/** `--base-url http://… --key lg_…`: só aceita as opções que o serviço declarou. */
export function parseArgs(argv, defaults) {
  const options = { out: null, ...defaults };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '').replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (!argv[i].startsWith('--') || !(name in options) || argv[i + 1] === undefined) {
      throw new Error(`Argumento inválido: ${argv[i]}`);
    }
    options[name] = argv[i + 1];
  }
  return options;
}

/** Pasta da execução, no horário local do PC: 2026-12-17_2105. */
export function stamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** Tenta até dar certo ou acabar o prazo: o que roda na fila não fica pronto na hora. */
export async function waitFor(check, timeoutMs = 30_000) {
  for (const deadline = Date.now() + timeoutMs; ; await new Promise((done) => setTimeout(done, 500))) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
  }
}

/**
 * Cliente HTTP que confere o status (um ou uma lista) e diz qual chamada falhou. O corpo vai em
 * JSON, ou como formulário se for FormData; `path` também pode ser uma URL completa.
 */
export function client(baseUrl, defaultHeaders = {}) {
  return async (method, path, { body, headers = {}, status = 200 } = {}) => {
    const form = body instanceof FormData;
    const response = await fetch(new URL(path, baseUrl), {
      method,
      headers: { ...defaultHeaders, ...(body === undefined || form ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined || form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    const json = /json/.test(response.headers.get('content-type') ?? '') ? JSON.parse(bytes.toString('utf8')) : null;
    assert.ok([status].flat().includes(response.status), `${method} ${path} respondeu ${response.status}, esperado ${status}: ${bytes.toString('utf8', 0, 300)}`);
    return { json, bytes, headers: response.headers };
  };
}

export async function runFlows(flows, context, log = console.log) {
  const results = [];
  for (const { name, run } of flows) {
    const start = performance.now();
    let outcome = { status: 'ok' };
    try {
      const detail = await run(context);
      if (detail) outcome.detail = detail;
    } catch (error) {
      const reason = error.cause?.code ? `${error.message} (${error.cause.code})` : error.message;
      outcome = { status: error instanceof NotRun ? 'não rodou' : 'falhou', detail: reason };
    }
    const result = { name, ...outcome, ms: Math.round(performance.now() - start) };
    results.push(result);
    const mark = { ok: '✓', falhou: '✗', 'não rodou': '-' }[result.status];
    log(`  ${mark} ${name} (${result.ms} ms)${result.status === 'ok' || !result.detail ? '' : `\n      ${result.detail}`}`);
  }
  return results;
}

/** "Validação: 5/7 fluxos ok · 1 falhou · 1 não rodou (depende de um que falhou)" */
export function summaryLine(results) {
  const count = (status) => results.filter((result) => result.status === status).length;
  const failed = count('falhou');
  const notRun = count('não rodou');
  return [
    `Validação: ${count('ok')}/${results.length} fluxos ok`,
    failed ? `${failed} ${failed === 1 ? 'falhou' : 'falharam'}` : null,
    notRun ? `${notRun} não ${notRun === 1 ? 'rodou (depende' : 'rodaram (dependem'} de um que falhou)` : null,
  ].filter(Boolean).join(' · ');
}

export function markdown(service, baseUrl, results, files, date = new Date()) {
  const cell = (text) => String(text ?? '').replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ');
  return [
    `# ${service}: validação de ${date.toLocaleString('pt-BR')}`,
    '',
    `${summaryLine(results)} em ${baseUrl}`,
    '',
    '| Fluxo | Resultado | Tempo | Detalhe |',
    '|---|---|---|---|',
    ...results.map((r) => `| ${cell(r.name)} | ${r.status} | ${r.ms} ms | ${cell(r.detail)} |`),
    ...(files.length ? ['', '## Arquivos gerados', '', ...files.map((file) => `- [${file}](${file})`)] : []),
    '',
  ].join('\n');
}

/**
 * Roda a validação de um serviço e encerra o processo: 0 tudo ok · 1 algum fluxo falhou ·
 * 2 erro de uso. `makeContext` recebe as opções e devolve o que os fluxos usam.
 */
export async function main({ service, defaults, flows, makeContext }) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2), defaults);
  } catch (error) {
    console.error(`ERRO: ${error.message}`);
    process.exit(2);
  }
  const out = resolve(ROOT, options.out ?? join('validacao', stamp()));
  mkdirSync(out, { recursive: true });

  const files = [];
  const state = {};
  const context = {
    ...makeContext(options),
    state,
    /** Valor deixado por um fluxo anterior; se ele falhou, este não roda. */
    need(key) {
      if (state[key] === undefined) throw new NotRun(`depende de um fluxo anterior (${key})`);
      return state[key];
    },
    save(name, content) {
      writeFileSync(join(out, name), content);
      files.push(name);
    },
  };

  console.log(`\nValidando o ${service} em ${options.baseUrl}...\n`);
  const results = await runFlows(flows, context);
  writeFileSync(join(out, 'resultado.json'), `${JSON.stringify({ service, baseUrl: options.baseUrl, results, files }, null, 2)}\n`);
  writeFileSync(join(out, 'relatorio.md'), markdown(service, options.baseUrl, results, files));

  console.log(`\n${summaryLine(results)}`);
  for (const result of results.filter((r) => r.status === 'falhou')) console.log(`  FALHOU  ${result.name}`);
  console.log(`Relatório: ${relative(process.cwd(), join(out, 'relatorio.md'))}`);
  process.exitCode = results.every((result) => result.status === 'ok') ? 0 : 1;
}
