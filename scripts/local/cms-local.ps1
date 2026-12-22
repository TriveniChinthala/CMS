[CmdletBinding()]
param(
    [ValidateSet('Start','Stop','Restart','Health','Build')][string]$Action = 'Start',
    [switch]$Rebuild,
    [switch]$CopyPassword,
    [string]$Database = ''
)
$ErrorActionPreference = 'Stop'
$scriptsLocal = $PSScriptRoot
$cms = Split-Path -Parent (Split-Path -Parent $scriptsLocal)
$workspace = if ($env:CMS_LOCAL_WORKSPACE) { $env:CMS_LOCAL_WORKSPACE } else { Split-Path -Parent $cms }
$here = Join-Path $workspace '.local'
$backend = Join-Path $cms 'backend'
$frontend = Join-Path $cms 'frontend'
$agentWorker = Join-Path $workspace 'Agent_Worker'
$state = Join-Path $here 'cms-local-state'
New-Item -ItemType Directory -Force -Path $state | Out-Null

$pointer = Join-Path $here 'agent-lab-current.json'
if (!(Test-Path -LiteralPath $pointer)) {
    throw "Missing '$pointer'. Provision or register an isolated local lab directory before starting."
}
$reg = Get-Content -LiteralPath $pointer -Raw | ConvertFrom-Json
$lab = (Resolve-Path -LiteralPath $reg.directory).Path
$pgBin = if ($env:CMS_LOCAL_PG_BIN) { $env:CMS_LOCAL_PG_BIN } elseif ($reg.postgresBin) { $reg.postgresBin } else { Split-Path -Parent (Get-Command psql -ErrorAction Stop).Source }
$pgData = Join-Path $lab 'postgres-data'

$node = if ($env:CMS_LOCAL_NODE) { $env:CMS_LOCAL_NODE } else { (Get-Command node -ErrorAction Stop).Source }
$motoPython = Join-Path $here '.venv-moto\Scripts\python.exe'
$workerPython = Join-Path $here 'worker\Scripts\python.exe'
if (!(Test-Path -LiteralPath $motoPython)) { throw "Missing Moto virtualenv at '$motoPython'." }
if (!(Test-Path -LiteralPath $workerPython)) { throw "Missing Worker virtualenv at '$workerPython'." }
$psql = Join-Path $pgBin 'psql.exe'
$pgCtl = Join-Path $pgBin 'pg_ctl.exe'

$ports = @{ frontend = 5173; backend = 3000; moto = 55781; postgres = 55780 }
$endpoint = "http://127.0.0.1:$($ports.moto)"
$region = 'us-east-1'
$reqQueue = "$endpoint/123456789012/int003c-requests"
$respQueue = "$endpoint/123456789012/int003c-completions"
$srcBucket = 'int003c-source'
$artBucket = 'int003c-artifacts'
$activeDbFile = Join-Path $state 'active-db.txt'
$dbName = if ($Database) { $Database } elseif (Test-Path -LiteralPath $activeDbFile) { (Get-Content -LiteralPath $activeDbFile -Raw).Trim() } else { 'cms_agent_int003c_test' }
if (!$dbName) { $dbName = 'cms_agent_int003c_test' }
if ($Action -in @('Start', 'Restart') -and $Database) {
    Set-Content -LiteralPath $activeDbFile -Value $dbName -Encoding ascii
}
$operatorDbUrl = "postgresql://int003c_operator@127.0.0.1:55780/$dbName"
$workerDbUrl = "postgresql://int003c_worker@127.0.0.1:55780/$dbName"
$activeTenantId = if ($dbName -eq 'cms_agent_local_copy_test') { '2' } else { '1' }

function Get-SecretText([string]$Path) {
    $sec = Import-Clixml -LiteralPath $Path
    if ($sec -is [System.Security.SecureString]) {
        return [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
    }
    return [string]$sec
}

function Register-Pid([string]$Name, $Proc) {
    @{ id = $Proc.Id; startTicks = [string]$Proc.StartTime.ToUniversalTime().Ticks } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state "$Name.pid.json") -Encoding ascii
}

function Get-AliveProc([string]$Name) {
    $file = Join-Path $state "$Name.pid.json"
    if (!(Test-Path -LiteralPath $file)) { return $null }
    $rec = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    $p = Get-Process -Id $rec.id -ErrorAction SilentlyContinue
    if ($p -and [string]$p.StartTime.ToUniversalTime().Ticks -eq $rec.startTicks) { return $p }
    return $null
}

function Stop-ByName([string]$Name) {
    $p = Get-AliveProc $Name
    if ($p) {
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        $p.WaitForExit(5000) | Out-Null
    }
    Remove-Item -LiteralPath (Join-Path $state "$Name.pid.json") -Force -ErrorAction SilentlyContinue
}

function Assert-BuildDirUnused([string]$Dir) {
    $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*$Dir*" }
    if ($procs) {
        throw "Refusing to clean/rebuild '$Dir' while active node.exe PID $($procs[0].ProcessId) is running from it. Stop the CMS first."
    }
}

function Invoke-Build {
    $distDir = Join-Path $backend 'dist'
    Assert-BuildDirUnused $distDir
    Push-Location $backend
    try {
        & $node build.mjs
        if ($LASTEXITCODE -ne 0) { throw 'CMS backend build failed.' }
    } finally { Pop-Location }
}

function Stop-All {
    Stop-ByName 'frontend'
    Stop-ByName 'worker'
    Stop-ByName 'backend'
    $moto = Get-AliveProc 'moto'
    if ($moto) {
        try { & $motoPython (Join-Path $scriptsLocal 'agent-dev-moto.py') export $lab $dbName } catch { Write-Warning $_ }
        Stop-ByName 'moto'
    }
    Remove-Item -LiteralPath (Join-Path $lab 'moto-session-open') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $lab 'moto-restored') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $state 'worker-ready') -Force -ErrorAction SilentlyContinue
    $pg = Get-AliveProc 'postgres'
    if ($pg) {
        & $pgCtl -D $pgData -m fast -w stop | Out-Null
        Remove-Item -LiteralPath (Join-Path $state 'postgres.pid.json') -Force -ErrorAction SilentlyContinue
    }
}

function Get-Health {
    $feOk = $false; try { $r = Invoke-WebRequest "http://127.0.0.1:$($ports.frontend)/login" -UseBasicParsing -TimeoutSec 3; $feOk = ($r.StatusCode -eq 200) } catch {}
    $beOk = $false; try { $r = Invoke-WebRequest "http://127.0.0.1:$($ports.backend)/api/health" -UseBasicParsing -TimeoutSec 3; $beOk = ($r.StatusCode -eq 200) } catch { if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) { $beOk = $true } }
    $motoOk = $false; try { $r = Invoke-WebRequest "$endpoint/moto-api/" -UseBasicParsing -TimeoutSec 2; $motoOk = ($r.StatusCode -eq 200) } catch {}
    $workerOk = ($null -ne (Get-AliveProc 'worker'))
    $pgOk = $false; $tools = '0'
    try {
        $tools = (& $psql -h 127.0.0.1 -p 55780 -U int003c_operator -d $dbName -t -A -c "SELECT count(*) FROM agent.tool_registry WHERE is_active;" 2>$null).Trim()
        if ($LASTEXITCODE -eq 0) { $pgOk = $true }
    } catch {}
    $ready = $feOk -and $beOk -and $motoOk -and $workerOk -and $pgOk
    if ($CopyPassword) {
        (Get-SecretText (Join-Path $lab 'fixture-password.clixml')) | Set-Clipboard
    }
    [PSCustomObject]@{
        Url            = "http://127.0.0.1:$($ports.frontend)/login"
        BackendUrl     = "http://127.0.0.1:$($ports.backend)"
        Tenant         = if ($dbName -eq 'cms_agent_local_copy_test') { 'allergopharma' } else { 'int003c-01-primary' }
        Operator       = if ($dbName -eq 'cms_agent_local_copy_test') { 'admin@allergopharma.com' } else { 'int003c-01-primary@fixture.invalid' }
        Reviewer       = if ($dbName -eq 'cms_agent_local_copy_test') { 'medical.approver@gmail.com' } else { 'reviewer@fixture.invalid' }
        Database       = "$dbName (127.0.0.1:55780, isolated; sciagencms_copy preserved untouched)"
        Infrastructure = 'Emulated S3/SQS (Moto 127.0.0.1:55781) + Python Agent Worker + Live Anthropic (CMS completion)'
        BuildDir       = (Join-Path $backend 'dist')
        Status         = if ($ready) { 'Ready' } else { 'NotReady' }
        Frontend       = $feOk
        Backend        = $beOk
        PostgreSQL     = $pgOk
        Moto           = $motoOk
        Worker         = $workerOk
        ActiveTools    = $tools
    } | Format-List
}

if ($Action -eq 'Stop') {
    Stop-All
    Write-Output 'Authoritative local CMS stopped and Moto checkpoint saved.'
    return
}

if ($Action -eq 'Health') {
    Get-Health
    return
}

if ($Action -eq 'Build') {
    Invoke-Build
    Write-Output 'CMS backend built cleanly.'
    return
}

if ($Action -eq 'Restart') {
    Stop-All
}

foreach ($p in @($ports.frontend, $ports.backend, $ports.moto)) {
    $inUse = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
    if ($inUse) {
        $owner = $inUse[0].OwningProcess
        $known = @('frontend','backend','moto','postgres') | Where-Object { $ap = Get-AliveProc $_; $ap -and ($ap.Id -eq $owner) }
        if (!$known) {
            throw "Port $p is already in use by PID $owner. Stop it before starting CMS."
        }
    }
}

$distIndex = Join-Path $backend 'dist\index.mjs'
if ($Rebuild -or !(Test-Path -LiteralPath $distIndex)) {
    Invoke-Build
}

# 1. Start or reuse isolated PostgreSQL on :55780
$pgInUse = Get-NetTCPConnection -LocalPort $ports.postgres -State Listen -ErrorAction SilentlyContinue
if (!(Get-AliveProc 'postgres') -and !$pgInUse) {
    $prevErr = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & $pgCtl -D $pgData -l (Join-Path $lab 'postgres.log') -o "-h 127.0.0.1 -p $($ports.postgres)" -w start
    $pgCode = $LASTEXITCODE
    $ErrorActionPreference = $prevErr
    if ($pgCode -ne 0) { throw 'Isolated PostgreSQL failed to start.' }
    $pgPid = [int](Get-Content -LiteralPath (Join-Path $pgData 'postmaster.pid') -TotalCount 1)
    Register-Pid 'postgres' (Get-Process -Id $pgPid)
} elseif ($pgInUse -and !(Get-AliveProc 'postgres')) {
    $pgPid = [int](Get-Content -LiteralPath (Join-Path $pgData 'postmaster.pid') -TotalCount 1)
    Register-Pid 'postgres' (Get-Process -Id $pgPid)
}

# 2. Start Moto S3/SQS on :55781
if (!(Get-AliveProc 'moto')) {
    Remove-Item -LiteralPath (Join-Path $lab 'moto-restored') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $lab 'moto-session-open') -Force -ErrorAction SilentlyContinue
    $mp = Start-Process -FilePath $motoPython -ArgumentList @(('"' + (Join-Path $scriptsLocal 'agent-dev-moto.py') + '"'), 'serve', ('"' + $lab + '"'), $dbName) `
        -WorkingDirectory $lab -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $state 'moto.out.log') `
        -RedirectStandardError (Join-Path $state 'moto.err.log')
    Register-Pid 'moto' $mp
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds(60)
    while (!(Test-Path -LiteralPath (Join-Path $lab 'moto-restored'))) {
        if ($mp.HasExited -or [DateTimeOffset]::UtcNow -gt $deadline) { throw 'Moto failed to start. Check cms-local-state/moto.err.log' }
        Start-Sleep -Milliseconds 300
    }
    New-Item -ItemType File -Force -Path (Join-Path $lab 'moto-session-open') | Out-Null
}

$sessionSecret = Get-SecretText (Join-Path $lab 'dev-session-secret.clixml')
$completionSecret = Get-SecretText (Join-Path $lab 'dev-completion-secret.clixml')

# 3. Start CMS Backend on :3000
if (!(Get-AliveProc 'backend')) {
    $beEnv = @{
        NODE_ENV                          = 'test'
        PORT                              = '3000'
        DATABASE_URL                      = $operatorDbUrl
        SESSION_SECRET                    = $sessionSecret
        CMS_ISOLATED_LAB_DIRECTORY        = $lab
        AGENT_ISOLATED_TEST               = 'true'
        AGENT_LOCAL_ACTIVATION            = 'true'
        AGENT_DESIGNER_FIXTURE            = 'true'
        AGENT_LEGACY_HARVEST_FIXTURE_TENANT_ID = if ($dbName -eq 'cms_agent_int003c_test') { '1' } else { '' }
        AGENT_ISOLATED_AWS_ENDPOINT_URL   = $endpoint
        AWS_EC2_METADATA_DISABLED         = 'true'
        AWS_ACCESS_KEY_ID                 = 'isolated-local'
        AWS_SECRET_ACCESS_KEY             = 'isolated-local'
        AWS_REGION                        = $region
        AGENT_SQS_REGION                  = $region
        AGENT_REQUESTS_QUEUE_URL          = $reqQueue
        AGENT_RESPONSES_QUEUE_URL         = $respQueue
        AGENT_JOB_COMPLETION_MODE         = 'database'
        AGENT_ARTIFACTS_S3_BUCKET         = $artBucket
        AGENT_ARTIFACTS_S3_PREFIX         = 'agent-artifacts/'
        AGENT_PIN_S3_VERSIONS             = 'true'
        AGENT_VERIFY_SOURCE_SHA256        = 'true'
        AGENT_WORKER_COMPLETION_SECRET    = $completionSecret
        AGENT_WORKER_COMPLETION_WORKER_ID = 'int003c-1'
        AGENT_WORKER_COMPLETION_TENANT_ID = $activeTenantId
        S3_BUCKET                         = $srcBucket
        S3_REGION                         = $region
    }
    $saved = @{}
    foreach ($k in $beEnv.Keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process'); [Environment]::SetEnvironmentVariable($k, $beEnv[$k], 'Process') }
    try {
        $bp = Start-Process -FilePath $node -ArgumentList @('--enable-source-maps', ('"' + $distIndex + '"')) `
            -WorkingDirectory $backend -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput (Join-Path $state 'backend.out.log') `
            -RedirectStandardError (Join-Path $state 'backend.err.log')
        Register-Pid 'backend' $bp
    } finally {
        foreach ($k in $beEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process') }
    }
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds(60)
    while ($true) {
        if ($bp.HasExited) { throw 'CMS backend exited. Check cms-local-state/backend.err.log' }
        try { $r = Invoke-WebRequest 'http://127.0.0.1:3000/api/health' -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200) { break } } catch { if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) { break } }
        if ([DateTimeOffset]::UtcNow -gt $deadline) { throw 'CMS backend health timeout' }
        Start-Sleep -Milliseconds 400
    }
}

# 4. Start Python Agent Worker
if (!(Get-AliveProc 'worker')) {
    Remove-Item -LiteralPath (Join-Path $state 'worker-ready') -Force -ErrorAction SilentlyContinue
    $wEnv = @{
        PYTHONPATH                                  = (Join-Path $agentWorker 'src') + ';' + $agentWorker
        AGENT_STUDIO_SHARED_WORKER_ID               = 'int003c-1'
        AGENT_STUDIO_SHARED_DATABASE_URL            = $workerDbUrl
        AGENT_STUDIO_SHARED_ISOLATED_TEST           = 'true'
        AGENT_STUDIO_SHARED_LOCAL_ACTIVATION        = 'true'
        AGENT_STUDIO_SHARED_AWS_ENDPOINT_URL        = $endpoint
        AWS_EC2_METADATA_DISABLED                   = 'true'
        AWS_ACCESS_KEY_ID                           = 'isolated-local'
        AWS_SECRET_ACCESS_KEY                       = 'isolated-local'
        AGENT_STUDIO_SHARED_AWS_REGION              = $region
        AGENT_STUDIO_SHARED_REQUEST_QUEUE_URL       = $reqQueue
        AGENT_STUDIO_SHARED_RESPONSE_QUEUE_URL      = $respQueue
        AGENT_STUDIO_SHARED_COMPLETION_MODE         = 'database'
        AGENT_STUDIO_SHARED_SOURCE_BUCKET           = $srcBucket
        AGENT_STUDIO_SHARED_SOURCE_PREFIX_TEMPLATES = '["documents/{tenant}/","documents/pi-attachments/{tenant}/","pi-attachments/{tenant}/","{tenant}/"]'
        AGENT_STUDIO_SHARED_ARTIFACT_BUCKET         = $artBucket
        AGENT_STUDIO_SHARED_CMS_COMPLETION_URL      = 'http://127.0.0.1:3000'
        AGENT_STUDIO_SHARED_CMS_COMPLETION_SECRET   = $completionSecret
        AGENT_STUDIO_SHARED_ISOLATED_PROVIDER_BINDING       = 'true'
        AGENT_STUDIO_SHARED_ISOLATED_HARVEST_CANDIDATE      = 'true'
        AGENT_STUDIO_SHARED_ISOLATED_HUMAN_APPROVAL         = 'true'
        AGENT_STUDIO_SHARED_ISOLATED_RESULT_HASH            = 'true'
        AGENT_STUDIO_SHARED_ISOLATED_PI_VALIDATION_CANDIDATE = 'true'
        AGENT_STUDIO_SHARED_ISOLATED_RICH_PI_CANDIDATE      = 'true'
        AGENT_STUDIO_SHARED_ISOLATED_ARTIFACTS              = 'true'
    }
    $savedW = @{}
    foreach ($k in $wEnv.Keys) { $savedW[$k] = [Environment]::GetEnvironmentVariable($k, 'Process'); [Environment]::SetEnvironmentVariable($k, $wEnv[$k], 'Process') }
    try {
        $wp = Start-Process -FilePath $workerPython -ArgumentList @(('"' + (Join-Path $scriptsLocal 'agent-dev-worker.py') + '"'), '1') `
            -WorkingDirectory $state -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput (Join-Path $state 'worker.out.log') `
            -RedirectStandardError (Join-Path $state 'worker.err.log')
        Register-Pid 'worker' $wp
    } finally {
        foreach ($k in $wEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $savedW[$k], 'Process') }
    }
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds(30)
    while (!(Test-Path -LiteralPath (Join-Path $state 'worker-ready'))) {
        if ($wp.HasExited -or [DateTimeOffset]::UtcNow -gt $deadline) { throw 'Worker failed to start. Check cms-local-state/worker.err.log' }
        Start-Sleep -Milliseconds 300
    }
}

# 5. Start Frontend Vite on :5173
if (!(Get-AliveProc 'frontend')) {
    $fp = Start-Process -FilePath $node -ArgumentList @('node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5173', '--strictPort') `
        -WorkingDirectory $frontend -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $state 'frontend.out.log') `
        -RedirectStandardError (Join-Path $state 'frontend.err.log')
    Register-Pid 'frontend' $fp
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds(30)
    while ($true) {
        if ($fp.HasExited) { throw 'Frontend Vite exited. Check cms-local-state/frontend.err.log' }
        try { $r = Invoke-WebRequest 'http://127.0.0.1:5173/login' -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200) { break } } catch {}
        if ([DateTimeOffset]::UtcNow -gt $deadline) { throw 'Frontend health timeout' }
        Start-Sleep -Milliseconds 400
    }
}

Get-Health
