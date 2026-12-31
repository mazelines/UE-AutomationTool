[CmdletBinding()]
param([string]$BuiltDirectory = $env:BUILT_DIRECTORY)

$ErrorActionPreference = 'Stop'
try {
    if ([string]::IsNullOrWhiteSpace($BuiltDirectory)) { throw 'BUILT_DIRECTORY is required.' }
    $root = (Get-Item -LiteralPath $BuiltDirectory).FullName
    $windows = Join-Path $root 'Windows'
    # BuildGraph owns Windows; flattening causes collisions with every later build.
    $installedRoot = if (Test-Path -LiteralPath $windows) { $windows } else { $root }
    foreach ($directory in @($root, $installedRoot)) {
        if ((Get-Item -LiteralPath $directory).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Refusing an installed root through a reparse point: $directory"
        }
    }
    $marker = Join-Path $installedRoot 'Engine/Build/InstalledBuild.txt'
    if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) {
        throw "Installed build marker missing: '$marker'. Refusing to substitute an older flattened build."
    }
    Write-Host "Installed build validated in place: $installedRoot"
    Write-Host 'No installed output was moved, merged, or deleted.'
    exit 0
} catch {
    Write-Host "[ERROR] Installed build validation failed: $($_.Exception.ToString())"
    exit 1
}