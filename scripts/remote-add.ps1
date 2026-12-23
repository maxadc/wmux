# Re-register a remote PC with a running wmux desktop, without the UI.
#
# The desktop probes the URL and stores it only if the remote answers, the
# same as the "Paste URL" dialog. Needs a wmux build with CDP enabled (the
# dev build always has it); find the port by asking each wmux process's
# listening ports for a CDP /json endpoint.
#
# Usage:
#   scripts/remote-add.ps1 -Url 'https://192.168.1.254:7681/?token=<token>' [-Label 'name']
param(
  [Parameter(Mandatory = $true)][string]$Url,
  [string]$Label
)
$ErrorActionPreference = 'Stop'

$pids = @(Get-Process wmux -ErrorAction SilentlyContinue).Id
if (-not $pids) { throw 'wmux is not running.' }
$ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
  Where-Object { $pids -contains $_.OwningProcess -and $_.LocalPort -gt 10000 } |
  Select-Object -ExpandProperty LocalPort -Unique)
$wsUrl = $null
foreach ($p in $ports) {
  try {
    $targets = Invoke-RestMethod "http://127.0.0.1:$p/json" -TimeoutSec 3
    $page = @($targets | Where-Object { $_.type -eq 'page' }) | Select-Object -First 1
    if ($page) { $wsUrl = $page.webSocketDebuggerUrl; break }
  } catch { }
}
if (-not $wsUrl) { throw 'no wmux CDP page found — start a build with CDP enabled.' }

$ws = [System.Net.WebSockets.ClientWebSocket]::new()
$ct = [System.Threading.CancellationToken]::None
$ws.ConnectAsync([Uri]$wsUrl, $ct).GetAwaiter().GetResult() | Out-Null
$labelArg = if ($Label) { ',' + (ConvertTo-Json $Label -Compress) } else { '' }
# Add, then read the store back: the answer must prove the host survived
# hostsAdd (a probe failure or a clobbered store both surface here).
$expr = 'window.electronAPI.remote.hostsAdd(' + (ConvertTo-Json $Url -Compress) + $labelArg + ')' +
  '.then(r=>window.electronAPI.remote.hostsList().then(l=>JSON.stringify({add:r,origin:l&&l.map?l.map(h=>h.origin):[]})))'
$msg = @{ id = 1; method = 'Runtime.evaluate'; params = @{ expression = $expr; awaitPromise = $true; timeout = 20000 } } | ConvertTo-Json -Depth 5 -Compress
$bytes = [Text.Encoding]::UTF8.GetBytes($msg)
$null = $ws.SendAsync([ArraySegment[byte]]::new($bytes), [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $ct).GetAwaiter().GetResult()

$buf = New-Object byte[] 65536
$result = $null
$last = ''
while ($true) {
  $sb = [Text.StringBuilder]::new()
  do {
    $rec = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), $ct).GetAwaiter().GetResult()
    $sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $rec.Count)) | Out-Null
  } while (-not $rec.EndOfMessage)
  $last = $sb.ToString()
  try { $obj = $last | ConvertFrom-Json } catch { continue }
  if ($obj.id -eq 1) { $result = $obj; break }
}
$ws.Dispose()

if ($result.result.result.value) {
  Write-Output "hostsAdd => $($result.result.result.value)"
  # Verify persistence: the returned origins must contain the one we just added.
  try {
    $payload = $result.result.result.value | ConvertFrom-Json
    $added = $payload.add
    if ($added -and $added.ok) {
      $targetOrigin = ([Uri]($Url -replace '[?#].*$','')).AbsoluteUri.TrimEnd('/')
      $found = @($payload.origin | Where-Object { $_.TrimEnd('/') -eq $targetOrigin }).Count -gt 0
      if ($found) { Write-Output 'PASS: host is in the store (hostsList).' }
      else { Write-Output 'FAIL: hostsAdd said ok but hostsList lacks the origin — store clobbered; report this.' }
    } else {
      Write-Output "add failed: $($added | ConvertTo-Json -Compress -Depth 4)"
    }
  } catch { Write-Output "verify skipped: $($_.Exception.Message)" }
} else {
  Write-Output "unexpected reply: $last"
}