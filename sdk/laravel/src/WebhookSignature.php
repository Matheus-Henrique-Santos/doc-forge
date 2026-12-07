<?php

namespace DocForge\Laravel;

/**
 * Cabeçalho DocForge-Signature: "t=<unix>,v1=<hex HMAC-SHA256(segredo, "<t>.<corpo>")>".
 * Sempre confira o corpo CRU recebido ($request->getContent()), não o JSON re-serializado.
 */
class WebhookSignature
{
    public const HEADER = 'DocForge-Signature';

    public static function sign(string $secret, string $rawBody, int $timestamp): string
    {
        return 't='.$timestamp.',v1='.hash_hmac('sha256', $timestamp.'.'.$rawBody, $secret);
    }

    /**
     * Devolve o evento decodificado ou lança InvalidWebhookSignature.
     *
     * @return array<string, mixed>
     */
    public static function verify(string $rawBody, ?string $header, string $secret, int $toleranceSeconds = 300, ?int $now = null): array
    {
        if ($secret === '') {
            throw new InvalidWebhookSignature('Segredo do webhook não configurado (DOC_FORGE_WEBHOOK_SECRET).');
        }
        if ($header === null || $header === '') {
            throw new InvalidWebhookSignature('Cabeçalho DocForge-Signature ausente.');
        }

        $partes = [];
        foreach (explode(',', $header) as $parte) {
            [$chave, $valor] = array_pad(explode('=', $parte, 2), 2, '');
            $partes[trim($chave)] = trim($valor);
        }
        $t = $partes['t'] ?? '';
        $v1 = strtolower($partes['v1'] ?? '');
        if (! ctype_digit($t) || $v1 === '') {
            throw new InvalidWebhookSignature('Cabeçalho DocForge-Signature malformado.');
        }
        if (abs(($now ?? time()) - (int) $t) > $toleranceSeconds) {
            throw new InvalidWebhookSignature('Assinatura fora da janela de tempo aceita.');
        }
        $esperado = hash_hmac('sha256', $t.'.'.$rawBody, $secret);
        if (! hash_equals($esperado, $v1)) {
            throw new InvalidWebhookSignature('Assinatura não confere.');
        }

        $evento = json_decode($rawBody, true);
        if (! is_array($evento)) {
            throw new InvalidWebhookSignature('Corpo do webhook não é JSON.');
        }

        return $evento;
    }
}
