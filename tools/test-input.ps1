# Verify the follow-up input: type, send with Enter, and check the box clears.
# Companion is DPI-AWARE -> PMv2 + physical pixels. ASCII only.
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class QaInput {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string c, string t);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public static void Type(IntPtr h, string s) {
    foreach (char c in s) {
      PostMessageW(h, 0x0102, (IntPtr)c, IntPtr.Zero);   // WM_CHAR
      System.Threading.Thread.Sleep(25);
    }
  }
  public static void Enter(IntPtr h) {
    PostMessageW(h, 0x0100, (IntPtr)0x0D, IntPtr.Zero);   // WM_KEYDOWN VK_RETURN
    System.Threading.Thread.Sleep(80);
  }
  public static void Click(int x, int y) {
    SetCursorPos(x, y); System.Threading.Thread.Sleep(240);
    mouse_event(0x0002,0,0,0,IntPtr.Zero); System.Threading.Thread.Sleep(160);
    mouse_event(0x0004,0,0,0,IntPtr.Zero);
  }
}
"@
[QaInput]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$shot = Join-Path $PSScriptRoot 'screenshot.ps1'
$log = Join-Path $env:TEMP 'dsh-quick-ask-companion.log'

'Answer briefly.' | Set-Content -Path (Join-Path $env:TEMP 'dsh-quick-ask-ask.txt') -Encoding ASCII
Write-Output 'triggered; waiting for the panel...'
Start-Sleep -Milliseconds 15000

$panel = [QaInput]::FindWindowW('DshQuickAskPanel', $null)
Write-Output ('panel hwnd: ' + $panel)
if ($panel -eq [IntPtr]::Zero) { Write-Output 'ABORT: no panel'; exit 1 }

# click the follow-up input (client area, bottom left) to focus it
[QaInput]::Click(1330, 968)
Start-Sleep -Milliseconds 400
[QaInput]::Type($panel, 'What is a lever arm')
Start-Sleep -Milliseconds 600
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $shot (Join-Path $env:TEMP 'qa-input-1-typed.png') | Out-Null
Write-Output 'typed'

[QaInput]::Enter($panel)
Start-Sleep -Milliseconds 1200
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $shot (Join-Path $env:TEMP 'qa-input-2-sent.png') | Out-Null
Write-Output '--- companion log ---'
Get-Content $log -Encoding UTF8 -ErrorAction SilentlyContinue |
  Select-String -Pattern 'input focused|panel shown|released' | Select-Object -Last 4
