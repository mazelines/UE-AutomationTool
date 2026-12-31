param([Parameter(Mandatory = $true)][string]$TestRoot)
$ErrorActionPreference = 'Stop'
$automation = Split-Path -Parent $PSScriptRoot
$finalizer = Join-Path $automation 'InstallBuild/Finalize-InstalledBuild.ps1'
function Assert-True($Condition, $Message) { if (-not $Condition) { throw $Message } }
function New-Fixture($Name) {
    $fixture = Join-Path $TestRoot $Name
    New-Item -ItemType Directory -Path "$fixture/Windows/Engine/Build" -Force | Out-Null
    Set-Content -LiteralPath "$fixture/Windows/Engine/Build/InstalledBuild.txt" -Value 'fixture'
    return $fixture
}
function Run-Finalizer($Fixture, $ExpectedCode) {
    $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $finalizer -BuiltDirectory $Fixture 2>&1
    Assert-True ($LASTEXITCODE -eq $ExpectedCode) "Unexpected finalizer exit code: $LASTEXITCODE; $output"
    return ($output -join "`n")
}

$fresh = New-Fixture 'fresh build'
New-Item -ItemType Directory -Path "$fresh/Windows/Templates" | Out-Null
Set-Content -LiteralPath "$fresh/Windows/ToolComplete.txt" -Value 'done'
$null = Run-Finalizer $fresh 0
Assert-True ((Test-Path "$fresh/Windows/Engine/Build/InstalledBuild.txt") -and (Test-Path "$fresh/Windows/Templates") -and (Test-Path "$fresh/Windows/ToolComplete.txt")) 'BuildGraph layout was changed.'
Assert-True (-not (Test-Path "$fresh/Engine")) 'Build was flattened.'
$null = Run-Finalizer $fresh 0
Set-Content "$fresh/Windows/Engine/Build/InstalledBuild.txt" 'second-build'
$null = Run-Finalizer $fresh 0
Assert-True ((Get-Content "$fresh/Windows/Engine/Build/InstalledBuild.txt") -eq 'second-build') 'Consecutive build damaged output.'

$collision = New-Fixture 'legacy alongside current'
New-Item -ItemType Directory -Path "$collision/Engine", "$collision/Templates" | Out-Null
Set-Content "$collision/Engine/existing.txt" 'preserve-old'
Set-Content "$collision/Templates/existing.txt" 'preserve-old'
$null = Run-Finalizer $collision 0
Assert-True ((Get-Content "$collision/Engine/existing.txt") -eq 'preserve-old') 'Legacy build was changed.'
Assert-True (Test-Path "$collision/Windows/Engine/Build/InstalledBuild.txt") 'New build was changed.'

$invalid = Join-Path $TestRoot 'incomplete Windows'
New-Item -ItemType Directory -Path "$invalid/Windows", "$invalid/Engine/Build" -Force | Out-Null
Set-Content "$invalid/Engine/Build/InstalledBuild.txt" 'old-build'
$failureLog = Run-Finalizer $invalid 1
Assert-True ($failureLog.Contains('Refusing to substitute an older flattened build')) 'Incomplete new output silently fell back to stale output.'

$locked = New-Fixture 'locked'
Set-Content "$locked/Windows/locked.txt" 'preserve'
$handle = [IO.File]::Open("$locked/Windows/locked.txt", [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
try { $null = Run-Finalizer $locked 0 } finally { $handle.Dispose() }
Assert-True ((Get-Content "$locked/Windows/locked.txt") -eq 'preserve') 'Validation modified a file.'

# Run actual batch post-processing through recovery; verify logs, summary, and idempotence.
$repo = Join-Path $TestRoot 'recovery repo'
$outputRoot = Join-Path $repo 'LocalBuilds/Engine'
New-Item -ItemType Directory -Path "$repo/LocalBuilds/AutomationMonitor", "$repo/LocalBuilds/AutomationLogs", "$repo/LocalBuilds/Logs", "$outputRoot/Windows/Engine/Build" -Force | Out-Null
Set-Content "$outputRoot/Windows/Engine/Build/InstalledBuild.txt" fixture
Set-Content "$repo/LocalBuilds/AutomationMonitor/workspace.json" '{"build":{"Paths":{"OutputDirectory":"LocalBuilds/Engine","LogDirectory":"LocalBuilds/Logs"},"Build":{"TargetPlatform":"Win64","GameConfigurations":"Development","HostPlatformEditorOnly":"true","WithDDC":"false"},"Version":{"EngineVersion":"6.0","BuildLabel":"Developer"}}}'
$stamp = '20261105-152945'
$buildLog = "$repo/LocalBuilds/AutomationLogs/InstalledBuild-$stamp-output.log"
Set-Content $buildLog 'AutomationTool exiting with ExitCode=6 (6)'
$recovery = Join-Path $automation 'Resume-InstalledBuildPostProcessing.ps1'
$ErrorActionPreference = 'Continue'
$null = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $recovery -RepoRoot $repo -BuildTimestamp $stamp 2>&1
$ErrorActionPreference = 'Stop'
Assert-True ($LASTEXITCODE -ne 0 -and (Test-Path "$outputRoot/Windows/Engine")) 'Recovery accepted a failed BuildGraph run.'
Set-Content $buildLog 'AutomationTool exiting with ExitCode=0 (Success)'
$summary = "$repo/LocalBuilds/Logs/build_summary_$stamp.txt"
Set-Content $summary "  With DDC: false`r`n  Status: FAILED`r`n  Error Code: 1"
for ($attempt = 0; $attempt -lt 2; $attempt++) {
    $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $recovery -RepoRoot $repo -BuildTimestamp $stamp 2>&1
    Assert-True ($LASTEXITCODE -eq 0) "Recovery failed: $output"
    Assert-True ([bool](Select-String -LiteralPath $summary -Pattern 'Status: SUCCESS')) 'Success summary not saved.'
}
Assert-True (@(Get-ChildItem "$repo/LocalBuilds/AutomationLogs/*postbuild-recovery*.log").Count -eq 2) 'Post-processing logs not saved.'
Assert-True (@(Get-ChildItem "$summary.before-recovery-*").Count -eq 2) 'Previous summaries not preserved.'
Assert-True (Test-Path "$outputRoot/Windows/Engine/Build/InstalledBuild.txt") 'Recovery flattened the installation.'
Assert-True ([bool](Select-String -LiteralPath $summary -SimpleMatch -Pattern "Output: $outputRoot\Windows")) 'Summary did not record the canonical installed root.'
Write-Host 'PASS: canonical layout, consecutive builds, legacy coexistence, stale output rejection, locked files, recovery and summary.'
