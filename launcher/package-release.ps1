[CmdletBinding()]
param(
    [string]$Version = 'v0.1.1',
    [string]$OutDir = '',
    [string]$RepoSlug = 'edsmashd/edgia',
    [string]$CommitSha = '',
    [string]$Notes = '',
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path ([System.IO.Path]::GetTempPath()) ("edgia-release-" + $Version)
}

$requiredBins = @(
    'shield\target\release\edgier-shield.exe',
    'shield\target\release\edgier-host.exe',
    'shield\target\release\edgier-launcher.exe'
)

$rootFiles = @(
    'edgier-setup.ps1',
    'Install-Edgia.cmd',
    'install.ps1',
    'LICENSE',
    'README.md',
    'AGENTS.md'
)

$copyDirs = @(
    'debloat',
    'extension',
    'extension-dark-toggle',
    'extension-close-tab',
    'launcher',
    'shared'
)

$zipPath = Join-Path $OutDir 'edgia-win64.zip'
$checksumsPath = Join-Path $OutDir 'checksums.txt'
$latestJsonPath = Join-Path $OutDir 'latest.json'

if ($DryRun) {
    [ordered]@{
        dry_run          = $true
        version          = $Version
        repo_root        = $repoRoot
        out_dir          = $OutDir
        zip_path         = $zipPath
        checksums_path   = $checksumsPath
        latest_json_path = $latestJsonPath
        required_bins    = $requiredBins
        root_files       = $rootFiles
        copy_dirs        = $copyDirs
    } | ConvertTo-Json -Depth 4
    exit 0
}

foreach ($relBin in $requiredBins) {
    $abs = Join-Path $repoRoot $relBin
    if (-not (Test-Path -LiteralPath $abs)) {
        throw "Missing required release binary: $abs. Run 'cargo build --release --manifest-path shield\Cargo.toml' first."
    }
}

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$stageDir = Join-Path $OutDir 'stage'
if (Test-Path -LiteralPath $stageDir) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force
}
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

try {
    foreach ($rf in $rootFiles) {
        $src = Join-Path $repoRoot $rf
        if (-not (Test-Path -LiteralPath $src)) {
            throw "Missing required root file: $src"
        }
        Copy-Item -LiteralPath $src -Destination (Join-Path $stageDir $rf) -Force
    }

    $docsDst = Join-Path $stageDir 'docs'
    New-Item -ItemType Directory -Path $docsDst -Force | Out-Null
    foreach ($df in @('PROTOCOL.md', 'launch-poster.jpg')) {
        $srcDoc = Join-Path $repoRoot ("docs\" + $df)
        if (Test-Path -LiteralPath $srcDoc) {
            Copy-Item -LiteralPath $srcDoc -Destination (Join-Path $docsDst $df) -Force
        }
    }

    foreach ($dir in $copyDirs) {
        $srcDir = Join-Path $repoRoot $dir
        $dstDir = Join-Path $stageDir $dir
        Copy-Item -LiteralPath $srcDir -Destination $dstDir -Recurse -Force
        # Remove tests/temp artifacts not needed by end users
        foreach ($prune in @('tests', 'node_modules')) {
            $prunePath = Join-Path $dstDir $prune
            if (Test-Path -LiteralPath $prunePath) {
                Remove-Item -LiteralPath $prunePath -Recurse -Force
            }
        }
    }

    $binDst = Join-Path $stageDir 'shield\target\release'
    New-Item -ItemType Directory -Path $binDst -Force | Out-Null
    foreach ($relBin in $requiredBins) {
        $srcBin = Join-Path $repoRoot $relBin
        Copy-Item -LiteralPath $srcBin -Destination $binDst -Force
    }

    if (Test-Path -LiteralPath $zipPath) {
        Remove-Item -LiteralPath $zipPath -Force
    }
    Compress-Archive -Path (Join-Path $stageDir '*') -DestinationPath $zipPath -CompressionLevel Optimal

    $zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $checksumLine = "$zipHash  edgia-win64.zip"
    [System.IO.File]::WriteAllText($checksumsPath, ($checksumLine + "`n"), [System.Text.UTF8Encoding]::new($false))

    $cleanVer = $Version.Trim().TrimStart('v', 'V')
    $tagName = 'v' + $cleanVer
    if ([string]::IsNullOrWhiteSpace($CommitSha)) {
        try {
            $CommitSha = (& git -C $repoRoot rev-parse HEAD 2>$null | Out-String).Trim()
        } catch {
            $CommitSha = ''
        }
    }
    $sizeBytes = (Get-Item -LiteralPath $zipPath).Length
    $latestPayload = [ordered]@{
        version       = $cleanVer
        tag           = $tagName
        commit        = $CommitSha
        published_at  = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
        asset         = 'edgia-win64.zip'
        sha256        = $zipHash
        size_bytes    = $sizeBytes
        download_url  = "https://github.com/$RepoSlug/releases/download/$tagName/edgia-win64.zip"
        checksums_url = "https://github.com/$RepoSlug/releases/download/$tagName/checksums.txt"
        notes         = $Notes
    } | ConvertTo-Json -Depth 4
    [System.IO.File]::WriteAllText($latestJsonPath, ($latestPayload + "`n"), [System.Text.UTF8Encoding]::new($false))

    $sizeMb = [Math]::Round(($sizeBytes / 1MB), 2)
    [ordered]@{
        ok               = $true
        version          = $Version
        zip_path         = $zipPath
        size_mb          = $sizeMb
        sha256           = $zipHash
        checksums_path   = $checksumsPath
        latest_json_path = $latestJsonPath
    } | ConvertTo-Json -Depth 4
} finally {
    if (Test-Path -LiteralPath $stageDir) {
        Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
