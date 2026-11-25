# Capture the screen (full physical resolution).
#
# Declares PMv2 DPI awareness first: without it Windows virtualizes the screen
# and CopyFromScreen returns a 1536x864 image of a 1920x1080 display, cropping
# everything to the lower right. ASCII only (PowerShell 5.1 reads script files
# with the ANSI code page).
param(
  [string]$Out = "$env:TEMP\qa-shot.png",
  [int]$X = 0,
  [int]$Y = 0,
  [int]$W = 0,
  [int]$H = 0
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class QaShotDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}
"@
[QaShotDpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
if ($W -le 0) { $W = $bounds.Width }
if ($H -le 0) { $H = $bounds.Height }
$bmp = New-Object System.Drawing.Bitmap $W, $H
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$gfx.CopyFromScreen($X, $Y, 0, 0, (New-Object System.Drawing.Size $W, $H))
$gfx.Dispose()
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output $Out
