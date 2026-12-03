[CmdletBinding()]
param(
    [ValidateSet('CurrentUser', 'LocalMachine')]
    [string]$Scope = 'CurrentUser',

    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$policiesPath = Join-Path $PSScriptRoot 'policies.json'
if (-not (Test-Path -LiteralPath $policiesPath)) {
    throw "Policy definition file not found: $policiesPath"
}

$policyDoc = Get-Content -LiteralPath $policiesPath -Raw -Encoding UTF8 | ConvertFrom-Json
$subkey = [string]$policyDoc.registry_subkey
if ([string]::IsNullOrWhiteSpace($subkey)) {
    $subkey = 'SOFTWARE\Policies\Microsoft\Edge'
}

$hivePrefix = if ($Scope -eq 'CurrentUser') { 'HKCU:' } else { 'HKLM:' }
$hiveRootLabel = if ($Scope -eq 'CurrentUser') { 'HKEY_CURRENT_USER' } else { 'HKEY_LOCAL_MACHINE' }
$regPath = "$hivePrefix\$subkey"
$fullRegName = "$hiveRootLabel\$subkey"

$dataDir = if (-not [string]::IsNullOrWhiteSpace($env:EDGIER_DATA_DIR)) {
    $env:EDGIER_DATA_DIR
} else {
    Join-Path $env:LOCALAPPDATA 'Edgier'
}
$backupDir = Join-Path $dataDir 'backups'
$timestamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$scopeTag = $Scope.ToLowerInvariant()
$backupFile = Join-Path $backupDir "edge-policies-$scopeTag-$timestamp.json"

function Get-ExistingPolicySnapshot {
    param(
        [string]$ScopeName,
        [string]$SubkeyPath
    )

    $hive = if ($ScopeName -eq 'CurrentUser') {
        [Microsoft.Win32.RegistryHive]::CurrentUser
    } else {
        [Microsoft.Win32.RegistryHive]::LocalMachine
    }

    $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Default)
    try {
        $key = $baseKey.OpenSubKey($SubkeyPath, $false)
        if ($null -eq $key) {
            return [ordered]@{
                key_existed = $false
                values      = @()
                subkeys     = @()
            }
        }
        try {
            $entries = @()
            foreach ($valueName in $key.GetValueNames()) {
                $kind = $key.GetValueKind($valueName)
                $rawVal = $key.GetValue($valueName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                $entries += [ordered]@{
                    name  = [string]$valueName
                    kind  = [string]$kind
                    value = $rawVal
                }
            }
            $subkeys = @()
            foreach ($childName in $key.GetSubKeyNames()) {
                $childKey = $key.OpenSubKey($childName, $false)
                if ($null -ne $childKey) {
                    try {
                        $childEntries = @()
                        foreach ($cvName in $childKey.GetValueNames()) {
                            $childEntries += [ordered]@{
                                name  = [string]$cvName
                                kind  = [string]$childKey.GetValueKind($cvName)
                                value = $childKey.GetValue($cvName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                            }
                        }
                        $subkeys += [ordered]@{
                            name   = [string]$childName
                            values = $childEntries
                        }
                    }
                    finally {
                        $childKey.Dispose()
                    }
                }
            }
            return [ordered]@{
                key_existed = $true
                values      = $entries
                subkeys     = $subkeys
            }
        }
        finally {
            $key.Dispose()
        }
    }
    finally {
        $baseKey.Dispose()
    }
}

$existingSnapshot = Get-ExistingPolicySnapshot -ScopeName $Scope -SubkeyPath $subkey

if ($DryRun) {
    Write-Output "[DRY-RUN] Scope: $Scope ($fullRegName)"
    Write-Output "[DRY-RUN] Pre-existing key present: $($existingSnapshot.key_existed) (existing values: $($existingSnapshot.values.Count))"
    Write-Output "[DRY-RUN] Would snapshot pre-existing values to: $backupFile"
    if (-not $existingSnapshot.key_existed) {
        Write-Output "[DRY-RUN] Would create registry key: $regPath"
    }
    foreach ($policy in $policyDoc.policies) {
        if ($policy.type -eq 'StringList') {
            $listPreview = (@($policy.value) -join ', ')
            Write-Output "[DRY-RUN] Would set $regPath\$($policy.name) (StringList) = [$listPreview]"
        } else {
            Write-Output "[DRY-RUN] Would set $regPath\$($policy.name) ($($policy.type)) = $($policy.value)"
        }
    }
    Write-Output "[DRY-RUN] Completed with 0 registry and 0 filesystem mutations."
    exit 0
}

if (-not (Test-Path -LiteralPath $backupDir)) {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
}

$snapshotPayload = [ordered]@{
    schema_version = 1
    scope          = $Scope
    registry_subkey = $subkey
    registry_path  = $fullRegName
    timestamp_utc  = $timestamp
    key_existed    = $existingSnapshot.key_existed
    values         = $existingSnapshot.values
    subkeys        = $existingSnapshot.subkeys
}

$snapshotJson = $snapshotPayload | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($backupFile, $snapshotJson, [System.Text.UTF8Encoding]::new($false))
Write-Output "Saved registry backup snapshot: $backupFile"

if (-not (Test-Path -LiteralPath $regPath)) {
    New-Item -Path $regPath -Force | Out-Null
}

foreach ($policy in $policyDoc.policies) {
    if ($policy.type -eq 'StringList') {
        $listRegPath = "$regPath\$($policy.name)"
        if (Test-Path -LiteralPath $listRegPath) {
            Remove-Item -Path $listRegPath -Recurse -Force
        }
        New-Item -Path $listRegPath -Force | Out-Null
        $idx = 1
        foreach ($item in @($policy.value)) {
            New-ItemProperty -Path $listRegPath -Name ([string]$idx) -PropertyType String -Value ([string]$item) -Force | Out-Null
            $idx++
        }
        Write-Output "Applied [$Scope] $($policy.name) (StringList) = [$(@($policy.value) -join ', ')]"
        continue
    }
    $propType = if ($policy.type -eq 'DWord') { 'DWord' } elseif ($policy.type -eq 'String') { 'String' } else {
        throw "Unsupported policy type '$($policy.type)' for policy '$($policy.name)'"
    }
    New-ItemProperty -Path $regPath -Name $policy.name -PropertyType $propType -Value $policy.value -Force | Out-Null
    Write-Output "Applied [$Scope] $($policy.name) ($propType) = $($policy.value)"
}

Write-Output "Successfully applied $($policyDoc.policies.Count) Edge policies to $fullRegName."
