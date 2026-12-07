$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRt($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}

function Get-PreferredTagsForSpec([string]$LangSpec) {
  $spec = ([string]$LangSpec).Trim().ToLowerInvariant()
  if (-not $spec) {
    return @('zh-Hans-CN', 'zh-Hans', 'zh-CN', 'zh-Hant-TW', 'zh-Hant', 'en-US', 'en')
  }
  $parts = @($spec -split '\+' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  # Windows WinRT CJK OcrEngine natively recognizes both CJK and Latin/English characters.
  # Allow CJK+English bilingual pairs (e.g. chi_sim+eng); reject other multi-language combos.
  $single = ''
  if ($parts.Count -eq 1) {
    $single = $parts[0]
  } elseif ($parts.Count -eq 2) {
    $nonEng = @($parts | Where-Object { $_ -ne 'eng' -and $_ -notlike 'en*' })
    if ($nonEng.Count -eq 1 -and $nonEng[0] -in @('chi_sim', 'zh-hans', 'zh-cn', 'chi_tra', 'zh-hant', 'zh-tw', 'zh-hk', 'jpn', 'ja', 'kor', 'ko')) {
      $single = $nonEng[0]
    } else {
      return @()
    }
  } else {
    return @()
  }
  if ($single -eq 'chi_sim' -or $single -eq 'zh-hans' -or $single -eq 'zh-cn') {
    return @('zh-Hans-CN', 'zh-Hans', 'zh-CN')
  }
  if ($single -eq 'chi_tra' -or $single -eq 'zh-hant' -or $single -eq 'zh-tw' -or $single -eq 'zh-hk') {
    return @('zh-Hant-TW', 'zh-Hant-HK', 'zh-Hant', 'zh-TW', 'zh-HK')
  }
  if ($single -eq 'jpn' -or $single -eq 'ja') {
    return @('ja-JP', 'ja')
  }
  if ($single -eq 'kor' -or $single -eq 'ko') {
    return @('ko-KR', 'ko')
  }
  if ($single -eq 'eng' -or $single -like 'en*') {
    return @('en-US', 'en-GB', 'en')
  }
  return @($single)
}

function Select-OcrEngine([string]$LangSpec, [bool]$AllowFallback = $false) {
  $available = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages)
  if ($available.Count -eq 0) { return $null }
  $candidates = @(Get-PreferredTagsForSpec $LangSpec)
  foreach ($tag in $candidates) {
    $match = $available | Where-Object {
      $_.LanguageTag -ieq $tag -or $_.LanguageTag.StartsWith($tag + '-', [System.StringComparison]::OrdinalIgnoreCase) -or $_.LanguageTag.StartsWith($tag, [System.StringComparison]::OrdinalIgnoreCase)
    } | Select-Object -First 1
    if ($match) {
      $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($match)
      if ($eng) { return $eng }
    }
  }
  if (-not $AllowFallback) { return $null }
  $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($eng) { return $eng }
  return [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($available[0])
}

function Prepare-OcrImage([string]$SourcePath) {
  $srcBmp = [System.Drawing.Bitmap]::FromFile($SourcePath)
  try {
    $w = $srcBmp.Width
    $h = $srcBmp.Height
    if ($w -lt 1 -or $h -lt 1) { return $null }

    # Upscale low-DPI / small screen crops so small faint UI fonts (10-16px, e.g. chat nicknames)
    # become crisp 30-42px characters without exceeding WinRT bitmap limits.
    $scale = 1.0
    $maxDim = [Math]::Max($w, $h)
    $minDim = [Math]::Min($w, $h)
    if ($minDim -lt 140 -and $maxDim * 3 -le 3000) {
      $scale = 3.0
    } elseif ($maxDim -lt 1500) {
      $scale = [Math]::Min(2.5, [Math]::Floor((2600.0 / [Math]::Max(1, $maxDim)) * 2) / 2)
      if ($scale -lt 2.0 -and $maxDim * 2 -le 3000) { $scale = 2.0 }
      if ($scale -lt 1.0) { $scale = 1.0 }
    }

    $pad = 24
    $outW = [int][Math]::Max(1, [Math]::Round($w * $scale)) + ($pad * 2)
    $outH = [int][Math]::Max(1, [Math]::Round($h * $scale)) + ($pad * 2)

    # Sample border pixels so dark-mode and light-mode crops both get a seamless margin color.
    $c1 = $srcBmp.GetPixel(0, 0)
    $c2 = $srcBmp.GetPixel($w - 1, 0)
    $c3 = $srcBmp.GetPixel(0, $h - 1)
    $c4 = $srcBmp.GetPixel($w - 1, $h - 1)
    $bgR = [int](($c1.R + $c2.R + $c3.R + $c4.R) / 4)
    $bgG = [int](($c1.G + $c2.G + $c3.G + $c4.G) / 4)
    $bgB = [int](($c1.B + $c2.B + $c3.B + $c4.B) / 4)
    $bgColor = [System.Drawing.Color]::FromArgb(255, $bgR, $bgG, $bgB)

    $dest = New-Object System.Drawing.Bitmap($outW, $outH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
      $g = [System.Drawing.Graphics]::FromImage($dest)
      $imgAttr = New-Object System.Drawing.Imaging.ImageAttributes
      try {
        $imgAttr.SetWrapMode([System.Drawing.Drawing2D.WrapMode]::TileFlipXY)
        $g.Clear($bgColor)
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $drawW = $outW - ($pad * 2)
        $drawH = $outH - ($pad * 2)
        $g.DrawImage($srcBmp, (New-Object System.Drawing.Rectangle($pad, $pad, $drawW, $drawH)), 0, 0, $w, $h, [System.Drawing.GraphicsUnit]::Pixel, $imgAttr)
      } finally {
        $imgAttr.Dispose()
        $g.Dispose()
      }
      $tmpDir = if ($env:SUIRA_OCR_TMPDIR -and (Test-Path -LiteralPath $env:SUIRA_OCR_TMPDIR)) { $env:SUIRA_OCR_TMPDIR } else { [System.IO.Path]::GetTempPath() }
      $tmpPath = [System.IO.Path]::Combine($tmpDir, "suira-winocr-$([Guid]::NewGuid().ToString('N')).png")
      $dest.Save($tmpPath, [System.Drawing.Imaging.ImageFormat]::Png)
      return [PSCustomObject]@{ Path = $tmpPath; Scale = $scale; Pad = $pad; OrigW = $w; OrigH = $h }
    } finally {
      $dest.Dispose()
    }
  } finally {
    $srcBmp.Dispose()
  }
}

$engineCache = @{}
$defaultEngine = Select-OcrEngine '' $true
if ($null -eq $defaultEngine) {
  [Console]::Out.WriteLine('{"ready":false,"error":"no-winrt-ocr-language"}')
  [Console]::Out.Flush()
  exit 2
}
$engineCache[''] = $defaultEngine
$engineCache[$defaultEngine.RecognizerLanguage.LanguageTag.ToLowerInvariant()] = $defaultEngine
$availableTags = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
$readyPayload = @{ ready = $true; language = $defaultEngine.RecognizerLanguage.LanguageTag; languages = $availableTags } | ConvertTo-Json -Compress
[Console]::Out.WriteLine($readyPayload)
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq 'quit') { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }

  $reqId = ''
  $tmpFile = $null
  try {
    $req = $line | ConvertFrom-Json
    $reqId = [string]$req.id
    $filePath = [string]$req.path
    $langSpec = if ($req.PSObject.Properties['langs'] -and $null -ne $req.langs) { ([string]$req.langs).Trim() } else { '' }
    if (-not $filePath -or -not (Test-Path -LiteralPath $filePath)) {
      throw 'file-not-found'
    }
    $langKey = $langSpec.ToLowerInvariant()
    if ($engineCache.ContainsKey($langKey)) {
      $eng = $engineCache[$langKey]
    } else {
      $eng = Select-OcrEngine $langSpec $false
      if ($null -eq $eng) {
        throw "language-unavailable:$langSpec"
      }
      $engineCache[$langKey] = $eng
    }
    $prep = Prepare-OcrImage $filePath
    $tmpFile = if ($prep) { $prep.Path } else { $null }
    $targetPath = if ($tmpFile) { $tmpFile } else { $filePath }
    $prepScale = if ($prep) { [double]$prep.Scale } else { 1.0 }
    $prepPad = if ($prep) { [double]$prep.Pad } else { 0.0 }
    $origW = if ($prep) { [double]$prep.OrigW } else { 1.0 }
    $origH = if ($prep) { [double]$prep.OrigH } else { 1.0 }

    $storageFile = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($targetPath)) ([Windows.Storage.StorageFile])
    $stream = Await-WinRt ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    try {
      $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $softwareBitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      try {
        if (-not $prep) {
          $origW = [Math]::Max(1.0, [double]$softwareBitmap.PixelWidth)
          $origH = [Math]::Max(1.0, [double]$softwareBitmap.PixelHeight)
        }
        $ocrResult = Await-WinRt ($eng.RecognizeAsync($softwareBitmap)) ([Windows.Media.Ocr.OcrResult])
        $lineItems = @()
        foreach ($ocrLine in $ocrResult.Lines) {
          $minX = [double]::PositiveInfinity
          $maxX = [double]::NegativeInfinity
          $minY = [double]::PositiveInfinity
          $maxY = [double]::NegativeInfinity
          $wordItems = foreach ($word in $ocrLine.Words) {
            $r = $word.BoundingRect
            [PSCustomObject]@{ Text = [string]$word.Text; X = $r.X; Y = $r.Y; Right = $r.X + $r.Width; Bottom = $r.Y + $r.Height }
            if ($r.X -lt $minX) { $minX = $r.X }
            if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
            if ($r.Y -lt $minY) { $minY = $r.Y }
            if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
          }
          if ([double]::IsInfinity($minX)) { $minX = 0; $maxX = 0; $minY = 0; $maxY = 0 }
          $lineItems += [PSCustomObject]@{
            Words = @($wordItems)
            Text = [string]$ocrLine.Text
            X = $minX
            Right = $maxX
            Top = $minY
            Bottom = $maxY
            Height = [Math]::Max(1.0, $maxY - $minY)
            MidY = ($minY + $maxY) / 2.0
          }
        }
        $sorted = @($lineItems | Sort-Object -Property Top, X)
        $rows = @()
        foreach ($item in $sorted) {
          $placed = $false
          for ($ri = $rows.Count - 1; $ri -ge 0; $ri--) {
            $row = $rows[$ri]
            $tol = [Math]::Max($row.Height, $item.Height) * 0.52
            if ([Math]::Abs($item.MidY - $row.MidY) -le $tol) {
              $row.Items += $item
              $placed = $true
              break
            }
          }
          if (-not $placed) {
            $rows += [PSCustomObject]@{ MidY = $item.MidY; Height = $item.Height; Items = @($item) }
          }
        }
        $linesOut = @()
        $boxesOut = @()
        foreach ($row in $rows) {
          $ordered = @($row.Items | Sort-Object -Property X)
          $parts = @($ordered | ForEach-Object { $_.Text.Trim() } | Where-Object { $_ })
          if ($parts.Count -gt 0) {
            $joined = ($parts -join ' ')
            $linesOut += $joined
            $rx1 = ($ordered | Measure-Object -Property X -Minimum).Minimum
            $rx2 = ($ordered | Measure-Object -Property Right -Maximum).Maximum
            $ry1 = ($ordered | Measure-Object -Property Top -Minimum).Minimum
            $ry2 = ($ordered | Measure-Object -Property Bottom -Maximum).Maximum
            $nx = [Math]::Max(0.0, [Math]::Min(1.0, (($rx1 - $prepPad) / $prepScale) / $origW))
            $ny = [Math]::Max(0.0, [Math]::Min(1.0, (($ry1 - $prepPad) / $prepScale) / $origH))
            $nx2 = [Math]::Max(0.0, [Math]::Min(1.0, (($rx2 - $prepPad) / $prepScale) / $origW))
            $ny2 = [Math]::Max(0.0, [Math]::Min(1.0, (($ry2 - $prepPad) / $prepScale) / $origH))
            $wordsOut = foreach ($item in $ordered) {
              foreach ($word in $item.Words) {
                $wx = [Math]::Max(0.0, [Math]::Min(1.0, (($word.X - $prepPad) / $prepScale) / $origW))
                $wy = [Math]::Max(0.0, [Math]::Min(1.0, (($word.Y - $prepPad) / $prepScale) / $origH))
                $wx2 = [Math]::Max(0.0, [Math]::Min(1.0, (($word.Right - $prepPad) / $prepScale) / $origW))
                $wy2 = [Math]::Max(0.0, [Math]::Min(1.0, (($word.Bottom - $prepPad) / $prepScale) / $origH))
                @{ text = $word.Text; x = $wx; y = $wy; w = ($wx2 - $wx); h = ($wy2 - $wy) }
              }
            }
            $boxesOut += @{
              text = $joined
              words = @($wordsOut)
              x = [Math]::Round($nx, 5)
              y = [Math]::Round($ny, 5)
              w = [Math]::Round([Math]::Max(0.0, $nx2 - $nx), 5)
              h = [Math]::Round([Math]::Max(0.0, $ny2 - $ny), 5)
            }
          }
        }
        $resp = @{
          id = $reqId
          ok = $true
          text = ($linesOut -join "`n")
          lines = $linesOut
          boxes = $boxesOut
          language = $eng.RecognizerLanguage.LanguageTag
        } | ConvertTo-Json -Compress -Depth 5
        [Console]::Out.WriteLine($resp)
        [Console]::Out.Flush()
      } finally {
        $softwareBitmap.Dispose()
      }
    } finally {
      $stream.Dispose()
    }
  } catch {
    $errResp = @{
      id = $reqId
      ok = $false
      error = $_.Exception.Message
    } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($errResp)
    [Console]::Out.Flush()
  } finally {
    if ($tmpFile -and (Test-Path -LiteralPath $tmpFile)) {
      Remove-Item -LiteralPath $tmpFile -Force -ErrorAction SilentlyContinue
    }
  }
}
