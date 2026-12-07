param(
  [switch]$SkipShortcut
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

Write-Host '=== Stremio SyncSubs Setup ===' -ForegroundColor Cyan

# 1. Verify Node.js >= 22
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw 'Node.js (>= 22) is required. Install it from https://nodejs.org/ and re-run setup.'
}
$nodeVersion = (& $nodeCmd.Source -v).Trim()
$major = [int]($nodeVersion.TrimStart('v').Split('.')[0])
if ($major -lt 22) {
  throw "Node.js >= 22 is required (found $nodeVersion)."
}
Write-Host "[OK] Node.js $nodeVersion ($($nodeCmd.Source))" -ForegroundColor Green
Set-Content -Path (Join-Path $root 'node-path.txt') -Value $nodeCmd.Source -Encoding ascii

# 2. Verify Python and create isolated venv for ffsubsync
$pythonCmd = Get-Command python -ErrorAction SilentlyContinue
if (-not $pythonCmd) {
  $pythonCmd = Get-Command py -ErrorAction SilentlyContinue
}
if (-not $pythonCmd) {
  throw 'Python 3.10+ is required to install ffsubsync. Install Python and re-run setup.'
}

$venvDir = Join-Path $root 'tools\venv'
$venvPython = Join-Path $venvDir 'Scripts\python.exe'
if (-not (Test-Path $venvPython)) {
  Write-Host 'Creating local Python virtual environment in tools\venv ...'
  & $pythonCmd.Source -m venv $venvDir
}
Write-Host 'Installing ffsubsync into tools\venv ...'
& $venvPython -m pip install --upgrade pip
& $venvPython -m pip install -r (Join-Path $root 'requirements.txt')
Write-Host "[OK] Python aligner ready ($venvPython)" -ForegroundColor Green

# 3. Detect FFmpeg
$ffmpegDir = ''
$ffmpegCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
if ($ffmpegCmd) {
  $ffmpegDir = Split-Path -Parent $ffmpegCmd.Source
  Write-Host "[OK] FFmpeg found in PATH ($ffmpegDir)" -ForegroundColor Green
} else {
  $wingetRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  if (Test-Path $wingetRoot) {
    $found = Get-ChildItem -Path $wingetRoot -Filter 'ffmpeg.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) {
      $ffmpegDir = $found.DirectoryName
      Write-Host "[OK] FFmpeg detected in WinGet packages ($ffmpegDir)" -ForegroundColor Green
    }
  }
}
if (-not $ffmpegDir) {
  Write-Warning 'FFmpeg was not found automatically. Install FFmpeg (e.g. winget install Gyan.FFmpeg) and set ffmpegDir in companion.json if needed.'
}

# 4. Detect Stremio executable
$stremioExe = @(
  (Join-Path $env:LOCALAPPDATA 'Programs\Stremio\stremio-shell-ng.exe'),
  (Join-Path $env:LOCALAPPDATA 'Programs\LNV\Stremio-4\stremio.exe')
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($stremioExe) {
  Write-Host "[OK] Stremio found ($stremioExe)" -ForegroundColor Green
} else {
  Write-Warning 'Stremio desktop was not found in the default path. Set "stremio" in companion.json if installed elsewhere.'
}

# 5. Create companion.json if absent
$configPath = Join-Path $root 'companion.json'
if (-not (Test-Path $configPath)) {
  $example = Get-Content (Join-Path $root 'companion.example.json') -Raw | ConvertFrom-Json
  if ($stremioExe) { $example.stremio = $stremioExe -replace '\\', '/' }
  if ($ffmpegDir) { $example.ffmpegDir = $ffmpegDir -replace '\\', '/' }
  $example.python = $venvPython -replace '\\', '/'
  $json = $example | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText(
    $configPath,
    $json + [Environment]::NewLine,
    (New-Object System.Text.UTF8Encoding($false))
  )
  Write-Host '[OK] Created companion.json' -ForegroundColor Green
} else {
  Write-Host '[OK] Keeping existing companion.json' -ForegroundColor Yellow
}

# 6. Optional Desktop shortcut
if (-not $SkipShortcut) {
  & (Join-Path $PSScriptRoot 'create-shortcut.ps1') | Out-Null
  Write-Host '[OK] Desktop shortcut "Stremio SyncSubs" created' -ForegroundColor Green
  Write-Host 'Setup complete. Close Stremio completely and launch it via the "Stremio SyncSubs" shortcut on your Desktop or `npm start`.' -ForegroundColor Cyan
} else {
  Write-Host 'Setup complete (Desktop shortcut skipped). Close Stremio completely and run `npm start`, or run `powershell -ExecutionPolicy Bypass -File scripts/create-shortcut.ps1` to create the Desktop shortcut.' -ForegroundColor Cyan
}
