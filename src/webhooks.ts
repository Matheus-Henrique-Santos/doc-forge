import { createHmac, randomBytes } from 'node:crypto';
import type { Deps } from './app.js';
import { describeNetworkError, postJson } from './netguard.js';

export const WEBHOOK_EVENTS = ['render.completed', 'render.failed'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export const MAX_DELIVERY_ATTEMPTS = 8;
const TIMEOUT_MS = 10_000;

/** Rede privada só é aceita fora de produção (dev/testes com servidor local) ou se liberada explicitamente. */
export function webhooksAllowPrivate(config: Pick<Deps['config'], 'APP_ENV' | 'WEBHOOKS_ALLOW_PRIVATE'>): boolean {
  return config.WEBHOOKS_ALLOW_PRIVATE ?? config.APP_ENV !== 'production';
}

export function generateSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}

/** Cabeçalho DocForge-Signature: "t=<unix>,v1=<hex HMAC-SHA256(segredo, `${t}.${corpo}`)>". */
export function sign(secret: string, corpo: string, t: number): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${corpo}`).digest('hex')}`;
}

/** Espera até a próxima tentativa: 30 s, 1 min, 2 min… (dobra a cada falha, teto de 6 h). */
export function backoffSeconds(tentativas: number): number {
  return Math.min(30 * 2 ** Math.max(0, tentativas - 1), 6 * 3600);
}

interface DeliveryRow {
  id: string;
  event: string;
  payload: unknown;
  attempts: number;
  url: string;
  secret: string;
}

/** Pega até `limite` entregas vencidas (SKIP LOCKED: vários processos não enviam a mesma) e tenta cada uma. */
export async function deliverDue(deps: Pick<Deps, 'db' | 'config'>, limite = 20, agora: () => number = Date.now): Promise<number> {
  const { rows } = await deps.db.query<DeliveryRow>(
    `UPDATE webhook_deliveries d SET attempts = d.attempts + 1, next_attempt_at = now() + interval '5 minutes'
       FROM webhooks w
      WHERE d.webhook_id = w.id
        AND w.active
        AND d.id IN (SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now()
                      ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT $1)
      RETURNING d.id, d.event, d.payload, d.attempts, w.url, w.secret`,
    [limite],
  );
  const enviar = async (entrega: DeliveryRow) => {
    const corpo = JSON.stringify({ id: entrega.id, event: entrega.event, ...(entrega.payload as object) });
    let status: number | null = null;
    let erro: string | null = null;
    try {
      status = await postJson(
        entrega.url,
        {
          'content-type': 'application/json',
          'user-agent': 'doc-forge-webhooks',
          'docforge-event': entrega.event,
          'docforge-delivery': entrega.id,
          'docforge-signature': sign(entrega.secret, corpo, Math.floor(agora() / 1000)),
        },
        corpo,
        { timeoutMs: TIMEOUT_MS, allowPrivate: webhooksAllowPrivate(deps.config) },
      );
    } catch (e) {
      erro = describeNetworkError(e);
    }
    if (status !== null && status >= 200 && status < 300) {
      await deps.db.query(
        "UPDATE webhook_deliveries SET status = 'delivered', delivered_at = now(), last_status = $2, last_error = NULL WHERE id = $1",
        [entrega.id, status],
      );
    } else {
      const esgotou = entrega.attempts >= MAX_DELIVERY_ATTEMPTS;
      await deps.db.query(
        `UPDATE webhook_deliveries
            SET status = $2, last_status = $3, last_error = $4, next_attempt_at = now() + make_interval(secs => $5)
          WHERE id = $1`,
        [entrega.id, esgotou ? 'failed' : 'pending', status, erro ?? `HTTP ${status}`, backoffSeconds(entrega.attempts)],
      );
    }
  };
  // Até WEBHOOK_CONCURRENCY entregas em paralelo: um destino lento não segura os outros clientes.
  const fila = [...rows];
  const concorrencia = Math.max(1, deps.config.WEBHOOK_CONCURRENCY ?? 4);
  await Promise.all(
    Array.from({ length: Math.min(concorrencia, fila.length) }, async () => {
      for (let e = fila.shift(); e; e = fila.shift()) await enviar(e);
    }),
  );
  return rows.length;
}
