import { randomBytes } from 'node:crypto';

/**
 * Rastreio W3C Trace Context (https://www.w3.org/TR/trace-context/), sem SDK de OpenTelemetry: o serviço
 * aceita o `traceparent` de quem chama, abre um trecho próprio por requisição/tentativa de entrega e o
 * repassa no webhook. Quem tem coletor OTel na frente enxerga a mesma árvore; quem não tem, acha tudo no log
 * pelo `trace_id`.
 */
export interface Trace {
  traceId: string;
  spanId: string;
  /** Só o bit "sampled" é repassado; os demais bits ainda não têm significado definido. */
  sampled: boolean;
}

// 4 campos em hexa minúsculo; versões futuras podem acrescentar campos depois do 4º (seção 4.3), a 00 não.
const FORMATO = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
const ZEROS_32 = '0'.repeat(32);
const ZEROS_16 = '0'.repeat(16);

/** Lê um `traceparent`. Inválido (formato, versão ff, ids zerados, maiúsculas) devolve null: começa rastreio novo. */
export function parseTraceparent(valor: unknown): Trace | null {
  if (typeof valor !== 'string' || valor.length > 512) return null;
  const partes = FORMATO.exec(valor.trim());
  if (!partes) return null;
  const [, versao, traceId, spanId, flags, resto] = partes as unknown as [string, string, string, string, string, string | undefined];
  if (versao === 'ff' || (versao === '00' && resto !== undefined)) return null;
  if (traceId === ZEROS_32 || spanId === ZEROS_16) return null;
  return { traceId, spanId, sampled: (parseInt(flags, 16) & 1) === 1 };
}

/** Abre um trecho filho de `pai` (mesmo trace_id, span_id novo) ou, sem pai, um rastreio novo (amostrado). */
export function childSpan(pai: Trace | null): Trace {
  let spanId = randomBytes(8).toString('hex');
  while (spanId === ZEROS_16) spanId = randomBytes(8).toString('hex');
  if (pai) return { traceId: pai.traceId, spanId, sampled: pai.sampled };
  let traceId = randomBytes(16).toString('hex');
  while (traceId === ZEROS_32) traceId = randomBytes(16).toString('hex');
  return { traceId, spanId, sampled: true };
}

export function formatTraceparent(trace: Trace): string {
  return `00-${trace.traceId}-${trace.spanId}-${trace.sampled ? '01' : '00'}`;
}

/** Campos que vão em toda linha de log do trecho. */
export function logBindings(trace: Trace): { trace_id: string; span_id: string } {
  return { trace_id: trace.traceId, span_id: trace.spanId };
}

/** Logger mínimo (o do Fastify/pino serve) para os laços que rodam fora de uma requisição. */
export interface Logger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
  child(bindings: Record<string, unknown>): Logger;
}
