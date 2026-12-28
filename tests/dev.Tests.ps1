# Testes do dev.ps1 (Pester 5), no Windows PowerShell 5.1 e no PowerShell 7 (Linux e Windows).
# Carrega só a função Invoke-Sondagem pelo AST, sem executar o script (que subiria a stack); os
# casos "ajuda", "sem Docker" e "Up com docker falso" rodam o script de verdade num processo filho.
# Este arquivo tem BOM: sem ele o 5.1 leria os acentos como ANSI.
BeforeAll {
    $script:DevPs1 = Join-Path (Join-Path $PSScriptRoot '..') 'dev.ps1'
    # $IsWindows não existe no 5.1 (que só roda no Windows).
    $script:EhWindows = [System.Environment]::OSVersion.Platform -eq 'Win32NT'
    # Portas que o dev.ps1 lê do .env e o que o "Up" precisa mostrar no fim.
    $script:Portas = @('APP_PORT', 'S3_PORT', 'S3_CONSOLE_PORT')
    $script:SaidaDoUp = 'df_dev_matheus_123'

    # Roda um dev.ps1 no mesmo PowerShell deste teste (powershell.exe 5.1 ou pwsh), com um PATH
    # sem nenhuma pasta que tenha o docker de verdade e, se pedido, com uma pasta na frente.
    function Invoke-DevPs1([string] $Arquivo, [string[]] $Argumentos, [string] $PastaNaFrente) {
        $exe = (Get-Process -Id $PID).Path
        $nomes = @('docker', 'docker.exe', 'docker.cmd', 'docker.bat')
        $separador = [System.IO.Path]::PathSeparator
        $pastas = @($env:PATH -split [regex]::Escape($separador) | Where-Object {
                $pasta = $_
                $pasta -and -not ($nomes | Where-Object { Test-Path -LiteralPath (Join-Path $pasta $_) -PathType Leaf })
            })
        if ($PastaNaFrente) { $pastas = @($PastaNaFrente) + $pastas }
        $parametros = @('-NoProfile')
        if ($script:EhWindows) { $parametros += @('-ExecutionPolicy', 'Bypass') }
        $parametros += @('-File', $Arquivo) + $Argumentos
        $pathAntes = $env:PATH
        $ErrorActionPreference = 'Continue'
        try {
            $env:PATH = $pastas -join $separador
            $saida = & $exe @parametros 2>&1 | Out-String
            $codigo = $LASTEXITCODE
        } finally {
            $env:PATH = $pathAntes
        }
        return @{ Saida = $saida; Codigo = $codigo }
    }

    function Get-PortaLivre {
        $ouvinte = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
        $ouvinte.Start()
        try { return $ouvinte.LocalEndpoint.Port } finally { $ouvinte.Stop() }
    }

    $erros = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:DevPs1, [ref]$null, [ref]$erros)
    $funcao = $ast.Find({
            param($no)
            $no -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $no.Name -eq 'Invoke-Sondagem'
        }, $true)
    if (-not $funcao) { throw 'Função Invoke-Sondagem não encontrada no dev.ps1' }
    . ([scriptblock]::Create($funcao.Extent.Text))
}

Describe 'Invoke-Sondagem' {
    BeforeEach { $ErrorActionPreference = 'Stop' }

    It 'comando inexistente devolve Ok falso, sem exceção' {
        { $script:r = Invoke-Sondagem { comando-que-nao-existe-xyz --versao } } | Should -Not -Throw
        $script:r.Ok | Should -BeFalse
    }

    # cmd no Windows, sh no Linux: o caso que importa é o stderr de um comando nativo no 5.1.
    It 'comando nativo que escreve no stderr e sai com erro devolve Ok falso, sem exceção' {
        $falha = if ($EhWindows) { { cmd /c 'echo falhou 1>&2 & exit /b 3' } } else { { sh -c 'echo falhou >&2; exit 3' } }
        { $script:r = Invoke-Sondagem $falha } | Should -Not -Throw
        $script:r.Ok | Should -BeFalse
    }

    It 'comando nativo com sucesso devolve Ok verdadeiro e a saída' {
        $sucesso = if ($EhWindows) { { cmd /c 'echo aviso 1>&2& echo pronto' } } else { { sh -c 'echo aviso >&2; echo pronto' } }
        $r = Invoke-Sondagem $sucesso
        $r.Ok | Should -BeTrue
        $r.Saida | Should -Be 'pronto'
    }
}

Describe 'dev.ps1 no Windows PowerShell 5.1' {
    It 'o arquivo é só ASCII ou começa com BOM (o 5.1 lê UTF-8 sem BOM como ANSI)' {
        $bytes = [System.IO.File]::ReadAllBytes($DevPs1)
        $temBom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
        $foraDoAscii = @($bytes | Where-Object { $_ -gt 0x7F }).Count
        ($temBom -or $foraDoAscii -eq 0) | Should -BeTrue -Because "achei $foraDoAscii bytes fora do ASCII sem BOM"
    }

    It 'não usa sintaxe que só existe no PowerShell 7 (??, ?., ternário, &&, ||, -Parallel)' {
        $tokens = $null
        $erros = $null
        [System.Management.Automation.Language.Parser]::ParseFile($DevPs1, [ref]$tokens, [ref]$erros) | Out-Null
        $erros | Should -BeNullOrEmpty
        # No 5.1 esses operadores já são erro de parse; no 7 aparecem como tokens próprios.
        $so7 = @('QuestionMark', 'QuestionDot', 'QuestionLBracket', 'QuestionQuestion', 'QuestionQuestionEquals', 'AndAnd', 'OrOr')
        $proibidos = @($tokens | Where-Object { "$($_.Kind)" -in $so7 -or ("$($_.Kind)" -eq 'Parameter' -and $_.Text -eq '-Parallel') })
        @($proibidos | ForEach-Object { "linha $($_.Extent.StartLineNumber): $($_.Text)" }) | Should -BeNullOrEmpty
    }

    It 'Help mostra os comandos e sai com 0, mesmo sem o Docker' {
        $r = Invoke-DevPs1 $DevPs1 @('help')
        $r.Codigo | Should -Be 0
        $r.Saida | Should -Match 'Acao Help'
        $r.Saida | Should -Match 'Acao Validate'
        $r.Saida | Should -Not -Match 'Docker Desktop n.o encontrado'
    }

    It 'sem o Docker no PATH: mensagem clara, código de saída 1 e nenhum stack trace' {
        $r = Invoke-DevPs1 $DevPs1 @()
        $r.Codigo | Should -Be 1
        $r.Saida | Should -Match 'ERRO: Docker Desktop n.o encontrado'
        $r.Saida | Should -Match 'docker\.com/products/docker-desktop'
        $r.Saida | Should -Not -Match 'CategoryInfo|FullyQualifiedErrorId|ScriptStackTrace|At line|At .+dev\.ps1:\d+'
    }

    It 'Up com um docker falso respeita as portas do .env e imprime como usar (chave dev)' {
        $pasta = Join-Path $TestDrive 'servico'
        $bin = Join-Path $TestDrive 'bin'
        New-Item -ItemType Directory -Path $pasta, $bin | Out-Null
        Copy-Item -LiteralPath $DevPs1 -Destination $pasta
        if ($EhWindows) {
            [System.IO.File]::WriteAllText((Join-Path $bin 'docker.cmd'), "@exit /b 0`r`n")
        } else {
            [System.IO.File]::WriteAllText((Join-Path $bin 'docker'), "#!/bin/sh`nexit 0`n")
            chmod +x (Join-Path $bin 'docker')
        }
        $linhasEnv = @(foreach ($nome in $Portas) { "$nome=$(Get-PortaLivre)" })
        [System.IO.File]::WriteAllLines((Join-Path $pasta '.env'), [string[]] @($linhasEnv))
        $porta = ($linhasEnv[0] -split '=')[1]

        $r = Invoke-DevPs1 (Join-Path $pasta 'dev.ps1') @() $bin
        $r.Codigo | Should -Be 0 -Because $r.Saida
        $r.Saida | Should -Match "localhost:$porta/"
        $r.Saida | Should -Match $SaidaDoUp
    }
}
