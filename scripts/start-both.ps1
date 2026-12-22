<#
.SYNOPSIS
  Starts both Pre-MLR Review (port 8090) and CMS Backend (port 3000).
#>
param(
  [int]$PreMlrPort = 8090,
  [int]$CmsPort = 3000
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $ScriptDir
$PreMlrDir = Join-Path $RootDir "pre_mlr_review"
$BackendDir = Join-Path $RootDir "backend"

Write-Host "==========================================" -ForegroundColor Cyan
Write-Host " Starting Pre-MLR Review + CMS Backend    " -ForegroundColor Cyan
Write-Host "==========================================" -ForegroundColor Cyan

# 1. Start Pre-MLR Review
$VenvPython = Join-Path $PreMlrDir ".venv\Scripts\python.exe"
if (Test-Path $VenvPython) {
  $PythonExe = $VenvPython
} else {
  $PythonExe = "python"
}

Write-Host "[1/2] Launching Pre-MLR Review on port $PreMlrPort..." -ForegroundColor Green
$preMlrProc = Start-Process -FilePath $PythonExe `
  -ArgumentList "-m", "uvicorn", "mlr_backend.api.main:app", "--host", "0.0.0.0", "--port", "$PreMlrPort" `
  -WorkingDirectory $PreMlrDir `
  -PassThru

Write-Host "Pre-MLR PID: $($preMlrProc.Id). Waiting for readiness..."

$ready = $false
for ($i = 0; $i -lt 15; $i++) {
  Start-Sleep -Seconds 1
  try {
    $resp = Invoke-RestMethod -Uri "http://localhost:$PreMlrPort/health" -Method Get -TimeoutSec 2 -ErrorAction SilentlyContinue
    if ($resp) {
      $ready = $true
      Write-Host "Pre-MLR is healthy! (status=$($resp.status))" -ForegroundColor Green
      break
    }
  } catch {
    # wait and retry
  }
}

if (-not $ready) {
  Write-Warning "Pre-MLR not responding to /health within 15 seconds. Proceeding to launch CMS..."
}

# 2. Start CMS Backend
Write-Host "[2/2] Launching CMS Backend on port $CmsPort..." -ForegroundColor Green
Set-Location $BackendDir

# Build backend if dist is missing
if (-not (Test-Path (Join-Path $BackendDir "dist\index.mjs"))) {
  Write-Host "Building CMS backend..."
  pnpm run build
}

Write-Host "Starting CMS backend (press Ctrl+C to terminate)..." -ForegroundColor Cyan
try {
  & node --enable-source-maps ./dist/index.mjs
} finally {
  if ($preMlrProc -and -not $preMlrProc.HasExited) {
    Write-Host "Stopping Pre-MLR Review process (PID $($preMlrProc.Id))..." -ForegroundColor Yellow
    Stop-Process -Id $preMlrProc.Id -Force -ErrorAction SilentlyContinue
  }
}

