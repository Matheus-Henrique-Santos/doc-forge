<?php

return [
    // Endereço do doc-forge (no PC: ./dev.sh up sobe em http://localhost:8100).
    'url' => env('DOC_FORGE_URL', 'http://localhost:8100'),

    // Chave df_… do cliente (no ambiente local: df_dev_matheus_123).
    'key' => env('DOC_FORGE_KEY'),

    // Segredo whsec_… devolvido ao criar o webhook (só aparece uma vez).
    'webhook_secret' => env('DOC_FORGE_WEBHOOK_SECRET'),

    // Janela aceita para o timestamp da assinatura, em segundos.
    'webhook_tolerance' => (int) env('DOC_FORGE_WEBHOOK_TOLERANCE', 300),

    // Tempo máximo de cada requisição, em segundos.
    'timeout' => (int) env('DOC_FORGE_TIMEOUT', 30),

    // Novas tentativas quando o serviço responde 503 (fila do renderizador cheia) ou a conexão cai.
    'retries' => (int) env('DOC_FORGE_RETRIES', 2),
];
