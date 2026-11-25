# Paste (Ctrl+V) into the follow-up box, then press Enter: the box must empty.
# Runs against the isolated dev harness. ASCII only.
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class QaPaste {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string c, string t);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public static void Click(int x, int y) {
    SetCursorPos(x, y); System.Threading.Thread.Sleep(260);
    mouse_event(0x0002,0,0,0,IntPtr.Zero); System.Threading.Thread.Sleep(180);
    mouse_event(0x0004,0,0,0,IntPtr.Zero);
  }
}
"@
[QaPaste]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null
$shot = Join-Path $PSScriptRoot 'screenshot.ps1'
$trigger = Join-Path $env:TEMP 'qa-dev-ask.txt'
$devLog = Join-Path $env:TEMP 'qa-dev-companion.log'

Remove-Item $trigger -ErrorAction SilentlyContinue
Set-Content -Path $trigger -Value 'Answer briefly.' -Encoding ASCII
Start-Sleep -Milliseconds 2500

$panel = [QaPaste]::FindWindowW('DshQuickAskPanel', $null)
Write-Output ('panel hwnd: ' + $panel)
if ($panel -eq [IntPtr]::Zero) { Write-Output 'ABORT: no panel'; exit 1 }

# put a long markdown text on the clipboard
$payload = '## MySQL is what' + (' ' * 40) + '**MySQL** is an open source relational database management system (RDBMS).'
Set-Clipboard -Value $payload
Start-Sleep -Milliseconds 300

[QaPaste]::Click(1400, 968)
Start-Sleep -Milliseconds 400
# Ctrl+V arrives as WM_CHAR 0x16
[QaPaste]::PostMessageW($panel, 0x0102, [IntPtr]0x16, [IntPtr]::Zero)
Start-Sleep -Milliseconds 700
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $shot (Join-Path $env:TEMP 'dev-paste-1.png') | Out-Null
Write-Output 'pasted'

[QaPaste]::PostMessageW($panel, 0x0100, [IntPtr]0x0D, [IntPtr]::Zero)
Start-Sleep -Milliseconds 1200
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $shot (Join-Path $env:TEMP 'dev-paste-2.png') | Out-Null
Write-Output '--- dev log ---'
Get-Content $devLog -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern 'input focused|panel shown' | Select-Object -Last 4
Write-Output '--- devhost ---'
Get-Content (Join-Path $env:TEMP 'devhost-out.log') -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern 'question|type:' | Select-Object -Last 6
