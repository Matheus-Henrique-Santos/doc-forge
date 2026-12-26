import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { downloadUrlTtl } from '../src/files.js';
import { detectType, safeFilename } from '../src/filetype.js';
import { DEV_KEY, generateKey, hashKey, isKeyFormat, keyPrefix, parseScopes } from '../src/keys.js';
import { parseMetricsAddr } from '../src/metrics.js';
import { childSpan, formatTraceparent, parseTraceparent } from '../src/tracing.js';

describe('chaves de API', () => {
  it('gera chaves no formato df_live_ e únicas', () => {
    const a = generateKey();
    const b = generateKey();
    expect(a).toMatch(/^df_live_[A-Za-z0-9_-]{32}$/);
    expect(a).not.toBe(b);
    expect(isKeyFormat(a)).toBe(true);
    expect(isKeyFormat(DEV_KEY)).toBe(true);
  });

  it('recusa formatos estranhos antes de ir ao banco', () => {
    for (const chave of ['', 'df_', 'nt_dev_matheus_123', 'df_curta', 'df_com espaço_123456', 'df_' + 'a'.repeat(200)]) {
      expect(isKeyFormat(chave)).toBe(false);
    }
  });

  it('guarda só o SHA-256 e um prefixo exibível', () => {
    expect(hashKey('df_dev_matheus_123').toString('hex')).toHaveLength(64);
    expect(hashKey('a').equals(hashKey('a'))).toBe(true);
    expect(keyPrefix(DEV_KEY)).toBe('df_dev_');
    expect(keyPrefix('df_live_abcdefgh')).toBe('df_live_');
  });

  it('valida escopos', () => {
    expect(parseScopes('files:read, files:write,files:read')).toEqual(['files:read', 'files:write']);
    expect(() => parseScopes('')).toThrow(/ao menos um escopo/);
    expect(() => parseScopes('files:delete')).toThrow(/escopo desconhecido: files:delete/);
  });
});

describe('detecção de tipo por conteúdo', () => {
  it('reconhece PDF, PNG e JPEG pelos magic bytes', () => {
    expect(detectType(Buffer.from('%PDF-1.7\n...'))).toBe('application/pdf');
    expect(detectType(Buffer.concat([Buffer.from('lixo\n'), Buffer.from('%PDF-1.4')]))).toBe('application/pdf');
    expect(detectType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))).toBe('image/png');
    expect(detectType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]))).toBe('image/jpeg');
  });

  it('recusa o resto, mesmo com nome .pdf', () => {
    expect(detectType(Buffer.from('<html><body>%PDF falso depois de 1 KB'.padStart(2000, ' ')))).toBeNull();
    expect(detectType(Buffer.from('GIF89a'))).toBeNull();
    expect(detectType(Buffer.from([0x89, 0x50]))).toBeNull();
    expect(detectType(Buffer.alloc(0))).toBeNull();
  });

  it('limpa o nome do arquivo', () => {
    expect(safeFilename('../../etc/passwd.pdf', 'application/pdf')).toBe('passwd.pdf');
    expect(safeFilename('C:\\Users\\ana\\Orçamento "final".pdf', 'application/pdf')).toBe('Orçamento final.pdf');
    expect(safeFilename(undefined, 'image/png')).toBe('imagem.png');
    expect(safeFilename('\u0000\u0007', 'image/jpeg')).toBe('imagem.jpg');
    expect(safeFilename('a'.repeat(300) + '.pdf', 'application/pdf')).toHaveLength(200);
  });
});

describe('configuração', () => {
  const base = {
    DATABASE_URL: 'postgres://x',
    S3_ENDPOINT: 'http://s3:9000',
    S3_ACCESS_KEY: 'a',
    S3_SECRET_KEY: 'b',
  };

  it('aplica padrões seguros', () => {
    const c = loadConfig(base);
    expect(c.PORT).toBe(8100);
    expect(c.APP_ENV).toBe('production');
    expect(c.DEV_SEED).toBe(false);
    expect(c.MAX_UPLOAD_MB).toBe(20);
    expect(c.SIGNED_URL_TTL).toBe(900);
  });

  it('WORKER_PREWARM: ligado por padrão; false ou 0 desliga', () => {
    expect(loadConfig(base).WORKER_PREWARM).toBe(true);
    expect(loadConfig({ ...base, WORKER_PREWARM: '' }).WORKER_PREWARM).toBe(true);
    expect(loadConfig({ ...base, WORKER_PREWARM: 'false' }).WORKER_PREWARM).toBe(false);
    expect(loadConfig({ ...base, WORKER_PREWARM: '0' }).WORKER_PREWARM).toBe(false);
    expect(() => loadConfig({ ...base, WORKER_PREWARM: 'talvez' })).toThrow();
  });

  it('recusa DEV_SEED em produção', () => {
    expect(() => loadConfig({ ...base, DEV_SEED: 'true', APP_ENV: 'production' })).toThrow(/DEV_SEED=true é recusado/);
    expect(loadConfig({ ...base, DEV_SEED: 'true', APP_ENV: 'local' }).DEV_SEED).toBe(true);
  });

  it('explica o que falta', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });
});

describe('webhooks: assinatura e espera', () => {
  it('assina "t.corpo" com HMAC-SHA256 e dobra a espera até o teto', async () => {
    const { sign, backoffSeconds } = await import('../src/webhooks.js');
    const { createHmac } = await import('node:crypto');
    const esperado = createHmac('sha256', 'whsec_x').update('1700000000.{"a":1}').digest('hex');
    expect(sign('whsec_x', '{"a":1}', 1_700_000_000)).toBe(`t=1700000000,v1=${esperado}`);
    expect([1, 2, 3, 4].map(backoffSeconds)).toEqual([30, 60, 120, 240]);
    expect(backoffSeconds(20)).toBe(21_600);
  });
});

describe('proteção contra SSRF dos webhooks', () => {
  it('classifica endereços privados, de metadados e mapeados', async () => {
    const { isPrivateAddress } = await import('../src/netguard.js');
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '200.160.2.3', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it('postJson sem liberação recusa loopback antes de conectar', async () => {
    const { createServer } = await import('node:http');
    const { postJson, describeNetworkError } = await import('../src/netguard.js');
    let acessos = 0;
    const servidor = createServer((_req, res) => {
      acessos++;
      res.end();
    });
    await new Promise<void>((r) => servidor.listen(0, '127.0.0.1', r));
    const porta = (servidor.address() as { port: number }).port;
    try {
      const erro = await postJson(`http://localhost:${porta}/`, {}, '{}', { timeoutMs: 2000, allowPrivate: false }).catch((e: unknown) => e);
      expect(describeNetworkError(erro)).toBe('destino bloqueado: endereço de rede privada');
      const literal = await postJson(`http://127.0.0.1:${porta}/`, {}, '{}', { timeoutMs: 2000, allowPrivate: false }).catch((e: unknown) => e);
      expect(describeNetworkError(literal)).toBe('destino bloqueado: endereço de rede privada');
      expect(acessos).toBe(0);
      expect(await postJson(`http://127.0.0.1:${porta}/`, {}, '{}', { timeoutMs: 2000, allowPrivate: true })).toBe(200);
      expect(acessos).toBe(1);
    } finally {
      servidor.close();
    }
  });

  it('backoff dos jobs cresce e tem teto', async () => {
    const { jobRetryDelaySeconds } = await import('../src/jobs.js');
    expect([1, 2, 3, 9].map(jobRetryDelaySeconds)).toEqual([10, 40, 160, 600]);
  });
});

describe('limite de requisições por cliente (token bucket)', () => {
  it('gasta a rajada, recusa com Retry-After e recarrega com o tempo', async () => {
    const { createRateLimiter } = await import('../src/ratelimit.js');
    let t = 0;
    const limiter = createRateLimiter({ perMinute: 60, burst: 3 }, () => t);
    expect([1, 2, 3].map(() => limiter.take('a').allowed)).toEqual([true, true, true]);
    const bloqueado = limiter.take('a');
    expect(bloqueado).toMatchObject({ allowed: false, remaining: 0, limit: 3, retryAfterSeconds: 1 });
    expect(limiter.take('b').allowed).toBe(true); // outro cliente tem balde próprio
    t += 1000; // 60/min = 1 ficha por segundo
    expect(limiter.take('a')).toMatchObject({ allowed: true, remaining: 0 });
    t += 60_000;
    expect(limiter.take('a').remaining).toBe(2); // recarrega até a rajada, não além
  });

  it('0 desliga; baldes cheios são podados ao passar do teto de chaves', async () => {
    const { createRateLimiter } = await import('../src/ratelimit.js');
    const desligado = createRateLimiter({ perMinute: 0 });
    expect(desligado.enabled).toBe(false);
    for (let i = 0; i < 1000; i++) expect(desligado.take('x').allowed).toBe(true);

    let t = 0;
    const limiter = createRateLimiter({ perMinute: 60, burst: 1, maxKeys: 2 }, () => t);
    limiter.take('a');
    limiter.take('b');
    t += 5000; // a e b recarregaram: podados quando c chega
    expect(limiter.take('c').allowed).toBe(true);
    expect(limiter.take('a').allowed).toBe(true);
  });
});

describe('validade da URL assinada', () => {
  const agora = Date.parse('2026-12-08T12:00:00Z');
  it('usa SIGNED_URL_TTL quando o arquivo vence depois', () => {
    expect(downloadUrlTtl(900, new Date(agora + 3_600_000), agora)).toBe(900);
  });
  it('não passa do expires_at do arquivo', () => {
    expect(downloadUrlTtl(900, new Date(agora + 120_500), agora)).toBe(120);
  });
  it('arquivo a menos de 1 s de vencer ainda recebe 1 s (o S3 recusa 0)', () => {
    expect(downloadUrlTtl(900, new Date(agora + 300), agora)).toBe(1);
  });
});

describe('observabilidade', () => {
  const base = { DATABASE_URL: 'postgres://x', S3_ENDPOINT: 'http://s3', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' };

  it('METRICS_ADDR: vazio desliga, [host]:porta liga, resto é recusado', () => {
    expect(loadConfig(base).METRICS_ADDR).toBe('');
    expect(loadConfig({ ...base, METRICS_ADDR: ':9464' }).METRICS_ADDR).toBe(':9464');
    expect(() => loadConfig({ ...base, METRICS_ADDR: '9464' })).toThrow(/METRICS_ADDR/);
    expect(() => loadConfig({ ...base, METRICS_ADDR: ':70000' })).toThrow(/METRICS_ADDR/);
    expect(parseMetricsAddr(':9464')).toEqual({ host: '0.0.0.0', port: 9464 });
    expect(parseMetricsAddr('127.0.0.1:9464')).toEqual({ host: '127.0.0.1', port: 9464 });
    expect(parseMetricsAddr('[::1]:9464')).toEqual({ host: '::1', port: 9464 });
  });

  it('traceparent: lê o válido, recusa o inválido e o filho mantém o trace_id', () => {
    const pai = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    expect(pai).toEqual({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', sampled: true });
    expect(parseTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00-futuro')?.sampled).toBe(false);
    for (const ruim of [undefined, '', 'x', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra', '00-' + '0'.repeat(32) + '-00f067aa0ba902b7-01']) {
      expect(parseTraceparent(ruim)).toBeNull();
    }
    const filho = childSpan(pai);
    expect(filho.traceId).toBe(pai!.traceId);
    expect(filho.spanId).not.toBe(pai!.spanId);
    expect(formatTraceparent(filho)).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
    expect(childSpan(null).traceId).toMatch(/^[0-9a-f]{32}$/);
  });
});
