# Verify scrollbar / wheel / resize on the installed plugin.
# The panel sits at the bottom-right of the work area for a text-only trigger.
# Companion is DPI-AWARE -> PMv2 + physical pixels. ASCII only.
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class QaScroll {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string cls, string title);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public static IntPtr Panel() { return FindWindowW("DshQuickAskPanel", null); }
  public static void WheelDown(int times) {
    for (int i = 0; i < times; i++) {
      // WM_MOUSEWHEEL, delta -120 in the high word
      IntPtr w = (IntPtr)(-7864320); // 0xFF880000 as a signed 32-bit pattern
      PostMessageW(Panel(), 0x020A, w, IntPtr.Zero);
      System.Threading.Thread.Sleep(120);
    }
  }
  public static void DragEdge(int x1, int y1, int x2, int y2) {
    SetCursorPos(x1, y1);
    System.Threading.Thread.Sleep(260);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(200);
    int steps = 16;
    for (int i = 1; i <= steps; i++) {
      SetCursorPos(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);
      System.Threading.Thread.Sleep(35);
    }
    System.Threading.Thread.Sleep(250);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
}
"@
[QaScroll]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$root = Split-Path -Parent $PSScriptRoot
function Snap([string]$name) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'screenshot.ps1') (Join-Path $env:TEMP "$name.png") | Out-Null
}

# ask for something with a long answer so the panel overflows
$prompt = 'Angular momentum conservation: definition, the formula, three typical applications, and its relation to Noether theorem. Explain point by point in detail.'
Set-Content -Path (Join-Path $env:TEMP 'dsh-quick-ask-ask.txt') -Value $prompt -Encoding ASCII
Write-Output 'triggered; waiting for the answer...'
Start-Sleep -Milliseconds 30000
Snap 'qa-scroll-1-top'

$panel = [QaScroll]::Panel()
Write-Output ('panel hwnd: ' + $panel)
if ($panel -eq [IntPtr]::Zero) { Write-Output 'ABORT: no panel'; exit 1 }

[QaScroll]::WheelDown(4)
Start-Sleep -Milliseconds 700
Snap 'qa-scroll-2-wheel'

# drag the right edge inward by 140px to shrink the panel
[QaScroll]::DragEdge(1892, 780, 1752, 780)
Start-Sleep -Milliseconds 900
Snap 'qa-scroll-3-resized'

# drag the bottom edge upward by 120px
[QaScroll]::DragEdge(1600, 993, 1600, 873)
Start-Sleep -Milliseconds 900
Snap 'qa-scroll-4-resized2'
Write-Output 'done'
