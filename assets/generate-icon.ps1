Add-Type -AssemblyName System.Drawing
$assetDir = $PSScriptRoot
$bitmap = [System.Drawing.Bitmap]::new(1024, 1024, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.ScaleTransform(2, 2)

function New-AetherColor([string]$hex) { [System.Drawing.ColorTranslator]::FromHtml($hex) }
function Fill-AetherPolygon($points, [string]$color) {
    $vertices = [System.Drawing.PointF[]]@($points | ForEach-Object { [System.Drawing.PointF]::new($_[0], $_[1]) })
    $brush = [System.Drawing.SolidBrush]::new((New-AetherColor $color))
    $graphics.FillPolygon($brush, $vertices)
    $brush.Dispose()
}

$shape = [System.Drawing.Drawing2D.GraphicsPath]::new()
$shape.AddArc(20, 20, 200, 200, 180, 90)
$shape.AddArc(292, 20, 200, 200, 270, 90)
$shape.AddArc(292, 292, 200, 200, 0, 90)
$shape.AddArc(20, 292, 200, 200, 90, 90)
$shape.CloseFigure()
$background = [System.Drawing.Drawing2D.LinearGradientBrush]::new([System.Drawing.PointF]::new(40, 20), [System.Drawing.PointF]::new(460, 490), (New-AetherColor '#263344'), (New-AetherColor '#0b1018'))
$graphics.FillPath($background, $shape)
$border = [System.Drawing.Pen]::new((New-AetherColor '#35475b'), 4)
$graphics.DrawPath($border, $shape)
Fill-AetherPolygon @(@(79,385),@(210,115),@(283,115),@(432,385),@(346,385),@(249,198),@(159,385)) '#26d69b'
Fill-AetherPolygon @(@(188,310),@(303,310),@(334,367),@(160,367)) '#10b981'
Fill-AetherPolygon @(@(210,115),@(283,115),@(249,198)) '#a0ffdc'
Fill-AetherPolygon @(@(283,115),@(432,385),@(346,385),@(249,198)) '#0ca77d'
Fill-AetherPolygon @(@(188,310),@(303,310),@(315,334),@(177,334)) '#4cebb2'
$background.Dispose(); $border.Dispose(); $shape.Dispose(); $graphics.Dispose()

$pngSizes = @(16, 24, 32, 48, 64, 128, 256)
$images = @()
foreach ($size in ($pngSizes + @(512))) {
    $scaled = [System.Drawing.Bitmap]::new($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $canvas = [System.Drawing.Graphics]::FromImage($scaled)
    $canvas.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $canvas.DrawImage($bitmap, 0, 0, $size, $size)
    $stream = [System.IO.MemoryStream]::new()
    $scaled.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    if ($size -eq 512) { [System.IO.File]::WriteAllBytes((Join-Path $assetDir 'aether-icon.png'), $stream.ToArray()) }
    else { $images += ,@($size, $stream.ToArray()) }
    $stream.Dispose(); $canvas.Dispose(); $scaled.Dispose()
}
$bitmap.Dispose()

$file = [System.IO.File]::Create((Join-Path $assetDir 'aether-icon.ico'))
$writer = [System.IO.BinaryWriter]::new($file)
$writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]$images.Count)
$offset = 6 + 16 * $images.Count
foreach ($image in $images) {
    $dimension = if ($image[0] -eq 256) { 0 } else { $image[0] }
    $writer.Write([byte]$dimension); $writer.Write([byte]$dimension)
    $writer.Write([byte]0); $writer.Write([byte]0)
    $writer.Write([uint16]1); $writer.Write([uint16]32)
    $writer.Write([uint32]$image[1].Length); $writer.Write([uint32]$offset)
    $offset += $image[1].Length
}
foreach ($image in $images) { $writer.Write([byte[]]$image[1]) }
$writer.Dispose(); $file.Dispose()
