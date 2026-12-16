# Build the Windows runner icon (multi-size PNG-compressed .ico) from the
# shared macOS app icon PNGs. No external image tools are required.
param(
  [string]$SourceDir = (Join-Path $PSScriptRoot "..\macos\Runner\Assets.xcassets\AppIcon.appiconset"),
  [string]$OutFile = (Join-Path $PSScriptRoot "..\windows\runner\resources\app_icon.ico")
)

$ErrorActionPreference = "Stop"
$sizes = @(16, 32, 64, 128, 256)
$images = @()
foreach ($size in $sizes) {
  $path = Join-Path $SourceDir "app_icon_$size.png"
  if (-not (Test-Path -LiteralPath $path)) {
    throw "Missing app icon source $path"
  }
  $images += [pscustomobject]@{ Size = $size; Bytes = [IO.File]::ReadAllBytes($path) }
}

$stream = [IO.MemoryStream]::new()
$writer = [IO.BinaryWriter]::new($stream)
$writer.Write([uint16]0)               # reserved
$writer.Write([uint16]1)               # type: icon
$writer.Write([uint16]$images.Count)   # image count

$offset = 6 + (16 * $images.Count)
foreach ($image in $images) {
  $dimension = if ($image.Size -ge 256) { 0 } else { $image.Size }
  $writer.Write([byte]$dimension)      # width
  $writer.Write([byte]$dimension)      # height
  $writer.Write([byte]0)               # palette count
  $writer.Write([byte]0)               # reserved
  $writer.Write([uint16]1)             # color planes
  $writer.Write([uint16]32)            # bits per pixel
  $writer.Write([uint32]$image.Bytes.Length)
  $writer.Write([uint32]$offset)
  $offset += $image.Bytes.Length
}
foreach ($image in $images) {
  $writer.Write($image.Bytes)
}
$writer.Flush()
[IO.File]::WriteAllBytes($OutFile, $stream.ToArray())
$writer.Dispose()
$stream.Dispose()
Write-Host "Wrote $OutFile ($($images.Count) sizes)"
