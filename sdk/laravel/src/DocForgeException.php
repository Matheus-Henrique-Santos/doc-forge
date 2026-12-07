<?php

namespace DocForge\Laravel;

use RuntimeException;

/** Resposta de erro do doc-forge (application/problem+json) com o código estável da API. */
class DocForgeException extends RuntimeException
{
    /** @param array<string, mixed> $body */
    public function __construct(
        public readonly int $status,
        public readonly string $errorCode,
        public readonly string $detail,
        public readonly array $body = [],
    ) {
        parent::__construct("doc-forge {$status} {$errorCode}: {$detail}", $status);
    }

    /** Vale tentar de novo mais tarde (fila cheia, serviço fora)? */
    public function isRetryable(): bool
    {
        return in_array($this->status, [429, 502, 503, 504], true);
    }
}
