$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$pidFile = Join-Path $root 'data\luopan-service-supervisor.pid'
if (-not (Test-Path -LiteralPath $pidFile)) {
  Write-Output '罗盘服务守护进程当前未运行。'
  exit 0
}

$supervisorId = 0
if (-not [int]::TryParse((Get-Content -LiteralPath $pidFile -Raw), [ref]$supervisorId)) {
  throw '服务 PID 文件无效；为避免误停其他进程，未执行停止操作。'
}
$process = Get-CimInstance Win32_Process -Filter "ProcessId = $supervisorId" -ErrorAction SilentlyContinue
if (-not $process) {
  Remove-Item -LiteralPath $pidFile -Force
  Write-Output '旧服务 PID 已清理，当前没有运行中的罗盘服务。'
  exit 0
}
if ($process.Name -notin @('powershell.exe', 'pwsh.exe') -or $process.CommandLine -notlike "*$PSScriptRoot*run-luopan-services.ps1*") {
  throw 'PID 已被其他进程占用；为避免误杀，未执行停止操作。'
}

& taskkill.exe /PID $supervisorId /T /F | Out-Null
Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
Write-Output '罗盘后端与 frpc 已停止。'
