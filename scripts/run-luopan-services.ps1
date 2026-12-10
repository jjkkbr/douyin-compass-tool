$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$logDir = Join-Path $root 'logs'
$pidFile = Join-Path $root 'data\luopan-service-supervisor.pid'
$tsx = Join-Path $root 'backend\node_modules\tsx\dist\cli.mjs'
$entry = Join-Path $root 'backend\src\index.ts'
$frpc = Join-Path $root 'frp\frpc.exe'
$frpcConfig = Join-Path $root 'frp\frpc.toml'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$mutex = [System.Threading.Mutex]::new($false, 'Local\LuopanServiceSupervisor')

try {
  if (-not $mutex.WaitOne(0)) { exit 0 }
} catch [System.Threading.AbandonedMutexException] {
}

New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Set-Content -LiteralPath $pidFile -Value $PID -NoNewline
$children = @{}

function Start-Child([string]$name, [string]$file, [string[]]$arguments) {
  $stdout = Join-Path $logDir "$name.out.log"
  $stderr = Join-Path $logDir "$name.err.log"
  Start-Process -FilePath $file -ArgumentList $arguments -WorkingDirectory $root `
    -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
}

try {
  if (-not (Test-Path -LiteralPath $tsx) -or -not (Test-Path -LiteralPath $frpcConfig)) {
    throw 'Backend dependencies or frpc configuration are missing.'
  }
  while ($true) {
    foreach ($name in @('backend', 'frpc')) {
      if (-not $children.ContainsKey($name) -or $children[$name].HasExited) {
        if ($name -eq 'backend') {
          $children[$name] = Start-Child $name $node @("`"$tsx`"", "`"$entry`"")
        } else {
          $children[$name] = Start-Child $name $frpc @('-c', "`"$frpcConfig`"")
        }
      }
    }
    Start-Sleep -Seconds 5
  }
} finally {
  foreach ($process in $children.Values) {
    if (-not $process.HasExited) { & taskkill.exe /PID $process.Id /T /F *> $null }
  }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
