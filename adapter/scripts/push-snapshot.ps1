#!/usr/bin/env pwsh
# 把当前工作树里的 adapter 推成“单提交快照”，不带 openai/codex 的上游历史。
#
# 用法（在 adapter/ 目录或仓库任意位置执行均可）：
#   pwsh scripts/push-snapshot.ps1 -DryRun
#   pwsh scripts/push-snapshot.ps1 -Force -Message "Snapshot: 2026-01-02"
#   pwsh scripts/push-snapshot.ps1 -Remote ultrametis -Branch main -Force
#
# 快照内容：adapter/ 全部文件 + codex-rs/models-manager/{prompt.md,models.json}
# + 由 adapter/README.md 复制生成的根 README.md。

[CmdletBinding()]
param(
  [string]$Remote = "ultrametis",
  [string]$Branch = "main",
  [string]$Message = "",
  [switch]$Force,
  [switch]$DryRun,
  [switch]$SkipTests
)

$ErrorActionPreference = "Stop"

$adapterDir = Split-Path -Parent $PSScriptRoot
$repoRoot = Split-Path -Parent $adapterDir

function Invoke-Git {
  param([string[]]$GitArgs)
  $output = & git -C $repoRoot @GitArgs 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw ("git " + ($GitArgs -join " ") + " 失败`n" + (($output | Out-String).Trim()))
  }
  return (($output | Out-String).Trim())
}

try {
  # ---------- 基本校验 ----------
  if (-not (Test-Path (Join-Path $adapterDir "package.json"))) {
    throw "找不到 adapter/package.json，脚本应位于 adapter/scripts 下"
  }
  foreach ($asset in @("codex-rs/models-manager/prompt.md", "codex-rs/models-manager/models.json")) {
    if (-not (Test-Path (Join-Path $repoRoot $asset))) {
      throw "缺少构建资源 $asset（应位于仓库根目录）"
    }
  }
  if ([string]::IsNullOrWhiteSpace((Invoke-Git -GitArgs @("config", "user.email")))) {
    throw "仓库未配置 user.email，请先执行：git config user.email `"you@example.com`""
  }

  # ---------- 测试 ----------
  if (-not $SkipTests) {
    Write-Host "==> 运行测试 (npm test)"
    & npm --prefix $adapterDir test
    if ($LASTEXITCODE -ne 0) {
      throw "测试失败，已中止推送"
    }
  } else {
    Write-Host "==> 跳过测试 (-SkipTests)"
  }

  # ---------- 用临时索引生成快照树 ----------
  $tempIndex = Join-Path ([IO.Path]::GetTempPath()) ("corge-snapshot-" + [guid]::NewGuid().ToString("N") + ".index")
  $env:GIT_INDEX_FILE = $tempIndex
  try {
    Invoke-Git -GitArgs @("read-tree", "--empty") | Out-Null
    # 直接索引工作树，未提交的改动也会进入快照；.gitignore 仍然生效。
    Invoke-Git -GitArgs @("add", "-A", "--", "adapter") | Out-Null
    Invoke-Git -GitArgs @("add", "-A", "--", "codex-rs/models-manager/prompt.md", "codex-rs/models-manager/models.json") | Out-Null
    # 仓库根 README 由 adapter/README.md 生成，避免两份文档不同步。
    # hash-object 会把 CRLF 警告写到 stderr，这里只取 stdout 的哈希。
    $readmeOutput = & git -C $repoRoot hash-object -w -- adapter/README.md 2>$null
    if ($LASTEXITCODE -ne 0) {
      throw "git hash-object 生成 README 失败"
    }
    $readmeBlob = ($readmeOutput | Select-Object -Last 1).Trim()
    Invoke-Git -GitArgs @("update-index", "--add", "--cacheinfo", "100644,$readmeBlob,README.md") | Out-Null
    $tree = Invoke-Git -GitArgs @("write-tree")
  } finally {
    Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue
    Remove-Item $tempIndex -Force -ErrorAction SilentlyContinue
  }

  $fileCount = ((Invoke-Git -GitArgs @("ls-tree", "-r", "--name-only", $tree)) -split "`n" | Where-Object { $_ }).Count

  # ---------- 疑似密钥扫描 ----------
  $scan = & git -C $repoRoot grep -I -n -E "sk-[A-Za-z0-9]{16,}" $tree 2>$null
  if ($LASTEXITCODE -eq 0) {
    throw ("快照中疑似包含 API Key，已中止：`n" + (($scan | Out-String).Trim()))
  }

  # ---------- 生成提交 ----------
  if ([string]::IsNullOrWhiteSpace($Message)) {
    $Message = "Snapshot: " + (Get-Date -Format "yyyy-MM-dd HH:mm")
  }
  $commit = Invoke-Git -GitArgs @("commit-tree", $tree, "-m", $Message)

  Write-Host ("==> 快照提交 {0}（{1} 个文件）" -f $commit.Substring(0, 10), $fileCount)
  Write-Host "    内容：adapter/ + codex-rs/models-manager/{prompt.md,models.json} + README.md"

  # 保留本地分支，便于查看/对比上一次推送。
  Invoke-Git -GitArgs @("branch", "-f", "corge-snapshot", $commit) | Out-Null

  if ($DryRun) {
    Write-Host "==> -DryRun：未推送"
    exit 0
  }

  # ---------- 检查远端并推送 ----------
  $remoteLine = (& git -C $repoRoot ls-remote --heads $Remote $Branch 2>$null | Out-String).Trim()
  $existing = $null
  if ($remoteLine) {
    $existing = ($remoteLine -split "\s+")[0]
  }

  $refspec = "corge-snapshot:refs/heads/${Branch}"

  if ($existing) {
    if (-not $Force) {
      throw "远端 $Remote/$Branch 已存在（$($existing.Substring(0, 10))）。确认覆盖旧快照请加 -Force"
    }
    Write-Host "==> 覆盖 $Remote/$Branch（原 $($existing.Substring(0, 10))）"
    Invoke-Git -GitArgs @("push", "--force-with-lease=refs/heads/${Branch}:$existing", $Remote, $refspec) | Out-Null
  } else {
    Write-Host "==> 推送 $Remote/$Branch"
    Invoke-Git -GitArgs @("push", $Remote, $refspec) | Out-Null
  }

  Write-Host ("==> 完成：{0}/{1} = {2}" -f $Remote, $Branch, $commit.Substring(0, 10))
} catch {
  Write-Host ""
  Write-Host ("错误: " + $_.Exception.Message) -ForegroundColor Red
  exit 1
}
