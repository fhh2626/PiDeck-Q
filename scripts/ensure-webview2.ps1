# The packaged Qt host otherwise opens a blocking install dialog on an invisible desktop.
param([switch]$InstallIfMissing)
$ErrorActionPreference = 'Stop'

# Use the same EdgeUpdate client as native/src/main.cpp. Edge itself is not the runtime.
function Get-WebView2Version {
    $client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    foreach ($base in @('HKLM:\SOFTWARE\WOW6432Node', 'HKCU:\Software', 'HKLM:\SOFTWARE')) {
        $pv = (Get-ItemProperty -LiteralPath "$base\$client" -Name pv -ErrorAction SilentlyContinue).pv
        $version = $pv -as [version]
        if ($version -and $version -gt [version]'0.0.0.0') { return $version.ToString() }
    }
}

if ($env:WEBVIEW2_BROWSER_EXECUTABLE_FOLDER) {
    $exe = Join-Path $env:WEBVIEW2_BROWSER_EXECUTABLE_FOLDER 'msedgewebview2.exe'
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
        throw 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER is set but msedgewebview2.exe is missing.'
    }
    Write-Host "Fixed WebView2 Runtime: $((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion)"
    return
}

$version = Get-WebView2Version
if (!$version) {
    if (!$InstallIfMissing) { throw 'WebView2 Runtime is not registered.' }
    Write-Host 'WebView2 Runtime not found. Installing Microsoft Evergreen Runtime.'
    $installer = Join-Path $env:RUNNER_TEMP "WebView2-$([guid]::NewGuid()).exe"
    try {
        Invoke-WebRequest -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $installer -TimeoutSec 90
        $signature = Get-AuthenticodeSignature -LiteralPath $installer
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|,\s*)CN=Microsoft Corporation(,|$)') {
            throw 'Invalid Microsoft signature on the WebView2 bootstrapper.'
        }
        $process = Start-Process -FilePath $installer -ArgumentList @('/silent', '/install') -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "WebView2 installer failed with exit code $($process.ExitCode)." }
    } finally {
        Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
    }
    $version = Get-WebView2Version
    if (!$version) { throw 'WebView2 Runtime not registered after installation.' }
}
Write-Host "Evergreen WebView2 Runtime: $version"
