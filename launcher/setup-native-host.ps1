[CmdletBinding()]
param(
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$identityPath = Join-Path $repoRoot 'shared\extension-identity.json'
if (-not (Test-Path -LiteralPath $identityPath)) {
    throw "Extension identity file not found at '$identityPath'."
}

$identity = Get-Content -LiteralPath $identityPath -Raw | ConvertFrom-Json
$extensionId = [string]$identity.extension_id
if ([string]::IsNullOrWhiteSpace($extensionId)) {
    throw "Missing 'extension_id' in '$identityPath'."
}

$hostExePath = Join-Path $repoRoot 'shield\target\release\edgier-host.exe'
$hostExeFound = Test-Path -LiteralPath $hostExePath

$dataDir = if ($env:EDGIER_DATA_DIR) { $env:EDGIER_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'Edgier' }
$manifestDir = Join-Path $dataDir 'native-host'
$manifestPath = Join-Path $manifestDir 'com.edgier.shield.json'
$regPath = 'HKCU:\SOFTWARE\Microsoft\Edge\NativeMessagingHosts\com.edgier.shield'

$manifestObj = [ordered]@{
    name            = 'com.edgier.shield'
    description     = 'Edgier Shield Native Messaging Host'
    path            = $hostExePath
    type            = 'stdio'
    allowed_origins = @(
        "chrome-extension://$extensionId/"
    )
}
$manifestJson = $manifestObj | ConvertTo-Json -Depth 4

$regExists = Test-Path -LiteralPath $regPath
$manifestExists = Test-Path -LiteralPath $manifestPath

if ($DryRun) {
    $summary = [ordered]@{
        dry_run           = $true
        action            = 'install_native_host'
        extension_id      = $extensionId
        host_exe_path     = $hostExePath
        host_exe_found    = $hostExeFound
        manifest_path     = $manifestPath
        manifest_exists   = $manifestExists
        registry_key      = $regPath
        registry_exists   = $regExists
        manifest_content  = $manifestObj
    }
    $summary | ConvertTo-Json -Depth 5
    exit 0
}

if (-not $hostExeFound) {
    throw "edgier-host.exe not found at '$hostExePath'. Build it first with: cargo build --release --manifest-path shield\Cargo.toml"
}

if (-not (Test-Path -LiteralPath $manifestDir)) {
    New-Item -ItemType Directory -Path $manifestDir -Force | Out-Null
}

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText($manifestPath, $manifestJson, $utf8NoBom)

if (-not (Test-Path -LiteralPath $regPath)) {
    New-Item -Path $regPath -Force | Out-Null
}
Set-ItemProperty -LiteralPath $regPath -Name '(Default)' -Value $manifestPath

[ordered]@{
    ok            = $true
    action        = 'installed'
    extension_id  = $extensionId
    host_exe_path = $hostExePath
    manifest_path = $manifestPath
    registry_key  = $regPath
} | ConvertTo-Json -Depth 4
