# Deterministic input test: posts WM_CHAR / WM_KEYDOWN straight to the panel
# window (found by class name), so it does not depend on which window has focus.
# Companion is DPI-AWARE -> declare PMv2, use physical pixels. ASCII only.
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class QaPost {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string cls, string title);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public static void Click(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(200);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(150);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
}
"@
[QaPost]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$root = Split-Path -Parent $PSScriptRoot
$log = Join-Path $env:TEMP ("qa-post-" + (Get-Random) + ".log")

$job = Start-Job -ScriptBlock {
  param($r, $logPath)
  $env:ELECTRON_RUN_AS_NODE = '1'
  $env:DSH_QA_HOST_ENTRY = 'D:\DSH\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'
  $env:DSH_QA_SELFTEST = '1'
  $env:DSH_QA_LIFETIME_MS = '18000'
  Set-Location $r
  & "D:\DSH\DeepSeek Harness.exe" "companion\devhost.mjs" 2>&1 | Out-File $logPath -Encoding UTF8
} -ArgumentList $root, $log

Start-Sleep -Milliseconds 6000
$h = [QaPost]::FindWindowW('DshQuickAskPanel', $null)
Write-Output ("panel hwnd: " + $h)
if ($h -eq [IntPtr]::Zero) { Write-Output 'ABORT: panel window not found'; exit 1 }

# focus the follow-up box (also sets inputFocused)
[QaPost]::Click(400, 690) | Out-Null
Start-Sleep -Milliseconds 600

# type "abc" as character messages
foreach ($ch in @(0x61, 0x62, 0x63)) {
  [QaPost]::PostMessageW($h, 0x0102, [IntPtr]$ch, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 60
}
Start-Sleep -Milliseconds 300

# press Enter (WM_KEYDOWN VK_RETURN)
[QaPost]::PostMessageW($h, 0x0100, [IntPtr]0x0D, [IntPtr]::Zero) | Out-Null
Start-Sleep -Milliseconds 900

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'screenshot.ps1') (Join-Path $env:TEMP 'qa-typed.png') | Out-Null

Wait-Job $job -Timeout 40 | Out-Null
Get-Job | Remove-Job -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 400

Write-Output '--- questions seen by the host ---'
Get-Content $log -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern "question|input focused|window handler failed" | Select-Object -First 6
Write-Output ('--- log: ' + $log)
