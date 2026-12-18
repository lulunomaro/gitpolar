param([string]$VersionName = "", [int]$VersionCode = 0)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$signingDir = Join-Path $HOME ".gitpolar-android-signing"
$signingFile = Join-Path $root "signing.properties"
if (-not (Test-Path $signingFile)) { throw "缺少 apps/android/signing.properties。请使用仓库外的固定签名目录。" }
$props = @{}
Get-Content $signingFile | ForEach-Object { if ($_ -match '^([^=]+)=(.*)$') { $props[$Matches[1]] = $Matches[2] } }
$version = Get-Content (Join-Path $root "version.properties") | ConvertFrom-StringData
if ($VersionName) { $version.VERSION_NAME = $VersionName }
if ($VersionCode -gt 0) { $version.VERSION_CODE = $VersionCode }
$gradle = Join-Path $HOME ".gradle\wrapper\dists\gradle-9.6.0-bin\3yr5qo1p853jn7m5o1j0u2qkd\gradle-9.6.0\bin\gradle.bat"
Push-Location $root
try {
  & $gradle --no-daemon assembleRelease
  if ($LASTEXITCODE -ne 0) { throw "Gradle assembleRelease 失败。" }
  $apk = Join-Path $root "app\build\outputs\apk\release\app-release.apk"
  $releaseDir = Join-Path $root "releases"; New-Item -ItemType Directory -Force $releaseDir | Out-Null
  $target = Join-Path $releaseDir ("gitpolar-android-v{0}.apk" -f $version.VERSION_NAME)
  Copy-Item $apk $target -Force
  $sha = (Get-FileHash $target -Algorithm SHA256).Hash.ToLowerInvariant()
  $manifest = [ordered]@{ versionCode = [int]$version.VERSION_CODE; versionName = [string]$version.VERSION_NAME; apkFile = Split-Path $target -Leaf; apkPath = "/api/app/android/download"; sha256 = $sha; sizeBytes = (Get-Item $target).Length; releaseNotes = @("液态玻璃工作台与弹簧交互", "双源自动更新与 SHA-256 校验", "相机拍照和工程文件上传适配"); publishedAt = (Get-Date).ToUniversalTime().ToString("o"); minSupportedVersionCode = 1; mandatory = $false }
  $manifest | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $releaseDir "latest.json") -Encoding utf8
  $sdk = $env:ANDROID_HOME; if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA "Android\Sdk" }
  & (Join-Path $sdk "build-tools\37.0.0\apksigner.bat") verify --verbose --print-certs $target
  & (Join-Path $sdk "build-tools\37.0.0\aapt2.exe") dump badging $target | Select-String "package:|launchable-activity:"
  Write-Host "Release: $target`nSHA-256: $sha"
} finally { Pop-Location }
