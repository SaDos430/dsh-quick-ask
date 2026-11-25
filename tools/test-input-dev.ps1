# Follow-up input test against the local dev harness (no DSH install involved).
# Companion is DPI-AWARE -> PMv2 + physical pixels. ASCII only.
param(
  [string]$Text = 'What is a lever arm'
)
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class QaIn {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string c, string t);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public static void Type(IntPtr h, string s) {
    foreach (char c in s) { PostMessageW(h, 0x0102, (IntPtr)c, IntPtr.Zero); System.Threading.Thread.Sleep(40); }
  }
  public static void Enter(IntPtr h) { PostMessageW(h, 0x0100, (IntPtr)0x0D, IntPtr.Zero); System.Threading.Thread.Sleep(120); }
  public static void Click(int x, int y) {
    SetCursorPos(x, y); System.Threading.Thread.Sleep(260);
    mouse_event(0x0002,0,0,0,IntPtr.Zero); System.Threading.Thread.Sleep(180);
    mouse_event(0x0004,0,0,0,IntPtr.Zero);
  }
}
"@
[QaIn]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null
$shot = Join-Path $PSScriptRoot 'screenshot.ps1'
$trigger = Join-Path $env:TEMP 'qa-dev-ask.txt'
$devLog = Join-Path $env:TEMP 'qa-dev-companion.log'

Remove-Item $trigger -ErrorAction SilentlyContinue
Set-Content -Path $trigger -Value 'Answer briefly.' -Encoding ASCII
Write-Output 'triggered'
Start-Sleep -Milliseconds 2500

$panel = [QaIn]::FindWindowW('DshQuickAskPanel', $null)
Write-Output ('panel hwnd: ' + $panel)
if ($panel -eq [IntPtr]::Zero) { Write-Output 'ABORT: no panel'; exit 1 }

# The input box is the leftmost box on the footer row; click near its middle.
[QaIn]::Click(1400, 968)
Start-Sleep -Milliseconds 500
[QaIn]::Type($panel, $Text)
Start-Sleep -Milliseconds 700
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $shot (Join-Path $env:TEMP 'dev-input-1.png') | Out-Null
Write-Output 'typed'

[QaIn]::Enter($panel)
Start-Sleep -Milliseconds 1500
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $shot (Join-Path $env:TEMP 'dev-input-2.png') | Out-Null
Write-Output 'entered'
Write-Output '--- dev companion log ---'
Get-Content $devLog -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern 'input focused|panel shown|trigger' | Select-Object -Last 6
