[CmdletBinding()]
param([string]$VersionName = '', [int]$VersionCode = 0)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$signingFile = Join-Path $root 'signing.properties'
if (-not (Test-Path -LiteralPath $signingFile)) { throw 'Missing apps/android/signing.properties.' }
$signingPropertiesText = Get-Content -LiteralPath $signingFile -Raw
if ($signingPropertiesText -notmatch '(?m)^storeFile=.+gitpolar-release\.jks\s*$') { throw 'The required persistent release keystore is not configured.' }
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
    releaseNotes = @('新增独立「设置」模块（位于左侧导航栏最下方横线之下），统一管理外观设置、开发者设置、自动审批与应用设置', '新增底部悬浮 Dock 栏开关：可在「设置」中随时开启或关闭 Dock 栏，关闭后不再遮挡页面底部按钮', '同步优化控制中心「设置」快捷入口与个人资料瘦身，保留后台实时通知与 SHA-256 校验线上更新', '沿用原版签名证书，支持老版本直接覆盖升级')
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
  $expectedCertSha256 = '4d8641660292156fd5e7d7f52bce950de8505745fdc2a23aceebada167c00b3b'
  $certOutput = (& (Join-Path $buildTools.FullName 'apksigner.bat') verify --verbose --print-certs $target 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) { throw 'apksigner verification failed.' }
  $certDigest = [regex]::Match($certOutput, '(?im)certificate SHA-256 digest:\s*([0-9a-f]{64})').Groups[1].Value.ToLowerInvariant()
  if ($certDigest -ne $expectedCertSha256) { throw 'APK certificate SHA-256 does not match the required persistent signing certificate.' }
  Write-Host ('Certificate SHA-256: {0}' -f $certDigest)
  & (Join-Path $buildTools.FullName 'aapt2.exe') dump badging $target | Select-String 'package:|launchable-activity:'
  if ($LASTEXITCODE -ne 0) { throw 'aapt2 badging failed.' }
  Write-Host ('Release: {0}' -f $target)
  Write-Host ('SHA-256: {0}' -f $sha)
} finally {
  Pop-Location
}
