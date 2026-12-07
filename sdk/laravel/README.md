# doc-forge para Laravel

Cliente fino do [doc-forge](../../README.md) para Laravel 12 e 13 (PHP 8.2+): HTML/template → PDF, ferramentas de PDF e middleware que confere a assinatura dos webhooks.

## Instalação

Enquanto o pacote não está no Packagist, clone o doc-forge ao lado do projeto e use um repositório `path` no `composer.json` do projeto:

```json
"repositories": [
    { "type": "path", "url": "../doc-forge/sdk/laravel" }
]
```

```bash
composer require matheus-henrique-santos/doc-forge-laravel:@dev   # @dev: pacote local, sem versão publicada
php artisan vendor:publish --tag=doc-forge-config   # opcional
```

```dotenv
DOC_FORGE_URL=http://localhost:8100
DOC_FORGE_KEY=df_dev_matheus_123
DOC_FORGE_WEBHOOK_SECRET=whsec_...
```

## Uso

```php
use DocForge\Laravel\DocForgeClient;
use DocForge\Laravel\DocForgeException;

public function pdf(Orcamento $orcamento, DocForgeClient $docForge)
{
    try {
        $arquivo = $docForge->render([
            'html' => view('orcamentos.pdf', compact('orcamento'))->render(),
            'filename' => "orcamento-{$orcamento->id}",
            'options' => ['format' => 'A4'],
        ]);
    } catch (DocForgeException $e) {
        // $e->errorCode: render_timeout, too_many_pages, missing_variable…; $e->isRetryable() para 503
        report($e);
        abort(502, 'Não foi possível gerar o PDF agora.');
    }

    return response($docForge->download($arquivo), 200, ['Content-Type' => 'application/pdf']);
}
```

Outros métodos: `uploadFile`, `getFile`, `renderAsync` + `getJob`, `putTemplate` / `getTemplate` / `previewTemplate`, `merge`, `split`, `stamp`, `compress`, `imagesToPdf`, `createWebhook`, `listWebhooks`, `deleteWebhook`, `listDeliveries`. Respostas 503 (fila do renderizador cheia, nada foi processado) são repetidas `DOC_FORGE_RETRIES` vezes; queda de conexão só é repetida em leituras (GET), para um POST que chegou ao servidor não gerar PDF em dobro. O timeout padrão é 90 s (a compressão pode levar até 60 s).

## Webhook

Registre a rota em `routes/api.php` (sem sessão nem CSRF; em `routes/web.php` cada entrega levaria 419):

```php
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Route;

Route::post('/webhooks/doc-forge', function (Request $request) {
    $evento = $request->attributes->get('docforge_event'); // já conferido
    if ($evento['event'] === 'render.completed') {
        // $evento['data']['job']['fileId']
    }

    return response()->noContent();
})->middleware('docforge.webhook');
```

O middleware confere o corpo cru com HMAC-SHA256 e recusa com 401 assinatura ausente, errada ou com mais de 5 minutos (`DOC_FORGE_WEBHOOK_TOLERANCE`). Fora de rota, use `WebhookSignature::verify($corpo, $cabecalho, $segredo)`.

## Testes

```bash
composer install && vendor/bin/phpunit
```
