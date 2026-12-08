/**
 * Limite de requisições por cliente (token bucket em memória).
 *
 * Cada cliente tem um balde com `burst` fichas que se recarrega a `perMinute` fichas por minuto;
 * cada requisição autenticada gasta uma. Balde vazio → 429 com Retry-After. O estado fica no
 * processo: com N réplicas atrás de um balanceador o teto efetivo é N × o configurado (documentado
 * no README). Baldes cheios e parados são descartados para a memória não crescer sem limite.
 */
export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Segundos até haver uma ficha (só quando bloqueado). */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  take(key: string): RateLimitResult;
  readonly enabled: boolean;
}

interface Balde {
  fichas: number;
  atualizadoEm: number;
}

export function createRateLimiter(
  opcoes: { perMinute: number; burst?: number; maxKeys?: number },
  agora: () => number = Date.now,
): RateLimiter {
  const { perMinute } = opcoes;
  const burst = opcoes.burst && opcoes.burst > 0 ? opcoes.burst : perMinute;
  const maxKeys = opcoes.maxKeys ?? 10_000;
  const porMs = perMinute / 60_000;
  const baldes = new Map<string, Balde>();

  function recarregar(balde: Balde, t: number): void {
    const decorrido = Math.max(0, t - balde.atualizadoEm);
    balde.fichas = Math.min(burst, balde.fichas + decorrido * porMs);
    balde.atualizadoEm = t;
  }

  function podar(t: number): void {
    for (const [chave, balde] of baldes) {
      recarregar(balde, t);
      if (balde.fichas >= burst) baldes.delete(chave);
    }
  }

  return {
    enabled: perMinute > 0,
    take(key) {
      if (perMinute <= 0) return { allowed: true, limit: 0, remaining: 0, retryAfterSeconds: 0 };
      const t = agora();
      let balde = baldes.get(key);
      if (!balde) {
        if (baldes.size >= maxKeys) podar(t);
        balde = { fichas: burst, atualizadoEm: t };
        baldes.set(key, balde);
      } else {
        recarregar(balde, t);
      }
      if (balde.fichas >= 1) {
        balde.fichas -= 1;
        return { allowed: true, limit: burst, remaining: Math.floor(balde.fichas), retryAfterSeconds: 0 };
      }
      const faltaMs = (1 - balde.fichas) / porMs;
      return { allowed: false, limit: burst, remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil(faltaMs / 1000)) };
    },
  };
}
