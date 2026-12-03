[CmdletBinding()]
param(
    [string]$CertPath = '',
    [string]$Thumbprint = '',
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Read-CertificateFromFile {
    param([string]$Path)
    $loaderType = 'System.Security.Cryptography.X509Certificates.X509CertificateLoader' -as [type]
    if ($loaderType) {
        return $loaderType::LoadCertificateFromFile($Path)
    }
    return [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($Path)
}

$dataDir = if ($env:EDGIER_DATA_DIR) { $env:EDGIER_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'Edgier' }
$resolvedCertPath = if (-not [string]::IsNullOrWhiteSpace($CertPath)) {
    $CertPath
}
else {
    Join-Path $dataDir 'ca\edgier-ca.cer'
}

$certExists = Test-Path -LiteralPath $resolvedCertPath
$resolvedThumbprint = $null
$subject = $null

if (-not [string]::IsNullOrWhiteSpace($Thumbprint)) {
    $resolvedThumbprint = $Thumbprint.ToUpperInvariant().Replace(' ', '')
}
elseif ($certExists) {
    $cert = Read-CertificateFromFile -Path $resolvedCertPath
    try {
        $resolvedThumbprint = $cert.Thumbprint.ToUpperInvariant()
        $subject = $cert.Subject
    }
    finally {
        $cert.Dispose()
    }
}

$installedInStore = $false
if ($resolvedThumbprint) {
    $installedInStore = Test-Path -LiteralPath "Cert:\CurrentUser\Root\$resolvedThumbprint"
}

if ($DryRun) {
    $summary = [ordered]@{
        dry_run            = $true
        action             = 'remove_ca'
        store              = 'Cert:\CurrentUser\Root'
        cert_path          = $resolvedCertPath
        cert_exists        = $certExists
        thumbprint         = $resolvedThumbprint
        subject            = $subject
        installed_in_store = $installedInStore
        would_remove       = $installedInStore
    }
    $summary | ConvertTo-Json -Depth 4
    exit 0
}

if (-not $resolvedThumbprint) {
    throw "Cannot determine CA thumbprint: certificate file not found at '$resolvedCertPath' and -Thumbprint was not provided."
}

if (-not $installedInStore) {
    [ordered]@{
        ok         = $true
        action     = 'not_installed'
        store      = 'Cert:\CurrentUser\Root'
        thumbprint = $resolvedThumbprint
    } | ConvertTo-Json -Depth 4
    exit 0
}

$store = [System.Security.Cryptography.X509Certificates.X509Store]::new(
    [System.Security.Cryptography.X509Certificates.StoreName]::Root,
    [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
)
$removedCount = 0
try {
    $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    $matches = $store.Certificates.Find(
        [System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,
        $resolvedThumbprint,
        $false
    )
    foreach ($match in $matches) {
        $store.Remove($match)
        $removedCount++
        $match.Dispose()
    }
}
finally {
    $store.Close()
}

[ordered]@{
    ok            = $true
    action        = 'removed'
    store         = 'Cert:\CurrentUser\Root'
    thumbprint    = $resolvedThumbprint
    removed_count = $removedCount
} | ConvertTo-Json -Depth 4
