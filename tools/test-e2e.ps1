# End-to-end check against the REAL agent (plugin installed in the profile).
# Drag-selects text inside the DSH window itself (Chromium webview exposes UIA
# TextPattern, and it is the realistic target), clicks the capsule, then waits
# for the agent's answer.
# Companion is DPI-AWARE -> declare PMv2, physical pixels. ASCII only.
param(
  [int]$FromX = 650,
  [int]$FromY = 300,
  [int]$ToX = 1300,
  [int]$ToY = 380
)

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class QaE2EB {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static void Drag(int x1, int y1, int x2, int y2) {
    SetCursorPos(x1, y1);
    System.Threading.Thread.Sleep(280);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(200);
    int steps = 20;
    for (int i = 1; i <= steps; i++) {
      SetCursorPos(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);
      System.Threading.Thread.Sleep(30);
    }
    System.Threading.Thread.Sleep(250);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
  public static void Click(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(240);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(160);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
}
"@
[QaE2EB]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$dsh = Get-Process | Where-Object { $_.ProcessName -eq 'DeepSeek Harness' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($null -eq $dsh) { Write-Output 'ABORT: DSH window not found'; exit 1 }
Write-Output ('DSH hwnd: ' + $dsh.MainWindowHandle)
[QaE2EB]::SetForegroundWindow($dsh.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 900

[QaE2EB]::Drag($FromX, $FromY, $ToX, $ToY)
Start-Sleep -Milliseconds 1700
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'screenshot.ps1') (Join-Path $env:TEMP 'qa-e2e-1-capsule.png') | Out-Null
Write-Output 'state 1 captured (expect a capsule near the release point)'

$capX = $ToX + 87
$capY = $ToY + 32
[QaE2EB]::Click($capX, $capY)
Start-Sleep -Milliseconds 2500
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'screenshot.ps1') (Join-Path $env:TEMP 'qa-e2e-2-streaming.png') | Out-Null
Write-Output ('state 2 captured (clicked capsule at ' + $capX + ',' + $capY + ')')

Start-Sleep -Milliseconds 14000
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'screenshot.ps1') (Join-Path $env:TEMP 'qa-e2e-3-answer.png') | Out-Null
Write-Output 'state 3 captured (expect the real answer)'
