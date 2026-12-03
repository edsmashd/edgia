[CmdletBinding()]
param(
    [switch]$IncludeAgentShortcut,
    [string]$DesktopDir = [Environment]::GetFolderPath('Desktop'),
    [string]$StartMenuDir = (Join-Path ([Environment]::GetFolderPath('Programs')) ''),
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

function Resolve-EdgeIconPath {
    $candidates = @()
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe')
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
    }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            return "$candidate,0"
        }
    }
    return $null
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$launchScript = Join-Path $PSScriptRoot 'edgier-launch.ps1'
$nativeLauncher = Join-Path $repoRoot 'shield\target\release\edgier-launcher.exe'
$useNativeLauncher = Test-Path -LiteralPath $nativeLauncher
$shellHost = Resolve-PowerShellHost

$edgierIco = Join-Path $PSScriptRoot 'edgier.ico'
$iconLocation = if (Test-Path -LiteralPath $edgierIco) { "$edgierIco,0" } else { Resolve-EdgeIconPath }

$mainTarget = if ($useNativeLauncher) { $nativeLauncher } else { $shellHost }
$mainArgs = if ($useNativeLauncher) { '' } else { "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launchScript`"" }
$agentTarget = if ($useNativeLauncher) { $nativeLauncher } else { $shellHost }
$agentArgs = if ($useNativeLauncher) { '-AgentMode' } else { "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launchScript`" -AgentMode" }

$shortcuts = @(
    [ordered]@{
        name              = 'Edgia'
        path              = (Join-Path $DesktopDir 'Edgia.lnk')
        target_path       = $mainTarget
        arguments         = $mainArgs
        working_directory = $repoRoot
        icon_location     = $iconLocation
        description       = 'Launch Edgia (Hardened, Debloated Edge with Local Privacy Shield)'
    }
)

if ($IncludeAgentShortcut) {
    $shortcuts += [ordered]@{
        name              = 'Edgia (AI Agent)'
        path              = (Join-Path $DesktopDir 'Edgia (AI Agent).lnk')
        target_path       = $agentTarget
        arguments         = $agentArgs
        working_directory = $repoRoot
        icon_location     = $iconLocation
        description       = 'Launch Edgia with localhost-only CDP debugging port 9222'
    }
}

$startMenuShortcut = [ordered]@{
    name              = 'Edgia'
    path              = (Join-Path $StartMenuDir 'Edgia.lnk')
    target_path       = $mainTarget
    arguments         = $mainArgs
    working_directory = $repoRoot
    icon_location     = $iconLocation
    description       = 'Launch Edgia (Hardened, Debloated Edge with Local Privacy Shield)'
}

if ($DryRun) {
    [ordered]@{
        dry_run             = $true
        action              = 'create_shortcut'
        desktop_dir         = $DesktopDir
        start_menu_dir      = $StartMenuDir
        app_user_model_id   = 'Edgier.Browser'
        shortcuts           = $shortcuts
        start_menu_shortcut = $startMenuShortcut
    } | ConvertTo-Json -Depth 5
    exit 0
}

function Set-ShortcutAppId {
    param(
        [string]$ShortcutPath,
        [string]$AppId
    )
    if (-not ('EdgierShortcutHelper' -as [type])) {
        $cs = @"
using System;
using System.Runtime.InteropServices;

public static class EdgierShortcutHelper {
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink {}

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0000010b-0000-0000-C000-000000000046")]
    private interface IPersistFile {
        void GetClassID(out Guid pClassID);
        [PreserveSig] int IsDirty();
        void Load([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
        void Save([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, bool fRemember);
        void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string pszFileName);
        void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string ppszFileName);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct PROPERTYKEY {
        public Guid fmtid;
        public uint pid;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROPVARIANT {
        public ushort vt;
        public ushort wReserved1;
        public ushort wReserved2;
        public ushort wReserved3;
        public IntPtr p;
        public IntPtr p2;
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    private interface IPropertyStore {
        void GetCount(out uint cProps);
        void GetAt(uint iProp, out PROPERTYKEY pkey);
        void GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
        void SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
        void Commit();
    }

    public static void SetAppUserModelId(string lnkPath, string appId) {
        var link = new ShellLink();
        var persist = (IPersistFile)link;
        persist.Load(lnkPath, 2);
        var store = (IPropertyStore)link;
        var key = new PROPERTYKEY {
            fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"),
            pid = 5
        };
        IntPtr ptr = Marshal.StringToCoTaskMemUni(appId);
        try {
            var pv = new PROPVARIANT { vt = 31, p = ptr };
            store.SetValue(ref key, ref pv);
            store.Commit();
            persist.Save(lnkPath, true);
        } finally {
            Marshal.FreeCoTaskMem(ptr);
            Marshal.ReleaseComObject(store);
            Marshal.ReleaseComObject(link);
        }
    }
}
"@
        Add-Type -TypeDefinition $cs -Language CSharp | Out-Null
    }
    [EdgierShortcutHelper]::SetAppUserModelId($ShortcutPath, $AppId)
}

foreach ($dir in @($DesktopDir, $StartMenuDir)) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

# Remove legacy Edgier shortcuts if present
foreach ($legacyDir in @($DesktopDir, $StartMenuDir)) {
    foreach ($legacyName in @('Edgier Browser.lnk', 'Edgier.lnk', 'Edgier (AI Agent).lnk')) {
        $legacyPath = Join-Path $legacyDir $legacyName
        if (Test-Path -LiteralPath $legacyPath) {
            Remove-Item -LiteralPath $legacyPath -Force -ErrorAction SilentlyContinue
        }
    }
}

$allToCreate = @($shortcuts) + @($startMenuShortcut)
$wsh = New-Object -ComObject WScript.Shell
try {
    foreach ($item in $allToCreate) {
        $sc = $wsh.CreateShortcut($item.path)
        $sc.TargetPath = $item.target_path
        $sc.Arguments = $item.arguments
        $sc.WorkingDirectory = $item.working_directory
        $sc.Description = $item.description
        if ($item.icon_location) {
            $sc.IconLocation = $item.icon_location
        }
        $sc.Save()
    }
}
finally {
    [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($wsh)
}

foreach ($item in $allToCreate) {
    Set-ShortcutAppId -ShortcutPath $item.path -AppId 'Edgier.Browser'
}

[ordered]@{
    ok                  = $true
    action              = 'created'
    app_user_model_id   = 'Edgier.Browser'
    shortcuts           = $shortcuts
    start_menu_shortcut = $startMenuShortcut
} | ConvertTo-Json -Depth 5
