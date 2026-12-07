<?php

namespace DocForge\Laravel\Tests;

use DocForge\Laravel\InvalidWebhookSignature;
use DocForge\Laravel\WebhookSignature;
use Illuminate\Support\Facades\Route;

class WebhookTest extends TestCase
{
    private const CORPO = '{"id":"d1","event":"render.completed","createdAt":"2026-12-06T22:00:00Z","data":{"job":{"id":"j1","status":"succeeded","fileId":"f1","error":null}}}';

    public function test_assinatura_igual_a_do_servidor(): void
    {
        // Vetor gerado com sign() do servidor (src/webhooks.ts) para t=1765000000.
        $esperado = 't=1765000000,v1='.hash_hmac('sha256', '1765000000.'.self::CORPO, 'whsec_teste');
        $this->assertSame($esperado, WebhookSignature::sign('whsec_teste', self::CORPO, 1765000000));
    }

    public function test_verify_aceita_valida_e_recusa_alterada_antiga_e_malformada(): void
    {
        $agora = 1765000000;
        $cabecalho = WebhookSignature::sign('whsec_teste', self::CORPO, $agora);

        $this->assertSame('f1', WebhookSignature::verify(self::CORPO, $cabecalho, 'whsec_teste', 300, $agora + 60)['data']['job']['fileId']);

        $casos = [
            'alterado' => [str_replace('f1', 'f2', self::CORPO), $cabecalho, 'whsec_teste', $agora, 'não confere'],
            'outro segredo' => [self::CORPO, $cabecalho, 'whsec_x', $agora, 'não confere'],
            'antiga' => [self::CORPO, $cabecalho, 'whsec_teste', $agora + 301, 'janela'],
            'ausente' => [self::CORPO, null, 'whsec_teste', $agora, 'ausente'],
            'malformada' => [self::CORPO, 'v1=abc', 'whsec_teste', $agora, 'malformado'],
            'sem segredo' => [self::CORPO, $cabecalho, '', $agora, 'DOC_FORGE_WEBHOOK_SECRET'],
        ];
        foreach ($casos as $nome => [$corpo, $cab, $segredo, $momento, $mensagem]) {
            try {
                WebhookSignature::verify($corpo, $cab, $segredo, 300, $momento);
                $this->fail("$nome deveria ser recusado");
            } catch (InvalidWebhookSignature $e) {
                $this->assertStringContainsString($mensagem, $e->getMessage(), $nome);
            }
        }
    }

    public function test_middleware_libera_assinada_e_recusa_401_sem_assinatura(): void
    {
        Route::post('/webhooks/doc-forge', fn () => response()->json(['fileId' => request()->attributes->get('docforge_event')['data']['job']['fileId']]))
            ->middleware('docforge.webhook');

        $cabecalho = WebhookSignature::sign('whsec_teste', self::CORPO, time());
        $this->call('POST', '/webhooks/doc-forge', [], [], [], ['HTTP_DOCFORGE_SIGNATURE' => $cabecalho, 'CONTENT_TYPE' => 'application/json'], self::CORPO)
            ->assertOk()
            ->assertJson(['fileId' => 'f1']);

        $this->call('POST', '/webhooks/doc-forge', [], [], [], ['CONTENT_TYPE' => 'application/json'], self::CORPO)
            ->assertStatus(401)
            ->assertJson(['code' => 'invalid_signature']);
    }
}
