<?php

namespace DocForge\Laravel;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\RequestException;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;

/**
 * Cliente fino da API do doc-forge. Devolve os arrays da API (camelCase, como no OpenAPI em /docs)
 * e transforma erros problem+json em DocForgeException com o código estável (missing_variable, …).
 */
class DocForgeClient
{
    public function __construct(
        private readonly string $baseUrl,
        private readonly string $apiKey,
        private readonly int $timeout = 90,
        private readonly int $retries = 2,
    ) {
    }

    /** @return array{id: string, name: string, scopes: list<string>} */
    public function me(): array
    {
        return $this->json('get', '/v1/me');
    }

    /** Envia um PDF, PNG ou JPEG (o tipo é conferido pelo conteúdo no servidor). */
    public function uploadFile(string $contents, string $filename): array
    {
        return $this->handle(fn () => $this->http()->attach('file', $contents, $filename)->post('/v1/files'));
    }

    public function getFile(string $id): array
    {
        return $this->json('get', '/v1/files/'.rawurlencode($id));
    }

    /**
     * Baixa o conteúdo pela própria API (GET /v1/files/{id}/content, com a chave).
     * Use quando a URL assinada aponta para um endereço que esta aplicação não alcança.
     */
    public function content(string $id): string
    {
        return $this->handle(fn () => $this->http('get')->get('/v1/files/'.rawurlencode($id).'/content'), raw: true)->body();
    }

    /** Baixa o conteúdo pela URL assinada do arquivo (sem enviar a chave). */
    public function download(array $file): string
    {
        $resposta = Http::timeout($this->timeout)->get($file['downloadUrl']);
        if ($resposta->failed()) {
            throw new DocForgeException($resposta->status(), 'download_failed', 'Não foi possível baixar o arquivo (URL expirada?).');
        }

        return $resposta->body();
    }

    /**
     * Gera o PDF na hora. $request: ['html' => …] ou ['template' => …, 'data' => [...], 'version' => n],
     * mais 'filename' e 'options' (format, landscape, margin…) opcionais.
     */
    public function render(array $request): array
    {
        return $this->json('post', '/v1/renders', ['async' => false] + $request);
    }

    /** Coloca o render na fila (202); acompanhe com getJob() ou pelo webhook render.completed. */
    public function renderAsync(array $request): array
    {
        return $this->json('post', '/v1/renders', ['async' => true] + $request);
    }

    public function getJob(string $id): array
    {
        return $this->json('get', '/v1/jobs/'.rawurlencode($id));
    }

    /**
     * Cria a versão nova do template; conteúdo igual ao da última não cria versão.
     *
     * @return array{template: array, created: bool}
     */
    public function putTemplate(string $name, string $html, string $css = '', ?array $sampleData = null): array
    {
        $corpo = array_filter(['html' => $html, 'css' => $css, 'sampleData' => $sampleData], fn ($v) => $v !== null);
        $resposta = $this->handle(fn () => $this->http()->put('/v1/templates/'.rawurlencode($name), $corpo), raw: true);

        return ['template' => $resposta->json(), 'created' => $resposta->status() === 201];
    }

    public function getTemplate(string $name, ?int $version = null): array
    {
        return $this->json('get', '/v1/templates/'.rawurlencode($name).($version ? '/versions/'.$version : ''));
    }

    /** HTML final do template com os dados (sem dados, usa o sampleData). */
    public function previewTemplate(string $name, ?array $data = null, ?int $version = null): string
    {
        $corpo = array_filter(['data' => $data, 'version' => $version], fn ($v) => $v !== null);

        return $this->handle(
            fn () => $this->http()->asJson()->post('/v1/templates/'.rawurlencode($name).'/preview', (object) $corpo),
            raw: true,
        )->body();
    }

    /** @param list<string> $files */
    public function merge(array $files, ?string $filename = null): array
    {
        return $this->json('post', '/v1/pdf/merge', array_filter(['files' => $files, 'filename' => $filename]));
    }

    /**
     * @param list<string> $ranges faixas como "1-3" ou "5"
     * @return list<array> um arquivo por faixa
     */
    public function split(string $file, array $ranges): array
    {
        return $this->json('post', '/v1/pdf/split', ['file' => $file, 'ranges' => $ranges])['files'];
    }

    public function stamp(string $file, string $text, string $position = 'footer', ?string $filename = null): array
    {
        return $this->json('post', '/v1/pdf/stamp', array_filter(compact('file', 'text', 'position', 'filename')));
    }

    public function compress(string $file, string $quality = 'ebook', ?string $filename = null): array
    {
        return $this->json('post', '/v1/pdf/compress', array_filter(compact('file', 'quality', 'filename')));
    }

    /**
     * @param list<string> $files ids de PNG/JPEG enviados com uploadFile()
     * @param array{pageSize?: 'fit'|'A4'|'Letter', margin?: int, filename?: string} $options
     */
    public function imagesToPdf(array $files, array $options = []): array
    {
        return $this->json('post', '/v1/images/to-pdf', ['files' => $files] + $options);
    }

    /** O segredo (whsec_…) só vem nesta resposta: guarde em DOC_FORGE_WEBHOOK_SECRET. */
    public function createWebhook(string $url, ?array $events = null): array
    {
        return $this->json('post', '/v1/webhooks', array_filter(['url' => $url, 'events' => $events]));
    }

    public function listWebhooks(): array
    {
        return $this->json('get', '/v1/webhooks')['webhooks'];
    }

    public function deleteWebhook(string $id): void
    {
        $this->handle(fn () => $this->http()->delete('/v1/webhooks/'.rawurlencode($id)), raw: true);
    }

    public function listDeliveries(string $webhookId): array
    {
        return $this->json('get', '/v1/webhooks/'.rawurlencode($webhookId).'/deliveries')['deliveries'];
    }

    private function http(string $method = 'post'): PendingRequest
    {
        if ($this->apiKey === '') {
            throw new DocForgeException(0, 'missing_api_key', 'Configure DOC_FORGE_KEY.');
        }

        return Http::baseUrl(rtrim($this->baseUrl, '/'))
            ->withToken($this->apiKey)
            ->acceptJson()
            ->timeout($this->timeout)
            // 503 = fila do renderizador cheia (nada foi processado). Conexão caída só se repete em GET:
            // um POST pode ter chegado ao servidor e gerado o PDF antes do timeout.
            ->retry(
                $this->retries + 1,
                fn (int $tentativa) => 200 * $tentativa,
                fn ($e) => ($e instanceof ConnectionException && $method === 'get')
                    || ($e instanceof RequestException && $e->response->status() === 503),
                throw: false,
            );
    }

    private function json(string $method, string $path, array $body = []): array
    {
        $pendente = $this->http($method);

        return $this->handle(fn () => $method === 'get' ? $pendente->get($path) : $pendente->asJson()->{$method}($path, $body));
    }

    /**
     * @param \Closure(): Response $enviar
     * @return ($raw is true ? Response : array)
     */
    private function handle(\Closure $enviar, bool $raw = false): Response|array
    {
        $resposta = $enviar();
        if ($resposta->failed()) {
            $problema = $resposta->json();
            $problema = is_array($problema) ? $problema : [];

            throw new DocForgeException(
                $resposta->status(),
                is_string($problema['code'] ?? null) ? $problema['code'] : 'http_error',
                is_string($problema['detail'] ?? null) ? $problema['detail'] : mb_substr($resposta->body(), 0, 300),
                $problema,
            );
        }

        return $raw ? $resposta : ($resposta->json() ?? []);
    }
}
