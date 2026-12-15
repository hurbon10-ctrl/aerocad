# -*- coding: utf-8 -*-
# AERO CAD — LIVE 로컬 서버 (윈도우 기본 기능만 사용, 파이썬 불필요)
#
# 브라우저는 공개 ADS-B API(adsb.lol / OpenSky)를 직접 부를 수 없습니다(CORS 차단).
# 이 스크립트가 대신 받아와서 넘겨주고, 사이트 파일도 함께 서빙합니다.
#
# 실행하기(윈도우).bat 를 더블클릭하면 이 파일이 자동으로 실행됩니다.

param([int]$Port = 8780)

$ErrorActionPreference = "Stop"
try { [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12 } catch { }

$root = Split-Path -Parent $MyInvocation.MyCommand.Definition
if (-not $root) { $root = (Get-Location).Path }

$script:lastCall = [DateTime]::MinValue
$script:cache = @{}

function Get-RemoteText([string]$url, [int]$timeoutSec) {
  $req = [System.Net.HttpWebRequest]::Create($url)
  $req.UserAgent = "AeroCAD-LIVE/1.0"
  $req.Timeout = $timeoutSec * 1000
  $req.ReadWriteTimeout = $timeoutSec * 1000
  $req.Proxy = $null
  $req.KeepAlive = $false
  $resp = $req.GetResponse()
  try {
    $sr = New-Object System.IO.StreamReader -ArgumentList @($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    return $sr.ReadToEnd()
  } finally {
    $resp.Close()
  }
}

function Invoke-Throttled([string]$url) {
  $gap = ((Get-Date) - $script:lastCall).TotalMilliseconds
  if ($gap -lt 1060) { Start-Sleep -Milliseconds ([int](1060 - $gap)) }
  $script:lastCall = Get-Date
  return Get-RemoteText $url 20
}

function Get-Cached([string]$key, [int]$ttlSec) {
  if ($script:cache.ContainsKey($key)) {
    $row = $script:cache[$key]
    if (((Get-Date) - $row.T).TotalSeconds -lt $ttlSec) { return $row.V }
  }
  return $null
}

function Set-Cached([string]$key, [string]$value) {
  $script:cache[$key] = @{ T = (Get-Date); V = $value }
}

function Get-QueryValue([string]$query, [string]$name, [string]$default) {
  foreach ($pair in $query.Split("&")) {
    $kv = $pair.Split("=")
    if ($kv.Length -eq 2 -and $kv[0] -eq $name) { return [System.Uri]::UnescapeDataString($kv[1]) }
  }
  return $default
}

function Get-Mime([string]$ext) {
  switch ($ext.ToLower()) {
    ".html" { return "text/html; charset=utf-8" }
    ".css"  { return "text/css; charset=utf-8" }
    ".js"   { return "application/javascript; charset=utf-8" }
    ".json" { return "application/json; charset=utf-8" }
    ".png"  { return "image/png" }
    ".jpg"  { return "image/jpeg" }
    ".svg"  { return "image/svg+xml" }
    ".ico"  { return "image/x-icon" }
    default { return "application/octet-stream" }
  }
}

# ---------------------------------------------------------------- 라우팅
function Invoke-Route([string]$path, [string]$query) {
  if ($path -eq "/api/health") {
    return @{ Status = 200; Type = "application/json; charset=utf-8"; Body = '{"ok":true,"server":"powershell","mode":"local-proxy"}' }
  }

  if ($path -eq "/api/point") {
    $lat = Get-QueryValue $query "lat" "0"
    $lon = Get-QueryValue $query "lon" "0"
    $rad = Get-QueryValue $query "r" "250"
    $r = [int][double]::Parse($rad, [System.Globalization.CultureInfo]::InvariantCulture)
    if ($r -gt 250) { $r = 250 }
    if ($r -lt 10) { $r = 10 }
    $latN = [double]::Parse($lat, [System.Globalization.CultureInfo]::InvariantCulture)
    $lonN = [double]::Parse($lon, [System.Globalization.CultureInfo]::InvariantCulture)
    $key = "p:{0:F2}:{1:F2}:{2}" -f $latN, $lonN, $r
    $hit = Get-Cached $key 8
    if ($hit) { return @{ Status = 200; Type = "application/json; charset=utf-8"; Body = $hit } }

    $url = "https://api.adsb.lol/v2/point/" +
           $latN.ToString("F4", [System.Globalization.CultureInfo]::InvariantCulture) + "/" +
           $lonN.ToString("F4", [System.Globalization.CultureInfo]::InvariantCulture) + "/" + $r
    try {
      $body = Invoke-Throttled $url
    } catch {
      Start-Sleep -Milliseconds 1500
      $body = Invoke-Throttled $url
    }
    Set-Cached $key $body
    return @{ Status = 200; Type = "application/json; charset=utf-8"; Body = $body }
  }

  if ($path -eq "/api/global") {
    $hit = Get-Cached "global" 90
    if ($hit) { return @{ Status = 200; Type = "application/json; charset=utf-8"; Body = $hit } }
    $body = Get-RemoteText "https://opensky-network.org/api/states/all" 40
    Set-Cached "global" $body
    return @{ Status = 200; Type = "application/json; charset=utf-8"; Body = $body }
  }

  # 정적 파일
  $rel = $path.TrimStart("/")
  if ($rel -eq "" ) { $rel = "index.html" }
  $rel = $rel.Replace("/", [System.IO.Path]::DirectorySeparatorChar)
  $file = Join-Path $root $rel
  $full = [System.IO.Path]::GetFullPath($file)
  $rootFull = [System.IO.Path]::GetFullPath($root)
  if (-not $full.StartsWith($rootFull)) {
    return @{ Status = 403; Type = "text/plain; charset=utf-8"; Body = "forbidden" }
  }
  if (Test-Path $full -PathType Leaf) {
    $ext = [System.IO.Path]::GetExtension($full)
    return @{ Status = 200; Type = (Get-Mime $ext); Bytes = [System.IO.File]::ReadAllBytes($full) }
  }
  return @{ Status = 404; Type = "text/plain; charset=utf-8"; Body = "not found: " + $rel }
}

# ---------------------------------------------------------------- 서버
$listener = $null
$usePort = $Port
for ($i = 0; $i -lt 40; $i++) {
  try {
    $listener = New-Object System.Net.Sockets.TcpListener -ArgumentList @([System.Net.IPAddress]::Loopback, $usePort)
    $listener.Start()
    break
  } catch {
    $listener = $null
    $usePort = $usePort + 1
  }
}

if (-not $listener) {
  Write-Host "포트를 열 수 없습니다. 다른 프로그램이 사용 중일 수 있습니다."
  exit 1
}

$url = "http://127.0.0.1:" + $usePort + "/"
Write-Host "=============================================="
Write-Host (" AERO CAD 실행 중:  " + $url)
Write-Host " LIVE 토글을 켜면 실제 항적이 표시됩니다."
Write-Host " 이 창을 닫으면 서버가 꺼집니다."
Write-Host "=============================================="
try { Start-Process $url } catch { Write-Host (" 브라우저에서 직접 여세요: " + $url) }

try {
  while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
      $client.ReceiveTimeout = 60000
      $client.SendTimeout = 60000
      $stream = $client.GetStream()
      $reader = New-Object System.IO.StreamReader -ArgumentList @($stream, [System.Text.Encoding]::ASCII, $false, 4096, $true)
      $line = $reader.ReadLine()
      if ($line) {
        while ($true) {
          $h = $reader.ReadLine()
          if ($null -eq $h -or $h -eq "") { break }
        }

        $target = $line.Split(" ")[1]
        $path = $target
        $query = ""
        $qi = $target.IndexOf("?")
        if ($qi -ge 0) {
          $path = $target.Substring(0, $qi)
          $query = $target.Substring($qi + 1)
        }

        try {
          $res = Invoke-Route $path $query
        } catch {
          $res = @{ Status = 502; Type = "application/json; charset=utf-8"; Body = '{"error":"upstream failed"}' }
        }

        if ($res.ContainsKey("Bytes")) {
          $bytes = $res.Bytes
        } else {
          $bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$res.Body)
        }

        $head = "HTTP/1.1 " + $res.Status + " OK`r`n" +
                "Content-Type: " + $res.Type + "`r`n" +
                "Content-Length: " + $bytes.Length + "`r`n" +
                "Access-Control-Allow-Origin: *`r`n" +
                "Cache-Control: no-store`r`n" +
                "Connection: close`r`n`r`n"
        $headBytes = [System.Text.Encoding]::ASCII.GetBytes($head)
        $stream.Write($headBytes, 0, $headBytes.Length)
        if ($bytes.Length -gt 0) { $stream.Write($bytes, 0, $bytes.Length) }
        $stream.Flush()
      }
    } catch {
      # 연결 하나가 실패해도 서버는 계속 돕니다
    } finally {
      try { $client.Close() } catch { }
    }
  }
} finally {
  try { $listener.Stop() } catch { }
}
