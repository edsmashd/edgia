[CmdletBinding()]
param(
    [switch]$Enable,
    [switch]$Disable,
    [switch]$Status,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Resolve-PowerShellHost {
    $pwshCmd = Get-Command 'pwsh.exe' -ErrorAction SilentlyContinue
    if ($pwshCmd) {
        return $pwshCmd.Source
    }
    $psCmd = Get-Command 'powershell.exe' -ErrorAction SilentlyContinue
    if ($psCmd) {
        return $psCmd.Source
    }
    return 'powershell.exe'
}

if ($Enable -and $Disable) {
    throw 'Specify at most one of -Enable, -Disable, or -Status.'
}

$action = if ($Disable) {
    'disable'
} elseif ($Status) {
    'status'
} else {
    'enable'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$valueName = 'EdgierStartupBoost'
$launchScript = Join-Path $PSScriptRoot 'edgier-launch.ps1'
$nativeLauncher = Join-Path $repoRoot 'shield\target\release\edgier-launcher.exe'

$command = if (Test-Path -LiteralPath $nativeLauncher) {
    "`"$nativeLauncher`" -StartupBoost"
} else {
    $shellHost = Resolve-PowerShellHost
    "`"$shellHost`" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launchScript`" -StartupBoost"
}

$existingValue = $null
$currentlyEnabled = $false
if (Test-Path -LiteralPath $regPath) {
    $props = Get-ItemProperty -LiteralPath $regPath -Name $valueName -ErrorAction SilentlyContinue
    if ($props -and ($props.PSObject.Properties.Name -contains $valueName)) {
        $existingValue = [string]$props.$valueName
        $currentlyEnabled = -not [string]::IsNullOrWhiteSpace($existingValue)
    }
}

if ($DryRun -or $action -eq 'status') {
    [ordered]@{
        dry_run           = [bool]$DryRun
        action            = $action
        registry_key      = $regPath
        value_name        = $valueName
        currently_enabled = $currentlyEnabled
        current_command   = $existingValue
        command           = $command
    } | ConvertTo-Json -Depth 4
    exit 0
}

if ($action -eq 'enable') {
    if (-not (Test-Path -LiteralPath $regPath)) {
        New-Item -Path $regPath -Force | Out-Null
    }
    Set-ItemProperty -LiteralPath $regPath -Name $valueName -Value $command -Type String

    # Ensure stock Microsoft Edge does not auto-launch at sign-in
    $runItem = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue
    if ($runItem) {
        foreach ($prop in $runItem.PSObject.Properties) {
            if ($prop.Name -like 'MicrosoftEdgeAutoLaunch*') {
                Remove-ItemProperty -LiteralPath $regPath -Name $prop.Name -ErrorAction SilentlyContinue
            }
        }
    }

    [ordered]@{
        ok                = $true
        action            = 'enabled'
        registry_key      = $regPath
        value_name        = $valueName
        currently_enabled = $true
        command           = $command
    } | ConvertTo-Json -Depth 4
    exit 0
}

if (Test-Path -LiteralPath $regPath) {
    Remove-ItemProperty -LiteralPath $regPath -Name $valueName -ErrorAction SilentlyContinue
}
[ordered]@{
    ok                = $true
    action            = 'disabled'
    registry_key      = $regPath
    value_name        = $valueName
    currently_enabled = $false
    command           = $command
} | ConvertTo-Json -Depth 4
