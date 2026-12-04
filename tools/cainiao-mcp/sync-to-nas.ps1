param(
  [string]$Origin = "http://10.24.4.208:4317",
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Source = ""
)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$syncArg = if ($Source) { "{`"source`":`"$Source`"}" } else { "{}" }
$listArg = if ($Source) { "{`"source`":`"$Source`",`"includeDelivered`":true}" } else { "{`"includeDelivered`":true}" }
Write-Host "1/2 正在从本地个人浏览器登录态同步菜鸟/淘宝包裹与取件码..."
node dist\cli\call-tool.js sync_packages $syncArg | Out-Host
$raw = node dist\cli\call-tool.js get_my_packages $listArg | Out-String
$parsed = $raw | ConvertFrom-Json

$allPkgs = @($parsed.packages)
Write-Host "2/2 正在推送 $($allPkgs.Count) 条包裹记录至 gitpolar ($Origin)..."
$headers = @{
  "Authorization" = "Bearer $Token"
  "Content-Type"  = "application/json; charset=utf-8"
}
$totalIngested = 0
$totalMatched = 0
for ($i = 0; $i -lt [Math]::Max(1, $allPkgs.Count); $i += 500) {
  $chunk = if ($allPkgs.Count -gt 0) { @($allPkgs[$i..([Math]::Min($i + 499, $allPkgs.Count - 1))]) } else { @() }
  $body = (@{ packages = $chunk } | ConvertTo-Json -Depth 10)
  $res = Invoke-RestMethod -Method Post -Uri "$($Origin.TrimEnd('/'))/api/procurement/mcp/ingest" -Headers $headers -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
  $totalIngested += [int]$res.ingested
  $totalMatched += [int]$res.matchedParcels
}
Write-Host "同步成功！已处理包裹 $totalIngested 条，自动匹配更新采购运单 $totalMatched 个（无对应采购申请的包裹已自动隐藏）。" -ForegroundColor Green
