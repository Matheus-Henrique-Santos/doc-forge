import { createHash, randomBytes } from 'node:crypto';

export const SCOPES = ['files:read', 'files:write', 'renders:write', 'templates:read', 'templates:write', 'pdf:write', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];

export const DEV_KEY = 'df_dev_matheus_123';
const FORMATO = /^df_[A-Za-z0-9_-]{8,128}$/;

export function generateKey(): string {
  return `df_live_${randomBytes(24).toString('base64url')}`;
}

export function isKeyFormat(chave: string): boolean {
  return FORMATO.test(chave);
}

export function hashKey(chave: string): Buffer {
  return createHash('sha256').update(chave, 'utf8').digest();
}

/** Prefixo exibível (nunca a chave inteira): "df_live_" ou "df_dev_". */
export function keyPrefix(chave: string): string {
  return chave.startsWith('df_dev_') ? 'df_dev_' : chave.slice(0, 8);
}

export function parseScopes(texto: string): Scope[] {
  const lista = texto
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (lista.length === 0) throw new Error('informe ao menos um escopo');
  for (const s of lista) {
    if (!(SCOPES as readonly string[]).includes(s)) {
      throw new Error(`escopo desconhecido: ${s} (válidos: ${SCOPES.join(', ')})`);
    }
  }
  return [...new Set(lista)] as Scope[];
}
