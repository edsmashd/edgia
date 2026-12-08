$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$debloatRoot = Split-Path -Path $PSScriptRoot -Parent
$policiesPath = Join-Path $debloatRoot 'policies.json'
$installScript = Join-Path $debloatRoot 'install-policies.ps1'
$rollbackScript = Join-Path $debloatRoot 'rollback-policies.ps1'
$hkcuRegPath = Join-Path $debloatRoot 'reg\edgier-policies-hkcu.reg'
$hklmRegPath = Join-Path $debloatRoot 'reg\edgier-policies-hklm.reg'
$rollbackRegPath = Join-Path $debloatRoot 'reg\rollback-policies.reg'

function Assert-True {
    param(
        [bool]$Condition,
        [string]$Message
    )
    if (-not $Condition) {
        throw "ASSERTION FAILED: $Message"
    }
}

function Get-RegStateSnapshot {
    param(
        [Microsoft.Win32.RegistryHive]$Hive,
        [string]$Subkey
    )
    $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive, [Microsoft.Win32.RegistryView]::Default)
    try {
        $key = $baseKey.OpenSubKey($Subkey, $false)
        if ($null -eq $key) {
            return 'ABSENT'
        }
        try {
            $pairs = @()
            foreach ($name in ($key.GetValueNames() | Sort-Object)) {
                $kind = $key.GetValueKind($name)
                $val = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                $pairs += "$name|$kind|$val"
            }
            return ('PRESENT:' + ($pairs -join ';'))
        }
        finally {
            $key.Dispose()
        }
    }
    finally {
        $baseKey.Dispose()
    }
}

Write-Output '1. Checking pure ASCII across all .ps1 files in debloat/...'
$ps1Files = Get-ChildItem -LiteralPath $debloatRoot -Recurse -Filter '*.ps1' -File
Assert-True ($ps1Files.Count -ge 3) 'Expected at least 3 .ps1 files under debloat/'
foreach ($file in $ps1Files) {
    $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
    for ($i = 0; $i -lt $bytes.Length; $i++) {
        if ($bytes[$i] -gt 127) {
            throw "Non-ASCII byte 0x$($bytes[$i].ToString('X2')) found at offset $i in $($file.FullName)"
        }
    }
}
Write-Output "   PASS: $($ps1Files.Count) .ps1 files are pure ASCII."

Write-Output '2. Validating debloat/policies.json schema and obsolete key exclusions...'
Assert-True (Test-Path -LiteralPath $policiesPath) "Missing $policiesPath"
$doc = Get-Content -LiteralPath $policiesPath -Raw -Encoding UTF8 | ConvertFrom-Json
Assert-True ($doc.schema_version -eq 1) 'schema_version must be 1'
Assert-True ($doc.registry_subkey -eq 'SOFTWARE\Policies\Microsoft\Edge') 'registry_subkey mismatch'
Assert-True ($doc.policies.Count -eq 58) "Expected 58 policies, found $($doc.policies.Count)"

$expectedPolicies = [ordered]@{
    HubsSidebarEnabled                          = @{ type = 'DWord'; value = 0 }
    StandaloneHubsSidebarEnabled                = @{ type = 'DWord'; value = 0 }
    Microsoft365CopilotChatIconEnabled          = @{ type = 'DWord'; value = 0 }
    EdgeEntraCopilotPageContext                 = @{ type = 'DWord'; value = 0 }
    CopilotPageContext                          = @{ type = 'DWord'; value = 0 }
    ComposeInlineEnabled                        = @{ type = 'DWord'; value = 0 }
    VisualSearchEnabled                         = @{ type = 'DWord'; value = 0 }
    NewTabPageContentEnabled                    = @{ type = 'DWord'; value = 0 }
    NewTabPageAllowedBackgroundTypes            = @{ type = 'DWord'; value = 3 }
    NewTabPageHideDefaultTopSites               = @{ type = 'DWord'; value = 1 }
    EdgeShoppingAssistantEnabled                = @{ type = 'DWord'; value = 0 }
    ShowMicrosoftRewards                        = @{ type = 'DWord'; value = 0 }
    ShowRecommendationsEnabled                  = @{ type = 'DWord'; value = 0 }
    SpotlightExperiencesAndRecommendationsEnabled = @{ type = 'DWord'; value = 0 }
    PromotionalTabsEnabled                      = @{ type = 'DWord'; value = 0 }
    DiagnosticData                              = @{ type = 'DWord'; value = 0 }
    PersonalizationReportingEnabled             = @{ type = 'DWord'; value = 0 }
    UserFeedbackAllowed                         = @{ type = 'DWord'; value = 0 }
    BackgroundModeEnabled                       = @{ type = 'DWord'; value = 0 }
    StartupBoostEnabled                         = @{ type = 'DWord'; value = 0 }
    SleepingTabsEnabled                         = @{ type = 'DWord'; value = 1 }
    SleepingTabsTimeout                         = @{ type = 'DWord'; value = 300 }
    EfficiencyModeEnabled                       = @{ type = 'DWord'; value = 0 }
    TrackingPrevention                          = @{ type = 'DWord'; value = 2 }
    WebRtcLocalhostIpHandling                   = @{ type = 'String'; value = 'default' }
    HttpsOnlyMode                               = @{ type = 'String'; value = 'force_balanced_enabled' }
    HideFirstRunExperience                      = @{ type = 'DWord'; value = 1 }
    ShowAcrobatSubscriptionButton               = @{ type = 'DWord'; value = 0 }
    ShowPDFDefaultRecommendationsEnabled        = @{ type = 'DWord'; value = 0 }
    DefaultBrowserSettingEnabled                = @{ type = 'DWord'; value = 0 }
    EdgeWorkspacesEnabled                       = @{ type = 'DWord'; value = 0 }
    EdgeEDropEnabled                            = @{ type = 'DWord'; value = 0 }
    AIGenThemesEnabled                          = @{ type = 'DWord'; value = 0 }
    EdgeHistoryAISearchEnabled                  = @{ type = 'DWord'; value = 0 }
    SearchInSidebarEnabled                      = @{ type = 'DWord'; value = 2 }
    TextPredictionEnabled                       = @{ type = 'DWord'; value = 0 }
    QuickSearchShowMiniMenu                     = @{ type = 'DWord'; value = 0 }
    WebCaptureEnabled                           = @{ type = 'DWord'; value = 0 }
    AlternateErrorPagesEnabled                  = @{ type = 'DWord'; value = 0 }
    TabServicesEnabled                          = @{ type = 'DWord'; value = 0 }
    Edge3PSerpTelemetryEnabled                  = @{ type = 'DWord'; value = 0 }
    ConfigureShare                              = @{ type = 'DWord'; value = 1 }
    EdgeAssetDeliveryServiceEnabled             = @{ type = 'DWord'; value = 0 }
    ExperimentationAndConfigurationServiceControl = @{ type = 'DWord'; value = 0 }
    ExtensionDeveloperModeSettings              = @{ type = 'DWord'; value = 0 }
    ExtensionInstallAllowlist                   = @{ type = 'StringList'; value = @('ednpmdiblmigkopkilpfnmmokcdpeiin', 'pijldokhmiahkjjkamcikbjacejpeaan', 'hiifmojjgnjlohnojnlmjpecnejhdkgp') }
    NewTabPageQuickLinksEnabled                 = @{ type = 'DWord'; value = 0 }
    NewTabPageAppLauncherEnabled                = @{ type = 'DWord'; value = 0 }
    NewTabPageBingChatEnabled                   = @{ type = 'DWord'; value = 0 }
    NewTabPagePrerenderEnabled                  = @{ type = 'DWord'; value = 0 }
    ShowDownloadsToolbarButton                  = @{ type = 'DWord'; value = 1 }
    AudioProcessHighPriorityEnabled             = @{ type = 'DWord'; value = 1 }
    HardwareAccelerationModeEnabled             = @{ type = 'DWord'; value = 1 }
    NetworkPredictionOptions                    = @{ type = 'DWord'; value = 0 }
    QuicAllowed                                 = @{ type = 'DWord'; value = 1 }
    BuiltInDnsClientEnabled                     = @{ type = 'DWord'; value = 1 }
    IntensiveWakeUpThrottlingEnabled            = @{ type = 'DWord'; value = 1 }
    SleepingTabsBlockedForUrls                  = @{ type = 'StringList'; value = @('meet.google.com') }
}

$obsoleteKeys = @(
    'EdgeDiscoverEnabled',
    'EdgeCollectionsEnabled',
    'EdgeWalletEtreeEnabled',
    'CopilotCDPPageContext',
    'EdgeCopilotEnabled',
    'EdgeWalletEnabled',
    'MiniMenuEnabled'
)

$seenNames = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
foreach ($p in $doc.policies) {
    Assert-True (-not [string]::IsNullOrWhiteSpace($p.name)) 'Policy name cannot be empty'
    Assert-True (-not [string]::IsNullOrWhiteSpace($p.description)) "Policy $($p.name) missing description"
    Assert-True ($seenNames.Add($p.name)) "Duplicate policy name: $($p.name)"
    Assert-True ($obsoleteKeys -notcontains $p.name) "Obsolete key present: $($p.name)"
    Assert-True ($expectedPolicies.Contains($p.name)) "Unexpected policy key: $($p.name)"
    $exp = $expectedPolicies[$p.name]
    Assert-True ($p.type -eq $exp.type) "Type mismatch for $($p.name): $($p.type) != $($exp.type)"
    if ($p.type -eq 'StringList') {
        Assert-True ((@($p.value) -join ',') -eq (@($exp.value) -join ',')) "Value mismatch for $($p.name)"
    } else {
        Assert-True ($p.value -eq $exp.value) "Value mismatch for $($p.name): $($p.value) != $($exp.value)"
    }
}
foreach ($expName in $expectedPolicies.Keys) {
    Assert-True ($seenNames.Contains($expName)) "Missing expected policy: $expName"
}
Write-Output '   PASS: policies.json schema, values, and obsolete-key exclusion verified.'

Write-Output '3. Validating .reg files (CRLF endings and 100% parity with policies.json)...'
function Assert-ValidRegFile {
    param(
        [string]$Path,
        [string[]]$ExpectedSections,
        [bool]$IsRollback
    )

    Assert-True (Test-Path -LiteralPath $Path) "Missing .reg file: $Path"
    $raw = [System.IO.File]::ReadAllText($Path, [System.Text.UTF8Encoding]::new($false))
    Assert-True ($raw.Contains("`r`n")) "$Path does not contain CRLF line endings"
    Assert-True ($raw.EndsWith("`r`n")) "$Path does not end with CRLF"
    $withoutCrlf = $raw.Replace("`r`n", '')
    Assert-True (-not $withoutCrlf.Contains("`n")) "$Path contains bare LF"
    Assert-True (-not $withoutCrlf.Contains("`r")) "$Path contains bare CR"

    $lines = $raw -split "`r`n"
    Assert-True ($lines[0] -eq 'Windows Registry Editor Version 5.00') "$Path invalid .reg header: $($lines[0])"

    $parsedSections = @{}
    $currentSection = $null
    for ($i = 1; $i -lt $lines.Length; $i++) {
        $line = $lines[$i]
        if ([string]::IsNullOrWhiteSpace($line)) {
            continue
        }
        if ($line -match '^\[(.+)\]$') {
            $currentSection = $Matches[1]
            if (-not $parsedSections.ContainsKey($currentSection)) {
                $parsedSections[$currentSection] = [ordered]@{}
            }
            continue
        }
        Assert-True ($null -ne $currentSection) "$Path has entry outside section: $line"
        if ($IsRollback) {
            Assert-True ($line -match '^"([^"]+)"=-$') "$Path invalid rollback line: $line"
            $parsedSections[$currentSection][$Matches[1]] = '-'
        } else {
            Assert-True ($line -match '^"([^"]+)"=(.+)$') "$Path invalid value line: $line"
            $parsedSections[$currentSection][$Matches[1]] = $Matches[2]
        }
    }

    $scalarPolicies = @($doc.policies | Where-Object { $_.type -ne 'StringList' })
    $listPolicies = @($doc.policies | Where-Object { $_.type -eq 'StringList' })
    $expectedSectionCount = $ExpectedSections.Count * (1 + $listPolicies.Count)
    Assert-True ($parsedSections.Count -eq $expectedSectionCount) "$Path section count mismatch ($($parsedSections.Count) != $expectedSectionCount)"
    foreach ($sec in $ExpectedSections) {
        Assert-True ($parsedSections.ContainsKey($sec)) "$Path missing section [$sec]"
        $entries = $parsedSections[$sec]
        Assert-True ($entries.Count -eq $scalarPolicies.Count) "$Path [$sec] entry count mismatch"
        foreach ($p in $scalarPolicies) {
            Assert-True ($entries.Contains($p.name)) "$Path [$sec] missing $($p.name)"
            $actualVal = $entries[$p.name]
            if ($IsRollback) {
                Assert-True ($actualVal -eq '-') "$Path [$sec] $($p.name) must be '-'"
            } elseif ($p.type -eq 'DWord') {
                $expectedHex = 'dword:' + ([uint32]$p.value).ToString('x8')
                Assert-True ($actualVal -ceq $expectedHex) "$Path [$sec] $($p.name): '$actualVal' != '$expectedHex'"
            } elseif ($p.type -eq 'String') {
                $expectedStr = '"' + $p.value + '"'
                Assert-True ($actualVal -ceq $expectedStr) "$Path [$sec] $($p.name): '$actualVal' != '$expectedStr'"
            }
        }
        foreach ($lp in $listPolicies) {
            if ($IsRollback) {
                $delSec = "-$sec\$($lp.name)"
                Assert-True ($parsedSections.ContainsKey($delSec)) "$Path missing delete section [$delSec]"
            } else {
                $subSec = "$sec\$($lp.name)"
                Assert-True ($parsedSections.ContainsKey($subSec)) "$Path missing section [$subSec]"
                $subEntries = $parsedSections[$subSec]
                $items = @($lp.value)
                Assert-True ($subEntries.Count -eq $items.Count) "$Path [$subSec] item count mismatch"
                for ($k = 0; $k -lt $items.Count; $k++) {
                    $idxKey = [string]($k + 1)
                    Assert-True ($subEntries.Contains($idxKey)) "$Path [$subSec] missing key '$idxKey'"
                    $expectedStr = '"' + $items[$k] + '"'
                    Assert-True ($subEntries[$idxKey] -ceq $expectedStr) "$Path [$subSec] key '$idxKey' mismatch"
                }
            }
        }
    }
}

Assert-ValidRegFile -Path $hkcuRegPath -ExpectedSections @('HKEY_CURRENT_USER\SOFTWARE\Policies\Microsoft\Edge') -IsRollback $false
Assert-ValidRegFile -Path $hklmRegPath -ExpectedSections @('HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Microsoft\Edge') -IsRollback $false
Assert-ValidRegFile -Path $rollbackRegPath -ExpectedSections @(
    'HKEY_CURRENT_USER\SOFTWARE\Policies\Microsoft\Edge',
    'HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Microsoft\Edge'
) -IsRollback $true
Write-Output '   PASS: All 3 .reg files use CRLF and match policies.json 100%.'

Write-Output '4. Running install-policies.ps1 -DryRun and rollback-policies.ps1 -DryRun for both scopes...'
$hkcuBefore = Get-RegStateSnapshot -Hive ([Microsoft.Win32.RegistryHive]::CurrentUser) -Subkey 'SOFTWARE\Policies\Microsoft\Edge'
$hklmBefore = Get-RegStateSnapshot -Hive ([Microsoft.Win32.RegistryHive]::LocalMachine) -Subkey 'SOFTWARE\Policies\Microsoft\Edge'
$defaultBackupDir = Join-Path $env:LOCALAPPDATA 'Edgier\backups'
$defaultBackupsBefore = if (Test-Path -LiteralPath $defaultBackupDir) {
    (Get-ChildItem -LiteralPath $defaultBackupDir -File | Measure-Object).Count
} else {
    -1
}

$tempDataDir = Join-Path ([System.IO.Path]::GetTempPath()) ("edgier-debloat-dryrun-" + [guid]::NewGuid().ToString('N'))
$prevDataDir = $env:EDGIER_DATA_DIR
try {
    foreach ($scope in @('CurrentUser', 'LocalMachine')) {
        $installOut = & pwsh -NoProfile -File $installScript -Scope $scope -DryRun 2>&1
        Assert-True ($LASTEXITCODE -eq 0) "install-policies.ps1 -Scope $scope -DryRun failed with exit $LASTEXITCODE"
        $installText = ($installOut | Out-String)
        Assert-True ($installText -match '\[DRY-RUN\]') "install-policies.ps1 -Scope $scope -DryRun missing [DRY-RUN] output"
        Assert-True ($installText -match 'ComposeInlineEnabled') "install-policies.ps1 -Scope $scope -DryRun missing ComposeInlineEnabled"

        $rollbackOut = & pwsh -NoProfile -File $rollbackScript -Scope $scope -DryRun 2>&1
        Assert-True ($LASTEXITCODE -eq 0) "rollback-policies.ps1 -Scope $scope -DryRun failed with exit $LASTEXITCODE"
        $rollbackText = ($rollbackOut | Out-String)
        Assert-True ($rollbackText -match '\[DRY-RUN\]') "rollback-policies.ps1 -Scope $scope -DryRun missing [DRY-RUN] output"
        Assert-True ($rollbackText -match 'ComposeInlineEnabled') "rollback-policies.ps1 -Scope $scope -DryRun missing ComposeInlineEnabled"
    }

    $env:EDGIER_DATA_DIR = $tempDataDir
    $isoInstallOut = & pwsh -NoProfile -File $installScript -Scope CurrentUser -DryRun 2>&1
    Assert-True ($LASTEXITCODE -eq 0) "Isolated install -DryRun failed with exit $LASTEXITCODE"
    Assert-True (-not (Test-Path -LiteralPath $tempDataDir)) 'install-policies.ps1 -DryRun created EDGIER_DATA_DIR'

    $isoRollbackOut = & pwsh -NoProfile -File $rollbackScript -Scope CurrentUser -DryRun 2>&1
    Assert-True ($LASTEXITCODE -eq 0) "Isolated rollback -DryRun failed with exit $LASTEXITCODE"
    Assert-True (-not (Test-Path -LiteralPath $tempDataDir)) 'rollback-policies.ps1 -DryRun created EDGIER_DATA_DIR'
}
finally {
    if ($null -eq $prevDataDir) {
        Remove-Item Env:EDGIER_DATA_DIR -ErrorAction SilentlyContinue
    } else {
        $env:EDGIER_DATA_DIR = $prevDataDir
    }
    if (Test-Path -LiteralPath $tempDataDir) {
        Remove-Item -LiteralPath $tempDataDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$hkcuAfter = Get-RegStateSnapshot -Hive ([Microsoft.Win32.RegistryHive]::CurrentUser) -Subkey 'SOFTWARE\Policies\Microsoft\Edge'
$hklmAfter = Get-RegStateSnapshot -Hive ([Microsoft.Win32.RegistryHive]::LocalMachine) -Subkey 'SOFTWARE\Policies\Microsoft\Edge'
$defaultBackupsAfter = if (Test-Path -LiteralPath $defaultBackupDir) {
    (Get-ChildItem -LiteralPath $defaultBackupDir -File | Measure-Object).Count
} else {
    -1
}

Assert-True ($hkcuBefore -eq $hkcuAfter) "HKCU:\SOFTWARE\Policies\Microsoft\Edge was mutated! Before=$hkcuBefore After=$hkcuAfter"
Assert-True ($hklmBefore -eq $hklmAfter) "HKLM:\SOFTWARE\Policies\Microsoft\Edge was mutated! Before=$hklmBefore After=$hklmAfter"
Assert-True ($defaultBackupsBefore -eq $defaultBackupsAfter) "Default backup dir was mutated during -DryRun! Before=$defaultBackupsBefore After=$defaultBackupsAfter"

Write-Output '   PASS: DryRun verified for both scopes with zero registry or filesystem mutations.'
Write-Output 'ALL DEBLOAT TESTS PASSED.'
exit 0
