Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$launcherDir = Join-Path $repoRoot 'launcher'
$identityPath = Join-Path $repoRoot 'shared\extension-identity.json'

function Assert-True {
    param(
        [bool]$Condition,
        [string]$Message
    )
    if (-not $Condition) {
        throw "ASSERTION FAILED: $Message"
    }
}

function Invoke-ScriptCapture {
    param(
        [string]$ScriptPath,
        [string[]]$Arguments = @()
    )
    $pwshExe = (Get-Command 'pwsh.exe' -ErrorAction SilentlyContinue)
    $exe = if ($pwshExe) { $pwshExe.Source } else { 'powershell.exe' }
    $allArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $ScriptPath) + $Arguments
    $output = & $exe @allArgs 2>&1
    $exitCode = $LASTEXITCODE
    $text = ($output | ForEach-Object { $_.ToString() }) -join "`n"
    if ($exitCode -ne 0) {
        throw "Script '$ScriptPath $($Arguments -join ' ')' exited with code $exitCode.`nOutput:`n$text"
    }
    return $text
}

function Get-PolicySnapshot {
    param([string]$RegPath)
    if (-not (Test-Path -LiteralPath $RegPath)) {
        return '<ABSENT>'
    }
    $props = Get-ItemProperty -LiteralPath $RegPath
    return ($props | ConvertTo-Json -Depth 4 -Compress)
}

Write-Host "[1/5] Checking pure ASCII invariant on all owned .ps1 files..."
$ps1Files = @(
    (Join-Path $repoRoot 'edgier-setup.ps1'),
    (Join-Path $repoRoot 'install.ps1')
)
$ps1Files += Get-ChildItem -Path $launcherDir -Filter '*.ps1' -Recurse | ForEach-Object { $_.FullName }
foreach ($file in $ps1Files) {
    $bytes = [System.IO.File]::ReadAllBytes($file)
    for ($i = 0; $i -lt $bytes.Length; $i++) {
        if ($bytes[$i] -gt 0x7F) {
            throw "Non-ASCII byte 0x$($bytes[$i].ToString('X2')) found at offset $i in '$file'."
        }
    }
}
Write-Host "  PASS: $($ps1Files.Count) .ps1 files are pure ASCII."

Write-Host "[2/5] Capturing pre-test system state snapshot..."
$beforeEdgePids = @(Get-Process -Name 'msedge' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$beforeShieldPids = @(Get-Process -Name 'edgier-shield' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$beforeCertThumbprints = @(Get-ChildItem -Path 'Cert:\CurrentUser\Root' | Select-Object -ExpandProperty Thumbprint | Sort-Object)
$nativeHostRegPath = 'HKCU:\SOFTWARE\Microsoft\Edge\NativeMessagingHosts\com.edgier.shield'
$beforeNativeHostReg = Get-PolicySnapshot -RegPath $nativeHostRegPath
$beforeHkcuPolicies = Get-PolicySnapshot -RegPath 'HKCU:\SOFTWARE\Policies\Microsoft\Edge'
$beforeHklmPolicies = Get-PolicySnapshot -RegPath 'HKLM:\SOFTWARE\Policies\Microsoft\Edge'
$runRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$beforeStartupBoostRun = if (Test-Path -LiteralPath $runRegPath) {
    $p = Get-ItemProperty -LiteralPath $runRegPath -Name 'EdgierStartupBoost' -ErrorAction SilentlyContinue
    if ($p -and ($p.PSObject.Properties.Name -contains 'EdgierStartupBoost')) { [string]$p.EdgierStartupBoost } else { '<ABSENT>' }
} else { '<ABSENT>' }
$regAppsPath = 'HKCU:\SOFTWARE\RegisteredApplications'
$beforeRegAppsEdgia = if (Test-Path -LiteralPath $regAppsPath) {
    $p = Get-ItemProperty -LiteralPath $regAppsPath -Name 'Edgia' -ErrorAction SilentlyContinue
    if ($p -and ($p.PSObject.Properties.Name -contains 'Edgia')) { [string]$p.Edgia } else { '<ABSENT>' }
} else { '<ABSENT>' }
$beforeClientEdgia = Get-PolicySnapshot -RegPath 'HKCU:\SOFTWARE\Clients\StartMenuInternet\Edgia'
$beforeEdgiaUrlClass = Get-PolicySnapshot -RegPath 'HKCU:\SOFTWARE\Classes\EdgiaURL'

$desktopDir = [Environment]::GetFolderPath('Desktop')
$shortcutMainPath = Join-Path $desktopDir 'Edgia.lnk'
$shortcutAgentPath = Join-Path $desktopDir 'Edgia (AI Agent).lnk'
$beforeShortcutMain = Test-Path -LiteralPath $shortcutMainPath
$beforeShortcutAgent = Test-Path -LiteralPath $shortcutAgentPath

Write-Host "[3/5] Testing launcher/edgier-launch.ps1 -DryRun variants..."
$launchScript = Join-Path $launcherDir 'edgier-launch.ps1'

# Default
$defaultJson = Invoke-ScriptCapture -ScriptPath $launchScript -Arguments @('-DryRun') | ConvertFrom-Json
Assert-True ($defaultJson.dry_run -eq $true) 'default dry_run must be true'
Assert-True ($defaultJson.config_patch.proxy_mode -eq 'scrub') 'default proxy_mode must be scrub'
Assert-True (-not ($defaultJson.edge_args -contains '--process-per-site')) 'must not pass --process-per-site (starves Meet WebGL/WebRTC)'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '--disable-features=*MediaFoundationVideoCapture*' }).Count -eq 1) 'must disable MediaFoundationVideoCapture so Windows 11 UVC webcams use DirectShow instead of hanging on E_PENDING'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '*WebContentsForceDark*' }).Count -eq 0) 'WebContentsForceDark must not be passed by default (handled by Perceptual OKLCH engine)'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '--enable-features=*PlatformHEVCDecoderSupport*' }).Count -eq 1) 'missing PlatformHEVCDecoderSupport by default'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '--disable-features=*BackgroundVideoTrackOptimization*' }).Count -eq 1) 'default mode must disable BackgroundVideoTrackOptimization to prevent tab-return video decoder tear-down and backward seeks'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '--user-data-dir=*' }).Count -eq 1) 'missing --user-data-dir'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '--proxy-server="http://127.0.0.1:18420"' }).Count -eq 1) 'missing --proxy-server'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '--proxy-bypass-list="*<-loopback>;127.0.0.1;localhost*googlevideo.com*meet.google.com*realtime-pa.clients6.google.com*www.gstatic.com*"' }).Count -eq 1) 'missing --proxy-bypass-list with googlevideo.com, Meet, and www.gstatic.com'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '*fathom*' }).Count -eq 0) 'launch args must not special-case a third-party note-taker extension or host'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '--load-extension=*' }).Count -eq 1) 'missing --load-extension'
Assert-True (-not ($defaultJson.edge_args -contains '--enable-gpu-rasterization')) 'must match native Edge by not forcing --enable-gpu-rasterization'
Assert-True (-not ($defaultJson.edge_args -contains '--enable-zero-copy')) 'must omit --enable-zero-copy on Windows'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '--load-extension=*extension-dark-toggle*' }).Count -eq 1) 'missing extension-dark-toggle in --load-extension'
Assert-True (@($defaultJson.edge_args | Where-Object { $_ -like '--load-extension=*extension-close-tab*' }).Count -eq 1) 'missing extension-close-tab in --load-extension'
Assert-True (-not ($defaultJson.edge_args -contains '--remote-debugging-port=9222')) 'default must not include CDP port'
Assert-True ($defaultJson.default_vertical_tabs.opened -eq $true) 'default_vertical_tabs.opened must be true'
Assert-True ($defaultJson.default_vertical_tabs.collapsed -eq $true) 'default_vertical_tabs.collapsed must be true'
Assert-True ($defaultJson.default_vertical_tabs.hide_titlebar -eq $true) 'default_vertical_tabs.hide_titlebar must be true'
Assert-True ($defaultJson.default_tab_search.open_tabs_expanded -eq $true) 'default_tab_search.open_tabs_expanded must be true'
Assert-True ($defaultJson.default_tab_search.recently_closed_expanded -eq $false) 'default_tab_search.recently_closed_expanded must be false'

# -AgentMode
$agentJson = Invoke-ScriptCapture -ScriptPath $launchScript -Arguments @('-AgentMode', '-DryRun') | ConvertFrom-Json
Assert-True ($agentJson.edge_args -contains '--remote-debugging-port=9222') '-AgentMode missing remote-debugging-port'
Assert-True ($agentJson.edge_args -contains '--remote-debugging-address=127.0.0.1') '-AgentMode missing remote-debugging-address'
Assert-True ($agentJson.edge_args -contains '--disable-background-timer-throttling') '-AgentMode missing background timer throttling flag'
Assert-True (@($agentJson.edge_args | Where-Object { $_ -like '--disable-features=*BackgroundVideoTrackOptimization*' }).Count -eq 1) '-AgentMode must disable BackgroundVideoTrackOptimization'
Assert-True ($agentJson.agent_mode -eq $true) '-AgentMode dry-run summary missing agent_mode=true'
Assert-True ($agentJson.mcp_url -like 'http://127.0.0.1:*/v1/agent/mcp') '-AgentMode missing mcp_url'

# -NoDarkMode
$noDarkJson = Invoke-ScriptCapture -ScriptPath $launchScript -Arguments @('-NoDarkMode', '-DryRun') | ConvertFrom-Json
Assert-True (@($noDarkJson.edge_args | Where-Object { $_ -like '*WebContentsForceDark*' }).Count -eq 0) '-NoDarkMode must omit WebContentsForceDark'
Assert-True (@($noDarkJson.edge_args | Where-Object { $_ -like '--enable-features=*PlatformHEVCDecoderSupport*' }).Count -eq 1) '-NoDarkMode must preserve PlatformHEVCDecoderSupport'

# -ProxyMode passthrough
$passthroughJson = Invoke-ScriptCapture -ScriptPath $launchScript -Arguments @('-ProxyMode', 'passthrough', '-DryRun') | ConvertFrom-Json
Assert-True ($passthroughJson.config_patch.proxy_mode -eq 'passthrough') '-ProxyMode passthrough must set proxy_mode=passthrough'

# -SocksProxy
$socksJson = Invoke-ScriptCapture -ScriptPath $launchScript -Arguments @('-SocksProxy', '127.0.0.1:1080', '-DryRun') | ConvertFrom-Json
Assert-True ($socksJson.config_patch.socks_upstream -eq '127.0.0.1:1080') '-SocksProxy must set socks_upstream=127.0.0.1:1080'

# -StartupBoost
$boostJson = Invoke-ScriptCapture -ScriptPath $launchScript -Arguments @('-StartupBoost', '-DryRun') | ConvertFrom-Json
Assert-True ($boostJson.startup_boost -eq $true) '-StartupBoost must set startup_boost=true'
Assert-True ($boostJson.edge_args -contains '--no-startup-window') '-StartupBoost must include --no-startup-window'

# Positional URL with &, ?, #
$urlJson = Invoke-ScriptCapture -ScriptPath $launchScript -Arguments @('-DryRun', 'https://example.com/watch?v=abc&t=42#top') | ConvertFrom-Json
$urlDashIdx = [Array]::IndexOf($urlJson.edge_args, '--')
$urlArgIdx = [Array]::IndexOf($urlJson.edge_args, '"https://example.com/watch?v=abc&t=42#top"')
Assert-True ($urlDashIdx -ge 0 -and $urlArgIdx -gt $urlDashIdx) 'Positional URL must appear quoted after -- in edge_args'

# Local path with spaces
$pathJson = Invoke-ScriptCapture -ScriptPath $launchScript -Arguments @('-DryRun', 'C:\Users\demo\My Folder\page 1.html') | ConvertFrom-Json
$pathDashIdx = [Array]::IndexOf($pathJson.edge_args, '--')
$pathArgIdx = [Array]::IndexOf($pathJson.edge_args, '"C:\Users\demo\My Folder\page 1.html"')
Assert-True ($pathDashIdx -ge 0 -and $pathArgIdx -gt $pathDashIdx) 'Local path with spaces must appear quoted after -- in edge_args'

# Explicit -OpenTarget with leading dash
$dashTargetJson = Invoke-ScriptCapture -ScriptPath $launchScript -Arguments @('-DryRun', '-OpenTarget', '-leading-dash.html') | ConvertFrom-Json
$dashTargetDashIdx = [Array]::IndexOf($dashTargetJson.edge_args, '--')
$dashTargetArgIdx = [Array]::IndexOf($dashTargetJson.edge_args, '"-leading-dash.html"')
Assert-True ($dashTargetDashIdx -ge 0 -and $dashTargetArgIdx -gt $dashTargetDashIdx) '-OpenTarget with leading dash must appear quoted after -- in edge_args'

Write-Host "  PASS: All 9 edgier-launch.ps1 -DryRun profiles validated."

Write-Host "[4/5] Testing setup/remove/shortcut/orchestrator -DryRun scripts..."
$tempDataDir = Join-Path ([System.IO.Path]::GetTempPath()) ("edgier-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempDataDir -Force | Out-Null
$prevDataDir = $env:EDGIER_DATA_DIR
try {
    $env:EDGIER_DATA_DIR = $tempDataDir

    # Generate an isolated ephemeral test .cer file (never installed anywhere)
    $caDir = Join-Path $tempDataDir 'ca'
    New-Item -ItemType Directory -Path $caDir -Force | Out-Null
    $testCerPath = Join-Path $caDir 'edgier-ca.cer'
    $rsa = [System.Security.Cryptography.RSA]::Create(2048)
    try {
        $req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
            'CN=Edgier Test Ephemeral CA',
            $rsa,
            [System.Security.Cryptography.HashAlgorithmName]::SHA256,
            [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
        )
        $now = [DateTimeOffset]::UtcNow
        $ephemeralCert = $req.CreateSelfSigned($now.AddMinutes(-5), $now.AddDays(1))
        try {
            $expectedThumb = $ephemeralCert.Thumbprint.ToUpperInvariant()
            $cerBytes = $ephemeralCert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
            [System.IO.File]::WriteAllBytes($testCerPath, $cerBytes)
        }
        finally {
            $ephemeralCert.Dispose()
        }
    }
    finally {
        $rsa.Dispose()
    }

    $setupCaJson = Invoke-ScriptCapture -ScriptPath (Join-Path $launcherDir 'setup-ca.ps1') -Arguments @('-DryRun') | ConvertFrom-Json
    Assert-True ($setupCaJson.dry_run -eq $true) 'setup-ca dry_run must be true'
    Assert-True ($setupCaJson.store -eq 'Cert:\CurrentUser\Root') 'setup-ca must target Cert:\CurrentUser\Root'
    Assert-True ($setupCaJson.thumbprint -eq $expectedThumb) 'setup-ca thumbprint mismatch'
    Assert-True ($setupCaJson.already_installed -eq $false) 'ephemeral cert must not be installed'

    $removeCaJson = Invoke-ScriptCapture -ScriptPath (Join-Path $launcherDir 'remove-ca.ps1') -Arguments @('-DryRun') | ConvertFrom-Json
    Assert-True ($removeCaJson.dry_run -eq $true) 'remove-ca dry_run must be true'
    Assert-True ($removeCaJson.thumbprint -eq $expectedThumb) 'remove-ca thumbprint mismatch'
    Assert-True ($removeCaJson.installed_in_store -eq $false) 'ephemeral cert must not be in store'

    $identity = Get-Content -LiteralPath $identityPath -Raw | ConvertFrom-Json
    $setupHostJson = Invoke-ScriptCapture -ScriptPath (Join-Path $launcherDir 'setup-native-host.ps1') -Arguments @('-DryRun') | ConvertFrom-Json
    Assert-True ($setupHostJson.dry_run -eq $true) 'setup-native-host dry_run must be true'
    Assert-True ($setupHostJson.extension_id -eq $identity.extension_id) 'extension_id mismatch'
    Assert-True ($setupHostJson.manifest_content.allowed_origins -contains "chrome-extension://$($identity.extension_id)/") 'allowed_origins mismatch'
    Assert-True ($setupHostJson.registry_key -eq $nativeHostRegPath) 'native host registry key mismatch'

    $removeHostJson = Invoke-ScriptCapture -ScriptPath (Join-Path $launcherDir 'remove-native-host.ps1') -Arguments @('-DryRun') | ConvertFrom-Json
    Assert-True ($removeHostJson.dry_run -eq $true) 'remove-native-host dry_run must be true'
    Assert-True ($removeHostJson.registry_key -eq $nativeHostRegPath) 'remove-native-host registry key mismatch'

    $shortcutDefaultJson = Invoke-ScriptCapture -ScriptPath (Join-Path $launcherDir 'create-shortcut.ps1') -Arguments @('-DryRun') | ConvertFrom-Json
    Assert-True ($shortcutDefaultJson.dry_run -eq $true) 'create-shortcut dry_run must be true'
    Assert-True (@($shortcutDefaultJson.shortcuts).Count -eq 1) 'default create-shortcut should plan 1 shortcut'
    Assert-True ($shortcutDefaultJson.shortcuts[0].name -eq 'Edgia') 'primary shortcut name mismatch'
    Assert-True ($shortcutDefaultJson.shortcuts[0].icon_location -like '*edgier.ico*') 'primary shortcut must use edgier.ico'
    Assert-True ($shortcutDefaultJson.start_menu_shortcut.name -eq 'Edgia') 'start_menu_shortcut name mismatch'

    $shortcutAgentJson = Invoke-ScriptCapture -ScriptPath (Join-Path $launcherDir 'create-shortcut.ps1') -Arguments @('-IncludeAgentShortcut', '-DryRun') | ConvertFrom-Json
    Assert-True (@($shortcutAgentJson.shortcuts).Count -eq 2) 'agent create-shortcut should plan 2 shortcuts'
    Assert-True ($shortcutAgentJson.shortcuts[1].name -eq 'Edgia (AI Agent)') 'agent shortcut name mismatch'
    Assert-True ($shortcutAgentJson.shortcuts[1].arguments -like '*-AgentMode*') 'agent shortcut must pass -AgentMode'

    $startupBoostScript = Join-Path $launcherDir 'setup-startup-boost.ps1'
    $sbEnableJson = Invoke-ScriptCapture -ScriptPath $startupBoostScript -Arguments @('-Enable', '-DryRun') | ConvertFrom-Json
    Assert-True ($sbEnableJson.dry_run -eq $true) 'setup-startup-boost -Enable -DryRun dry_run must be true'
    Assert-True ($sbEnableJson.action -eq 'enable') 'setup-startup-boost -Enable action mismatch'
    Assert-True ($sbEnableJson.value_name -eq 'EdgierStartupBoost') 'setup-startup-boost value_name mismatch'
    Assert-True ($sbEnableJson.command -like '*-StartupBoost*') 'setup-startup-boost command must pass -StartupBoost'

    $sbDisableJson = Invoke-ScriptCapture -ScriptPath $startupBoostScript -Arguments @('-Disable', '-DryRun') | ConvertFrom-Json
    Assert-True ($sbDisableJson.dry_run -eq $true) 'setup-startup-boost -Disable -DryRun dry_run must be true'
    Assert-True ($sbDisableJson.action -eq 'disable') 'setup-startup-boost -Disable action mismatch'

    $regBrowserScript = Join-Path $launcherDir 'register-default-browser.ps1'
    $regBrowserJson = Invoke-ScriptCapture -ScriptPath $regBrowserScript -Arguments @('-DryRun') | ConvertFrom-Json
    Assert-True ($regBrowserJson.dry_run -eq $true) 'register-default-browser -DryRun dry_run must be true'
    Assert-True ($regBrowserJson.action -eq 'register') 'register-default-browser action mismatch'
    Assert-True ($regBrowserJson.registered_app_name -eq 'Edgia') 'register-default-browser app name mismatch'
    Assert-True ($regBrowserJson.url_associations.http -eq 'EdgiaURL') 'register-default-browser http association mismatch'
    Assert-True ($regBrowserJson.url_associations.https -eq 'EdgiaURL') 'register-default-browser https association mismatch'
    Assert-True ($regBrowserJson.file_associations.'.html' -eq 'EdgiaHTML') 'register-default-browser .html association mismatch'
    Assert-True ($regBrowserJson.open_command -like '*--open*"%1"*') 'register-default-browser open_command must pass --open "%1"'

    $unregBrowserJson = Invoke-ScriptCapture -ScriptPath $regBrowserScript -Arguments @('-Unregister', '-DryRun') | ConvertFrom-Json
    Assert-True ($unregBrowserJson.dry_run -eq $true) 'register-default-browser -Unregister -DryRun dry_run must be true'
    Assert-True ($unregBrowserJson.action -eq 'unregister') 'register-default-browser -Unregister action mismatch'

    $setupOut = Invoke-ScriptCapture -ScriptPath (Join-Path $repoRoot 'edgier-setup.ps1') -Arguments @('-DryRun', '-IncludeAgentShortcut')
    Assert-True ($setupOut -match 'ms-settings:defaultapps\?registeredAppUser=Edgia') 'edgier-setup.ps1 must mention Default apps URI'
    Assert-True ($setupOut -match 'Allow in InPrivate') 'edgier-setup.ps1 must remind user about Allow in InPrivate'
    Assert-True ($setupOut -match 'Edgia Companion') 'edgier-setup.ps1 must name Edgia Companion'
    Assert-True ($setupOut -match 'Setup flow complete') 'edgier-setup.ps1 did not complete cleanly'

    $installScript = Join-Path $repoRoot 'install.ps1'
    $installDryJson = Invoke-ScriptCapture -ScriptPath $installScript -Arguments @('-DryRun', '-Version', 'v0.1.1') | ConvertFrom-Json
    Assert-True ($installDryJson.dry_run -eq $true) 'install.ps1 -DryRun dry_run must be true'
    Assert-True ($installDryJson.action -eq 'install') 'install.ps1 default action must be install'
    Assert-True ($installDryJson.zip_url -like '*/releases/download/v0.1.1/edgia-win64.zip') 'install.ps1 zip_url mismatch'
    Assert-True ($installDryJson.checksums_url -like '*/releases/download/v0.1.1/checksums.txt') 'install.ps1 checksums_url mismatch'

    $uninstallDryJson = Invoke-ScriptCapture -ScriptPath $installScript -Arguments @('-Uninstall', '-DryRun') | ConvertFrom-Json
    Assert-True ($uninstallDryJson.dry_run -eq $true) 'install.ps1 -Uninstall -DryRun dry_run must be true'
    Assert-True ($uninstallDryJson.action -eq 'uninstall') 'install.ps1 -Uninstall action must be uninstall'

    $pkgScript = Join-Path $launcherDir 'package-release.ps1'
    $pkgDryJson = Invoke-ScriptCapture -ScriptPath $pkgScript -Arguments @('-DryRun', '-Version', 'v0.1.1') | ConvertFrom-Json
    Assert-True ($pkgDryJson.dry_run -eq $true) 'package-release.ps1 -DryRun dry_run must be true'
    Assert-True ($pkgDryJson.zip_path -like '*edgia-win64.zip') 'package-release.ps1 zip_path mismatch'
    Assert-True (@($pkgDryJson.required_bins).Count -eq 3) 'package-release.ps1 must require all 3 release binaries'
}
finally {
    if ($null -eq $prevDataDir) {
        Remove-Item Env:\EDGIER_DATA_DIR -ErrorAction SilentlyContinue
    }
    else {
        $env:EDGIER_DATA_DIR = $prevDataDir
    }
    if (Test-Path -LiteralPath $tempDataDir) {
        Remove-Item -LiteralPath $tempDataDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
Write-Host "  PASS: All setup/remove/shortcut/orchestrator -DryRun checks passed."

Write-Host "[5/5] Verifying zero side-effects (processes, Registry, Cert store, shortcuts)..."
$afterEdgePids = @(Get-Process -Name 'msedge' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$afterShieldPids = @(Get-Process -Name 'edgier-shield' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$newEdgePids = @($afterEdgePids | Where-Object { $beforeEdgePids -notcontains $_ })
$newShieldPids = @($afterShieldPids | Where-Object { $beforeShieldPids -notcontains $_ })
Assert-True ($newEdgePids.Count -eq 0) "Unexpected new msedge processes launched: $($newEdgePids -join ',')"
Assert-True ($newShieldPids.Count -eq 0) "Unexpected new edgier-shield processes launched: $($newShieldPids -join ',')"

$afterCertThumbprints = @(Get-ChildItem -Path 'Cert:\CurrentUser\Root' | Select-Object -ExpandProperty Thumbprint | Sort-Object)
Assert-True (@(Compare-Object $beforeCertThumbprints $afterCertThumbprints).Count -eq 0) 'Cert:\CurrentUser\Root was modified during -DryRun tests!'

$afterNativeHostReg = Get-PolicySnapshot -RegPath $nativeHostRegPath
$afterHkcuPolicies = Get-PolicySnapshot -RegPath 'HKCU:\SOFTWARE\Policies\Microsoft\Edge'
$afterHklmPolicies = Get-PolicySnapshot -RegPath 'HKLM:\SOFTWARE\Policies\Microsoft\Edge'
Assert-True ($beforeNativeHostReg -eq $afterNativeHostReg) 'HKCU NativeMessagingHosts was modified!'
Assert-True ($beforeHkcuPolicies -eq $afterHkcuPolicies) 'HKCU Edge Policies were modified!'
Assert-True ($beforeHklmPolicies -eq $afterHklmPolicies) 'HKLM Edge Policies were modified!'
$afterStartupBoostRun = if (Test-Path -LiteralPath $runRegPath) {
    $p = Get-ItemProperty -LiteralPath $runRegPath -Name 'EdgierStartupBoost' -ErrorAction SilentlyContinue
    if ($p -and ($p.PSObject.Properties.Name -contains 'EdgierStartupBoost')) { [string]$p.EdgierStartupBoost } else { '<ABSENT>' }
} else { '<ABSENT>' }
Assert-True ($beforeStartupBoostRun -eq $afterStartupBoostRun) 'HKCU Run EdgierStartupBoost was modified!'

$afterRegAppsEdgia = if (Test-Path -LiteralPath $regAppsPath) {
    $p = Get-ItemProperty -LiteralPath $regAppsPath -Name 'Edgia' -ErrorAction SilentlyContinue
    if ($p -and ($p.PSObject.Properties.Name -contains 'Edgia')) { [string]$p.Edgia } else { '<ABSENT>' }
} else { '<ABSENT>' }
Assert-True ($beforeRegAppsEdgia -eq $afterRegAppsEdgia) 'HKCU RegisteredApplications Edgia was modified!'
Assert-True ($beforeClientEdgia -eq (Get-PolicySnapshot -RegPath 'HKCU:\SOFTWARE\Clients\StartMenuInternet\Edgia')) 'HKCU StartMenuInternet\Edgia was modified!'
Assert-True ($beforeEdgiaUrlClass -eq (Get-PolicySnapshot -RegPath 'HKCU:\SOFTWARE\Classes\EdgiaURL')) 'HKCU Classes\EdgiaURL was modified!'

Assert-True ((Test-Path -LiteralPath $shortcutMainPath) -eq $beforeShortcutMain) 'Desktop Edgia.lnk changed!'
Assert-True ((Test-Path -LiteralPath $shortcutAgentPath) -eq $beforeShortcutAgent) 'Desktop Edgia (AI Agent).lnk changed!'

Write-Host "  PASS: Zero processes launched and zero Registry/Cert/Desktop mutations occurred."
Write-Host "ALL LAUNCHER TESTS PASSED."
