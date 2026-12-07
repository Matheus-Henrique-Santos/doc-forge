import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { lookup as dnsLookupAsync } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, isIPv4 } from 'node:net';

/**
 * Defesa contra SSRF nos webhooks: endereços que não são internet pública (loopback, redes privadas,
 * link-local/metadados de nuvem, CGNAT, multicast, ULA IPv6…) não podem ser destino de entrega.
 */
const privados = new BlockList();
for (const [rede, prefixo] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  privados.addSubnet(rede, prefixo, 'ipv4');
}
for (const [rede, prefixo] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32]] as const) {
  privados.addSubnet(rede, prefixo, 'ipv6');
}

export function isPrivateAddress(ip: string): boolean {
  const mapeado = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapeado) return privados.check(mapeado[1]!, 'ipv4');
  return isIPv4(ip) ? privados.check(ip, 'ipv4') : privados.check(ip, 'ipv6');
}

export class BlockedDestinationError extends Error {
  readonly code = 'EBLOCKEDDEST';
}

/** Confere no cadastro: o host precisa resolver e nenhum endereço pode ser privado. */
export async function assertPublicHost(url: string): Promise<void> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const enderecos = await dnsLookupAsync(host, { all: true });
  if (enderecos.some((e) => isPrivateAddress(e.address))) throw new BlockedDestinationError(host);
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * lookup usado na conexão: o IP conferido é o mesmo usado no connect, então trocar o DNS entre o
 * cadastro e a entrega (DNS rebinding) não leva a requisição para a rede interna.
 */
function lookupPublico(hostname: string, options: object, callback: LookupCallback): void {
  dnsLookup(hostname, { ...options, all: true }, (err, enderecos) => {
    if (err) return callback(err, []);
    const lista = enderecos as LookupAddress[];
    if (lista.length === 0 || lista.some((e) => isPrivateAddress(e.address))) {
      return callback(new BlockedDestinationError(hostname), []);
    }
    if ((options as { all?: boolean }).all) return callback(null, lista);
    callback(null, lista[0]!.address, lista[0]!.family);
  });
}

/** POST sem seguir redirecionamento; devolve o status HTTP. */
export function postJson(
  url: string,
  headers: Record<string, string>,
  corpo: string,
  { timeoutMs, allowPrivate }: { timeoutMs: number; allowPrivate: boolean },
): Promise<number> {
  const alvo = new URL(url);
  const enviar = alvo.protocol === 'https:' ? httpsRequest : httpRequest;
  // Com IP literal o Node não chama o lookup: a checagem precisa acontecer aqui.
  const host = alvo.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate && isIP(host) && isPrivateAddress(host)) {
    return Promise.reject(new BlockedDestinationError(host));
  }
  return new Promise((resolve, reject) => {
    // Prazo TOTAL (o timeout do socket só mede ociosidade: um destino lento seguraria a fila).
    const prazo = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
    const req = enviar(
      alvo,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(corpo) },
        timeout: timeoutMs,
        ...(allowPrivate ? {} : { lookup: lookupPublico as never }),
      },
      (res) => {
        clearTimeout(prazo);
        resolve(res.statusCode ?? 0);
        res.destroy(); // só o status importa: não lê o corpo da resposta
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', (e) => {
      clearTimeout(prazo);
      reject(e);
    });
    req.end(corpo);
  });
}

/** Mensagem curta para o histórico de entregas: só o tipo da falha, nunca o texto cru da rede. */
export function describeNetworkError(e: unknown): string {
  if (e instanceof BlockedDestinationError) return 'destino bloqueado: endereço de rede privada';
  const codigo = (e as { code?: string }).code;
  const conhecidos: Record<string, string> = {
    ETIMEDOUT: 'tempo esgotado',
    ECONNREFUSED: 'conexão recusada',
    ECONNRESET: 'conexão encerrada pelo destino',
    ENOTFOUND: 'host não encontrado',
    EAI_AGAIN: 'falha temporária de DNS',
  };
  return (codigo && conhecidos[codigo]) || 'falha de rede';
}
