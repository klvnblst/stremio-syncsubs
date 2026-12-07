param(
  [string]$ShortcutName = 'Stremio SyncSubs'
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktop ($ShortcutName + '.lnk')

$stremioCandidates = @(
  (Join-Path $env:LOCALAPPDATA 'Programs\Stremio\stremio-shell-ng.exe'),
  (Join-Path $env:LOCALAPPDATA 'Programs\LNV\Stremio-4\stremio.exe')
)
$stremioExe = $stremioCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($shortcutPath)
$link.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$link.Arguments = '"' + (Join-Path $root 'scripts\launch.vbs') + '"'
$link.WorkingDirectory = $root
if ($stremioExe) {
  $link.IconLocation = $stremioExe + ',0'
}
$link.Description = 'Launch Stremio with automatic subtitle synchronization (SyncSubs)'
$link.Save()

$readback = $shell.CreateShortcut($shortcutPath)
[pscustomobject]@{
  Path      = $shortcutPath
  Target    = $readback.TargetPath
  Arguments = $readback.Arguments
  Icon      = $readback.IconLocation
} | ConvertTo-Json
