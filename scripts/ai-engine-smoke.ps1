# Smoke test of the local AI engine exactly as Kekenik Code ships it (Windows runner).
#   1. reads the pinned engine + model from src-tauri/src/ai/catalog.json (the single source of truth)
#   2. downloads them, checks size and SHA-256 against the catalog
#   3. unpacks the engine, checks the required files, runs `llama-server.exe --version`
#   4. starts the server on 127.0.0.1 with an API key, waits for /health, checks that a request without the key is refused,
#      and that /infill completes a C# snippet
# Any failure fails the job. The server process is always killed at the end.
param(
  # Download + verify only, then export KK_LLAMA_SERVER / KK_LLAMA_MODEL to later steps (used by the Rust live tests).
  [switch]$PrepareOnly,
  [string]$ModelId = 'qwen2.5-coder-0.5b-q8_0',
  [int]$Port = 18099
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$cat = Get-Content -Raw -Path 'src-tauri/src/ai/catalog.json' | ConvertFrom-Json
$asset = $cat.engine.asset
$model = $cat.models | Where-Object { $_.id -eq $ModelId } | Select-Object -First 1
if (-not $model) { throw "model $ModelId is not in the catalog" }

$work = Join-Path $env:RUNNER_TEMP 'kk-ai-smoke'
New-Item -ItemType Directory -Force -Path $work | Out-Null

function Get-Verified([string]$Url, [string]$Dest, [long]$Size, [string]$Sha256) {
  Write-Host "downloading $Url"
  Invoke-WebRequest -Uri $Url -OutFile $Dest -MaximumRetryCount 4 -RetryIntervalSec 10
  $len = (Get-Item $Dest).Length
  if ($len -ne $Size) { throw "size mismatch for $Dest : expected $Size, got $len" }
  $hash = (Get-FileHash -Path $Dest -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($hash -ne $Sha256) { throw "SHA-256 mismatch for $Dest : expected $Sha256, got $hash" }
  Write-Host "verified $Dest ($len bytes, sha256 $hash)"
}

# --- engine
$zip = Join-Path $work $asset.file
Get-Verified $asset.url $zip ([long]$asset.size) $asset.sha256
$engine = Join-Path $work "engine-$($cat.engine.tag)"
if (Test-Path $engine) { Remove-Item -Recurse -Force $engine }
Expand-Archive -Path $zip -DestinationPath $engine
foreach ($f in $cat.engine.requiredFiles) {
  if (-not (Test-Path (Join-Path $engine $f))) { throw "required engine file missing after unpack: $f" }
}
$exe = Join-Path $engine $cat.engine.serverExe

# --- runs at all (DLLs resolve, CPU backend loads)
$version = & $exe --version 2>&1 | Out-String
Write-Host $version
if ($LASTEXITCODE -ne 0) { throw "llama-server --version exited with $LASTEXITCODE" }

# --- model
$gguf = Join-Path $work $model.file
Get-Verified $model.url $gguf ([long]$model.size) $model.sha256

if ($PrepareOnly) {
  "KK_LLAMA_SERVER=$exe" | Out-File -Append -Encoding utf8 $env:GITHUB_ENV
  "KK_LLAMA_MODEL=$gguf" | Out-File -Append -Encoding utf8 $env:GITHUB_ENV
  Write-Host 'engine and model prepared'
  exit 0
}

# --- server, the way the application starts it
$cache = Join-Path $work 'cache'
New-Item -ItemType Directory -Force -Path $cache | Out-Null
$env:LLAMA_CACHE = $cache
$key = [guid]::NewGuid().ToString('N')
$log = Join-Path $work 'server.log'
$err = Join-Path $work 'server.err.log'
$srvArgs = @('-m', $gguf, '--host', '127.0.0.1', '--port', "$Port", '--api-key', $key, '-c', '2048', '-t', '2', '-np', '1', '--offline', '--cache-reuse', '256')
$proc = Start-Process -FilePath $exe -ArgumentList $srvArgs -WorkingDirectory $engine -PassThru -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $err
try {
  $ready = $false
  for ($i = 0; $i -lt 240; $i++) {
    if ($proc.HasExited) { throw "llama-server exited early with code $($proc.ExitCode)" }
    try {
      $h = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -UseBasicParsing -TimeoutSec 2
      if ($h.StatusCode -eq 200) { $ready = $true; break }
    } catch { }
    Start-Sleep -Seconds 1
  }
  if (-not $ready) { throw 'llama-server did not become healthy within 240 s' }
  Write-Host 'server is healthy'

  # the API key is enforced
  $noKey = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/infill" -Method Post -Body '{}' -ContentType 'application/json' -SkipHttpErrorCheck -UseBasicParsing
  if ($noKey.StatusCode -ne 401) { throw "a request without the API key must be refused (401), got $($noKey.StatusCode)" }

  # fill-in-the-middle
  $body = @{ input_prefix = "public int Add(int a, int b)`n{`n    return "; input_suffix = "`n}`n"; n_predict = 16; temperature = 0; stream = $false } | ConvertTo-Json -Compress
  $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/infill" -Method Post -Body $body -ContentType 'application/json' -Headers @{ Authorization = "Bearer $key" } -TimeoutSec 120
  Write-Host "infill answered: [$($r.content)]"
  if ([string]::IsNullOrWhiteSpace($r.content)) { throw '/infill returned an empty completion' }
  if ($r.content -notmatch 'a\s*\+\s*b') { throw "unexpected completion: $($r.content)" }
}
finally {
  if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force }
  if (Test-Path $log) { Get-Content $log -Tail 20 | ForEach-Object { Write-Host "server: $_" } }
  if (Test-Path $err) { Get-Content $err -Tail 20 | ForEach-Object { Write-Host "server(err): $_" } }
}
Start-Sleep -Seconds 1
if (-not $proc.HasExited) { throw 'llama-server is still running after Stop-Process' }
Write-Host 'AI engine smoke test passed'
