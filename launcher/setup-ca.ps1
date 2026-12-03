[CmdletBinding()]
param(
    [string]$CertPath = '',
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
$thumbprint = $null
$subject = $null
$alreadyInstalled = $false

if ($certExists) {
    $cert = Read-CertificateFromFile -Path $resolvedCertPath
    try {
        $thumbprint = $cert.Thumbprint.ToUpperInvariant()
        $subject = $cert.Subject
        $storeCertPath = "Cert:\CurrentUser\Root\$thumbprint"
        $alreadyInstalled = Test-Path -LiteralPath $storeCertPath
    }
    finally {
        $cert.Dispose()
    }
}

if ($DryRun) {
    $summary = [ordered]@{
        dry_run           = $true
        action            = 'install_ca'
        store             = 'Cert:\CurrentUser\Root'
        cert_path         = $resolvedCertPath
        cert_exists       = $certExists
        thumbprint        = $thumbprint
        subject           = $subject
        already_installed = $alreadyInstalled
        would_install     = ($certExists -and (-not $alreadyInstalled))
    }
    $summary | ConvertTo-Json -Depth 4
    exit 0
}

if (-not $certExists) {
    throw "Root CA certificate not found at '$resolvedCertPath'. Start edgier-shield.exe first to generate the local CA."
}

if ($alreadyInstalled) {
    [ordered]@{
        ok         = $true
        action     = 'already_installed'
        store      = 'Cert:\CurrentUser\Root'
        cert_path  = $resolvedCertPath
        thumbprint = $thumbprint
        subject    = $subject
    } | ConvertTo-Json -Depth 4
    exit 0
}

$certToInstall = Read-CertificateFromFile -Path $resolvedCertPath
$store = [System.Security.Cryptography.X509Certificates.X509Store]::new(
    [System.Security.Cryptography.X509Certificates.StoreName]::Root,
    [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
)
try {
    $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    $store.Add($certToInstall)
}
finally {
    $store.Close()
    $certToInstall.Dispose()
}

[ordered]@{
    ok         = $true
    action     = 'installed'
    store      = 'Cert:\CurrentUser\Root'
    cert_path  = $resolvedCertPath
    thumbprint = $thumbprint
    subject    = $subject
} | ConvertTo-Json -Depth 4
