# Hover / click verification for dsh-quick-ask.
#
# IMPORTANT: the companion process is DPI-AWARE (it sees physical pixels),
# while Windows PowerShell is DPI-UNAWARE by default (SetCursorPos would take
# DIP coordinates, i.e. physical / 1.25). This script declares PMv2 awareness
# first so every coordinate below is a PHYSICAL screen pixel, matching what the
# companion's GetCursorPos/UpdateLayeredWindow report.
#
# ASCII only: Windows PowerShell 5.1 reads script files with the ANSI code page,
# so a non-ASCII byte anywhere here would corrupt string literals and paths.
param(
  [ValidateSet('hover', 'click')] [string]$Mode = 'hover'
)

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class QaPointer {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public static void Move(int x, int y) { SetCursorPos(x, y); }
  public static void Click(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(180);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(140);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
}
"@
# -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
[QaPointer]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $env:TEMP "qa-hover"
New-Item -ItemType Directory -Force -Path $out | Out-Null

# DSH install dir: DSH_APP_DIR if set, otherwise the common default.
$dshHome = if ($env:DSH_APP_DIR) { $env:DSH_APP_DIR } else { 'D:\DSH' }

# Physical layout produced by the selftest fixture (see main.mjs):
#   toolbar at (570,290) 155x45
#   panel   at (300,292) 575x425
$toolbar = @{ X = 645; Y = 312 }
$copy    = @{ X = 712; Y = 690 }
$closeX  = @{ X = 853; Y = 315 }
$input   = @{ X = 400; Y = 690 }
$away    = @{ X = 80; Y = 980 }

$job = Start-Job -ScriptBlock {
  param($r, $dshHome)
  $env:ELECTRON_RUN_AS_NODE = '1'
  $env:DSH_QA_HOST_ENTRY = "$dshHome\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js"
  $env:DSH_QA_SELFTEST = '1'
  $env:DSH_QA_LIFETIME_MS = '26000'
  Set-Location $r
  & "$dshHome\DeepSeek Harness.exe" "companion\devhost.mjs" 2>&1 | Out-File (Join-Path $env:TEMP 'qa-verify.log') -Encoding UTF8
} -ArgumentList $root, $dshHome

function Shot([string]$name) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'screenshot.ps1') (Join-Path $out "$name.png") | Out-Null
}
function Px([string]$file, [int]$x, [int]$y) {
  $path = Join-Path $out "$file.png"
  if (-not (Test-Path $path)) { return 'MISSING' }
  $b = [System.Drawing.Bitmap]::FromFile($path)
  $c = $b.GetPixel($x, $y)
  $b.Dispose()
  return ('({0},{1},{2})' -f $c.R, $c.G, $c.B)
}

Start-Sleep -Milliseconds 3600
[QaPointer]::Move($toolbar.X, $toolbar.Y) | Out-Null
Start-Sleep -Milliseconds 600
Shot 'toolbar-hover'
if ($Mode -eq 'click') {
  [QaPointer]::Click($toolbar.X, $toolbar.Y)
  Start-Sleep -Milliseconds 900
} else {
  Start-Sleep -Milliseconds 1100
}

[QaPointer]::Move($copy.X, $copy.Y) | Out-Null
Start-Sleep -Milliseconds 500
Shot 'panel-copy'
[QaPointer]::Move($closeX.X, $closeX.Y) | Out-Null
Start-Sleep -Milliseconds 500
Shot 'panel-closex'
[QaPointer]::Move($input.X, $input.Y) | Out-Null
Start-Sleep -Milliseconds 500
Shot 'panel-input'
[QaPointer]::Move($away.X, $away.Y) | Out-Null
Start-Sleep -Milliseconds 500
Shot 'panel-none'

Wait-Job $job -Timeout 40 | Out-Null
Get-Job | Remove-Job -Force -ErrorAction SilentlyContinue
Get-Content (Join-Path $env:TEMP 'qa-verify.log') -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern 'hover|pointer down|hidden|shown' | Select-Object -First 8

Write-Output '--- pixel samples (physical) ---'
Write-Output ("toolbar inner   (600,312) : " + (Px 'toolbar-hover' 600 312))
Write-Output ("copy hovered    (700,690) : " + (Px 'panel-copy' 700 690))
Write-Output ("copy idle       (760,690) : " + (Px 'panel-copy' 760 690))
Write-Output ("closeX backdrop (845,315) : " + (Px 'panel-closex' 845 315))
Write-Output ("input hovered   (400,690) : " + (Px 'panel-input' 400 690))
Write-Output ("after leaving   (700,690) : " + (Px 'panel-none' 700 690))
