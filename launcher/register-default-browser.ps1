[CmdletBinding(PositionalBinding = $false)]
param(
    [switch]$Unregister,
    [switch]$OpenSettings,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-ShellAssocNotify {
    if (-not ('EdgierShellNotify' -as [type])) {
        $cs = @"
using System;
using System.Runtime.InteropServices;

public static class EdgierShellNotify {
    [DllImport("shell32.dll")]
    private static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

    public static void NotifyAssocChanged() {
        SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero);
    }
}
"@
        Add-Type -TypeDefinition $cs -Language CSharp | Out-Null
    }
    [EdgierShellNotify]::NotifyAssocChanged()
}

function Ensure-RegKey {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        New-Item -Path $Path -Force | Out-Null
    }
}

function Set-RegString {
    param(
        [string]$Path,
        [string]$Name,
        [string]$Value
    )
    Ensure-RegKey -Path $Path
    if ([string]::IsNullOrEmpty($Name)) {
        Set-ItemProperty -LiteralPath $Path -Name '(Default)' -Value $Value -Type String
    }
    else {
        Set-ItemProperty -LiteralPath $Path -Name $Name -Value $Value -Type String
    }
}

function Set-RegDWord {
    param(
        [string]$Path,
        [string]$Name,
        [int]$Value
    )
    Ensure-RegKey -Path $Path
    Set-ItemProperty -LiteralPath $Path -Name $Name -Value $Value -Type DWord
}

function Register-EdgiaProgId {
    param(
        [string]$ProgId,
        [string]$FriendlyName,
        [string]$IconResource,
        [string]$OpenCommand,
        [bool]$IsUrlProtocol
    )
    $baseKey = "HKCU:\SOFTWARE\Classes\$ProgId"
    Set-RegString -Path $baseKey -Name '' -Value $FriendlyName
    Set-RegString -Path $baseKey -Name 'FriendlyTypeName' -Value $FriendlyName
    Set-RegString -Path $baseKey -Name 'AppUserModelId' -Value 'Edgier.Browser'
    Set-RegDWord -Path $baseKey -Name 'EditFlags' -Value 2
    if ($IsUrlProtocol) {
        Set-RegString -Path $baseKey -Name 'URL Protocol' -Value ''
    }

    Set-RegString -Path "$baseKey\DefaultIcon" -Name '' -Value $IconResource

    $appKey = "$baseKey\Application"
    Set-RegString -Path $appKey -Name 'AppUserModelId' -Value 'Edgier.Browser'
    Set-RegString -Path $appKey -Name 'ApplicationCompany' -Value 'Edgia'
    Set-RegString -Path $appKey -Name 'ApplicationDescription' -Value 'Edgia privacy-first browser powered by Microsoft Edge and Edgia Shield'
    Set-RegString -Path $appKey -Name 'ApplicationIcon' -Value $IconResource
    Set-RegString -Path $appKey -Name 'ApplicationName' -Value 'Edgia'

    Set-RegString -Path "$baseKey\shell\open\command" -Name '' -Value $OpenCommand
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$launcherExe = Join-Path $repoRoot 'shield\target\release\edgier-launcher.exe'
$icoCandidate = Join-Path $PSScriptRoot 'edgier.ico'
$iconTarget = if (Test-Path -LiteralPath $icoCandidate) { $icoCandidate } else { $launcherExe }
$iconResource = "$iconTarget,0"
$openCommand = "`"$launcherExe`" --open `"%1`""
$bareCommand = "`"$launcherExe`""

$capabilitiesRel = 'Software\Clients\StartMenuInternet\Edgia\Capabilities'
$urlAssociations = [ordered]@{
    http  = 'EdgiaURL'
    https = 'EdgiaURL'
}
$htmlExtensions = @('.htm', '.html', '.shtml', '.xht', '.xhtml', '.svg', '.webp')
$fileAssociations = [ordered]@{}
foreach ($ext in $htmlExtensions) {
    $fileAssociations[$ext] = 'EdgiaHTML'
}
$fileAssociations['.pdf'] = 'EdgiaPDF'
$progIds = @('EdgiaURL', 'EdgiaHTML', 'EdgiaPDF')
$settingsUri = 'ms-settings:defaultapps?registeredAppUser=Edgia'

if ($DryRun) {
    [ordered]@{
        dry_run             = $true
        action              = if ($Unregister) { 'unregister' } else { 'register' }
        registered_app_name = 'Edgia'
        capabilities_path   = $capabilitiesRel
        launcher_exe        = $launcherExe
        launcher_found      = (Test-Path -LiteralPath $launcherExe)
        icon_resource       = $iconResource
        open_command        = $openCommand
        bare_command        = $bareCommand
        url_associations    = $urlAssociations
        file_associations   = $fileAssociations
        prog_ids            = $progIds
        settings_uri        = $settingsUri
    } | ConvertTo-Json -Depth 5
    exit 0
}

$regAppsKey = 'HKCU:\SOFTWARE\RegisteredApplications'
$startMenuInternetKey = 'HKCU:\SOFTWARE\Clients\StartMenuInternet'
$clientRootKey = 'HKCU:\SOFTWARE\Clients\StartMenuInternet\Edgia'
$appsExeKey = 'HKCU:\SOFTWARE\Classes\Applications\edgier-launcher.exe'

if ($Unregister) {
    if (Test-Path -LiteralPath $regAppsKey) {
        $regProps = Get-ItemProperty -LiteralPath $regAppsKey
        foreach ($oldName in @('Edgia', 'Edgier')) {
            if ($null -ne $regProps.PSObject.Properties[$oldName]) {
                Remove-ItemProperty -LiteralPath $regAppsKey -Name $oldName -ErrorAction SilentlyContinue
            }
        }
    }
    if (Test-Path -LiteralPath $startMenuInternetKey) {
        $smiProps = Get-ItemProperty -LiteralPath $startMenuInternetKey
        $smiDefault = $smiProps.PSObject.Properties['(default)']
        if ($null -ne $smiDefault -and ([string]$smiDefault.Value -in @('Edgia', 'Edgier'))) {
            Remove-ItemProperty -LiteralPath $startMenuInternetKey -Name '(Default)' -ErrorAction SilentlyContinue
        }
    }
    foreach ($keyPath in @(
        $clientRootKey,
        'HKCU:\SOFTWARE\Clients\StartMenuInternet\Edgier',
        'HKCU:\SOFTWARE\Classes\EdgiaURL',
        'HKCU:\SOFTWARE\Classes\EdgiaHTML',
        'HKCU:\SOFTWARE\Classes\EdgiaPDF',
        'HKCU:\SOFTWARE\Classes\EdgierURL',
        'HKCU:\SOFTWARE\Classes\EdgierHTML',
        'HKCU:\SOFTWARE\Classes\EdgierPDF',
        $appsExeKey
    )) {
        if (Test-Path -LiteralPath $keyPath) {
            Remove-Item -LiteralPath $keyPath -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    foreach ($ext in $htmlExtensions) {
        $owp = "HKCU:\SOFTWARE\Classes\$ext\OpenWithProgids"
        if (Test-Path -LiteralPath $owp) {
            $props = Get-ItemProperty -LiteralPath $owp
            foreach ($oldProg in @('EdgiaHTML', 'EdgierHTML')) {
                if ($null -ne $props.PSObject.Properties[$oldProg]) {
                    Remove-ItemProperty -LiteralPath $owp -Name $oldProg -ErrorAction SilentlyContinue
                }
            }
        }
    }
    $pdfOwp = 'HKCU:\SOFTWARE\Classes\.pdf\OpenWithProgids'
    if (Test-Path -LiteralPath $pdfOwp) {
        $pdfProps = Get-ItemProperty -LiteralPath $pdfOwp
        foreach ($oldProg in @('EdgiaPDF', 'EdgierPDF')) {
            if ($null -ne $pdfProps.PSObject.Properties[$oldProg]) {
                Remove-ItemProperty -LiteralPath $pdfOwp -Name $oldProg -ErrorAction SilentlyContinue
            }
        }
    }

    Invoke-ShellAssocNotify

    [ordered]@{
        ok                  = $true
        action              = 'unregistered'
        registered_app_name = 'Edgia'
        settings_uri        = $settingsUri
    } | ConvertTo-Json -Depth 4
    exit 0
}

if (-not (Test-Path -LiteralPath $launcherExe)) {
    throw "edgier-launcher.exe not found at '$launcherExe'. Build it first with: cargo build --release --manifest-path shield\Cargo.toml --bin edgier-launcher"
}

Set-RegString -Path $regAppsKey -Name 'Edgia' -Value $capabilitiesRel
Set-RegString -Path $startMenuInternetKey -Name '' -Value 'Edgia'

Set-RegString -Path $clientRootKey -Name '' -Value 'Edgia'
Set-RegString -Path "$clientRootKey\DefaultIcon" -Name '' -Value $iconResource
Set-RegString -Path "$clientRootKey\shell\open\command" -Name '' -Value $bareCommand
Set-RegDWord -Path "$clientRootKey\InstallInfo" -Name 'IconsVisible' -Value 1

$capKey = "$clientRootKey\Capabilities"
Set-RegString -Path $capKey -Name 'ApplicationName' -Value 'Edgia'
Set-RegString -Path $capKey -Name 'ApplicationDescription' -Value 'Edgia privacy-first browser powered by Microsoft Edge and Edgia Shield'
Set-RegString -Path $capKey -Name 'ApplicationIcon' -Value $iconResource
Set-RegString -Path "$capKey\StartMenu" -Name 'StartMenuInternet' -Value 'Edgia'

foreach ($scheme in $urlAssociations.Keys) {
    Set-RegString -Path "$capKey\URLAssociations" -Name $scheme -Value $urlAssociations[$scheme]
}
foreach ($ext in $fileAssociations.Keys) {
    Set-RegString -Path "$capKey\FileAssociations" -Name $ext -Value $fileAssociations[$ext]
}

Register-EdgiaProgId -ProgId 'EdgiaURL' -FriendlyName 'Edgia URL' -IconResource $iconResource -OpenCommand $openCommand -IsUrlProtocol $true
Register-EdgiaProgId -ProgId 'EdgiaHTML' -FriendlyName 'Edgia HTML Document' -IconResource $iconResource -OpenCommand $openCommand -IsUrlProtocol $false
Register-EdgiaProgId -ProgId 'EdgiaPDF' -FriendlyName 'Edgia PDF Document' -IconResource $iconResource -OpenCommand $openCommand -IsUrlProtocol $false

Set-RegString -Path $appsExeKey -Name 'FriendlyAppName' -Value 'Edgia'
Set-RegString -Path $appsExeKey -Name 'AppUserModelID' -Value 'Edgier.Browser'
Set-RegString -Path "$appsExeKey\DefaultIcon" -Name '' -Value $iconResource
Set-RegString -Path "$appsExeKey\shell\open\command" -Name '' -Value $openCommand

foreach ($ext in $htmlExtensions) {
    Set-RegString -Path "HKCU:\SOFTWARE\Classes\$ext\OpenWithProgids" -Name 'EdgiaHTML' -Value ''
}
Set-RegString -Path 'HKCU:\SOFTWARE\Classes\.pdf\OpenWithProgids' -Name 'EdgiaPDF' -Value ''

Invoke-ShellAssocNotify

if ($OpenSettings) {
    Start-Process $settingsUri | Out-Null
}

[ordered]@{
    ok                  = $true
    action              = 'registered'
    registered_app_name = 'Edgia'
    launcher_exe        = $launcherExe
    icon_resource       = $iconResource
    open_command        = $openCommand
    url_associations    = $urlAssociations
    file_associations   = $fileAssociations
    prog_ids            = $progIds
    settings_uri        = $settingsUri
} | ConvertTo-Json -Depth 5
