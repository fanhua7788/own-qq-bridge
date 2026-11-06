# restart-bridge.ps1 - gracefully stop the old bridge (guardian start.bat window, PID in lock file),
# confirm it really exited, then start it again.
# Called by restart.bat: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\restart-bridge.ps1
#
# Order matters:
#   1. kill the start.bat guardian cmd window first, otherwise it relaunches the bridge we just stopped;
#   2. ask the bridge to exit by itself: write state\restart-request, the bridge polls it, closes the
#      SnowLuma WS, saves state, releases the lock and exits;
#   3. wait up to 8s, only then Stop-Process -Force whatever is left.
# Hard-killing makes SnowLuma report code=1006 and invalidates the WS token, so the next start has to
# self-heal the token first (noisy logs, one extra reconnect).
$ErrorActionPreference = 'SilentlyContinue'

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Get-BridgeProcs {
  @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
      $_.CommandLine -and
      $_.CommandLine -like '*bridge.js*' -and
      $_.CommandLine -notlike '*mcp-*' -and
      $_.CommandLine -notlike '*node_modules*'
    })
}

$killed = @()

# 1) PID recorded in the lock file
$lockPath = Join-Path $root 'state\bridge.lock'
if (Test-Path $lockPath) {
  $raw = Get-Content $lockPath -Raw
  if ($raw -match '^\s*(\d+)\s*$') { $killed += [int]$Matches[1] }
}

# 2) Ask the live bridge to shut down gracefully FIRST: killing the start.bat guardian also tears down
#    its console tree, so the bridge may already be gone (or mid-death) by then and never see the request.
$bridges = @(Get-BridgeProcs)
if ($bridges.Count -gt 0) {
  $requestPath = Join-Path $root 'state\restart-request'
  $stateDir = Split-Path -Parent $requestPath
  if (-not (Test-Path $stateDir)) { New-Item -ItemType Directory -Force -Path $stateDir | Out-Null }
  Set-Content -Path $requestPath -Value ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) -Encoding ASCII
  Write-Host '  graceful exit requested (state\restart-request), waiting...'
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Date) -lt $deadline) {
    if (@(Get-BridgeProcs).Count -eq 0) { break }
    Start-Sleep -Milliseconds 400
  }
  Remove-Item $requestPath -ErrorAction SilentlyContinue
}

# 3) Kill start.bat guardian cmd windows (skip this restart script's own window) so they cannot relaunch it.
$guardians = @(Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine -like '*start.bat*' -and $_.CommandLine -notlike '*restart*' })
foreach ($g in $guardians) {
  Write-Host ("  kill guardian cmd PID " + $g.ProcessId)
  Stop-Process -Id $g.ProcessId -Force -ErrorAction SilentlyContinue
}

# 4) Fallback: force kill anything still alive.
foreach ($p in @(Get-BridgeProcs)) { $killed += $p.ProcessId }
foreach ($p in ($killed | Sort-Object -Unique)) {
  if (Get-Process -Id $p -ErrorAction SilentlyContinue) {
    Write-Host ("  force kill PID " + $p)
    Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
  }
}

# Wait until the old instance is really gone (max 15s); otherwise lock is deleted but process alive = two instances
$live = @()
$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {
  $live = Get-BridgeProcs
  if ($live.Count -eq 0) { break }
  Start-Sleep -Milliseconds 500
}

if ($live.Count -gt 0) {
  Write-Host 'Bridge process still alive, aborting restart (avoid two instances fighting over messages/state):'
  $live | ForEach-Object { Write-Host ("  PID " + $_.ProcessId + '  ' + $_.CommandLine) }
  exit 1
}

Remove-Item $lockPath -ErrorAction SilentlyContinue

Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'start.bat' -WorkingDirectory $root -WindowStyle Normal
Write-Host ' Guard window started (cmd /c start.bat).'
exit 0
