[CmdletBinding()]
param([string]$VersionName = '', [int]$VersionCode = 0)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$signingFile = Join-Path $root 'signing.properties'
if (-not (Test-Path -LiteralPath $signingFile)) { throw 'Missing apps/android/signing.properties.' }
$versionPath = Join-Path $root 'version.properties'
$version = Get-Content -LiteralPath $versionPath -Raw | ConvertFrom-StringData
if ($VersionName) { $version.VERSION_NAME = $VersionName }
if ($VersionCode -gt 0) { $version.VERSION_CODE = [string]$VersionCode }
Push-Location $root
try {
  & (Join-Path $root 'gradlew.bat') --no-daemon assembleRelease
  if ($LASTEXITCODE -ne 0) { throw 'Gradle assembleRelease failed.' }
  $apk = Join-Path $root 'app\build\outputs\apk\release\app-release.apk'
  if (-not (Test-Path -LiteralPath $apk)) { throw 'Gradle APK output is missing.' }
  $releaseDir = Join-Path $root 'releases'
  New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
  $target = Join-Path $releaseDir ('gitpolar-android-v{0}.apk' -f $version.VERSION_NAME)
  Copy-Item -LiteralPath $apk -Destination $target -Force
  $sha = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
  $manifest = [ordered]@{
    versionCode = [int]$version.VERSION_CODE
    versionName = [string]$version.VERSION_NAME
    apkFile = Split-Path $target -Leaf
    apkPath = '/api/app/android/download'
    sha256 = $sha
    sizeBytes = (Get-Item -LiteralPath $target).Length
    releaseNotes = @('Fix Feishu App OAuth return-to-app login', 'Use PKCE one-time ticket exchange in Gitpolar WebView', 'Keep in-app update and glass workbench support')
    publishedAt = (Get-Date).ToUniversalTime().ToString('o')
    minSupportedVersionCode = 1
    mandatory = $false
  }
  $manifestJson = $manifest | ConvertTo-Json -Depth 5
  [System.IO.File]::WriteAllText((Join-Path $releaseDir 'latest.json'), $manifestJson, (New-Object System.Text.UTF8Encoding($false)))
  $sdk = $env:ANDROID_HOME
  if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
  $buildTools = Get-ChildItem -LiteralPath (Join-Path $sdk 'build-tools') -Directory | Sort-Object Name -Descending | Select-Object -First 1
  if (-not $buildTools) { throw 'Android build-tools are missing.' }
  & (Join-Path $buildTools.FullName 'apksigner.bat') verify --verbose --print-certs $target
  if ($LASTEXITCODE -ne 0) { throw 'apksigner verification failed.' }
  & (Join-Path $buildTools.FullName 'aapt2.exe') dump badging $target | Select-String 'package:|launchable-activity:'
  if ($LASTEXITCODE -ne 0) { throw 'aapt2 badging failed.' }
  Write-Host ('Release: {0}' -f $target)
  Write-Host ('SHA-256: {0}' -f $sha)
} finally {
  Pop-Location
}
