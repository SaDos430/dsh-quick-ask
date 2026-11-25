# Verify that a resize keeps tracking after the cursor leaves the window.
# Companion is DPI-AWARE -> PMv2 + physical pixels. ASCII only.
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class QaCap {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public static void DragFar(int x1, int y1, int x2, int y2) {
    SetCursorPos(x1, y1);
    System.Threading.Thread.Sleep(320);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(240);
    int steps = 26;
    for (int i = 1; i <= steps; i++) {
      SetCursorPos(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);
      System.Threading.Thread.Sleep(35);
    }
    System.Threading.Thread.Sleep(260);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
}
"@
[QaCap]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$root = Split-Path -Parent $PSScriptRoot
$prompt = 'List ten short bullet points about angular momentum. Chinese output.'
Set-Content -Path (Join-Path $env:TEMP 'dsh-quick-ask-ask.txt') -Value $prompt -Encoding ASCII
Write-Output 'triggered'
Start-Sleep -Milliseconds 26000

$log = Join-Path $env:TEMP 'dsh-quick-ask-companion.log'
Remove-Item $log -ErrorAction SilentlyContinue

# The panel sits at the bottom-right (1321,571) 575x425 for a text-only trigger.
# Grab the right edge and drag it far LEFT, well past the window's left border.
Write-Output 'drag right edge leftward, out of the window: 1890 -> 1200'
[QaCap]::DragFar(1890, 700, 1200, 700)
Start-Sleep -Milliseconds 800
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'screenshot.ps1') (Join-Path $env:TEMP 'qa-cap-1.png') | Out-Null

Write-Output '--- resize log ---'
Get-Content $log -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern 'panel down|resize ->|cancelled|released' | Select-Object -First 4
Get-Content $log -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern 'resize ->' | Select-Object -Last 2
