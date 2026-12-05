# Panel drag + cursor reset verification.
#
# The companion is DPI-AWARE, so this script declares PMv2 first and then uses
# PHYSICAL screen pixels throughout. ASCII only (PowerShell 5.1 reads script
# files with the ANSI code page).
param(
  [string]$Shot = 'drag'
)

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class QaDrag {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public static void Move(int x, int y) { SetCursorPos(x, y); }
  public static void Down() { mouse_event(0x0002, 0, 0, 0, IntPtr.Zero); }
  public static void Up() { mouse_event(0x0004, 0, 0, 0, IntPtr.Zero); }
  public static void DragBy(int fromX, int fromY, int toX, int toY) {
    SetCursorPos(fromX, fromY);
    System.Threading.Thread.Sleep(220);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(180);
    int steps = 14;
    for (int i = 1; i <= steps; i++) {
      SetCursorPos(fromX + (toX - fromX) * i / steps, fromY + (toY - fromY) * i / steps);
      System.Threading.Thread.Sleep(35);
    }
    System.Threading.Thread.Sleep(180);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
}
"@
[QaDrag]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $env:TEMP "qa-hover"
New-Item -ItemType Directory -Force -Path $out | Out-Null

# DSH install dir: DSH_APP_DIR if set, otherwise the common default.
$dshHome = if ($env:DSH_APP_DIR) { $env:DSH_APP_DIR } else { 'D:\DSH' }

$job = Start-Job -ScriptBlock {
  param($r, $dshHome)
  $env:ELECTRON_RUN_AS_NODE = '1'
  $env:DSH_QA_HOST_ENTRY = "$dshHome\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js"
  $env:DSH_QA_SELFTEST = '1'
  $env:DSH_QA_LIFETIME_MS = '24000'
  Set-Location $r
  & "$dshHome\DeepSeek Harness.exe" "companion\devhost.mjs" 2>&1 | Out-File (Join-Path $env:TEMP 'qa-drag.log') -Encoding UTF8
} -ArgumentList $root, $dshHome

function Snap([string]$name) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'screenshot.ps1') (Join-Path $out "$name.png") | Out-Null
}
function Px([string]$file, [int]$x, [int]$y) {
  $b = [System.Drawing.Bitmap]::FromFile((Join-Path $out "$file.png"))
  $c = $b.GetPixel($x, $y)
  $b.Dispose()
  return ('({0},{1},{2})' -f $c.R, $c.G, $c.B)
}

Start-Sleep -Milliseconds 5200
Snap 'before-drag'

# Drag the panel by its header: (500,315) -> (700,470)
[QaDrag]::DragBy(500, 315, 700, 470)
Start-Sleep -Milliseconds 700
Snap 'after-drag'

# Move onto a button, then off it, to check the cursor resets
[QaDrag]::Move(712, 690)
Start-Sleep -Milliseconds 400
[QaDrag]::Move(400, 250)
Start-Sleep -Milliseconds 400
Snap 'cursor-reset'

Wait-Job $job -Timeout 40 | Out-Null
Get-Job | Remove-Job -Force -ErrorAction SilentlyContinue
Get-Content (Join-Path $env:TEMP 'qa-drag.log') -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern 'pointer down|hidden|shown' | Select-Object -First 6

Write-Output '--- before drag: panel top-left area ---'
Write-Output ("old header (320,300) : " + (Px 'before-drag' 320 300))
Write-Output ("new header (520,450) : " + (Px 'before-drag' 520 450))
Write-Output '--- after drag (expected +200,+155) ---'
Write-Output ("old header (320,300) : " + (Px 'after-drag' 320 300))
Write-Output ("new header (520,450) : " + (Px 'after-drag' 520 450))
