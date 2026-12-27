# doc-forge

API de documentos para plugar em vários sistemas: guarda arquivos com segurança e, nas próximas fases, gera PDF a partir de HTML/templates, junta, divide, comprime e carimba PDFs. Cada sistema (oficina, clínica, gestão de compras…) usa a própria chave de API e só enxerga os próprios arquivos.

> Status: **fases A a F** (autenticação por chave, armazenamento com URL assinada, HTML → PDF com Chromium, templates versionados, juntar/dividir/carimbar/comprimir, imagens → PDF, render assíncrono com webhooks e retenção). Roadmap abaixo.

## Por que existe

Gerar PDF bonito é um problema repetido em todo projeto. Bibliotecas como o dompdf não suportam CSS moderno e cada sistema acaba com a sua gambiarra. O doc-forge concentra isso num serviço só, com fila, armazenamento e webhooks, e os projetos falam com ele por um adaptador (continuam funcionando sem ele).

## Decisões

| Tema | Escolha | Motivo |
| --- | --- | --- |
| Runtime | Node 24 LTS + TypeScript (strict) | Mesma base do renderizador (Playwright/Chromium) das próximas fases |
| HTTP | Fastify 5 + zod 4 | Rápido, validação tipada de ponta a ponta |
| Banco | PostgreSQL 17, migrations SQL versionadas | Metadados, clientes e (depois) jobs |
| Prazos no banco | Toda conexão abre com `statement_timeout` (`DB_STATEMENT_TIMEOUT_MS`, padrão 30 s) e `idle_in_transaction_session_timeout` (`DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`, padrão 60 s); 0 desliga. A contagem das filas do `/metrics` tem o prazo do scrape (1,5 s) no próprio banco; as migrations rodam sem prazo (esperam a outra réplica e um `CREATE INDEX CONCURRENTLY` longo) | Consulta presa (tabela travada, banco lento) é cancelada pelo banco e devolve a conexão ao pool, em vez de esgotar as 10 conexões enquanto o app já desistiu |
| Arquivos | S3-compatível (RustFS local; em produção, qualquer S3) com URL assinada | O arquivo não passa pela API no download; expira sozinho |
| Autenticação | `Authorization: Bearer df_…`, guardada só como SHA-256, com escopos | Multi-cliente sem sessão; chave vazada é revogada sem afetar os outros |
| Tipo de arquivo | Conferido pelo conteúdo (magic bytes), não pelo nome | `nota.pdf` com HTML dentro é recusado (415) |
| HTML → PDF | Chromium headless via Playwright | CSS moderno (grid, flex, fontes) igual ao navegador, o que o dompdf não faz |
| Isolamento do render | JavaScript desligado, rede bloqueada, timeout, limite de páginas e de concorrência | HTML de terceiro não consegue buscar URLs internas (SSRF) nem travar o serviço |
| Trabalho pesado em CPU | Imagens → PDF e aplicação de templates em `worker_threads` (`WORKER_THREADS`, padrão 2; fila `WORKER_MAX_QUEUE`, padrão 20, com espera máxima `WORKER_QUEUE_TIMEOUT_MS`, padrão 30 s; heap de cada thread `WORKER_MAX_MEMORY_MB`, padrão 512; threads já criadas no start com `WORKER_PREWARM`, padrão ligado) | Um PNG de 35 MP ou um template pesado não trava as outras requisições nem o `/health` |
| Erros | `application/problem+json` (RFC 9457) com `code` estável | Cliente trata por código, não por texto |
| Testes | Vitest + Testcontainers (PostgreSQL e RustFS reais) | Testa o que roda em produção, sem mocks de banco |

## API

| Método | Rota | Escopo | Descrição |
| --- | --- | --- | --- |
| GET | `/health` | — | Banco e armazenamento (`503` se algum cair) |
| GET | `/openapi.json` e `/docs` | — | Contrato OpenAPI 3.1 gerado dos schemas e Swagger UI para testar com a chave |
| GET | `/v1/me` | qualquer | Cliente dono da chave e escopos |
| POST | `/v1/files` | `files:write` | Envia PDF, PNG ou JPEG (multipart, campo `file`, até 20 MB) |
| GET | `/v1/files/{id}` | `files:read` | Metadados + `downloadUrl` assinada (15 min) |
| GET | `/v1/files/{id}/content` | `files:read` | Conteúdo pela própria API (para quem não alcança o armazenamento, ex.: outro container) |
| POST | `/v1/renders` | `renders:write` | HTML ou template + dados → PDF; o PDF vira um arquivo (`source: "render"`, `pages`, `template`); com `"async": true` responde `202` e entra na fila |
| GET | `/v1/jobs/{id}` | `renders:write` | Situação do render assíncrono: `queued`, `running`, `succeeded` (com `file`) ou `failed` (com `error`) |
| POST | `/v1/webhooks` | `renders:write` | Cadastra URL para `render.completed` / `render.failed`; devolve o `secret` (só nesta resposta) |
| GET | `/v1/webhooks` | `renders:write` | Webhooks do cliente (sem o segredo) |
| DELETE | `/v1/webhooks/{id}` | `renders:write` | Desativa |
| GET | `/v1/webhooks/{id}/deliveries` | `renders:write` | Últimas 50 entregas: situação, tentativas, último HTTP e próxima tentativa |
| PUT | `/v1/templates/{name}` | `templates:write` | Cria/atualiza template (nova versão só se mudou: `201`; igual: `200`) |
| GET | `/v1/templates/{name}` | `templates:read` | Última versão (`/versions/{n}` para uma específica) |
| POST | `/v1/templates/{name}/preview` | `templates:read` | HTML aplicado aos dados (ou ao `sampleData`), para conferir antes do PDF |
| POST | `/v1/pdf/merge` | `pdf:write` | Junta de 2 a 20 PDFs na ordem enviada (`{"files": [id, id], "filename"?}`) |
| POST | `/v1/pdf/split` | `pdf:write` | Um PDF por faixa (`{"file": id, "ranges": ["1-3", "5"]}`) |
| POST | `/v1/pdf/stamp` | `pdf:write` | Carimba texto em todas as páginas (`position`: `header`, `footer`, `diagonal`) |
| POST | `/v1/pdf/compress` | `pdf:write` | Comprime com Ghostscript (`quality`: `screen` ≈72 dpi, `ebook` ≈150 dpi (padrão), `printer` ≈300 dpi) |
| POST | `/v1/images/to-pdf` | `pdf:write` | 1 a 50 imagens PNG/JPEG → um PDF, uma página por imagem (`pageSize`: `fit`, `A4`, `Letter`; `margin` 0–72 pt) |

Arquivo de outro cliente responde `404` (não revela que existe). Códigos de erro: `unauthorized` (401), `forbidden` (403), `file_not_found` (404), `file_too_large` (413), `unsupported_file_type` e `unsupported_media_type` (415), `missing_file`, `empty_file` e `invalid_request` (400); no render, `html_too_large` (413), `too_many_pages` e `render_timeout` (422) e `renderer_busy` (503, tente de novo).

```bash
curl -s http://localhost:8100/v1/files \
  -H 'Authorization: Bearer df_dev_matheus_123' \
  -F file=@orcamento.pdf
```

```json
{
  "id": "6f1c…",
  "filename": "orcamento.pdf",
  "contentType": "application/pdf",
  "sizeBytes": 18234,
  "sha256": "9a0e…",
  "createdAt": "2026-12-06T23:40:00.000Z",
  "downloadUrl": "http://localhost:8106/doc-forge/…&X-Amz-Signature=…",
  "downloadUrlExpiresAt": "2026-12-06T23:55:00.000Z"
}
```

O link de download vale `SIGNED_URL_TTL` segundos (padrão 15 min), mas nunca além do `expiresAt` do arquivo; para um link novo, faça `GET /v1/files/{id}` de novo. Quem chama de dentro de outra rede (ex.: um container que não enxerga o endereço público do armazenamento) baixa por `GET /v1/files/{id}/content` com a chave.

### HTML → PDF

O HTML precisa ser autossuficiente: o render roda **sem JavaScript e sem rede**, então CSS vai em `<style>` e imagens/fontes em `data:` URI. Limites: 2 MB de HTML, 50 páginas, 15 s.

```bash
curl -s http://localhost:8100/v1/renders \
  -H 'Authorization: Bearer df_dev_matheus_123' \
  -H 'content-type: application/json' \
  -d '{"html": "<h1>Orçamento 42</h1><p>Total: R$ 1.234,56</p>", "filename": "orcamento-42", "options": {"format": "A4", "landscape": false, "margin": {"top": "15mm", "bottom": "15mm"}}}'
```

**No PowerShell (Windows PowerShell 5.1 ou PowerShell 7)** — lá `curl` é outro comando; use `Invoke-RestMethod` com o corpo montado como objeto e enviado em UTF-8 (por causa dos acentos):

```powershell
$H = @{ Authorization = 'Bearer df_dev_matheus_123' }
$corpo = @{ html = '<h1>Orçamento 42</h1><p>Total: R$ 1.234,56</p>'; filename = 'orcamento-42'; options = @{ format = 'A4' } } | ConvertTo-Json -Depth 5
$pdf = Invoke-RestMethod http://localhost:8100/v1/renders -Method Post -Headers $H `
  -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($corpo))
Invoke-WebRequest $pdf.downloadUrl -UseBasicParsing -OutFile orcamento-42.pdf

# Template + render
$tpl = @{ html = '<h1>Recibo {{numero}}</h1><p>{{money total}}</p>' } | ConvertTo-Json
Invoke-RestMethod http://localhost:8100/v1/templates/recibo -Method Put -Headers $H `
  -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($tpl))
$dados = @{ template = 'recibo'; data = @{ numero = 42; total = 99000 } } | ConvertTo-Json -Depth 5
Invoke-RestMethod http://localhost:8100/v1/renders -Method Post -Headers $H `
  -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($dados))

# Upload (multipart): curl.exe vem com o Windows 10/11
curl.exe -s http://localhost:8100/v1/files -H "Authorization: Bearer df_dev_matheus_123" -F "file=@orcamento.pdf"
```

Erros chegam como exceção; o JSON do problema fica em `$_.ErrorDetails.Message`.

`options`: `format` (`A4`, `A5`, `Letter`, `Legal`), `landscape`, `printBackground` (padrão `true`), `scale` (0.1–2) e `margin` (`top`/`right`/`bottom`/`left` em `px`, `mm`, `cm` ou `in`; padrão `10mm`). `@page { size: … }` no CSS tem precedência. A resposta é a mesma de `GET /v1/files/{id}`, com `pages`.

### Templates

Templates são [Handlebars](https://handlebarsjs.com/) em modo estrito (variável ausente → `422 missing_variable`), com escape de HTML nos dados e versão imutável: o PDF guarda qual versão gerou o documento, então um orçamento antigo pode ser regerado igual.

```bash
curl -s -X PUT http://localhost:8100/v1/templates/recibo \
  -H 'Authorization: Bearer df_dev_matheus_123' -H 'content-type: application/json' \
  -d '{"html": "<h1>Recibo {{numero}}</h1><p>{{cliente}} — {{money total}} em {{date emitidoEm}}</p>", "css": "h1 { color: #1e3a8a }", "sampleData": {"numero": 1, "cliente": "Ana", "total": 123456, "emitidoEm": "2026-12-06T15:00:00Z"}}'

curl -s http://localhost:8100/v1/renders \
  -H 'Authorization: Bearer df_dev_matheus_123' -H 'content-type: application/json' \
  -d '{"template": "recibo", "data": {"numero": 42, "cliente": "Bia", "total": 99000, "emitidoEm": "2026-12-06T15:00:00Z"}}'
```

As operações de PDF trabalham sobre arquivos já guardados (upload, render ou outra operação) e geram arquivos novos (`source: "transform"`); o original nunca muda. Limite de 500 páginas no resultado. Códigos: `not_a_pdf`, `encrypted_pdf`, `invalid_range`, `unsupported_characters` (carimbo com emoji) e `too_many_pages` (422).

Imagens → PDF (ex.: fotos de documentos tiradas no celular): em `fit` (padrão) cada página tem o tamanho da imagem a 96 dpi mais a margem; em `A4`/`Letter` a imagem é centralizada mantendo a proporção e a página fica em paisagem quando a imagem é mais larga que alta. A orientação EXIF é respeitada, então a foto tirada em pé sai em pé. Limite de 40 milhões de pixels por PNG e 60 milhões por pedido (um A4 a 600 dpi tem 35). A conversão roda numa thread de trabalho, fora da que atende as requisições. Códigos: `not_an_image`, `invalid_image` e `image_too_large` (422); `images_too_large` (413).

Render assíncrono: erros de dados (template inexistente, variável faltando, HTML grande demais) voltam na hora, como no síncrono; o PDF é gerado por um worker no próprio processo, com a fila no PostgreSQL (`FOR UPDATE SKIP LOCKED`, sem Redis). A fila é justa entre clientes: o próximo trabalho é do cliente atendido há mais tempo (quem ainda não foi atendido entra primeiro) e, dentro dele, o mais antigo. Com dois sistemas na fila as pegas alternam, então o lote de 500 boletos de um não segura o recibo avulso do outro (com várias réplicas o rodízio é aproximado: as que pegam no mesmo instante podem atender o mesmo cliente uma vez cada, nunca o mesmo trabalho). A pega percorre só os clientes com trabalho pendente, escolhe o cliente primeiro e lê só o trabalho mais antigo dele por índice, então o custo não cresce com o tamanho da fila nem com os clientes cadastrados sem trabalho (cerca de 1,4 ms por pega com 200 mil prontas de 50 clientes e mais 5 mil clientes parados, contra ~97 ms ordenando todas). Erro de render (`too_many_pages`, `render_timeout`) termina o trabalho como `failed`; falha inesperada (inclusive `renderer_busy`) tenta até 3 vezes, esperando 10 s e depois 40 s entre as tentativas, e um trabalho preso por um processo que caiu volta para a fila quando a lease vence (`JOBS_LEASE_MS`, 2 min) — cada pega gera um token de lease e só o dono atual conclui, então um worker atrasado nunca sobrescreve o resultado. Se a lease vencer na 3ª tentativa (o processo cai sempre no mesmo documento), o trabalho termina `failed` com `lease_expired` e avisa por webhook. Consulte `GET /v1/jobs/{id}` ou receba um webhook.

Webhooks: quando um trabalho termina, a entrega é gravada na mesma instrução SQL que conclui o trabalho (nunca se perde um aviso) e enviada pelo worker como `POST` JSON `{"id", "event", "createdAt", "data": {"job": {"id", "status", "fileId", "error"}}}`. Respostas 2xx contam como entregue; qualquer outra coisa tenta de novo com espera dobrando (30 s, 1 min, 2 min…) até 8 tentativas. Confira a origem pelo cabeçalho `DocForge-Signature: t=<unix>,v1=<hex>`, onde `v1 = HMAC-SHA256(secret, "<t>.<corpo cru>")`, e recuse `t` com mais de 5 minutos de diferença. Em produção a URL precisa ser `https` e apontar para um endereço público: loopback, redes privadas, link-local/metadados de nuvem e afins são recusados no cadastro (`422 webhook_url_not_allowed`) e de novo na hora de conectar (protege contra DNS rebinding); `WEBHOOKS_ALLOW_PRIVATE=true` libera, e fora de produção já vem liberado para testar com um servidor local — lembrando que, de dentro do container, o seu PC é `host.docker.internal`, não `localhost`. Webhook desativado não recebe nem as entregas pendentes. As entregas rodam num laço próprio, até `WEBHOOK_CONCURRENCY` (4) em paralelo: um render demorado não atrasa avisos e um destino lento não segura os outros. Exemplo em PHP:

```php
[$t, $v1] = sscanf($request->header('DocForge-Signature'), 't=%d,v1=%s');
$ok = abs(time() - $t) <= 300
    && hash_equals(hash_hmac('sha256', $t . '.' . $request->getContent(), config('services.doc_forge.webhook_secret')), $v1);
```

Retenção: todo arquivo tem `expiresAt` (`FILE_RETENTION_DAYS`, padrão 30 dias). Vencido, responde `404` e uma varredura periódica apaga o objeto e o registro, em lotes de 100 até não sobrar nenhum vencido. O payload de um trabalho assíncrono (o HTML do documento) é apagado `JOB_PAYLOAD_RETENTION_DAYS` (padrão 7) dias depois que ele termina; status, arquivo, erro e datas continuam em `GET /v1/jobs/{id}`. Um objeto gravado cujo registro não chegou ao banco é removido na hora; se o processo cair nesse meio, uma varredura a cada `ORPHAN_SWEEP_MS` (6 h) apaga objetos sem registro com mais de `ORPHAN_MIN_AGE_HOURS` (24 h). Ela só olha chaves no formato do serviço (`<cliente>/<arquivo>`) e nunca pega um envio em andamento. Com várias réplicas, cada varredura (retenção e órfãos) roda numa só por vez, sob uma trava consultiva do PostgreSQL; as outras pulam a rodada. A idade do objeto é medida pelo relógio do banco, e os objetos saem em lote (`DeleteObjects`, até 1.000 por chamada).

Cota por cliente: cada chave tem um balde de `RATE_LIMIT_BURST` requisições (padrão = o limite por minuto) que se recarrega a `RATE_LIMIT_PER_MINUTE` por minuto (padrão 600; `0` desliga). Toda resposta autenticada traz `RateLimit-Limit` e `RateLimit-Remaining`; acima da cota vem `429 rate_limited` com `Retry-After`. O balde fica na memória do processo: com N réplicas, o teto efetivo é N vezes o configurado.

Comprimir devolve `compressed`, `bytesBefore` e `bytesAfter`; se o Ghostscript não conseguir diminuir, o arquivo novo é cópia do original (`compressed: false`). Roda com `-dSAFER` (o PDF não lê nem grava arquivos do servidor), sem shell, com tempo máximo (`COMPRESS_TIMEOUT_MS`, 60 s) e no máximo `COMPRESS_CONCURRENCY` (2) ao mesmo tempo. Códigos: `compress_failed` e `compress_timeout` (422), `compressor_busy` e `compressor_unavailable` (503).

Helpers: `{{money centavos}}` → `R$ 1.234,56` (inteiro em centavos), `{{date iso}}` → `06/12/2026` e `{{date iso "datetime"}}` → `06/12/2026, 12:00` (fuso America/Sao_Paulo), `{{upper texto}}`. Partials e acesso a protótipos ficam desligados. Códigos: `invalid_template`, `missing_variable`, `invalid_helper_argument` (422), `template_not_found` (404), `template_too_large` (413, limite 512 KB).

Aplicar o template aos dados (render e prévia) roda numa thread de trabalho com tempo máximo (`TEMPLATE_TIMEOUT_MS`, padrão 2 s). Blocos `{{#each}}` aninhados sobre listas grandes que passarem disso encerram a thread e voltam `422 template_timeout` (com `timeoutMs`); os outros pedidos não esperam por ele.

Criar a chave de um sistema (é exibida uma vez só):

```bash
docker compose exec api node dist/cli.js create-client --name Torque --scopes files:read,files:write
```

### Códigos de erro

Toda resposta de erro é `application/problem+json` com `status`, `code` (estável: trate por ele) e `detail` em português; erros de validação trazem `errors: [{ field, message }]` por campo. Em trabalhos assíncronos, o mesmo `code` aparece em `error.code` do job (mais `lease_expired`, quando o processamento cai 3 vezes no mesmo documento).

| HTTP | `code` | Quando | O que fazer |
| --- | --- | --- | --- |
| 400 | `invalid_request` | Campo faltando ou inválido (veja `errors`), JSON quebrado, id que não é UUID | Corrigir a requisição |
| 400 | `missing_file`, `empty_file` | Upload sem o campo `file` ou vazio | Enviar o arquivo em `multipart/form-data` |
| 401 | `unauthorized` | Sem `Authorization: Bearer df_...`, chave desconhecida ou desativada | Conferir a chave |
| 403 | `forbidden` | Chave sem o escopo da rota (`requiredScope`) | Pedir uma chave com o escopo |
| 404 | `not_found`, `file_not_found`, `job_not_found`, `template_not_found`, `webhook_not_found` | Rota inexistente, recurso de outro cliente ou vencido pela retenção | Conferir o id |
| 413 | `file_too_large`, `html_too_large`, `template_too_large`, `payload_too_large` | Passou do limite (upload `MAX_UPLOAD_MB`, HTML, template 512 KB, corpo JSON) | Reduzir o conteúdo |
| 413 | `merge_too_large`, `images_too_large` | Arquivos de um `merge` ou de um `images/to-pdf` somam mais que `MERGE_MAX_TOTAL_MB` (padrão 100) (`totalBytes`, `maxBytes`) | Juntar em partes ou comprimir antes |
| 415 | `unsupported_file_type` | Conteúdo não é PDF/PNG/JPEG (conferido pelos bytes, não pelo nome) | Enviar um tipo aceito |
| 415 | `unsupported_media_type` | Upload sem multipart ou corpo que não é `application/json` | Ajustar o `Content-Type` |
| 422 | `too_many_pages`, `render_timeout` | Documento acima do limite de páginas ou do tempo de render | Dividir o documento ou simplificar o HTML |
| 422 | `invalid_template`, `missing_variable`, `invalid_helper_argument` | Handlebars com erro, variável usada sem valor, argumento de helper inválido | Corrigir o template ou os `data` |
| 422 | `template_timeout` | Aplicar o template aos dados passou de `TEMPLATE_TIMEOUT_MS` (`timeoutMs`) | Evitar `{{#each}}` aninhado sobre listas grandes ou enviar menos dados |
| 422 | `worker_out_of_memory` | Processar o pedido passou do heap da thread, `WORKER_MAX_MEMORY_MB` (`maxMemoryMb`); a thread é trocada e os outros pedidos seguem | Enviar menos dados ou dividir o pedido |
| 422 | `not_a_pdf`, `encrypted_pdf`, `invalid_range`, `unsupported_characters` | Operação de PDF sobre arquivo errado, protegido, intervalo fora das páginas, carimbo com emoji | Ajustar o arquivo ou os parâmetros |
| 422 | `not_an_image`, `invalid_image` | Imagens → PDF com arquivo que não é imagem ou está corrompido | Enviar PNG/JPEG válido |
| 422 | `compress_failed`, `compress_timeout` | Ghostscript não conseguiu ou passou de `COMPRESS_TIMEOUT_MS` | Usar o original |
| 422 | `image_too_large` | PNG acima de 40 milhões de pixels, ou PNGs do pedido acima de 60 milhões (`maxPixels`) | Reduzir a resolução, enviar em JPEG ou dividir o pedido |
| 422 | `invalid_margins` | As margens não deixam espaço para o conteúdo | Diminuir as margens |
| 422 | `webhook_url_not_allowed`, `insecure_webhook_url` | Webhook para rede privada ou sem `https` em produção | Usar URL pública `https` |
| 429 | `rate_limited` | Cliente passou da cota (`RATE_LIMIT_PER_MINUTE`, padrão 600/min); cabeçalho `Retry-After` e `retryAfterSeconds` | Esperar os segundos indicados |
| 503 | `renderer_busy`, `compressor_busy`, `workers_busy` | Fila de render, compressão ou das threads de trabalho cheia, ou espera por thread acima de `WORKER_QUEUE_TIMEOUT_MS` (`retryAfterSeconds`) | Tentar de novo em instantes (ou usar `async: true`) |
| 503 | `shutting_down` | O processo está encerrando (`retryAfterSeconds`) | Tentar de novo em instantes |
| 503 | `compressor_unavailable` | Ghostscript ausente no servidor | Avisar o operador |
| 500 | `internal_error` | Falha inesperada (detalhe só no log; o corpo traz `trace_id` para achar a linha) | Tentar de novo; persistindo, avisar o operador com o `trace_id` |

## Observabilidade

- **Rastreio W3C**: toda requisição aceita o cabeçalho [`traceparent`](https://www.w3.org/TR/trace-context/) (inválido ou ausente → rastreio novo) e abre um trecho próprio. Todas as linhas de log da requisição (JSON do pino) trazem `trace_id` e `span_id`. O render assíncrono guarda o rastreio em `jobs.traceparent`; cada tentativa do worker é um trecho filho e gera a linha `trabalho concluído` / `trabalho falhou` / `trabalho volta para a fila` com o mesmo `trace_id`. Template e imagens → PDF rodam nas threads de trabalho com o trecho do pedido: tarefa cortada por tempo ou memória vira o aviso `tarefa da thread de trabalho interrompida`, e erro inesperado dentro da thread sai como `falha na thread de trabalho` com a pilha. Cada tentativa de webhook é outro trecho filho, vai no cabeçalho `traceparent` e gera `webhook entregue` / `falha ao entregar webhook` (sem URL nem segredo). Um 500 devolve `trace_id` no corpo. O `tracestate` ainda não é repassado.
- **Métricas Prometheus**: `GET /metrics` num listener separado, ligado por `METRICS_ADDR` (`:9464`, `127.0.0.1:9464`; vazio = desligado). No compose ele fica em `:9464` só na rede interna, sem porta publicada; a API pública responde 404 em `/metrics`. Séries:

| Métrica | Rótulos | O que mede |
|---|---|---|
| `docforge_jobs_total` | `kind` (render), `result` (succeeded, retry, lease_lost, lease_expired ou o `code` do erro, ex.: `render_timeout`) | Tentativas de trabalho da fila por resultado |
| `docforge_job_duration_seconds` | `kind`, `outcome` (succeeded, failed, retry, lease_lost) | Duração de cada tentativa |
| `docforge_job_queue` | `state` (due, scheduled, running) | Trabalhos no banco (cache de 5 s, prazo de 1,5 s, aplicado também no banco). Toda réplica vê o mesmo valor: use `max`, não `sum` |
| `docforge_job_queue_oldest_due_seconds`, `docforge_queue_up` | — | Espera do trabalho vencido mais antigo; 0 se a leitura das filas falhou |
| `docforge_webhook_queue` | `state` (due, scheduled) | Entregas de webhook pendentes no banco |
| `docforge_worker_threads` | `state` (busy, idle, max) | Threads de trabalho deste processo |
| `docforge_worker_queue` | — | Tarefas esperando thread livre (acima de `WORKER_MAX_QUEUE` → 503 `workers_busy`) |
| `docforge_worker_tasks_total`, `docforge_worker_task_duration_seconds` | `task` (imagesToPdf, renderTemplate), `result` (ok, error ou o `code`, ex.: `template_timeout`) | Tarefas das threads |
| `docforge_http_request_duration_seconds` | `method`, `route` (modelo, ex.: `/v1/jobs/:id`; sem rota = `other`), `status_code` | Latência por rota |
| `docforge_webhook_delivery_attempts_total`, `docforge_webhook_delivery_duration_seconds` | `event`, `result` (delivered, retry, failed) | Tentativas de entrega |
| `docforge_webhook_deliveries_in_flight` | — | Entregas em andamento no processo |
| `docforge_process_*`, `docforge_nodejs_*` | — | CPU, memória, event loop e GC do processo |

Nenhum rótulo leva id de cliente, chave, arquivo, trabalho, template ou dado pessoal.

```bash
docker compose exec api node -e "fetch('http://127.0.0.1:9464/metrics').then((r) => r.text()).then(console.log)"
```

## SDKs

- **TypeScript** — [`sdk/typescript`](sdk/typescript): sem dependências (fetch + Web Crypto), tipado, com `verifyWebhook`.
- **Laravel** — [`sdk/laravel`](sdk/laravel): `DocForgeClient` injetável, novas tentativas em 503 e middleware `docforge.webhook`.

Os dois transformam erros da API em exceções com o `code` estável (`missing_variable`, `too_many_pages`, …) e conferem a assinatura `DocForge-Signature` exatamente como o servidor a gera (testado no CI).

## Imagem Docker

A cada push na `main` com o CI verde, a imagem é publicada no GitHub Container Registry (quando a variável de repositório `GHCR_PUBLISH` está como `true`):

```bash
docker pull ghcr.io/matheus-henrique-santos/doc-forge:latest      # última da main
docker pull ghcr.io/matheus-henrique-santos/doc-forge:sha-<curto> # fixa num commit (recomendado em outro projeto)
```

Para usar em outro `compose.yaml`, troque o `build: .` do serviço `api` por `image: ghcr.io/matheus-henrique-santos/doc-forge:sha-<curto>` e mantenha as mesmas variáveis de ambiente do [`compose.yaml`](compose.yaml) deste repositório. A imagem roda como usuário não-root e traz o rótulo `org.opencontainers.image.revision` com o commit de origem.

## Rodar localmente

Pré-requisito: Docker Desktop (no Windows, com o backend WSL2) ou Docker Engine no Linux/WSL. Não precisa de Node instalado.

**Windows (PowerShell)**

```powershell
git clone https://github.com/Matheus-Henrique-Santos/doc-forge.git
cd doc-forge
.\dev.ps1                  # sobe; também: -Acao Down | Reset | Logs | Status | Validate
```

Se o PowerShell bloquear o script: `powershell -ExecutionPolicy Bypass -File .\dev.ps1`.

**WSL / Linux**

```bash
git clone https://github.com/Matheus-Henrique-Santos/doc-forge.git ~/doc-forge
cd ~/doc-forge
./dev.sh                   # sobe; também: down | reset | logs | status | validate
```

O script confere o Docker, cria o `.env`, checa se as portas estão livres, sobe a stack e espera o healthcheck.

| O quê | Endereço |
| --- | --- |
| API | http://localhost:8100 (`/health`) |
| Console do RustFS | http://localhost:8105 (usuário `docforge`, senha `docforge-dev-secret`) |
| Chave de API dev | `df_dev_matheus_123` (cliente "Matheus", todos os escopos) |

A chave dev só é criada com `DEV_SEED=true` e o serviço se recusa a subir com ela em `APP_ENV=production`.

Testes (precisa de Node 24 e Docker):

```bash
npm ci
npx playwright install --with-deps --only-shell chromium
npm run typecheck
npm test
```

### Validar no seu PC

Um comando sobe a stack (se ainda não estiver no ar) e percorre a API como um cliente faria: envia e baixa arquivo, converte HTML em PDF, gera um recibo por template, junta, carimba e divide, transforma imagens em PDF, comprime e usa a fila.

```bash
./dev.sh validate          # WSL / Linux
```

```powershell
.\dev.ps1 Validate         # Windows (PowerShell 5.1 ou 7)
```

Precisa do **Node.js 20+** (Windows: `winget install OpenJS.NodeJS.LTS`; WSL: `nvm install --lts`), sem instalar pacote nenhum. Cada fluxo sai com ✓ ou ✗ e o motivo, e no fim vem o resumo:

```text
Validação: 8/8 fluxos ok
Relatório: validacao/2026-12-17_2105/relatorio.md
```

A pasta `validacao/<data>/` (fora do Git) guarda `relatorio.md`, `resultado.json` e os PDFs gerados (`orcamento-42.pdf`, `recibo-8.pdf`, `pacote-carimbado.pdf`…), para abrir e conferir. O código de saída é diferente de 0 se algum fluxo falhar. O CI roda os dois scripts a cada mudança.

## Roadmap

- [x] **A** — base do serviço, chave de API multi-cliente, armazenamento com URL assinada, Docker e CI
- [x] **B** — HTML → PDF com Chromium headless (sem rede externa, timeout, limite de páginas)
- [x] **C** — templates versionados (Handlebars + CSS) e prévia
- [x] **D1** — juntar, dividir e carimbar PDFs
- [x] **D2** — comprimir PDFs (Ghostscript)
- [x] **E** — imagens → PDF
- [x] **F1** — render assíncrono (fila no PostgreSQL) e retenção de arquivos
- [x] **F2** — webhooks assinados (HMAC) com novas tentativas e histórico de entregas
- [x] **G1** — OpenAPI 3.1 e Swagger UI
- [x] **G2** — SDKs (Laravel e TypeScript)
- [x] **G3** — rastreio W3C (`traceparent` no log, no trabalho, nas threads e no webhook) e métricas Prometheus em listener separado
- [ ] **H** — revisão de ponta a ponta

## Licença

MIT
