# Remove only known Suira development artifacts. Never clean the live user profile.
param(
  [switch]$Preview,
  [switch]$IncludeReleaseArtifacts,
  [switch]$IncludeObsoletePackages,
  [switch]$InstalledOnly,
  [switch]$IncludeLegacyRuntimes,
  [switch]$IncludeLegacyProbes
)
$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$processes = @(Get-CimInstance Win32_Process | Select-Object ExecutablePath, CommandLine)
$targets = [Collections.Generic.List[object]]::new()
$skipped = [Collections.Generic.List[string]]::new()

function Assert-Contained([string]$target, [string]$owner) {
  $absolute = [IO.Path]::GetFullPath($target).TrimEnd('\')
  $allowed = [IO.Path]::GetFullPath($owner).TrimEnd('\') + '\'
  if (-not $absolute.StartsWith($allowed, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing a target outside the named cleanup root: $absolute"
  }
  return $absolute
}

function Add-Target([string]$candidate, [string]$owner, [string]$group) {
  $absolute = Assert-Contained $candidate $owner
  if ($targets.Path -contains $absolute) { return }
  if (-not (Test-Path -LiteralPath $absolute)) { return }
  $item = Get-Item -LiteralPath $absolute -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { $skipped.Add("Link: $absolute"); return }
  foreach ($process in $processes) {
    if (($process.CommandLine -and $process.CommandLine.IndexOf($absolute, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
        ($process.ExecutablePath -and ($process.ExecutablePath.Equals($absolute, [StringComparison]::OrdinalIgnoreCase) -or
          $process.ExecutablePath.StartsWith($absolute + '\', [StringComparison]::OrdinalIgnoreCase)))) {
      $skipped.Add("In use: $absolute"); return
    }
  }
  if ($item.PSIsContainer) {
    $links = @(Get-ChildItem -LiteralPath $absolute -Recurse -Force -Attributes ReparsePoint -ErrorAction Stop)
    if ($links.Count) { $skipped.Add("Contains links: $absolute"); return }
    $bytes = (Get-ChildItem -LiteralPath $absolute -Recurse -Force -File | Measure-Object -Property Length -Sum).Sum
  } else { $bytes = $item.Length }
  $targets.Add([pscustomobject]@{ Path=$absolute; Root=$owner; Group=$group; Bytes=[long]$bytes; Directory=[bool]$item.PSIsContainer })
}

foreach ($name in @('stage40','stage39','stage38','stage37','stage36','stage35','stage34','stage33-assets','stage33-before','stage33-review','stage33-baseline-source','capture32-identity.cs','capture32-identity.exe','capture32-desktop-app.js','capture32-desktop-profile','capture32-verify-app.js','capture32-verify-profile','capture32-token.cs','capture32-token.exe','capture32-launcher.cs','capture32-launcher.exe','capture32-focus-host.cs','capture32-focus-host.exe','capture32-children-host.cs','capture32-children-host.exe','capture32-proof.json','capture32-debug-host.cs','capture32-debug-host.exe','capture32-app.js','capture32-english.html','capture32-profile','edge-profile','edge-profile2','mem','probe-app','probe-app2','udata-copy','udata-default','udata-test',
                    'launch-suira.cmd','run-app.cmd','run-app2.cmd','run-probe.cmd','release-edit.py','release-ui-edit.py','update-repo.py','repo-info.json','latest-release.json',
                    'cleanup-protected.json','installer-lifecycle-result.json','release-audit.json','coco-probe.js','coco-electron-probe.js',
                    'process-probe.exe','process-probe.nsi','process-probe.txt','context-guard-probe.exe','context-guard-probe.nsi',
                    'verified-18-uninstaller','build-runtime-path.txt','art-base.json',
                    'keycaps-production-light.png','keycaps-production-dark.png','keycaps-production-tools.png',
                    'native-frost-probe.js','native-frost-probe-app.js','native-frost-probe.png','native-frost-ready.json','native-frost-probe-profile',
                    'native-live-probe.js','native-live-probe-app.js','native-live-probe.png','native-live-probe-profile',
                    'native-glass-failure.png','native-minimal.png','replace-unpublished-24.js',
                    'video-review-27','inspect-panel-video.py','inspect-reveal27.js','refactor-document-menu27.py','replace-draft27.js',
                    'verify-installed-profile27.js','distribution-sync31','distribution-sync30','refine29.py','implement28.py','panel-native28.js','verify-installed-profile28.js')) {
  Add-Target (Join-Path $repoRoot ('.workbuddy\' + $name)) $repoRoot 'workspace-test-artifacts'
}
# A desktop-launched acceptance profile must live outside the low-integrity workspace.
# Trust only its exact test namespace directly under the current user's AppData.
$acceptanceShortcutName = (-join ([char[]]@(0x542f,0x52a8,0x968f,0x5e8f,0x9a8c,0x6536))) + '.lnk'
$acceptanceLocation = Join-Path $repoRoot '.workbuddy\capture32-desktop-location.json'
if (Test-Path -LiteralPath $acceptanceLocation) {
  try {
    $acceptanceRecord = Get-Content -LiteralPath $acceptanceLocation -Raw -Encoding UTF8 | ConvertFrom-Json
    $acceptanceProfile = [IO.Path]::GetFullPath([string]$acceptanceRecord.profile).TrimEnd('\')
    $acceptanceOwner = [IO.Path]::GetFullPath($env:APPDATA).TrimEnd('\')
    if ([IO.Path]::GetDirectoryName($acceptanceProfile) -ne $acceptanceOwner -or
        [IO.Path]::GetFileName($acceptanceProfile) -notmatch '^SuiraAcceptance-0\.2\.32-\d{13}$') {
      throw 'Unexpected acceptance profile path'
    }
    Add-Target $acceptanceProfile $acceptanceOwner 'desktop-acceptance-profile'
    # Keep the location record and entry shortcut while this profile is in use.
    if ($targets.Path -contains $acceptanceProfile -or -not (Test-Path -LiteralPath $acceptanceProfile)) {
      Add-Target $acceptanceLocation $repoRoot 'desktop-acceptance-metadata'
      Add-Target (Join-Path $repoRoot $acceptanceShortcutName) $repoRoot 'desktop-acceptance-shortcut'
    }
  } catch { $skipped.Add('Acceptance metadata preserved: ' + $_.Exception.Message) }
}

if (-not (Test-Path -LiteralPath $acceptanceLocation)) {
  Add-Target (Join-Path $repoRoot $acceptanceShortcutName) $repoRoot 'desktop-acceptance-shortcut'
}

if (Test-Path -LiteralPath (Join-Path $repoRoot '.workbuddy')) {
  Get-ChildItem -LiteralPath (Join-Path $repoRoot '.workbuddy') -File -Filter '*.log' | ForEach-Object {
    Add-Target $_.FullName $repoRoot 'workspace-logs'
  }
}
# Only verified, generated website chunks are disposable after a deployment.
$portalPublic = Join-Path $repoRoot 'pay-portal\public'
$chunkRoot = Join-Path $portalPublic '_installer'
$chunkManifest = Join-Path $portalPublic 'installer.json'
if ((Test-Path -LiteralPath $chunkRoot -PathType Container) -and
    (Test-Path -LiteralPath $chunkManifest -PathType Leaf) -and
    -not ($processes | Where-Object { $_.CommandLine -match 'wrangler(\.js)?\s+(?:deploy|dev|versions)|prepare-download\.mjs|test-installer\.mjs' }) -and
    -not (@((Split-Path -Parent $portalPublic), $portalPublic, $chunkRoot, $chunkManifest) | Where-Object {
      (Get-Item -LiteralPath $_ -Force).Attributes -band [IO.FileAttributes]::ReparsePoint
    })) {
  $chunkList = Get-Content -Raw -LiteralPath $chunkManifest | ConvertFrom-Json
  foreach ($hash in $chunkList.blocks) {
    if ($hash -cnotmatch '^[A-F0-9]{64}$') { continue }
    $chunk = Join-Path $chunkRoot ($hash + '.bin')
    if (-not (Test-Path -LiteralPath $chunk -PathType Leaf) -or
        ((Get-Item -LiteralPath $chunk -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    $algorithm = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($chunk)
    try { $actual = [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '') }
    finally { $stream.Dispose(); $algorithm.Dispose() }
    if ($actual -eq $hash) {
      Add-Target $chunk $chunkRoot 'website-installer-chunks'
    }
  }
}
$verificationReports = Join-Path $repoRoot '.workbuddy\verification-reports'
if ((Test-Path -LiteralPath $verificationReports -PathType Container) -and
    -not ((Get-Item -LiteralPath (Split-Path -Parent $verificationReports) -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -and
    -not ((Get-Item -LiteralPath $verificationReports -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  Get-ChildItem -LiteralPath $verificationReports -File -Attributes !ReparsePoint | Where-Object {
    $_.Name -match '^(?:hints-\d+\.\d+\.\d+-verification|(?:new-tools|trail|ui-fixes)-\d+\.\d+\.\d+)\.json$'
  } | ForEach-Object { Add-Target $_.FullName $repoRoot 'workspace-verification-reports' }
}
foreach ($relative in @('tools\.panel-shot','.udata\panel-review','.udata\island-hidden-review','debug.log','.workbuddy\long-frame-0.png','.workbuddy\long-frame-70.png')) {
  Add-Target (Join-Path $repoRoot $relative) $repoRoot 'workspace-test-cache'
}
Get-ChildItem -LiteralPath (Join-Path $repoRoot 'src') -File -Filter '__fx_*' | ForEach-Object {
  Add-Target $_.FullName $repoRoot 'render-test-fixtures'
}

# These names are created only by this repository's regression and benchmark tools.
# In particular, suira-input (the running input helper) is intentionally excluded.
$testDirectoryPattern = '^suira-(?:(?:clipboardbar|island|notes|island-wake|latency|record-writer|recorder-live|recorder-check|capture-bench|doc-shots|bindings|workspace(?:-ui-fixes)?|ui-polish|image-editor|long-capture|shared-chrome|confirm|shortcut|overlay)-[A-Za-z0-9]+|panel-\d+|core-e2e-\d+|ocr-probe-\d+|clipboardbar-shots|island-shots|probe)$'
Get-ChildItem -LiteralPath $tempRoot -Directory -Filter 'suira-*' | Where-Object { $_.Name -match $testDirectoryPattern } | ForEach-Object {
  Add-Target $_.FullName $tempRoot 'temporary-test-packages'
}
# Isolated installer checks and prepackaged output for 0.2.89.
Add-Target (Join-Path $tempRoot 'suira-0289-nsis-check') $tempRoot 'installer-test-fixtures'
# Installer probes create only synthetic files here. Match their exact namespace,
# retaining the real installation, application profile and reusable Electron runtime.
foreach ($name in @('suira-installer-probe-561cfcfa6a95','suira-installer-probe-be53b72981f3')) {
  Add-Target (Join-Path $tempRoot ('Low\' + $name)) $tempRoot 'installer-test-fixtures'
}
Add-Target (Join-Path $tempRoot 'suira-workspace-buildruntime-a7658f29af61474aa39e9d67a8bc0fee') $tempRoot 'obsolete-build-runtime-copy'
Add-Target (Join-Path $tempRoot 'suira-workspace-release40') $tempRoot 'published-distribution-checkout'
Add-Target (Join-Path $tempRoot 'suira-workspace-release38') $tempRoot 'published-distribution-checkout'
Add-Target (Join-Path $tempRoot 'suira-workspace-release39') $tempRoot 'published-distribution-checkout'
Get-ChildItem -LiteralPath $tempRoot -Directory -Filter 'suira-workspace-tools-*' | Where-Object { $_.Name -match '^suira-workspace-tools-[A-Za-z0-9]+$' } | ForEach-Object { Add-Target $_.FullName $tempRoot 'isolated-new-tool-fixtures' }
$testFilePattern = '^suira-(?:foreground-test-[a-f0-9]+\.exe|latency-foreground(?:-v\d+)?\.exe|diag\d*\.log|test\d*\.log|run\d*\.log|start-(?:err|out)\.log|(?:render|sec)-[a-z0-9-]+\.txt|(?:native|corner|real-app)-[a-z0-9-]+\.png|(?:orphan-(?:check|parent)|ps-(?:check|debug)|real-inject)\.js|(?:inject-test|key-inject)\.ps1)$'
Get-ChildItem -LiteralPath $tempRoot -File -Filter 'suira-*' | Where-Object { $_.Name -match $testFilePattern } | ForEach-Object {
  Add-Target $_.FullName $tempRoot 'temporary-test-files'
}

# Superseded icon-only caches/helpers. Preserve all content, keys and current v3 cache.
if ($env:APPDATA) {
  $iconProfileName = ([string][char]0x968f) + ([string][char]0x5e8f) + ' SUIRA'
  $iconProfile = Join-Path $env:APPDATA $iconProfileName
  foreach ($relative in @('cache\app-icons-v1.json','cache\app-icons-v2.json','app-icon-host-v1.exe')) {
    Add-Target (Join-Path $iconProfile $relative) $iconProfile 'obsolete-icon-cache'
  }
}

if ($IncludeLegacyRuntimes) {
  # Old manual-test copies. The active C:\suira-electron runtime is never a target.
  foreach ($name in @('el45','el45copy')) { Add-Target (Join-Path 'C:\temp' $name) 'C:\temp' 'obsolete-electron-copies' }
}
if ($IncludeLegacyProbes) {
  $oldPreviews = Join-Path $repoRoot 'docs\preview'
  if (Test-Path -LiteralPath $oldPreviews) {
    Get-ChildItem -LiteralPath $oldPreviews -File -Filter '*.png' | ForEach-Object { Add-Target $_.FullName $repoRoot 'obsolete-preview-images' }
  }
  foreach ($name in @('.parse-chunks.ps1','.parse-chunks2.ps1','.parse-debug.ps1','.parse-mem-bench.ps1',
                     'app-run.ps1','edge-probe.ps1','probe-run.ps1','ps-run.ps1','sandbox-v1.cmd','sandbox-variants.ps1',
                     'show-main.ps1','task-app.ps1','task-app2.ps1','task-probe.ps1','task-probe2.ps1','task-probe3.ps1','udata-probe.ps1')) {
    Add-Target (Join-Path $PSScriptRoot $name) $repoRoot 'obsolete-local-probe-scripts'
  }
}

$removedBytes = 0L
$removedCount = 0
$failed = [Collections.Generic.List[string]]::new()
if ($IncludeObsoletePackages -or $InstalledOnly) {
  # Explicit opt-in only. Verify the retained installer or installed application
  # before removing redundant build output; never touch the installed application.
  $package = Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $version = [string]$package.version
  if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Unexpected package version' }
  $desktop = [Environment]::GetFolderPath('Desktop')
  $latest = Join-Path $desktop ('Suira-' + $version + '-Setup.exe')
  if ($InstalledOnly) {
    # Explicit request to keep only the installed application, with no installer.
    $exeName = ([string][char]0x968f) + ([string][char]0x5e8f) + '.exe'
    $installedExe = Join-Path $env:LOCALAPPDATA ('Programs\suira-desktop\' + $exeName)
    if (-not (Test-Path -LiteralPath $installedExe -PathType Leaf)) { throw 'Installed application not found' }
    $installedVersion = (Get-Item -LiteralPath $installedExe).VersionInfo.ProductVersion
    if ($installedVersion -notin @($version, ($version + '.0'))) { throw 'Installed application version mismatch' }
    Add-Target $latest $desktop 'redundant-desktop-installer'
  } else {
    $manifest = Get-Content -LiteralPath (Join-Path $repoRoot ('docs\release-' + $version + '.json')) -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not (Test-Path -LiteralPath $latest -PathType Leaf)) { throw 'Keep the latest desktop installer before cleaning builds' }
    $hashStream = [IO.File]::OpenRead($latest)
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try { $latestHash = ([BitConverter]::ToString($sha256.ComputeHash($hashStream))).Replace('-', '') }
    finally { $hashStream.Dispose(); $sha256.Dispose() }
    if ($latestHash -ne $manifest.sha256) { throw 'Latest desktop installer hash mismatch' }
    if ((Get-Item -LiteralPath $latest).Length -ne $manifest.bytes) { throw 'Latest desktop installer size mismatch' }
  }
  # These exact superseded files were inventoried and approved for removal.
  foreach ($name in @('Suira-0.2.0-portable.exe','Suira-0.2.1-Setup.exe')) {
    if ($name -ne (Split-Path -Leaf $latest)) { Add-Target (Join-Path $desktop $name) $desktop 'obsolete-desktop-packages' }
  }
  # User requested retirement of old installers. Only exact repository-produced
  # files with a matching historical checksum are eligible; changed files stay.
  foreach ($installerRoot in @($desktop,(Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Downloads'))) {
    if (-not (Test-Path -LiteralPath $installerRoot)) { continue }
    Get-ChildItem -LiteralPath $installerRoot -File -Filter 'Suira-*-Setup.exe' | ForEach-Object {
      if ($_.Name -notmatch '^Suira-(\d+\.\d+\.\d+)-Setup\.exe$') { return }
      $oldVersion = $Matches[1]
      if ([version]$oldVersion -ge [version]$version) { return }
      $obsolete = $_.FullName
      $obsoleteManifest = Join-Path $repoRoot ('docs\release-' + $oldVersion + '.json')
      if (-not (Test-Path -LiteralPath $obsoleteManifest)) { $skipped.Add("Unverified installer, preserved: $obsolete"); return }
      $old = Get-Content -LiteralPath $obsoleteManifest -Raw -Encoding UTF8 | ConvertFrom-Json
      $oldStream = [IO.File]::OpenRead($obsolete)
      $oldSha256 = [Security.Cryptography.SHA256]::Create()
      try { $oldHash = ([BitConverter]::ToString($oldSha256.ComputeHash($oldStream))).Replace('-', '') }
      finally { $oldStream.Dispose(); $oldSha256.Dispose() }
      if ((Get-Item -LiteralPath $obsolete).Length -eq $old.bytes -and $oldHash -eq $old.sha256) {
        Add-Target $obsolete $installerRoot 'obsolete-desktop-installers'
      } else { $skipped.Add("Changed installer, preserved: $obsolete") }
    }
  }
  Add-Target (Join-Path $repoRoot 'dist') $repoRoot 'redundant-build-output'
  # Inventoried 2026-10-30 upgrade investigation copies: remove only runtime
  # binaries and extracted installer files. Keep every udata/profile and key.
  $backupRoot = Join-Path $env:LOCALAPPDATA 'Programs\suira-desktop.backup-20261030'
  if (Test-Path -LiteralPath $backupRoot) {
    foreach ($name in @('locales','resources')) { Add-Target (Join-Path $backupRoot $name) $backupRoot 'obsolete-upgrade-runtime' }
    $oldExeName = ([string][char]0x968f) + ([string][char]0x5e8f) + '.exe'
    Get-ChildItem -LiteralPath $backupRoot -File | Where-Object {
      $_.Name -eq $oldExeName -or $_.Name -match '^(?:Uninstall .+\.exe|.+\.dll|.+\.pak|icudtl\.dat|LICENSE.*|snapshot_blob\.bin|v8_context_snapshot\.bin|vk_swiftshader_icd\.json|version|debug\.log)$'
    } | ForEach-Object { Add-Target $_.FullName $backupRoot 'obsolete-upgrade-runtime' }
  }
  $investigation = Join-Path $repoRoot '.workbuddy\upgrade-backup-20261030'
  Add-Target (Join-Path $investigation 'installer-extracted') $investigation 'obsolete-installer-extraction'
  foreach ($name in @('locales','resources')) { Add-Target (Join-Path $investigation ('rename-probe\' + $name)) $investigation 'obsolete-upgrade-runtime' }
  foreach ($name in @('old-uninstaller.exe','install-write-probe.tmp')) { Add-Target (Join-Path $investigation $name) $investigation 'obsolete-upgrade-probes' }
}
# Opt in after verifying a public release. Never target the active unpacked build.
if ($IncludeReleaseArtifacts) {
  $dist = Join-Path $repoRoot 'dist'
  $work = Join-Path $repoRoot '.workbuddy'
  foreach ($base in @($dist, $work)) {
    if ((Get-Item -LiteralPath $base -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unsafe release root: $base" }
  }
  $current = (Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $repoRoot 'package.json') | ConvertFrom-Json).version
  if ($current -notmatch '^\d+\.\d+\.\d+$') { throw 'Unexpected release version' }
  $live = Get-Content -Raw -LiteralPath (Join-Path $repoRoot "docs\release-$current.json") | ConvertFrom-Json
  if (!$live.published -or $live.version -ne $current -or $live.artifact -ne "Suira-$current-x64.exe") { throw 'Release not verified' }
  function Test-ReleaseArtifact($manifest) {
    $exe = Join-Path $dist $manifest.artifact
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { return $false }
    $item = Get-Item -LiteralPath $exe -Force
    if ($item.Length -ne $manifest.bytes -or $item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($exe)
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') -eq $manifest.sha256 }
    finally { $stream.Dispose(); $sha.Dispose() }
  }
  if (!(Test-ReleaseArtifact $live)) { throw 'Current installer not verified' }
  Get-ChildItem -LiteralPath $dist -File -Filter 'Suira-*-x64.exe' | ForEach-Object {
    if ($_.Name -notmatch '^Suira-(\d+\.\d+\.\d+)-x64\.exe$') { return }
    $prior = $Matches[1]
    $record = Join-Path $repoRoot "docs\release-$prior.json"
    if ([version]$prior -ge [version]$current -or !(Test-Path -LiteralPath $record)) { return }
    $old = Get-Content -Raw -LiteralPath $record | ConvertFrom-Json
    if ($old.published -and $old.artifact -eq $_.Name -and (Test-ReleaseArtifact $old)) {
      Add-Target $_.FullName $dist 'superseded-installer'
      Add-Target ($_.FullName + '.blockmap') $dist 'superseded-blockmap'
    }
  }
  foreach ($name in @('local-094','test-final-094','ux-095-test')) {
    $dir = Join-Path $dist $name
    if (!(Test-Path -LiteralPath $dir -PathType Container) -or ((Get-Item -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    if (Get-ChildItem -LiteralPath $dir -Force | Where-Object { $_.Name -notmatch '^(win-unpacked|builder-debug\.yml|latest\.yml|Suira-0\.2\.9[45]-test\.1-x64\.exe(\.blockmap)?)$' }) { continue }
    Add-Target $dir $dist 'superseded-test-build'
  }
  # Only verified, reproducible mirror files. Never inspect a user's model store.
  $voiceOut = Join-Path $portalPublic '_voice'
  if ((Test-Path -LiteralPath $voiceOut -PathType Container) -and
      !($processes | Where-Object { $_.CommandLine -match 'wrangler|prepare-voice\.mjs' }) -and
      !(@((Split-Path -Parent $portalPublic), $portalPublic, $voiceOut) | Where-Object {
        (Get-Item -LiteralPath $_ -Force).Attributes -band [IO.FileAttributes]::ReparsePoint
      })) {
    $speech = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $repoRoot 'lib\offline-models.json') | ConvertFrom-Json).voice
    foreach ($entry in $speech.files.PSObject.Properties) {
      $spec = $speech.bundledFiles.($entry.Name)
      if (!$spec) { $spec = $entry.Value }
      if ($spec.sha256 -notmatch '^[a-f0-9]{64}$') { continue }
      $chunks = @()
      $digest = [Security.Cryptography.SHA256]::Create()
      try {
        for ($offset=0; $offset -lt $spec.size; $offset+=8MB) {
          $file = Join-Path $voiceOut ($spec.sha256 + '-' + $chunks.Count + '.bin')
          $item = Get-Item -LiteralPath $file -ErrorAction SilentlyContinue
          if (!$item -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
              $item.Length -ne [math]::Min([long]8MB, [long]($spec.size - $offset))) { break }
          $bytes = [IO.File]::ReadAllBytes($file)
          [void]$digest.TransformBlock($bytes,0,$bytes.Length,$bytes,0)
          $chunks += $file
        }
        [void]$digest.TransformFinalBlock([byte[]]@(),0,0)
        if ([BitConverter]::ToString($digest.Hash).Replace('-', '') -eq $spec.sha256) {
          foreach ($chunk in $chunks) { Add-Target $chunk $voiceOut 'website-voice-chunks' }
        }
      } finally { $digest.Dispose() }
    }
  }
  $temp = Join-Path $work ('nsis' + ([version]$current).Build + 'temp')
  if ((Test-Path -LiteralPath $temp -PathType Container) -and
      !((Get-Item -LiteralPath $temp).Attributes -band [IO.FileAttributes]::ReparsePoint) -and
      !(Get-ChildItem -LiteralPath $temp -Force | Where-Object {
        $_.Name -notin @('jiti','node-compile-cache') -and
        ($_.Name -notmatch '^electron-download-[a-zA-Z0-9]+$' -or !$_.PSIsContainer -or
         ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or (Get-ChildItem -Force -LiteralPath $_.FullName))
      })) {
    Add-Target $temp $work 'nsis-build-cache'
  }
}
if ($Preview) {
  $targets | Group-Object Group | ForEach-Object {
    [pscustomobject]@{ Group=$_.Name; Targets=$_.Count; MB=[math]::Round(($_.Group | Measure-Object Bytes -Sum).Sum / 1MB, 1) }
  } | ConvertTo-Json
} else {
  foreach ($target in $targets) {
    try {
      # Recheck the absolute containment immediately before each recursive delete.
      $checked = Assert-Contained $target.Path $target.Root
      $item = Get-Item -LiteralPath $checked -Force
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Target became a link' }
      if ($target.Directory) { Remove-Item -LiteralPath $checked -Recurse -Force }
      else { Remove-Item -LiteralPath $checked -Force }
      $removedCount++; $removedBytes += $target.Bytes
    } catch { $failed.Add($target.Path + ': ' + $_.Exception.Message) }
  }
  [pscustomobject]@{ RemovedTargets=$removedCount; RemovedMB=[math]::Round($removedBytes/1MB,1); Skipped=@($skipped.ToArray()); Failed=@($failed.ToArray()) } | ConvertTo-Json -Depth 4
  if ($failed.Count) { exit 1 }
}
