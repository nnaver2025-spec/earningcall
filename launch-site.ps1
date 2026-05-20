$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Url = "http://127.0.0.1:5177"
$StatusUrl = "$Url/api/status"

function Test-EarningsServer {
  try {
    Invoke-RestMethod -Uri $StatusUrl -TimeoutSec 2 | Out-Null
    return $true
  } catch {
    return $false
  }
}

Set-Location $Root

if (-not (Test-EarningsServer)) {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if ($node) {
    Start-Process -FilePath $node.Source -ArgumentList "server.js" -WorkingDirectory $Root -WindowStyle Hidden
    Start-Sleep -Seconds 2
  }
}

if (-not (Test-EarningsServer)) {
  Start-Process -FilePath "cmd.exe" -ArgumentList "/k cd /d `"$Root`" && npm start" -WorkingDirectory $Root
  Start-Sleep -Seconds 3
}

Start-Process $Url
