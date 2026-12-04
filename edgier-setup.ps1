[CmdletBinding()]
param(
    [ValidateSet('CurrentUser', 'LocalMachine')]
    [string]$Scope = 'CurrentUser',
    [switch]$SkipPolicies,
    [switch]$SkipCA,
    [switch]$SkipShortcut,
    [switch]$SkipDefaultBrowser,
    [switch]$IncludeAgentShortcut,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-ShieldHealth {
    param([string]$HealthUrl)
    try {
        $resp = Invoke-RestMethod -Method Get -Uri $HealthUrl -TimeoutSec 1 -ErrorAction Stop
        return [bool]($resp -and $resp.ok)
    }
    catch {
        return $false
    }
}

$repoRoot = $PSScriptRoot
$dataDir = if ($env:EDGIER_DATA_DIR) { $env:EDGIER_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'Edgier' }
$apiPort = if ($env:EDGIER_API_PORT) { [int]$env:EDGIER_API_PORT } else { 18421 }
$healthUrl = "http://127.0.0.1:$apiPort/health"

$prefix = if ($DryRun) { '[DRY-RUN]' } else { '[SETUP]' }
Write-Host "$prefix Project Edgia guided setup (Scope=$Scope, DataDir=$dataDir)"

# Step 1: Debloat Registry Policies
$policiesScript = Join-Path $repoRoot 'debloat\install-policies.ps1'
if ($SkipPolicies) {
    Write-Host "$prefix [1/6] Policies: skipped (-SkipPolicies)"
}
elseif (-not (Test-Path -LiteralPath $policiesScript)) {
    if ($DryRun) {
        Write-Host "$prefix [1/6] Policies: script not found at '$policiesScript' (would run install-policies.ps1 -Scope $Scope -DryRun)"
    }
    else {
        throw "Debloat policy installer not found at '$policiesScript'."
    }
}
else {
    Write-Host "$prefix [1/6] Policies: running debloat\install-policies.ps1 -Scope $Scope"
    if ($DryRun) {
        & $policiesScript -Scope $Scope -DryRun
    }
    else {
        & $policiesScript -Scope $Scope
    }
}

# Step 2: Initialize CA & auth.token via edgier-shield
$shieldPath = Join-Path $repoRoot 'shield\target\release\edgier-shield.exe'
$caCertPath = Join-Path $dataDir 'ca\edgier-ca.cer'
$caExists = Test-Path -LiteralPath $caCertPath

if ($SkipCA -and $caExists) {
    Write-Host "$prefix [2/6] Shield CA init: skipped (-SkipCA, CA already exists)"
}
elseif ($DryRun) {
    $shieldExists = Test-Path -LiteralPath $shieldPath
    Write-Host "$prefix [2/6] Shield CA init: cert_exists=$caExists shield_exists=$shieldExists cert_path='$caCertPath'"
}
else {
    if (-not $caExists) {
        if (-not (Test-Path -LiteralPath $shieldPath)) {
            throw "edgier-shield.exe not found at '$shieldPath'. Build it first with: cargo build --release --manifest-path shield\Cargo.toml"
        }
        $running = Test-ShieldHealth -HealthUrl $healthUrl
        if (-not $running) {
            Write-Host "$prefix [2/6] Shield CA init: starting edgier-shield.exe to initialize CA and auth.token..."
            $psi = [System.Diagnostics.ProcessStartInfo]::new()
            $psi.FileName = $shieldPath
            $psi.WorkingDirectory = (Split-Path -Parent $shieldPath)
            $psi.UseShellExecute = $false
            $psi.CreateNoWindow = $true
            if ($env:EDGIER_DATA_DIR) {
                $psi.EnvironmentVariables['EDGIER_DATA_DIR'] = $env:EDGIER_DATA_DIR
            }
            [void][System.Diagnostics.Process]::Start($psi)
        }
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline) {
            if ((Test-Path -LiteralPath $caCertPath) -and (Test-ShieldHealth -HealthUrl $healthUrl)) {
                $caExists = $true
                break
            }
            Start-Sleep -Milliseconds 250
        }
        if (-not $caExists) {
            throw "Timed out waiting for edgier-shield.exe to generate '$caCertPath'."
        }
    }
    Write-Host "$prefix [2/6] Shield CA init: ready at '$caCertPath'"
}

# Step 3: Install Root CA into CurrentUser\Root
$setupCaScript = Join-Path $repoRoot 'launcher\setup-ca.ps1'
if ($SkipCA) {
    Write-Host "$prefix [3/6] Root CA trust: skipped (-SkipCA)"
}
else {
    Write-Host "$prefix [3/6] Root CA trust: running launcher\setup-ca.ps1"
    & $setupCaScript -DryRun:$DryRun
}

# Step 4: Register Native Messaging Host
$setupHostScript = Join-Path $repoRoot 'launcher\setup-native-host.ps1'
Write-Host "$prefix [4/6] Native Messaging Host: running launcher\setup-native-host.ps1"
& $setupHostScript -DryRun:$DryRun

# Step 5: Create Desktop Shortcut(s)
$shortcutScript = Join-Path $repoRoot 'launcher\create-shortcut.ps1'
if ($SkipShortcut) {
    Write-Host "$prefix [5/6] Desktop shortcut: skipped (-SkipShortcut)"
}
else {
    Write-Host "$prefix [5/6] Desktop shortcut: running launcher\create-shortcut.ps1"
    & $shortcutScript -DryRun:$DryRun -IncludeAgentShortcut:$IncludeAgentShortcut
}

# Step 6: Register Edgia as a Windows Default Browser Handler
$defaultBrowserScript = Join-Path $repoRoot 'launcher\register-default-browser.ps1'
if ($SkipDefaultBrowser) {
    Write-Host "$prefix [6/7] Default browser handler: skipped (-SkipDefaultBrowser)"
}
else {
    Write-Host "$prefix [6/7] Default browser handler: running launcher\register-default-browser.ps1"
    & $defaultBrowserScript -DryRun:$DryRun
}

# Step 7: Seed Community Filter Lists (Peter Lowe, HaGeZi Light, AdGuard DNS)
$listsDir = Join-Path $dataDir 'rules\lists'
$listSources = @(
    @{ Name = 'peter-lowe-hosts.txt'; Url = 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=hosts&showintro=0&mimetype=plaintext' },
    @{ Name = 'hagezi-light.txt';     Url = 'https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/light.txt' },
    @{ Name = 'adguard-dns.txt';      Url = 'https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt' }
)
if ($DryRun) {
    Write-Host "$prefix [7/7] Community filter lists: would seed 3 lists into '$listsDir'"
}
else {
    Write-Host "$prefix [7/7] Community filter lists: seeding into '$listsDir'"
    New-Item -ItemType Directory -Path $listsDir -Force | Out-Null
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {}
    foreach ($src in $listSources) {
        $dst = Join-Path $listsDir $src.Name
        if (-not (Test-Path -LiteralPath $dst) -or ((Get-Item -LiteralPath $dst).Length -lt 1024)) {
            try {
                Invoke-WebRequest -Uri $src.Url -OutFile $dst -UseBasicParsing -TimeoutSec 20
                Write-Host "  Downloaded $($src.Name)"
            }
            catch {
                Write-Host "  WARN: could not fetch $($src.Name) (offline or blocked; retry in Settings -> Shield Filter Lists)"
            }
        }
    }
}

Write-Host ""
Write-Host "NOTE (Default browser):"
Write-Host "  Open ms-settings:defaultapps?registeredAppUser=Edgia (or Settings -> Apps -> Default apps -> Edgia)"
Write-Host "  and click 'Set default' to make Edgia handle all http/https links and HTML files."
Write-Host ""
Write-Host "NOTE (InPrivate browsing):"
Write-Host "  If you plan to use Edgia in InPrivate windows, open edge://extensions,"
Write-Host "  find 'Edgia Companion', click Details, and enable 'Allow in InPrivate'."
Write-Host ""
Write-Host "$prefix Setup flow complete."
