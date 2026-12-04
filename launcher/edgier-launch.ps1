[CmdletBinding(PositionalBinding = $false)]
param(
    [ValidateSet('scrub', 'passthrough')]
    [string]$ProxyMode = 'scrub',
    [switch]$NoDarkMode,
    [switch]$AgentMode,
    [string]$SocksProxy = '',
    [string]$ProfileDir = (Join-Path $env:LOCALAPPDATA 'Edgier\profile'),
    [string]$BypassList = '<-loopback>;127.0.0.1;localhost;*.googlevideo.com;meet.google.com;*.meet.google.com;meetings.googleapis.com;meet.googleapis.com;realtime-pa.clients6.google.com;meetings-pa.clients6.google.com;chat-pa.clients6.google.com;workspace-pa.clients6.google.com;www.gstatic.com;*.stun.l.google.com;*.l.google.com;*.1e100.net;*.webrtc.org;example.com;*.example.com;example.net;*.example.net;example.org;*.example.org;*.awswaf.com;challenges.cloudflare.com;*.hcaptcha.com;*.recaptcha.net',
    [int]$ProxyPort = 18420,
    [int]$ApiPort = 18421,
    [switch]$StartupBoost,
    [switch]$DryRun,
    [string[]]$OpenTarget = @(),
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Format-Win32Arg {
    param([string]$Arg)
    $escaped = $Arg -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return "`"$escaped`""
}

function Resolve-EdgeExecutable {
    $candidates = @()
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe')
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')
    }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            return $candidate
        }
    }
    $cmd = Get-Command 'msedge.exe' -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }
    return $null
}

function Get-ShieldHealth {
    param([string]$HealthUrl)
    try {
        $resp = Invoke-RestMethod -Method Get -Uri $HealthUrl -TimeoutSec 1 -ErrorAction Stop
        if ($resp -and ($resp.PSObject.Properties['ok']) -and $resp.ok) {
            return $resp
        }
        return $null
    }
    catch {
        return $null
    }
}

function Test-ShieldHealth {
    param([string]$HealthUrl)
    return [bool](Get-ShieldHealth -HealthUrl $HealthUrl)
}

function Get-CurrentWin32DesktopName {
    try {
        if (-not ('EdgierDesktopNative' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class EdgierDesktopNative {
    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    private static extern IntPtr GetThreadDesktop(uint dwThreadId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetUserObjectInformationW(
        IntPtr hObj,
        int nIndex,
        [Out] StringBuilder pvInfo,
        int nLength,
        out int lpnLengthNeeded
    );

    public static string GetDesktopName() {
        IntPtr desk = GetThreadDesktop(GetCurrentThreadId());
        if (desk == IntPtr.Zero) return "";
        int needed = 0;
        var sb = new StringBuilder(128);
        if (!GetUserObjectInformationW(desk, 2, sb, sb.Capacity * 2, out needed)) {
            return "";
        }
        return sb.ToString();
    }
}
'@
        }
        return [EdgierDesktopNative]::GetDesktopName()
    }
    catch {
        return ''
    }
}

function Repair-DisabledEdgierExtensions {
    param(
        [string]$TargetProfileDir,
        [string[]]$ExtensionIds = @()
    )
    try {
        if ($ExtensionIds.Count -eq 0) { return }
        $spFile = Join-Path $TargetProfileDir 'Default\Secure Preferences'
        if (-not (Test-Path -LiteralPath $spFile)) { return }

        $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
        $raw = [System.IO.File]::ReadAllText($spFile, $utf8NoBom)
        if ([string]::IsNullOrWhiteSpace($raw)) { return }
        $sp = $raw | ConvertFrom-Json
        if ($null -eq $sp) { return }

        $extProp = $sp.PSObject.Properties['extensions']
        if ($null -eq $extProp -or $null -eq $extProp.Value) { return }
        $settingsProp = $extProp.Value.PSObject.Properties['settings']
        if ($null -eq $settingsProp -or $null -eq $settingsProp.Value) { return }
        $settingsObj = $settingsProp.Value

        $toRepair = New-Object System.Collections.Generic.List[string]
        foreach ($extId in $ExtensionIds) {
            if ([string]::IsNullOrWhiteSpace($extId)) { continue }
            $entryProp = $settingsObj.PSObject.Properties[$extId]
            if ($null -eq $entryProp -or $null -eq $entryProp.Value) { continue }
            $entry = $entryProp.Value

            $locProp = $entry.PSObject.Properties['location']
            if ($null -eq $locProp -or ([int]$locProp.Value -ne 8)) { continue }

            $reasonsProp = $entry.PSObject.Properties['disable_reasons']
            $stateProp = $entry.PSObject.Properties['state']
            $hasReasons = ($null -ne $reasonsProp -and $null -ne $reasonsProp.Value -and @($reasonsProp.Value).Count -gt 0)
            $isDisabledState = ($null -ne $stateProp -and $null -ne $stateProp.Value -and ([int]$stateProp.Value -eq 0))
            if ($hasReasons -or $isDisabledState) {
                $toRepair.Add($extId)
            }
        }

        if ($toRepair.Count -eq 0) { return }

        $backupPath = $spFile + '.bak'
        Copy-Item -LiteralPath $spFile -Destination $backupPath -Force -ErrorAction SilentlyContinue

        $protProp = $sp.PSObject.Properties['protection']
        $macSettings = $null
        $macEncrypted = $null
        if ($null -ne $protProp -and $null -ne $protProp.Value) {
            $macsProp = $protProp.Value.PSObject.Properties['macs']
            if ($null -ne $macsProp -and $null -ne $macsProp.Value) {
                $macExtProp = $macsProp.Value.PSObject.Properties['extensions']
                if ($null -ne $macExtProp -and $null -ne $macExtProp.Value) {
                    $msProp = $macExtProp.Value.PSObject.Properties['settings']
                    if ($null -ne $msProp) { $macSettings = $msProp.Value }
                    $mehProp = $macExtProp.Value.PSObject.Properties['settings_encrypted_hash']
                    if ($null -ne $mehProp) { $macEncrypted = $mehProp.Value }
                }
            }
        }

        foreach ($extId in $toRepair) {
            $settingsObj.PSObject.Properties.Remove($extId)
            if ($null -ne $macSettings) {
                $macSettings.PSObject.Properties.Remove($extId)
            }
            if ($null -ne $macEncrypted) {
                $macEncrypted.PSObject.Properties.Remove($extId)
            }
        }

        $updated = $sp | ConvertTo-Json -Depth 32 -Compress
        [System.IO.File]::WriteAllText($spFile, $updated, $utf8NoBom)
    }
    catch {
        # Never block browser launch if Secure Preferences cannot be repaired
    }
}

$defaultVerticalTabs = [ordered]@{
    opened                = $true
    collapsed             = $true
    hide_titlebar         = $true
    first_opened2         = $true
    used_in_relevant_flow = $true
}

$defaultTabSearch = [ordered]@{
    open_tabs_expanded       = $true
    recently_closed_expanded = $false
}

$defaultStartupPinnedUrls = @(
    'https://calendar.google.com/calendar/u/0/r/week',
    'https://gemini.google.com/',
    'https://chatgpt.com/',
    'https://mail.google.com/mail/u/0/#inbox',
    'https://x.com/home',
    'https://github.com/'
)

function Set-ObjPropIfMissing {
    param(
        [pscustomobject]$Obj,
        [string]$Name,
        $Value
    )
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -eq $prop -or $null -eq $prop.Value) {
        $Obj | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force
        return $true
    }
    return $false
}

function Ensure-DefaultVerticalTabs {
    param(
        [string]$TargetProfileDir,
        [System.Collections.IDictionary]$Defaults,
        [System.Collections.IDictionary]$TabSearchDefaults,
        [string[]]$PinnedExtensionIds = @()
    )
    try {
        $running = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($TargetProfileDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }
        if ($running) { return }

        $defaultDir = Join-Path $TargetProfileDir 'Default'
        $prefFile = Join-Path $defaultDir 'Preferences'
        if (-not (Test-Path -LiteralPath $prefFile)) {
            New-Item -ItemType Directory -Path $defaultDir -Force | Out-Null
            $winEpochUs = [string]([int64](([DateTimeOffset]::UtcNow.ToFileTime()) / 10))
            $initDoc = [ordered]@{
                edge            = [ordered]@{ vertical_tabs = $Defaults }
                browser         = [ordered]@{
                    time_of_last_normal_vertical_window_close = $winEpochUs
                    show_toolbar_downloads_button = $true
                }
                edge_tab_search = [ordered]@{ open_tabs_expanded = [bool]$TabSearchDefaults['open_tabs_expanded'] }
                tab_search      = [ordered]@{ recently_closed_expanded = [bool]$TabSearchDefaults['recently_closed_expanded'] }
                session         = [ordered]@{ restore_on_startup = 1 }
            }
            $extInit = [ordered]@{
                ui = [ordered]@{ developer_mode = $true }
            }
            if ($PinnedExtensionIds.Count -gt 0) {
                $extInit['pinned_extensions'] = @($PinnedExtensionIds)
            }
            $initDoc['extensions'] = $extInit
            $payload = $initDoc | ConvertTo-Json -Depth 6 -Compress
            [System.IO.File]::WriteAllText($prefFile, $payload, [System.Text.UTF8Encoding]::new($false))
            return
        }

        $raw = [System.IO.File]::ReadAllText($prefFile, [System.Text.UTF8Encoding]::new($false))
        if ([string]::IsNullOrWhiteSpace($raw)) { return }
        $doc = $raw | ConvertFrom-Json
        if ($null -eq $doc) { return }

        $dirty = $false
        if ($null -eq $doc.PSObject.Properties['edge'] -or $null -eq $doc.edge) {
            $doc | Add-Member -NotePropertyName 'edge' -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        if ($null -eq $doc.edge.PSObject.Properties['vertical_tabs'] -or $null -eq $doc.edge.vertical_tabs) {
            $doc.edge | Add-Member -NotePropertyName 'vertical_tabs' -NotePropertyValue ([pscustomobject]@{}) -Force
            $dirty = $true
        }
        foreach ($k in $Defaults.Keys) {
            $vtProp = $doc.edge.vertical_tabs.PSObject.Properties[$k]
            if ($null -eq $vtProp -or $vtProp.Value -ne $Defaults[$k]) {
                $doc.edge.vertical_tabs | Add-Member -NotePropertyName $k -NotePropertyValue $Defaults[$k] -Force
                $dirty = $true
            }
        }
        if ($null -eq $doc.PSObject.Properties['browser'] -or $null -eq $doc.browser) {
            $doc | Add-Member -NotePropertyName 'browser' -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        $lastNormalProp = $doc.browser.PSObject.Properties['time_of_last_normal_window_close']
        $lastVertProp = $doc.browser.PSObject.Properties['time_of_last_normal_vertical_window_close']
        if ($null -ne $lastNormalProp -and $null -ne $lastNormalProp.Value) {
            [int64]$normalTs = 0
            [int64]$vertTs = 0
            [void][int64]::TryParse([string]$lastNormalProp.Value, [ref]$normalTs)
            if ($null -ne $lastVertProp -and $null -ne $lastVertProp.Value) {
                [void][int64]::TryParse([string]$lastVertProp.Value, [ref]$vertTs)
            }
            if ($normalTs -gt 0 -and $vertTs -lt $normalTs) {
                $doc.browser | Add-Member -NotePropertyName 'time_of_last_normal_vertical_window_close' -NotePropertyValue ([string]($normalTs + 1000)) -Force
                $dirty = $true
                $sessionsDir = Join-Path $defaultDir 'Sessions'
                if (Test-Path -LiteralPath $sessionsDir) {
                    Get-ChildItem -LiteralPath $sessionsDir -Filter 'Session_*' -File -ErrorAction SilentlyContinue |
                        Remove-Item -Force -ErrorAction SilentlyContinue
                }
            }
        } elseif ($null -eq $lastVertProp -or $null -eq $lastVertProp.Value) {
            $winEpochUs = [string]([int64](([DateTimeOffset]::UtcNow.ToFileTime()) / 10))
            $doc.browser | Add-Member -NotePropertyName 'time_of_last_normal_vertical_window_close' -NotePropertyValue $winEpochUs -Force
            $dirty = $true
        }
        if (Set-ObjPropIfMissing -Obj $doc.browser -Name 'show_toolbar_downloads_button' -Value $true) {
            $dirty = $true
        }
        if ($null -eq $doc.PSObject.Properties['edge_tab_search'] -or $null -eq $doc.edge_tab_search) {
            $doc | Add-Member -NotePropertyName 'edge_tab_search' -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        if (Set-ObjPropIfMissing -Obj $doc.edge_tab_search -Name 'open_tabs_expanded' -Value ([bool]$TabSearchDefaults['open_tabs_expanded'])) {
            $dirty = $true
        }
        if ($null -eq $doc.PSObject.Properties['tab_search'] -or $null -eq $doc.tab_search) {
            $doc | Add-Member -NotePropertyName 'tab_search' -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        if (Set-ObjPropIfMissing -Obj $doc.tab_search -Name 'recently_closed_expanded' -Value ([bool]$TabSearchDefaults['recently_closed_expanded'])) {
            $dirty = $true
        }
        if ($null -eq $doc.PSObject.Properties['session'] -or $null -eq $doc.session) {
            $doc | Add-Member -NotePropertyName 'session' -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        $restoreProp = $doc.session.PSObject.Properties['restore_on_startup']
        if ($null -eq $restoreProp -or $restoreProp.Value -ne 1) {
            $doc.session | Add-Member -NotePropertyName 'restore_on_startup' -NotePropertyValue 1 -Force
            $dirty = $true
        }
        if ($null -eq $doc.PSObject.Properties['extensions'] -or $null -eq $doc.extensions) {
            $doc | Add-Member -NotePropertyName 'extensions' -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        if ($null -eq $doc.extensions.PSObject.Properties['ui'] -or $null -eq $doc.extensions.ui) {
            $doc.extensions | Add-Member -NotePropertyName 'ui' -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        $devModeProp = $doc.extensions.ui.PSObject.Properties['developer_mode']
        if ($null -eq $devModeProp -or $devModeProp.Value -ne $true) {
            $doc.extensions.ui | Add-Member -NotePropertyName 'developer_mode' -NotePropertyValue $true -Force
            $dirty = $true
        }
        if ($PinnedExtensionIds.Count -gt 0) {
            $curPinned = @()
            $pinnedProp = $doc.extensions.PSObject.Properties['pinned_extensions']
            if ($null -ne $pinnedProp -and $null -ne $pinnedProp.Value) {
                $curPinned = @($pinnedProp.Value | ForEach-Object { [string]$_ })
            }
            $nextPinned = New-Object System.Collections.Generic.List[string]
            foreach ($existingId in $curPinned) {
                if (-not [string]::IsNullOrWhiteSpace($existingId) -and -not $nextPinned.Contains($existingId)) {
                    $nextPinned.Add($existingId)
                }
            }
            foreach ($reqId in $PinnedExtensionIds) {
                if (-not [string]::IsNullOrWhiteSpace($reqId) -and -not $nextPinned.Contains($reqId)) {
                    $nextPinned.Add($reqId)
                    $dirty = $true
                }
            }
            if ($dirty -or $null -eq $pinnedProp) {
                $doc.extensions | Add-Member -NotePropertyName 'pinned_extensions' -NotePropertyValue @($nextPinned) -Force
                $dirty = $true
            }
        }
        if ($dirty) {
            $updated = $doc | ConvertTo-Json -Depth 20 -Compress
            [System.IO.File]::WriteAllText($prefFile, $updated, [System.Text.UTF8Encoding]::new($false))
        }
        Repair-DisabledEdgierExtensions -TargetProfileDir $TargetProfileDir -ExtensionIds $PinnedExtensionIds
    }
    catch {
        # Never block browser launch if Preferences cannot be parsed
    }
}

function Resolve-NoteTakerExtensionDir {
    param(
        [string]$DataDir,
        [switch]$SkipStage
    )
    $noteTakerId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    $stagedDir = Join-Path (Join-Path $DataDir 'extensions') 'notetaker'
    $stagedManifest = Join-Path $stagedDir 'manifest.json'
    $sourceRoot = $null
    if ($env:LOCALAPPDATA) {
        $edgeExtRoot = Join-Path $env:LOCALAPPDATA "Microsoft\Edge\User Data\Default\Extensions\$noteTakerId"
        if (Test-Path -LiteralPath $edgeExtRoot) {
            $verDir = Get-ChildItem -LiteralPath $edgeExtRoot -Directory -ErrorAction SilentlyContinue |
                Sort-Object Name -Descending |
                Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'manifest.json') } |
                Select-Object -First 1
            if ($verDir) {
                $sourceRoot = $verDir.FullName
            }
        }
    }

    if ($SkipStage) {
        if ((Test-Path -LiteralPath $stagedManifest) -or $sourceRoot) {
            return $stagedDir
        }
        return $null
    }

    if ($sourceRoot) {
        $sourceManifest = Join-Path $sourceRoot 'manifest.json'
        $needsSync = -not (Test-Path -LiteralPath $stagedManifest)
        if (-not $needsSync) {
            try {
                $srcVer = ((Get-Content -LiteralPath $sourceManifest -Raw) | ConvertFrom-Json).version
                $dstVer = ((Get-Content -LiteralPath $stagedManifest -Raw) | ConvertFrom-Json).version
                if ($srcVer -ne $dstVer) {
                    $needsSync = $true
                }
            } catch {
                $needsSync = $true
            }
        }
        if ($needsSync) {
            if (Test-Path -LiteralPath $stagedDir) {
                Remove-Item -LiteralPath $stagedDir -Recurse -Force -ErrorAction SilentlyContinue
            }
            New-Item -ItemType Directory -Path $stagedDir -Force | Out-Null
            Get-ChildItem -LiteralPath $sourceRoot -Force | Where-Object { $_.Name -ne '_metadata' } | ForEach-Object {
                Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $stagedDir $_.Name) -Recurse -Force
            }
        }
        if (Test-Path -LiteralPath $stagedManifest) {
            return $stagedDir
        }
    }

    if (Test-Path -LiteralPath $stagedManifest) {
        return $stagedDir
    }
    return $null
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$dataDir = if ($env:EDGIER_DATA_DIR) { $env:EDGIER_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'Edgier' }
$authTokenPath = Join-Path $dataDir 'auth.token'

$resolvedEdge = Resolve-EdgeExecutable
$edgeFound = [bool]$resolvedEdge
$edgeDisplayPath = if ($resolvedEdge) { $resolvedEdge } else { 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' }

$shieldPath = Join-Path $repoRoot 'shield\target\release\edgier-shield.exe'
$shieldFound = Test-Path -LiteralPath $shieldPath

$extDir = Join-Path $repoRoot 'extension'
$extFound = Test-Path -LiteralPath $extDir
$darkExtDir = Join-Path $repoRoot 'extension-dark-toggle'
$darkExtFound = Test-Path -LiteralPath $darkExtDir
$closeExtDir = Join-Path $repoRoot 'extension-close-tab'
$closeExtFound = Test-Path -LiteralPath $closeExtDir
$extDirs = @($extDir)
if ($darkExtFound) { $extDirs += $darkExtDir }
if ($closeExtFound) { $extDirs += $closeExtDir }
$noteTakerExtDir = Resolve-NoteTakerExtensionDir -DataDir $dataDir -SkipStage:$DryRun
if ($noteTakerExtDir) { $extDirs += $noteTakerExtDir }
$loadExtValue = $extDirs -join ','

$pinnedExtensionIds = @()
foreach ($idRelPath in @('shared\extension-identity.json', 'shared\dark-toggle-identity.json', 'shared\close-tab-identity.json')) {
    $idFullPath = Join-Path $repoRoot $idRelPath
    if (Test-Path -LiteralPath $idFullPath) {
        try {
            $idDoc = (Get-Content -LiteralPath $idFullPath -Raw) | ConvertFrom-Json
            if ($idDoc -and $idDoc.extension_id) {
                $pinnedExtensionIds += [string]$idDoc.extension_id
            }
        } catch {}
    }
}
if ($noteTakerExtDir) {
    $pinnedExtensionIds += 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
}

$healthUrl = "http://127.0.0.1:$ApiPort/health"
$shieldHealth = Get-ShieldHealth -HealthUrl $healthUrl
$shieldRunning = [bool]$shieldHealth

$patchBody = @{
    proxy_mode = $ProxyMode
}
if (-not [string]::IsNullOrWhiteSpace($SocksProxy)) {
    $patchBody['socks_upstream'] = $SocksProxy
}
elseif ($PSBoundParameters.ContainsKey('SocksProxy')) {
    $patchBody['socks_upstream'] = $null
}

$edgeArgs = @(
    "--user-data-dir=`"$ProfileDir`""
    '--enable-gpu-rasterization'
    "--proxy-server=`"http://127.0.0.1:$ProxyPort`""
    "--proxy-bypass-list=`"$BypassList`""
    "--load-extension=`"$loadExtValue`""
)
$features = @('PlatformHEVCDecoderSupport')
$edgeArgs += "--enable-features=$($features -join ',')"
$disableFeatures = @('BackgroundVideoTrackOptimization')
$edgeArgs += "--disable-features=$($disableFeatures -join ',')"
if ($AgentMode) {
    $edgeArgs += '--remote-debugging-port=9222'
    $edgeArgs += '--remote-debugging-address=127.0.0.1'
    $edgeArgs += '--disable-background-timer-throttling'
    $edgeArgs += '--disable-backgrounding-occluded-windows'
    $edgeArgs += '--disable-renderer-backgrounding'
    $edgeArgs += '--disable-ipc-flooding-protection'
}
if ($StartupBoost) {
    $edgeArgs += '--no-startup-window'
}
$positionalTargets = New-Object System.Collections.Generic.List[string]
foreach ($target in $OpenTarget) {
    if (-not [string]::IsNullOrWhiteSpace($target)) {
        $positionalTargets.Add($target)
    }
}
foreach ($extra in $ExtraArgs) {
    if ([string]::IsNullOrWhiteSpace($extra)) {
        continue
    }
    if ($extra.StartsWith('--', [System.StringComparison]::Ordinal)) {
        if (($extra -match '\s') -and -not ($extra.StartsWith('"') -and $extra.EndsWith('"'))) {
            $edgeArgs += (Format-Win32Arg -Arg $extra)
        }
        else {
            $edgeArgs += $extra
        }
    }
    else {
        $positionalTargets.Add($extra)
    }
}
if ($positionalTargets.Count -gt 0) {
    $edgeArgs += '--'
    foreach ($target in $positionalTargets) {
        $edgeArgs += (Format-Win32Arg -Arg $target)
    }
}

if ($DryRun) {
    $summary = [ordered]@{
        dry_run               = $true
        edge_path             = $edgeDisplayPath
        edge_found            = $edgeFound
        shield_path           = $shieldPath
        shield_found          = $shieldFound
        extension_path        = $extDir
        extension_found       = $extFound
        data_dir              = $dataDir
        auth_token_path       = $authTokenPath
        profile_dir           = $ProfileDir
        proxy_port            = $ProxyPort
        api_port              = $ApiPort
        health_url            = $healthUrl
        shield_running        = $shieldRunning
        would_start_shield    = (-not $shieldRunning)
        agent_mode            = [bool]$AgentMode
        cdp_url               = if ($AgentMode) { 'http://127.0.0.1:9222' } else { $null }
        mcp_url               = "http://127.0.0.1:$ApiPort/v1/agent/mcp"
        capabilities_url      = "http://127.0.0.1:$ApiPort/v1/agent/capabilities"
        startup_boost         = [bool]$StartupBoost
        config_patch          = $patchBody
        default_vertical_tabs = $defaultVerticalTabs
        default_tab_search    = $defaultTabSearch
        edge_args             = $edgeArgs
        edge_command_line     = "`"$edgeDisplayPath`" $($edgeArgs -join ' ')"
    }
    $summary | ConvertTo-Json -Depth 5
    exit 0
}

if (-not $edgeFound) {
    throw "Microsoft Edge (msedge.exe) was not found. Checked Program Files (x86), Program Files, and PATH."
}
if (-not $extFound) {
    throw "Edgier extension directory not found at '$extDir'."
}

# Invalidate stale Edge Service Worker bytecode cache when Edgia Companion version changes
# (only when no msedge process is currently holding the profile).
try {
    $manifestPath = Join-Path $extDir 'manifest.json'
    $profileDefaultDir = Join-Path $dataDir 'profile\Default'
    $swStampPath = Join-Path $profileDefaultDir 'sw-version.stamp'
    $swCacheDir = Join-Path $profileDefaultDir 'Service Worker'
    if ((Test-Path -LiteralPath $manifestPath) -and (Test-Path -LiteralPath $profileDefaultDir)) {
        $extVer = [string]((Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json).version)
        $prevRaw = if (Test-Path -LiteralPath $swStampPath) { Get-Content -LiteralPath $swStampPath -Raw } else { '' }
        $prevVer = ([string]$prevRaw).Trim()
        if ($extVer -and ($extVer -ne $prevVer)) {
            $edgeRunningNow = @(Get-Process -Name 'msedge' -ErrorAction SilentlyContinue).Count -gt 0
            if (-not $edgeRunningNow) {
                if (Test-Path -LiteralPath $swCacheDir) {
                    Remove-Item -LiteralPath $swCacheDir -Recurse -Force -ErrorAction SilentlyContinue
                }
                if (-not (Test-Path -LiteralPath $swCacheDir)) {
                    Set-Content -LiteralPath $swStampPath -Value $extVer -Encoding ascii -NoNewline
                }
            }
        }
    }
} catch {
    # Non-fatal: continue launching even if stamp check cannot run
}

if ($shieldRunning -and ($null -ne $shieldHealth)) {
    $desktopProp = $shieldHealth.PSObject.Properties['desktop_name']
    $shieldDesktop = if ($null -ne $desktopProp -and $null -ne $desktopProp.Value) { [string]$desktopProp.Value } else { '' }
    if (-not [string]::IsNullOrWhiteSpace($shieldDesktop) -and ($shieldDesktop -ne 'Default')) {
        $currentDesktop = Get-CurrentWin32DesktopName
        if ($currentDesktop -eq 'Default') {
            Get-Process -Name 'edgier-shield' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
            $stopDeadline = (Get-Date).AddSeconds(2)
            while ((Get-Date) -lt $stopDeadline) {
                if (-not (Test-ShieldHealth -HealthUrl $healthUrl)) {
                    break
                }
                Start-Sleep -Milliseconds 100
            }
            $shieldRunning = $false
        }
    }
}

if (-not $shieldRunning) {
    if (-not $shieldFound) {
        throw "edgier-shield.exe not found at '$shieldPath'. Build it first with: cargo build --release --manifest-path shield\Cargo.toml"
    }
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $shieldPath
    $psi.WorkingDirectory = (Split-Path -Parent $shieldPath)
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables['EDGIER_PROXY_PORT'] = [string]$ProxyPort
    $psi.EnvironmentVariables['EDGIER_API_PORT'] = [string]$ApiPort
    if ($env:EDGIER_DATA_DIR) {
        $psi.EnvironmentVariables['EDGIER_DATA_DIR'] = $env:EDGIER_DATA_DIR
    }
    [void][System.Diagnostics.Process]::Start($psi)

    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline) {
        if (Test-ShieldHealth -HealthUrl $healthUrl) {
            $shieldRunning = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }
    if (-not $shieldRunning) {
        throw "Timed out after 5s waiting for edgier-shield health check at '$healthUrl'."
    }
}

if ($shieldRunning -and (Test-Path -LiteralPath $authTokenPath)) {
    $token = (Get-Content -LiteralPath $authTokenPath -Raw).Trim()
    if (-not [string]::IsNullOrWhiteSpace($token)) {
        $patchJson = $patchBody | ConvertTo-Json -Compress
        $configUri = "http://127.0.0.1:$ApiPort/v1/config"
        Invoke-RestMethod -Method Patch -Uri $configUri -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json' -Body $patchJson -TimeoutSec 3 | Out-Null
    }
}

if (-not (Test-Path -LiteralPath $ProfileDir)) {
    New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
}

Ensure-DefaultVerticalTabs -TargetProfileDir $ProfileDir -Defaults $defaultVerticalTabs -TabSearchDefaults $defaultTabSearch -PinnedExtensionIds $pinnedExtensionIds

if ($StartupBoost) {
    $prewarmUrls = @($defaultStartupPinnedUrls)
    $configPath = Join-Path $dataDir 'config.json'
    if (Test-Path -LiteralPath $configPath) {
        try {
            $cfgDoc = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
            if ($cfgDoc -and ($cfgDoc.PSObject.Properties.Name -contains 'startup_pinned_urls') -and $cfgDoc.startup_pinned_urls -and @($cfgDoc.startup_pinned_urls).Count -gt 0) {
                $prewarmUrls = @($cfgDoc.startup_pinned_urls | Where-Object { $_ -and $_ -match '^https?://' })
            }
        }
        catch {
            # Ignore unreadable config.json and fall back to default startup pinned URLs
        }
    }

    if ($shieldRunning -and ($prewarmUrls.Count -gt 0) -and (Test-Path -LiteralPath $authTokenPath)) {
        try {
            $token = (Get-Content -LiteralPath $authTokenPath -Raw).Trim()
            if (-not [string]::IsNullOrWhiteSpace($token)) {
                $preconnectBody = @{ urls = $prewarmUrls } | ConvertTo-Json -Compress
                $preconnectUri = "http://127.0.0.1:$ApiPort/v1/preconnect"
                Invoke-RestMethod -Method Post -Uri $preconnectUri -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json' -Body $preconnectBody -TimeoutSec 3 | Out-Null
            }
        }
        catch {
            # Preconnect is best-effort during Startup Boost
        }
    }

    $alreadyRunning = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($ProfileDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }
    if ($alreadyRunning) {
        exit 0
    }
}

Start-Process -FilePath $resolvedEdge -ArgumentList $edgeArgs | Out-Null
