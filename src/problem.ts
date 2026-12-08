import type { FastifyReply } from 'fastify';

/** Erro de domínio que vira application/problem+json (RFC 9457). */
export class ProblemError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail);
  }
}

const TITULOS: Record<number, string> = {
  400: 'Requisição inválida',
  401: 'Não autenticado',
  403: 'Sem permissão',
  404: 'Não encontrado',
  413: 'Conteúdo grande demais',
  422: 'Não foi possível processar',
  429: 'Muitas requisições',
  415: 'Tipo de arquivo não suportado',
  500: 'Erro interno',
  503: 'Serviço indisponível',
};

export function sendProblem(reply: FastifyReply, erro: ProblemError): FastifyReply {
  return reply
    .code(erro.status)
    .type('application/problem+json')
    .send({
      type: 'about:blank',
      title: TITULOS[erro.status] ?? 'Erro',
      status: erro.status,
      code: erro.code,
      detail: erro.detail,
      ...erro.extra,
    });
}
