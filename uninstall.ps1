$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Write-Error '未检测到 Node.js（需要 >= 22.13）。请先安装 Node.js 后重试。'
  exit 1
}
& node (Join-Path $ScriptDir 'scripts\uninstall.mjs') @args
exit $LASTEXITCODE
