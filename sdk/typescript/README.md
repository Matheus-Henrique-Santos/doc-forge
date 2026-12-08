# @doc-forge/client

Cliente TypeScript do [doc-forge](../../README.md), sem dependências: usa `fetch`, `FormData` e Web Crypto do runtime (Node 20+, Bun, Deno, edge).

## Instalação

Ainda não está no npm: gere o `dist` e instale a partir do diretório.

```bash
git clone https://github.com/Matheus-Henrique-Santos/doc-forge.git
cd doc-forge/sdk/typescript && npm ci && npm run build
cd ../../../seu-projeto && npm install ../doc-forge/sdk/typescript
```

## Uso

```ts
import { readFile } from 'node:fs/promises';
import { DocForge, DocForgeError } from '@doc-forge/client';

const df = new DocForge({ apiKey: process.env.DOC_FORGE_KEY!, baseUrl: 'http://localhost:8100' });

// HTML → PDF na hora
const pdf = await df.render({ html: '<h1>Orçamento 42</h1>', filename: 'orcamento-42', options: { format: 'A4' } });
const bytes = await df.download(pdf); // URL assinada, sem enviar a chave

// Template versionado
await df.putTemplate('recibo', { html: '<h1>Recibo {{numero}}</h1><p>{{money total}}</p>' });
try {
  await df.render({ template: 'recibo', data: { numero: 8, total: 990 } });
} catch (e) {
  if (e instanceof DocForgeError && e.code === 'missing_variable') console.error(e.detail);
  // retryable: 429, 502–504 ou sem resposta (status 0, code network_error | timeout)
  if (e instanceof DocForgeError && e.retryable) {/* tente de novo mais tarde */}
}

// Fila + espera (ou webhook)
const job = await df.renderAsync({ html: '<h1>Relatório</h1>' });
const pronto = await df.waitForJob(job.id);

// PDFs
const a = await df.uploadFile(await readFile('a.pdf'), 'a.pdf');
const juntos = await df.merge([a.id, pronto.file.id], 'pacote');
await df.stamp(juntos.id, 'CÓPIA', 'diagonal');
```

## Webhook

Verifique sempre o corpo **cru** recebido (não o JSON re-serializado):

```ts
import { verifyWebhook, WebhookSignatureError } from '@doc-forge/client';

app.post('/webhooks/doc-forge', express.text({ type: '*/*' }), async (req, res) => {
  try {
    const evento = await verifyWebhook(req.body, req.header('docforge-signature'), process.env.DOC_FORGE_WEBHOOK_SECRET!);
    if (evento.event === 'render.completed') {/* evento.data.job.fileId */}
    res.sendStatus(204);
  } catch (e) {
    res.sendStatus(e instanceof WebhookSignatureError ? 401 : 500);
  }
});
```

A assinatura vale por ±5 minutos (`toleranceSeconds`), o que impede reenviar uma entrega capturada.

## Desenvolvimento

```bash
npm ci && npm run typecheck && npm test && npm run build
```
