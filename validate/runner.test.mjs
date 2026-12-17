// Testes do motor da validação (node --test validate/runner.test.mjs; sem dependências).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { NotRun, client, markdown, parseArgs, runFlows, stamp, summaryLine, waitFor } from './runner.mjs';

test('parseArgs: padrões, opções declaradas e recusa do resto', () => {
  const defaults = { baseUrl: 'http://localhost:1', key: 'k' };
  assert.deepEqual(parseArgs([], defaults), { out: null, ...defaults });
  assert.deepEqual(parseArgs(['--base-url', 'http://x', '--out', 'p'], defaults), { out: 'p', baseUrl: 'http://x', key: 'k' });
  assert.throws(() => parseArgs(['--outra', '1'], defaults), /Argumento inválido/);
  assert.throws(() => parseArgs(['--base-url'], defaults), /Argumento inválido/);
});

test('stamp: pasta ordenável no horário local', () => {
  assert.equal(stamp(new Date(2026, 0, 5, 7, 3)), '2026-01-05_0703');
});

test('runFlows: uma falha não para os demais, e quem depende dela não roda', async () => {
  const results = await runFlows(
    [
      { name: 'a', run: async () => 'detalhe' },
      { name: 'b', run: async () => assert.equal(1, 2, 'um não é dois') },
      { name: 'c', run: async () => { throw new NotRun('depende de b'); } },
      { name: 'd', run: async () => undefined },
    ],
    {},
    () => {},
  );
  assert.deepEqual(results.map((r) => r.status), ['ok', 'falhou', 'não rodou', 'ok']);
  assert.match(results[1].detail, /^um não é dois/);
  assert.equal(summaryLine(results), 'Validação: 2/4 fluxos ok · 1 falhou · 1 não rodou (depende de um que falhou)');
});

test('markdown: tabela com | escapado e os arquivos gerados', () => {
  const text = markdown('serviço', 'http://x', [{ name: 'a|b', status: 'falhou', ms: 3, detail: 'linha 1\nlinha 2' }], ['qr.png']);
  assert.match(text, /\| a\\\|b \| falhou \| 3 ms \| linha 1 linha 2 \|/);
  assert.match(text, /- \[qr\.png\]\(qr\.png\)/);
});

test('client: confere o status, lê JSON e diz qual chamada falhou', async () => {
  const server = createServer((request, response) => {
    response.writeHead(request.url === '/ok' ? 200 : 422, { 'Content-Type': 'application/problem+json' });
    response.end(JSON.stringify({ auth: request.headers.authorization, code: 'x' }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const call = client(`http://127.0.0.1:${server.address().port}`, { Authorization: 'Bearer k' });
    assert.equal((await call('GET', '/ok')).json.auth, 'Bearer k');
    assert.equal((await call('POST', '/erro', { body: {}, status: 422 })).json.code, 'x');
    assert.equal((await call('GET', '/erro', { status: [200, 422] })).json.code, 'x');
    await assert.rejects(call('GET', '/erro'), /GET \/erro respondeu 422, esperado 200/);
  } finally {
    server.close();
  }
});

test('waitFor: insiste até dar certo e, no fim do prazo, devolve o último erro', async () => {
  let calls = 0;
  assert.equal(await waitFor(async () => { if (++calls < 2) throw new Error('ainda não'); return calls; }), 2);
  await assert.rejects(waitFor(async () => { throw new Error('nunca'); }, 0), /nunca/);
});
