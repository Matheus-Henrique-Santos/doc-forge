<?php

namespace DocForge\Laravel\Http\Middleware;

use Closure;
use DocForge\Laravel\InvalidWebhookSignature;
use DocForge\Laravel\WebhookSignature;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * Recusa (401) entregas sem assinatura válida e deixa o evento conferido em
 * $request->attributes->get('docforge_event').
 *
 *     Route::post('/webhooks/doc-forge', DocForgeWebhookController::class)->middleware('docforge.webhook');
 */
class VerifyDocForgeSignature
{
    public function handle(Request $request, Closure $next): Response
    {
        try {
            $evento = WebhookSignature::verify(
                $request->getContent(),
                $request->header(WebhookSignature::HEADER),
                (string) config('doc-forge.webhook_secret'),
                (int) config('doc-forge.webhook_tolerance', 300),
            );
        } catch (InvalidWebhookSignature $e) {
            return response()->json(
                ['type' => 'about:blank', 'title' => 'Não autenticado', 'status' => 401, 'code' => 'invalid_signature', 'detail' => $e->getMessage()],
                401,
                ['Content-Type' => 'application/problem+json'],
            );
        }

        $request->attributes->set('docforge_event', $evento);

        return $next($request);
    }
}
