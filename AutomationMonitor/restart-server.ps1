[CmdletBinding()]
param([switch]$CheckOnly, [switch]$NoBuild)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$port = if ($env:UE6_MONITOR_PORT) { [int]$env:UE6_MONITOR_PORT } else { 4174 }
$url = "http://127.0.0.1:$port"
$expected = Join-Path (Split-Path -Parent $PSScriptRoot) 'Automation'
$log = Join-Path $PSScriptRoot 'restart-server.log'

function Write-RestartStatus([string]$Message) {
    Write-Host $Message
    Add-Content -LiteralPath $log -Value "$(Get-Date -Format s) $Message" -Encoding UTF8
}

function Get-MonitorListener {
    $owners = @(Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq $port |
        Select-Object -ExpandProperty OwningProcess -Unique)
    if (!$owners.Count) { return }
    if ($owners.Count -ne 1) { throw "Multiple listeners on port $port." }
    $process = Get-Process -Id $owners[0]
    if ($process.ProcessName -ne 'node') { throw "Port $port belongs to another application." }
    $process
}

function Test-MonitorIdle {
    $state = Invoke-RestMethod "$url/api/status" -TimeoutSec 30
    if ($state.automationRoot -ne $expected -or !$state.clone) {
        throw "Port $port does not belong to this AutomationMonitor checkout."
    }
    $deploy = Invoke-RestMethod "$url/api/deploy" -TimeoutSec 30
    $pi = Invoke-RestMethod "$url/api/pi" -TimeoutSec 10
    if ($state.activeRun -or $state.clone.active -or $state.task.state -eq 'Running' -or
        $state.ai.inProgress.Count -or $deploy.active -or $deploy.releaseNotes.status -eq 'running' -or
        $pi.active -or $state.restartBusy) {
        throw 'Monitor is busy. Wait for the current operation to finish.'
    }
}

try {
    if (!$CheckOnly) {
        . (Join-Path $PSScriptRoot 'ensure-administrator.ps1')
        Restart-AsAdministrator -ScriptPath $PSCommandPath -BoundParameters $PSBoundParameters
    }
    $old = Get-MonitorListener
    if ($old) { Test-MonitorIdle }
    Write-RestartStatus "Preflight passed for $url (old PID $($old.Id))."
    if ($CheckOnly) { return }
    $node = (Get-Command node.exe -CommandType Application).Source
    if (!(Test-Path node_modules)) {
        npm.cmd ci
        if ($LASTEXITCODE) { throw 'Dependency installation failed.' }
    }
    & $node --check server/index.js
    if ($LASTEXITCODE) { throw 'Server syntax check failed.' }
    if (!$NoBuild) {
        npm.cmd run build
        if ($LASTEXITCODE) { throw 'UI build failed. Existing server was not stopped.' }
    }
    if (!(Test-Path dist/index.html)) { throw 'Missing UI build.' }
    if ($old) {
        Test-MonitorIdle
        if ($old.HasExited -or (Get-MonitorListener).Id -ne $old.Id) { throw 'Listener changed during preflight.' }
        Stop-Process -InputObject $old -Force
        if (!$old.WaitForExit(15000)) { throw 'Old server did not exit.' }
    }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $new = Start-Process -FilePath $node -ArgumentList 'server/index.js' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput "$PSScriptRoot\server-$stamp.log" -RedirectStandardError "$PSScriptRoot\server-$stamp-error.log"
    $deadline = (Get-Date).AddMinutes(3)
    while ((Get-Date) -lt $deadline) {
        if ($new.HasExited) { throw "Server exited. See server-$stamp-error.log." }
        try { $state = Invoke-RestMethod "$url/api/status" -TimeoutSec 10 }
        catch { Start-Sleep -Seconds 1; continue }
        if ($state.automationRoot -eq $expected -and (Get-MonitorListener).Id -eq $new.Id) {
            Write-RestartStatus "Ready: $url (new PID $($new.Id))."
            return
        }
        Start-Sleep -Seconds 1
    }
    throw "Startup timed out. See server-$stamp-error.log."
} catch {
    Write-RestartStatus "Failed: $($_.Exception.Message)"
    exit 1
}
