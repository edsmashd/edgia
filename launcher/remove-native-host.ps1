[CmdletBinding()]
param(
    [switch]$KeepManifest,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$dataDir = if ($env:EDGIER_DATA_DIR) { $env:EDGIER_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'Edgier' }
$manifestPath = Join-Path $dataDir 'native-host\com.edgier.shield.json'
$regPath = 'HKCU:\SOFTWARE\Microsoft\Edge\NativeMessagingHosts\com.edgier.shield'

$regExists = Test-Path -LiteralPath $regPath
$manifestExists = Test-Path -LiteralPath $manifestPath

if ($DryRun) {
    $summary = [ordered]@{
        dry_run              = $true
        action               = 'remove_native_host'
        registry_key         = $regPath
        registry_exists      = $regExists
        manifest_path        = $manifestPath
        manifest_exists      = $manifestExists
        would_remove_reg     = $regExists
        would_remove_manifest = ($manifestExists -and (-not $KeepManifest))
    }
    $summary | ConvertTo-Json -Depth 4
    exit 0
}

$removedReg = $false
if ($regExists) {
    Remove-Item -LiteralPath $regPath -Force
    $removedReg = $true
}

$removedManifest = $false
if ((-not $KeepManifest) -and $manifestExists) {
    Remove-Item -LiteralPath $manifestPath -Force
    $removedManifest = $true
}

[ordered]@{
    ok               = $true
    action           = 'removed'
    registry_key     = $regPath
    removed_registry = $removedReg
    manifest_path    = $manifestPath
    removed_manifest = $removedManifest
} | ConvertTo-Json -Depth 4
