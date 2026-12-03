[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Edgia'),
    [string]$Version = 'latest',
    [string]$Repo = 'edsmashd/edgia',
    [switch]$IncludeAgentShortcut,
    [switch]$SkipDefaultBrowser,
    [switch]$SkipLaunch,
    [switch]$Uninstall,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$assetName = 'edgia-win64.zip'
$checksumsName = 'checksums.txt'
$baseUrl = if ($Version -eq 'latest') {
    "https://github.com/$Repo/releases/latest/download"
} else {
    "https://github.com/$Repo/releases/download/$Version"
}
$zipUrl = "$baseUrl/$assetName"
$checksumsUrl = "$baseUrl/$checksumsName"

if ($Uninstall) {
    $rollbackScripts = @(
        @{ Path = (Join-Path $InstallDir 'launcher\setup-startup-boost.ps1'); Args = @('-Disable') },
        @{ Path = (Join-Path $InstallDir 'launcher\register-default-browser.ps1'); Args = @('-Unregister') },
        @{ Path = (Join-Path $InstallDir 'launcher\remove-native-host.ps1'); Args = @() },
        @{ Path = (Join-Path $InstallDir 'launcher\remove-ca.ps1'); Args = @() },
        @{ Path = (Join-Path $InstallDir 'debloat\rollback-policies.ps1'); Args = @() }
    )
    if ($DryRun) {
        [ordered]@{
            dry_run          = $true
            action           = 'uninstall'
            install_dir      = $InstallDir
            rollback_scripts = @($rollbackScripts | ForEach-Object { $_.Path })
        } | ConvertTo-Json -Depth 4
        exit 0
    }
    Write-Host "Uninstalling Edgia from $InstallDir..."
    Get-Process -Name 'edgier-shield' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300
    $pwshCmd = Get-Command 'pwsh.exe' -ErrorAction SilentlyContinue
    $exe = if ($pwshCmd) { $pwshCmd.Source } else { 'powershell.exe' }
    foreach ($rb in $rollbackScripts) {
        if (Test-Path -LiteralPath $rb.Path) {
            & $exe -NoProfile -ExecutionPolicy Bypass -File $rb.Path @($rb.Args)
        }
    }
    if (Test-Path -LiteralPath $InstallDir) {
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
    }
    Write-Host 'Edgia uninstalled cleanly.'
    exit 0
}

if ($DryRun) {
    [ordered]@{
        dry_run                = $true
        action                 = 'install'
        repo                   = $Repo
        version                = $Version
        install_dir            = $InstallDir
        zip_url                = $zipUrl
        checksums_url          = $checksumsUrl
        include_agent_shortcut = [bool]$IncludeAgentShortcut
        skip_default_browser   = [bool]$SkipDefaultBrowser
        skip_launch            = [bool]$SkipLaunch
    } | ConvertTo-Json -Depth 4
    exit 0
}

# Ensure TLS 1.2 for Windows PowerShell 5.1 compatibility
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # Ignore on platforms where SecurityProtocol is managed automatically
}

Write-Host ''
Write-Host '=================================================='
Write-Host '  Edgia 1-Click Installer (Windows 11, Zero Deps) '
Write-Host '=================================================='
Write-Host "Source  : $zipUrl"
Write-Host "Target  : $InstallDir"
Write-Host ''

$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("edgia-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

try {
    $zipPath = Join-Path $tempDir $assetName
    $checksumsPath = Join-Path $tempDir $checksumsName

    Write-Host '[1/4] Downloading pre-built Edgia bundle & SHA-256 checksums...'
    Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing
    Invoke-WebRequest -Uri $checksumsUrl -OutFile $checksumsPath -UseBasicParsing

    Write-Host '[2/4] Verifying SHA-256 integrity...'
    $expectedHash = $null
    foreach ($line in (Get-Content -LiteralPath $checksumsPath)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
            $hashCandidate = $Matches[1].ToLowerInvariant()
            $fileCandidate = $Matches[2].Trim()
            if ($fileCandidate -eq $assetName) {
                $expectedHash = $hashCandidate
                break
            }
        }
    }
    if (-not $expectedHash) {
        throw "Could not find SHA-256 entry for '$assetName' in $checksumsName."
    }
    $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
        throw "SHA-256 verification failed! Expected $expectedHash, got $actualHash."
    }
    Write-Host "  Verified SHA-256: $actualHash"

    Write-Host '[3/4] Extracting Edgia...'
    $stageDir = Join-Path $tempDir 'extracted'
    Expand-Archive -LiteralPath $zipPath -DestinationPath $stageDir -Force

    # Stop running Shield from previous install if present so binaries can update cleanly
    Get-Process -Name 'edgier-shield' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300

    if (-not (Test-Path -LiteralPath $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }
    Copy-Item -Path (Join-Path $stageDir '*') -Destination $InstallDir -Recurse -Force

    Write-Host '[4/4] Running Edgia setup (policies, CurrentUser Root CA, Native Host, shortcut)...'
    $setupScript = Join-Path $InstallDir 'edgier-setup.ps1'
    if (-not (Test-Path -LiteralPath $setupScript)) {
        throw "Setup script missing after extraction: $setupScript"
    }
    $setupArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $setupScript)
    if ($IncludeAgentShortcut) { $setupArgs += '-IncludeAgentShortcut' }
    if ($SkipDefaultBrowser)   { $setupArgs += '-SkipDefaultBrowser' }

    $pwshCmd = Get-Command 'pwsh.exe' -ErrorAction SilentlyContinue
    $exe = if ($pwshCmd) { $pwshCmd.Source } else { 'powershell.exe' }
    & $exe @setupArgs
    if ($LASTEXITCODE -ne 0) {
        throw "edgier-setup.ps1 exited with code $LASTEXITCODE"
    }

    Write-Host ''
    Write-Host 'Edgia is installed and ready!'
    if (-not $SkipLaunch) {
        $launcherExe = Join-Path $InstallDir 'shield\target\release\edgier-launcher.exe'
        if (Test-Path -LiteralPath $launcherExe) {
            Write-Host 'Launching Edgia...'
            Start-Process -FilePath $launcherExe
        }
    }
} finally {
    if (Test-Path -LiteralPath $tempDir) {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
