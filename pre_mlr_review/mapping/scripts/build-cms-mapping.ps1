$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PreMlrDir = Split-Path -Parent (Split-Path -Parent $ScriptDir)
$PythonExe = Join-Path $PreMlrDir ".venv\Scripts\python.exe"
if (-not (Test-Path $PythonExe)) {
    $PythonExe = "python"
}
$PyScript = Join-Path $ScriptDir "build_cms_mapping.py"
& $PythonExe $PyScript @args
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

