<#
.SYNOPSIS
    Sobe o doc-forge localmente no Windows (PowerShell + Docker Desktop com WSL2).
.EXAMPLE
    .\dev.ps1                # sobe
    .\dev.ps1 -Acao Status
    .\dev.ps1 -Acao Reset -Sim
    .\dev.ps1 -Acao Validate   # confere a API de ponta a ponta (sobe a stack se preciso)
    .\dev.ps1 -Acao Help       # esta ajuda (não precisa do Docker)
.NOTES
    Roda no Windows PowerShell 5.1 (o que vem no Windows 10/11) e no PowerShell 7.x.
#>
[CmdletBinding()]
param(
    [ValidateSet('Up', 'Down', 'Reset', 'Logs', 'Status', 'Validate', 'Help')]
    [string]$Acao = 'Up',
    [switch]$Sim
)

# Este arquivo tem BOM (o 5.1 lê script UTF-8 sem BOM como ANSI e quebra acentos e aspas);
# tests/dev.Tests.ps1 e o job dev-ps1-windows do CI conferem.
$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot
$ScriptFile = $PSCommandPath

function Stop-ComErro([string]$Mensagem) {
    Write-Host "ERRO: $Mensagem" -ForegroundColor Red
    exit 1
}

# No Windows PowerShell 5.1, stderr de comando nativo redirecionado vira erro e, com
# ErrorActionPreference = Stop, encerra o script antes da nossa mensagem. As sondagens
# do Docker rodam com Continue e só olham o código de saída.
function Invoke-Sondagem([scriptblock]$Bloco) {
    $ErrorActionPreference = 'Continue'
    # Comando inexistente não mexe no LASTEXITCODE: sem zerar antes, um 0 antigo diria "ok".
    $global:LASTEXITCODE = -1
    try {
        $saida = & $Bloco 2>$null
    } catch {
        return @{ Ok = $false; Saida = $null }
    }
    return @{ Ok = ($LASTEXITCODE -eq 0); Saida = $saida }
}

function Test-Docker {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        Stop-ComErro 'Docker Desktop não encontrado (comando docker fora do PATH). Instale o Docker Desktop (https://www.docker.com/products/docker-desktop/) com o backend WSL2.'
    }
    if (-not (Invoke-Sondagem { docker info }).Ok) { Stop-ComErro 'O Docker não está rodando. Abra o Docker Desktop e tente de novo.' }
    if (-not (Invoke-Sondagem { docker compose version }).Ok) { Stop-ComErro "Docker Compose v2 não encontrado (comando 'docker compose')." }
}

function Read-DevEnv {
    if (-not (Test-Path .env)) {
        Copy-Item .env.example .env
        Write-Host 'Criado .env a partir do .env.example'
    }
    $valores = @{ APP_PORT = '8100'; S3_PORT = '8106'; S3_CONSOLE_PORT = '8105' }
    foreach ($linha in Get-Content .env) {
        if ($linha -match '^APP_PORT=(\d+)\s*$') { $valores.APP_PORT = $Matches[1] }
        if ($linha -match '^S3_PORT=(\d+)\s*$') { $valores.S3_PORT = $Matches[1] }
        if ($linha -match '^S3_CONSOLE_PORT=(\d+)\s*$') { $valores.S3_CONSOLE_PORT = $Matches[1] }
    }
    return $valores
}

function Test-PortaOcupada([int]$Porta) {
    $cliente = New-Object System.Net.Sockets.TcpClient
    try {
        $tentativa = $cliente.BeginConnect('127.0.0.1', $Porta, $null, $null)
        return ($tentativa.AsyncWaitHandle.WaitOne(300) -and $cliente.Connected)
    } finally {
        $cliente.Close()
    }
}

function Test-Portas($Valores) {
    $rodando = (Invoke-Sondagem { docker compose ps -q --status running api }).Saida
    if ($rodando) { return }
    foreach ($porta in @($Valores.APP_PORT, $Valores.S3_PORT, $Valores.S3_CONSOLE_PORT)) {
        if (Test-PortaOcupada ([int]$porta)) {
            $dono = docker ps --filter "publish=$porta" --format '{{.Names}}' | Select-Object -First 1
            $complemento = if ($dono) { " pelo container $dono" } else { '' }
            Stop-ComErro "porta $porta em uso$complemento. Pare o outro processo ou mude a porta no .env."
        }
    }
}

function Start-Stack {
    Test-Docker
    $valores = Read-DevEnv
    Test-Portas $valores
    Write-Host 'Subindo a stack (o primeiro build baixa as dependências do Node; pode levar alguns minutos)...'
    docker compose up -d --build --wait
    if ($LASTEXITCODE -ne 0) { Stop-ComErro 'a stack não ficou saudável. Veja: .\dev.ps1 -Acao Logs' }
    Write-Host ''
    Write-Host 'doc-forge no ar:' -ForegroundColor Green
    Write-Host "  Saúde:     http://localhost:$($valores.APP_PORT)/health"
    Write-Host "  API docs:  http://localhost:$($valores.APP_PORT)/docs  (Swagger UI; Authorize com a chave dev)"
    Write-Host "  Arquivos:  http://localhost:$($valores.S3_CONSOLE_PORT)  (console do RustFS; usuário/senha: S3_ACCESS_KEY/S3_SECRET_KEY do .env)"
    Write-Host '  Chave dev: df_dev_matheus_123  (cliente "Matheus", todos os escopos; só em desenvolvimento)'
    Write-Host "  Exemplo:   curl.exe -s http://localhost:$($valores.APP_PORT)/v1/files -H 'Authorization: Bearer df_dev_matheus_123' -F file=@documento.pdf"
}

# Confere a API de ponta a ponta (validate/validate.mjs); sobe a stack antes, se preciso.
function Invoke-Validate {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Stop-ComErro "Node.js não encontrado (a validação usa Node 20+). Instale com 'winget install OpenJS.NodeJS.LTS' e abra outro terminal."
    }
    $valores = Read-DevEnv
    $url = "http://localhost:$($valores.APP_PORT)"
    try {
        Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "$url/health" | Out-Null
    } catch {
        Start-Stack
    }
    $argumentos = @('validate/validate.mjs', '--base-url', $url)
    & node @argumentos
    exit $LASTEXITCODE
}

# A ajuda é o bloco de comentário do topo (uma fonte só), sem os títulos .SYNOPSIS/.EXAMPLE.
function Show-Help {
    $dentro = $false
    foreach ($linha in [System.IO.File]::ReadAllLines($ScriptFile)) {
        if ($linha -match '^<#') { $dentro = $true; continue }
        if ($linha -match '^#>') { break }
        if ($dentro -and $linha -notmatch '^\.[A-Z]+') { Write-Host $linha }
    }
}

switch ($Acao) {
    'Help' { Show-Help }
    'Up' { Start-Stack }
    'Validate' { Invoke-Validate }
    'Down' { Test-Docker; docker compose down }
    'Reset' {
        Test-Docker
        if (-not $Sim) {
            $resposta = Read-Host 'Isto apaga o banco e os arquivos locais (volumes) e a imagem. Continuar? [s/N]'
            if ($resposta -notmatch '^[sS]$') { Write-Host 'Cancelado.'; exit 0 }
        }
        docker compose down -v --rmi local
        Start-Stack
    }
    'Logs' { Test-Docker; docker compose logs -f --tail=200 }
    'Status' {
        Test-Docker
        $valores = Read-DevEnv
        docker compose ps
        try {
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://localhost:$($valores.APP_PORT)/health" | Out-Null
            Write-Host "Saúde: OK (http://localhost:$($valores.APP_PORT)/health)"
        } catch {
            Write-Host 'Saúde: fora do ar'
        }
    }
}
