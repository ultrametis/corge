#!/usr/bin/env pwsh
# 启动 codex-adapter（如未运行）并调用 Codex CLI。
#
# 模型名、上下文长度与最大输出长度都在填入 key 后从上游 /models 自动获取，
# 脚本只决定“优先选哪个模型”。
#
# 示例：
#   $env:ZAI_API_KEY = "xxx"
#   pwsh adapter/config/run-codex.ps1 -Profile zai
#   pwsh adapter/config/run-codex.ps1 -Profile deepseek exec "解释这段代码"
#   pwsh adapter/config/run-codex.ps1 -Profile zai -Model "glm-5.4[1m]"

[CmdletBinding()]
param(
    [ValidateSet("zai", "deepseek", "deepseek-pro")]
    [string]$Profile = "zai",

    [int]$Port = 8787,

    [string]$CodexBin = "codex",

    # 手动指定模型；不填则按 Prefer 规则从上游模型列表中选择。
    [string]$Model,

    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$CodexArgs
)

$ErrorActionPreference = "Stop"

$profiles = @{
    "zai"          = @{ Provider = "zai"; Prefer = @("glm-5\.4", "glm-(?!.*flash)") }
    "deepseek"     = @{ Provider = "deepseek"; Prefer = @("flash") }
    "deepseek-pro" = @{ Provider = "deepseek"; Prefer = @("v4-pro") }
}

$selection = $profiles[$Profile]
$providerId = $selection.Provider
$keyEnv = if ($providerId -eq "zai") { "ZAI_API_KEY" } else { "DEEPSEEK_API_KEY" }

$previousToken = $env:ADAPTER_TOKEN
$zaiKey = $env:ZAI_API_KEY
$deepseekKey = $env:DEEPSEEK_API_KEY
if (-not $env:ADAPTER_TOKEN) {
    $env:ADAPTER_TOKEN = [guid]::NewGuid().ToString("N")
}
$headers = @{ Authorization = "Bearer $env:ADAPTER_TOKEN" }

$scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$adapterScript = Join-Path $scriptRoot "..\src\adapter.mjs"
$baseUrl = "http://127.0.0.1:$Port/$providerId/v1"
$healthUrl = "http://127.0.0.1:$Port/healthz"
$modelsUrl = "$baseUrl/adapter/models?refresh=1"

function Test-Adapter {
    try {
        $result = Invoke-RestMethod -Headers $headers -Uri $healthUrl -TimeoutSec 2
        return $result.ok -eq $true
    }
    catch {
        return $false
    }
}

$started = $null
$exitCode = 0
try {
    if (-not (Test-Adapter)) {
        $started = Start-Process -FilePath "node" `
            -ArgumentList @($adapterScript, "--port", "$Port") `
            -PassThru -WindowStyle Hidden

        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $deadline -and -not (Test-Adapter)) {
            Start-Sleep -Milliseconds 200
        }

        if (-not (Test-Adapter)) {
            if ($started -and -not $started.HasExited) {
                Stop-Process -Id $started.Id -Force
            }
            throw "codex-adapter 启动失败（端口 $Port）。请手动运行 node `"$adapterScript`" --port $Port 查看错误。"
        }
        Write-Host "codex-adapter 已在后台启动: http://127.0.0.1:$Port"
    }

    $catalog = $null
    try {
        $catalog = Invoke-RestMethod -Headers $headers -Uri $modelsUrl -TimeoutSec 30
    }
    catch {
        throw "无法从 $modelsUrl 获取模型列表，请检查 $keyEnv 是否已设置：$($_.Exception.Message)"
    }

    if ($catalog.source -eq "fallback" -and "$($catalog.error)" -match "未配置") {
        throw "当前适配器进程没有加载已保存的 API Key（可能是旧进程）。请停止旧的 codex-adapter 后重试。"
    }

    $models = @($catalog.models)
    if ($models.Count -eq 0) {
        throw "上游没有返回可用模型（$($catalog.error)）。请确认 $keyEnv 有效。"
    }
    if ($catalog.source -eq "fallback" -and $catalog.error) {
        Write-Warning "上游模型列表获取失败，正在使用内置兜底列表：$($catalog.error)"
    }

    $selectedModel = $null
    $selectedEntry = $null
    if ($Model) {
        $selectedModel = $Model
        $selectedEntry = $models | Where-Object { $_.id -eq $Model } | Select-Object -First 1
        if (-not $selectedEntry) {
            $baseModel = $Model -replace '\[1m\]$', ''
            $selectedEntry = $models | Where-Object { $_.id -eq $baseModel } | Select-Object -First 1
        }
    }
    else {
        foreach ($pattern in $selection.Prefer) {
            $selectedEntry = $models | Where-Object { $_.id -match $pattern } | Select-Object -First 1
            if ($selectedEntry) {
                break
            }
        }
        if (-not $selectedEntry) {
            $selectedEntry = $models | Select-Object -First 1
        }
        $selectedModel = $selectedEntry.id
    }

    $contextWindow = if ($selectedEntry) { [int64]$selectedEntry.contextWindow } else { 0 }
    $maxOutputTokens = if ($selectedEntry) { [int64]$selectedEntry.maxOutputTokens } else { 0 }

    Write-Host "上游模型（来源: $($catalog.source)）:"
    foreach ($entry in $models) {
        $marker = if ($entry.id -eq $selectedModel) { "*" } else { " " }
        Write-Host ("  {0} {1,-28} context={2,-9} max_output={3}" -f $marker, $entry.id, $entry.contextWindow, $entry.maxOutputTokens)
    }
    Write-Host "使用模型: $selectedModel"

    $providerTable = "model_providers.codex_adapter={ name = `"codex-adapter`", base_url = `"$baseUrl`", model_catalog_url = `"$baseUrl/models`", env_key = `"ADAPTER_TOKEN`", wire_api = `"responses`", request_max_retries = 1, stream_max_retries = 1 }"
    $configArgs = @(
        "-c", $providerTable,
        "-c", "model_provider = `"codex_adapter`"",
        "-c", "model = `"$selectedModel`""
    )
    if ($contextWindow -gt 0) {
        $configArgs += @("-c", "model_context_window = $contextWindow")
    }

    # 默认的 codex 通常是 .cmd/.ps1 包装脚本，直接用 PowerShell 传带引号的 -c 参数
    # 可能被 cmd 拆坏；优先解析到 codex.exe 或 npm 包内的 codex.js。
    $codexCommand = $CodexBin
    $codexPrefix = @()
    if ($CodexBin -eq "codex") {
        $resolved = Get-Command codex -ErrorAction SilentlyContinue
        if ($resolved -and $resolved.Source -match '\.exe$') {
            $codexCommand = $resolved.Source
        }
        else {
            try {
                $npmRoot = (& npm root -g).Trim()
                $codexJs = Join-Path $npmRoot "@openai/codex/bin/codex.js"
                if (Test-Path $codexJs) {
                    $codexCommand = "node"
                    $codexPrefix = @($codexJs)
                }
            }
            catch {
                # 找不到 npm 入口时退回 PATH 里的 codex。
            }
        }
    }

    $env:ZAI_API_KEY = $null
    $env:DEEPSEEK_API_KEY = $null
    & $codexCommand @codexPrefix @configArgs @CodexArgs
    $exitCode = $LASTEXITCODE
}
finally {
    $env:ZAI_API_KEY = $zaiKey
    $env:DEEPSEEK_API_KEY = $deepseekKey
    $env:ADAPTER_TOKEN = $previousToken
    if ($started -and -not $started.HasExited) {
        Stop-Process -Id $started.Id -Force
    }
}

exit $exitCode
