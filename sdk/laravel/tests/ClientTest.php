<?php

namespace DocForge\Laravel\Tests;

use DocForge\Laravel\DocForgeClient;
use DocForge\Laravel\DocForgeException;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;

class ClientTest extends TestCase
{
    private const ARQUIVO = ['id' => 'f1', 'filename' => 'recibo-v1.pdf', 'pages' => 1, 'downloadUrl' => 'http://s3.test/b/f1?sig=1'];

    private function cliente(): DocForgeClient
    {
        return $this->app->make(DocForgeClient::class);
    }

    public function test_render_envia_bearer_e_corpo_json(): void
    {
        Http::fake(['doc-forge.test/v1/renders' => Http::response(self::ARQUIVO, 201)]);

        $arquivo = $this->cliente()->render(['template' => 'recibo', 'data' => ['total' => 990]]);

        $this->assertSame('f1', $arquivo['id']);
        Http::assertSent(fn (Request $r) => $r->url() === 'http://doc-forge.test/v1/renders'
            && $r->method() === 'POST'
            && $r->hasHeader('Authorization', 'Bearer df_teste')
            && $r['template'] === 'recibo'
            && $r['data'] === ['total' => 990]
            && $r['async'] === false);
    }

    public function test_problem_json_vira_excecao_com_codigo(): void
    {
        Http::fake(['*' => Http::response(['status' => 422, 'code' => 'missing_variable', 'detail' => 'Falta "total".'], 422, ['Content-Type' => 'application/problem+json'])]);

        try {
            $this->cliente()->render(['template' => 'recibo', 'data' => []]);
            $this->fail('deveria lançar');
        } catch (DocForgeException $e) {
            $this->assertSame(422, $e->status);
            $this->assertSame('missing_variable', $e->errorCode);
            $this->assertSame('Falta "total".', $e->detail);
            $this->assertFalse($e->isRetryable());
        }
        Http::assertSentCount(1); // 422 não é repetido
    }

    public function test_503_e_repetido_e_depois_responde(): void
    {
        Http::fake(['*' => Http::sequence()
            ->push(['code' => 'renderer_busy', 'detail' => 'fila cheia'], 503)
            ->push(self::ARQUIVO, 201)]);

        $this->assertSame('f1', $this->cliente()->render(['html' => '<h1>Oi</h1>'])['id']);
        Http::assertSentCount(2);
    }

    public function test_503_persistente_vira_excecao_retryable(): void
    {
        Http::fake(['*' => Http::response(['code' => 'renderer_busy', 'detail' => 'fila cheia'], 503)]);

        try {
            $this->cliente()->render(['html' => '<h1>Oi</h1>']);
            $this->fail('deveria lançar');
        } catch (DocForgeException $e) {
            $this->assertSame('renderer_busy', $e->errorCode);
            $this->assertTrue($e->isRetryable());
        }
        Http::assertSentCount(2); // 1 + retries(1)
    }

    public function test_queda_de_conexao_nao_repete_post_mas_repete_get(): void
    {
        $chamadas = 0;
        Http::fake(function () use (&$chamadas) {
            $chamadas++;
            throw new ConnectionException('timeout');
        });

        try {
            $this->cliente()->render(['html' => '<h1>Oi</h1>']);
            $this->fail('deveria lançar');
        } catch (ConnectionException) {
        }
        $this->assertSame(1, $chamadas, 'POST não pode ser reenviado (geraria PDF em dobro)');

        $chamadas = 0;
        try {
            $this->cliente()->getFile('f1');
            $this->fail('deveria lançar');
        } catch (ConnectionException) {
        }
        $this->assertSame(2, $chamadas, 'GET é repetido (1 + retries)');
    }

    public function test_upload_em_multipart(): void
    {
        Http::fake(['*' => Http::response(self::ARQUIVO, 201)]);

        $this->cliente()->uploadFile('%PDF-1.4', 'orcamento.pdf');

        Http::assertSent(fn (Request $r) => $r->url() === 'http://doc-forge.test/v1/files'
            && $r->isMultipart()
            && $r[0]['name'] === 'file'
            && $r[0]['filename'] === 'orcamento.pdf');
    }

    public function test_put_template_informa_se_criou_versao(): void
    {
        $tpl = ['name' => 'recibo', 'version' => 1, 'html' => '<h1>{{n}}</h1>'];
        Http::fake(['*' => Http::sequence()->push($tpl, 201)->push($tpl, 200)]);

        $this->assertTrue($this->cliente()->putTemplate('recibo', '<h1>{{n}}</h1>')['created']);
        $this->assertFalse($this->cliente()->putTemplate('recibo', '<h1>{{n}}</h1>')['created']);
        Http::assertSent(fn (Request $r) => $r->method() === 'PUT' && $r->url() === 'http://doc-forge.test/v1/templates/recibo');
    }

    public function test_preview_sem_dados_envia_objeto_vazio_e_devolve_html(): void
    {
        Http::fake(['*' => Http::response('<h1>Recibo 7</h1>', 200, ['Content-Type' => 'text/html'])]);

        $this->assertSame('<h1>Recibo 7</h1>', $this->cliente()->previewTemplate('recibo'));
        Http::assertSent(fn (Request $r) => $r->body() === '{}');
    }

    public function test_split_e_delete_webhook(): void
    {
        Http::fake([
            'doc-forge.test/v1/pdf/split' => Http::response(['files' => [self::ARQUIVO + ['range' => '1']]], 201),
            'doc-forge.test/v1/webhooks/*' => Http::response(null, 204),
        ]);

        $this->assertSame('1', $this->cliente()->split('f1', ['1'])[0]['range']);
        $this->cliente()->deleteWebhook('w1');
        Http::assertSent(fn (Request $r) => $r->method() === 'DELETE' && $r->url() === 'http://doc-forge.test/v1/webhooks/w1');
    }

    public function test_download_nao_envia_a_chave(): void
    {
        Http::fake(['s3.test/*' => Http::response('%PDF-1.4', 200)]);

        $this->assertSame('%PDF-1.4', $this->cliente()->download(self::ARQUIVO));
        Http::assertSent(fn (Request $r) => ! $r->hasHeader('Authorization'));
    }

    public function test_content_baixa_pela_api_com_a_chave(): void
    {
        Http::fake([
            'doc-forge.test/v1/files/f1/content' => Http::response('%PDF-1.7', 200, ['Content-Type' => 'application/pdf']),
            'doc-forge.test/v1/files/f2/content' => Http::response(['code' => 'file_not_found', 'detail' => 'Arquivo não encontrado.'], 404),
        ]);

        $this->assertSame('%PDF-1.7', $this->cliente()->content('f1'));
        Http::assertSent(fn (Request $r) => $r->hasHeader('Authorization', 'Bearer df_teste'));

        try {
            $this->cliente()->content('f2');
            $this->fail('esperava DocForgeException');
        } catch (DocForgeException $e) {
            $this->assertSame(404, $e->status);
            $this->assertSame('file_not_found', $e->errorCode);
        }
    }

    public function test_sem_chave_configurada_falha_com_mensagem_clara(): void
    {
        $this->app['config']->set('doc-forge.key', '');
        $this->app->forgetInstance(DocForgeClient::class);
        Http::fake();

        $this->expectExceptionMessage('DOC_FORGE_KEY');
        $this->cliente()->me();
    }
}
