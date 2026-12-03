[CmdletBinding()]
param(
    [ValidateSet('CurrentUser', 'LocalMachine')]
    [string]$Scope = 'CurrentUser',

    [switch]$DryRun,

    [string]$BackupFile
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
$scopeTag = $Scope.ToLowerInvariant()

function Find-LatestBackup {
    param(
        [string]$BackupDirectory,
        [string]$ScopeName,
        [string]$ScopeTagName
    )

    if (-not (Test-Path -LiteralPath $BackupDirectory)) {
        return $null
    }

    $candidates = Get-ChildItem -LiteralPath $BackupDirectory -Filter 'edge-policies-*.json' -File -ErrorAction SilentlyContinue |
        Sort-Object -Property Name -Descending

    foreach ($candidate in $candidates) {
        try {
            $parsed = Get-Content -LiteralPath $candidate.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($parsed.scope -eq $ScopeName) {
                return [ordered]@{
                    path     = $candidate.FullName
                    snapshot = $parsed
                }
            }
        }
        catch {
            if ($candidate.Name -like "edge-policies-$ScopeTagName-*.json") {
                throw "Failed to parse matching backup file '$($candidate.FullName)': $_"
            }
        }
    }

    return $null
}

function Get-CurrentRegistryValueNames {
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
                exists  = $false
                names   = @()
                subkeys = @()
            }
        }
        try {
            return [ordered]@{
                exists  = $true
                names   = @($key.GetValueNames())
                subkeys = @($key.GetSubKeyNames())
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

$selectedBackup = $null
if (-not [string]::IsNullOrWhiteSpace($BackupFile)) {
    if (-not (Test-Path -LiteralPath $BackupFile)) {
        throw "Specified backup file not found: $BackupFile"
    }
    $parsedBackup = Get-Content -LiteralPath $BackupFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($parsedBackup.scope -and ($parsedBackup.scope -ne $Scope)) {
        throw "Backup file '$BackupFile' is for scope '$($parsedBackup.scope)', not '$Scope'."
    }
    $selectedBackup = [ordered]@{
        path     = $BackupFile
        snapshot = $parsedBackup
    }
} else {
    $selectedBackup = Find-LatestBackup -BackupDirectory $backupDir -ScopeName $Scope -ScopeTagName $scopeTag
}

$currentReg = Get-CurrentRegistryValueNames -ScopeName $Scope -SubkeyPath $subkey
$currentNamesSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($n in $currentReg.names) {
    [void]$currentNamesSet.Add([string]$n)
}

$currentSubkeysSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($sk in $currentReg.subkeys) {
    [void]$currentSubkeysSet.Add([string]$sk)
}

$preExistingMap = @{}
$preExistingSubkeysMap = @{}
if ($null -ne $selectedBackup) {
    foreach ($entry in $selectedBackup.snapshot.values) {
        $preExistingMap[[string]$entry.name] = $entry
    }
    $subkeysProp = $selectedBackup.snapshot.PSObject.Properties['subkeys']
    if ($null -ne $subkeysProp -and $null -ne $subkeysProp.Value) {
        foreach ($skEntry in $subkeysProp.Value) {
            $preExistingSubkeysMap[[string]$skEntry.name] = $skEntry
        }
    }
}

if ($DryRun) {
    Write-Output "[DRY-RUN] Rollback Scope: $Scope ($fullRegName)"
    if ($null -ne $selectedBackup) {
        Write-Output "[DRY-RUN] Using backup snapshot: $($selectedBackup.path)"
    } else {
        Write-Output "[DRY-RUN] No backup snapshot found in '$backupDir'; would remove only Edgier-managed policy values."
    }

    if (-not $currentReg.exists -and $preExistingMap.Count -eq 0 -and $preExistingSubkeysMap.Count -eq 0) {
        Write-Output "[DRY-RUN] Registry key $regPath does not currently exist and no pre-existing values to restore."
    }

    foreach ($policy in $policyDoc.policies) {
        $name = [string]$policy.name
        if ($policy.type -eq 'StringList') {
            if ($preExistingSubkeysMap.ContainsKey($name)) {
                Write-Output "[DRY-RUN] Would restore subkey $regPath\$name"
            } elseif ($currentSubkeysSet.Contains($name)) {
                Write-Output "[DRY-RUN] Would remove Edgier-managed subkey $regPath\$name"
            } else {
                Write-Output "[DRY-RUN] Would skip absent Edgier-managed subkey $regPath\$name"
            }
            continue
        }
        if ($preExistingMap.ContainsKey($name)) {
            $prev = $preExistingMap[$name]
            Write-Output "[DRY-RUN] Would restore $regPath\$name ($($prev.kind)) = $($prev.value)"
        } elseif ($currentNamesSet.Contains($name)) {
            Write-Output "[DRY-RUN] Would remove Edgier-managed value $regPath\$name"
        } else {
            Write-Output "[DRY-RUN] Would skip absent Edgier-managed value $regPath\$name"
        }
    }
    Write-Output "[DRY-RUN] Completed with 0 registry and 0 filesystem mutations."
    exit 0
}

$restoredCount = 0
$removedCount = 0
$skippedCount = 0

if (($preExistingMap.Count -gt 0 -or $preExistingSubkeysMap.Count -gt 0) -and -not (Test-Path -LiteralPath $regPath)) {
    New-Item -Path $regPath -Force | Out-Null
}

foreach ($policy in $policyDoc.policies) {
    $name = [string]$policy.name
    if ($policy.type -eq 'StringList') {
        $listRegPath = "$regPath\$name"
        if ($preExistingSubkeysMap.ContainsKey($name)) {
            if (Test-Path -LiteralPath $listRegPath) {
                Remove-Item -Path $listRegPath -Recurse -Force
            }
            New-Item -Path $listRegPath -Force | Out-Null
            foreach ($entry in $preExistingSubkeysMap[$name].values) {
                $k = [string]$entry.kind
                $pt = if ($k -eq 'DWord') { 'DWord' } else { 'String' }
                New-ItemProperty -Path $listRegPath -Name ([string]$entry.name) -PropertyType $pt -Value $entry.value -Force | Out-Null
            }
            Write-Output "Restored [$Scope] subkey $name"
            $restoredCount++
        } elseif ($currentSubkeysSet.Contains($name) -and (Test-Path -LiteralPath $listRegPath)) {
            Remove-Item -Path $listRegPath -Recurse -Force -ErrorAction Stop
            Write-Output "Removed [$Scope] subkey $name"
            $removedCount++
        } else {
            $skippedCount++
        }
        continue
    }
    if ($preExistingMap.ContainsKey($name)) {
        $prev = $preExistingMap[$name]
        $kind = [Microsoft.Win32.RegistryValueKind]::$($prev.kind)
        $hive = if ($Scope -eq 'CurrentUser') {
            [Microsoft.Win32.RegistryHive]::CurrentUser
        } else {
            [Microsoft.Win32.RegistryHive]::LocalMachine
        }
        $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Default)
        try {
            $writeKey = $baseKey.CreateSubKey($subkey, $true)
            try {
                $writeKey.SetValue($name, $prev.value, $kind)
            }
            finally {
                $writeKey.Dispose()
            }
        }
        finally {
            $baseKey.Dispose()
        }
        Write-Output "Restored [$Scope] $name ($($prev.kind)) = $($prev.value)"
        $restoredCount++
    } elseif ($currentNamesSet.Contains($name) -and (Test-Path -LiteralPath $regPath)) {
        Remove-ItemProperty -Path $regPath -Name $name -ErrorAction Stop
        Write-Output "Removed [$Scope] $name"
        $removedCount++
    } else {
        $skippedCount++
    }
}

Write-Output "Rollback complete for $fullRegName (restored=$restoredCount, removed=$removedCount, skipped=$skippedCount)."
