# Pilot monitors, Windows: the monitor list and a capture of one rectangle of the desktop.
# Run by src/platform/monitors.js as: powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File monitors-win.ps1 <op> <base64 JSON>
# The arguments are data: base64 of UTF-8 JSON, never code. Prints one JSON object (UTF-8).
# Ops: list | grab {x, y, w, h, outW, outH, quality, file}. All coordinates are physical pixels of the whole desktop.
param([string]$Op = '', [string]$Args64 = '')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

function Out($o) { [Console]::Out.Write(($o | ConvertTo-Json -Compress -Depth 5)) }

try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class PilotDpi {
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int x; public int y; }
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(PT p, uint flags);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr m, int type, out uint x, out uint y);
  // Per-monitor aware v2 first (Windows 10 1703), else system aware: bounds and captures are then physical pixels.
  public static void Aware() {
    try { if (SetProcessDpiAwarenessContext((IntPtr)(-4))) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }
  public static uint Dpi(int x, int y) {
    try { uint dx, dy; if (GetDpiForMonitor(MonitorFromPoint(new PT { x = x, y = y }, 2), 0, out dx, out dy) == 0) return dx; } catch {}
    return 96;
  }
}
'@
  [PilotDpi]::Aware()
} catch {
  Out @{ ok = $false; code = 'missing'; error = 'Windows Forms is not available.' }
  exit 0
}

try {
  $a = @{}
  if ($Args64) { $a = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Args64)) | ConvertFrom-Json }
  if ($Op -eq 'list') {
    $mons = @()
    foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
      $b = $s.Bounds
      $dpi = [PilotDpi]::Dpi($b.X + [int]($b.Width / 2), $b.Y + [int]($b.Height / 2))
      $mons += [ordered]@{ name = ($s.DeviceName -replace '^\\\\\.\\', ''); x = $b.X; y = $b.Y; w = $b.Width; h = $b.Height; scale = [math]::Round($dpi / 96, 2); primary = $s.Primary }
    }
    Out ([ordered]@{ ok = $true; monitors = $mons })
    exit 0
  }
  if ($Op -eq 'grab') {
    $bmp = New-Object System.Drawing.Bitmap ([int]$a.w), ([int]$a.h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen([int]$a.x, [int]$a.y, 0, 0, $bmp.Size)
    $g.Dispose()
    $img = $bmp
    if ([int]$a.outW -ne [int]$a.w -or [int]$a.outH -ne [int]$a.h) {
      $img = New-Object System.Drawing.Bitmap ([int]$a.outW), ([int]$a.outH)
      $g = [System.Drawing.Graphics]::FromImage($img)
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.DrawImage($bmp, 0, 0, [int]$a.outW, [int]$a.outH)
      $g.Dispose()
      $bmp.Dispose()
    }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $p = New-Object System.Drawing.Imaging.EncoderParameters 1
    $p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]$a.quality)
    $img.Save([string]$a.file, $codec, $p)
    $img.Dispose()
    Out @{ ok = $true }
    exit 0
  }
  Out @{ ok = $false; code = 'bad'; error = 'Unknown op.' }
} catch {
  $m = $_.Exception.Message; if ($m.Length -gt 200) { $m = $m.Substring(0, 200) }
  Out @{ ok = $false; code = 'failed'; error = $m }
}
