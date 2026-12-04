param([string]$Server, [switch]$Pair)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -eq 'Desktop') { $env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + $env:PSModulePath }
if (!$Server) { $Server = Read-Host 'Gitpolar 网站地址' }
$origin = [uri]$Server
if (!$origin.IsAbsoluteUri -or $origin.Scheme -notin @('http','https') -or $origin.UserInfo -or $origin.PathAndQuery -ne '/' -or $origin.Fragment) { throw '请输入完整的网站地址。' }
$site = $origin.GetLeftPart([UriPartial]::Authority)
$stationDir = Join-Path $env:LOCALAPPDATA ('gitpolar\stations\' + $origin.Scheme + '-' + $origin.DnsSafeHost + '-' + $origin.Port)
[void](New-Item -Force -ItemType Directory -Path $stationDir)
$config = Join-Path $stationDir 'station.json'
$secret = Join-Path $stationDir 'pairing.dpapi'
if (!(Test-Path -LiteralPath $config)) {
    $settings = Get-Content -Raw -Encoding UTF8 (Join-Path $PSScriptRoot 'station.example.json') | ConvertFrom-Json
    $settings.server = $site
    $settings | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath $config
}
if ($Pair -or !(Test-Path -LiteralPath $secret)) {
    $value = Read-Host '输入网页生成的工位配对密钥' -AsSecureString
    ConvertFrom-SecureString $value | Set-Content -LiteralPath $secret
}
& python -c 'import serial' 2>$null
if ($LASTEXITCODE) { throw '请安装工位依赖：python -m pip install pyserial==3.5' }
$key = Get-Content -Raw -LiteralPath $secret
$credential = [pscredential]::new('station', (ConvertTo-SecureString $key.Trim()))
$env:GITPOLAR_STATION_KEY = $credential.GetNetworkCredential().Password
try {
    & python -X utf8 (Join-Path $PSScriptRoot 'station.py') $config
    exit $LASTEXITCODE
} finally {
    Remove-Item Env:GITPOLAR_STATION_KEY -ErrorAction SilentlyContinue
}
