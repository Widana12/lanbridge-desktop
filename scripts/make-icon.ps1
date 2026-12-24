Add-Type -AssemblyName System.Drawing
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'build'
New-Item -ItemType Directory -Force -Path $out | Out-Null

function New-RoundedPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $path.AddArc($x, $y, $d, $d, 180, 90)
  $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  return $path
}

function Draw-Icon([int]$size, [string]$file, [bool]$withBackground) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $scale = $size / 108.0
  $g.ScaleTransform($scale, $scale)

  if ($withBackground) {
    $bg = New-RoundedPath 0 0 108 108 24
    $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#0B0F14'))
    $g.FillPath($bgBrush, $bg)
    $ring = New-Object System.Drawing.Pen([System.Drawing.ColorTranslator]::FromHtml('#223044'), 2.0)
    $g.DrawPath($ring, $bg)
    $ring.Dispose()
    $bgBrush.Dispose()
    $bg.Dispose()
  }

  function Draw-Arrow([string]$color, [float]$x1, [float]$x2, [float]$y, [float]$headX, [float]$headY1, [float]$headY2) {
    $pen = New-Object System.Drawing.Pen([System.Drawing.ColorTranslator]::FromHtml($color), 9.0)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $g.DrawLine($pen, $x1, $y, $x2, $y)
    $pts = [System.Drawing.PointF[]]@(
      (New-Object System.Drawing.PointF($headX, $headY1)),
      (New-Object System.Drawing.PointF($x2, $y)),
      (New-Object System.Drawing.PointF($headX, $headY2))
    )
    $g.DrawLines($pen, $pts)
    $pen.Dispose()
  }

  # Upper arrow pointing right (PC -> phone), lower arrow pointing left (phone -> PC).
  Draw-Arrow '#5B9DFF' 26 78 36 63 23 49
  Draw-Arrow '#3DDC97' 82 30 72 45 59 85

  $g.Dispose()
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

Draw-Icon 512 (Join-Path $out 'icon.png') $true
Draw-Icon 32 (Join-Path $out 'tray.png') $false
Write-Output ('icon: ' + (Join-Path $out 'icon.png'))
Write-Output ('tray: ' + (Join-Path $out 'tray.png'))
