$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$branding = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../frontend/public/branding'))
$source = Join-Path $branding 'app-icon.png'
$target = Join-Path $branding 'app-icon.ico'
$image = [Drawing.Image]::FromFile($source)
$images = [Collections.Generic.List[byte[]]]::new()
$sizes = @(16,20,24,32,48,64,128,256)
try {
  # The shared artwork has a wide outer inset for macOS. Trim only extra
  # transparent canvas for Windows, leaving a safety margin at small sizes.
  $insetX = [int][Math]::Round($image.Width * 0.05)
  $insetY = [int][Math]::Round($image.Height * 0.05)
  $content = [Drawing.Rectangle]::new($insetX,$insetY,($image.Width - 2*$insetX),($image.Height - 2*$insetY))
  foreach ($size in $sizes) {
    $bitmap = [Drawing.Bitmap]::new($size,$size,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $stream = [IO.MemoryStream]::new()
    try {
      $graphics.Clear([Drawing.Color]::Transparent)
      $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $canvas = [Drawing.Rectangle]::new(0,0,$size,$size)
      $graphics.DrawImage($image,$canvas,$content,[Drawing.GraphicsUnit]::Pixel)
      $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
      $images.Add($stream.ToArray())
    } finally { $stream.Dispose(); $graphics.Dispose(); $bitmap.Dispose() }
  }
  $output = [IO.MemoryStream]::new()
  $writer = [IO.BinaryWriter]::new($output)
  try {
    $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]$sizes.Count)
    $offset = 6 + 16 * $sizes.Count
    for ($i=0; $i -lt $sizes.Count; $i++) {
      $dimension = if ($sizes[$i] -eq 256) { 0 } else { $sizes[$i] }
      $writer.Write([byte]$dimension); $writer.Write([byte]$dimension)
      $writer.Write([byte]0); $writer.Write([byte]0)
      $writer.Write([uint16]1); $writer.Write([uint16]32)
      $writer.Write([uint32]$images[$i].Length); $writer.Write([uint32]$offset)
      $offset += $images[$i].Length
    }
    foreach ($bytes in $images) { $writer.Write([byte[]]$bytes) }
    [IO.File]::WriteAllBytes($target,$output.ToArray())
  } finally { $writer.Dispose(); $output.Dispose() }
} finally { $image.Dispose() }
Write-Output ('Generated Anywhere Windows icon: ' + $target)
