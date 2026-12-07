import { describe, expect, it } from 'vitest';
import { verifyWebhook } from '../sdk/typescript/src/index.js';
import { sign } from '../src/webhooks.js';

// Garante que o SDK publicado confere exatamente o que o servidor assina.
describe('SDK TypeScript x servidor', () => {
  it('verifyWebhook aceita a assinatura gerada por sign() e recusa outro segredo', async () => {
    const corpo = JSON.stringify({ id: 'd1', event: 'render.failed', createdAt: '2026-12-06T22:00:00Z', data: { job: { id: 'j', status: 'failed', fileId: null, error: { code: 'too_many_pages', detail: 'x' } } } });
    const t = Math.floor(Date.now() / 1000);
    const cabecalho = sign('whsec_abc', corpo, t);
    expect((await verifyWebhook(corpo, cabecalho, 'whsec_abc')).event).toBe('render.failed');
    await expect(verifyWebhook(corpo, cabecalho, 'whsec_xyz')).rejects.toThrow('não confere');
  });
});
