<#
.SYNOPSIS
  Starts the standalone Pre-MLR Review service on port 8090.
#>
param(
  [int]$Port = 8090,
  [string]$HostAddress = "0.0.0.0"
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PreMlrDir = Join-Path (Split-Path -Parent $ScriptDir) "pre_mlr_review"

Write-Host "Starting Pre-MLR Review service..." -ForegroundColor Cyan
Write-Host "Working directory: $PreMlrDir"
Set-Location $PreMlrDir

$VenvPython = Join-Path $PreMlrDir ".venv\Scripts\python.exe"
if (Test-Path $VenvPython) {
  $PythonExe = $VenvPython
} else {
  $PythonExe = "python"
}

Write-Host "Using Python: $PythonExe"
$env:PYTHONPATH = "."

& $PythonExe -m uvicorn mlr_backend.api.main:app --host $HostAddress --port $Port

