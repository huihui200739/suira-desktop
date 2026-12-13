'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { ensureNativeBinaries } = require('../tools/native-start');

const root = path.resolve(__dirname, '..');
const dllNames = ['input', 'capture', 'stitch', 'winocr'].map(name => `suira_${name}.dll`);
const binaries = ['suira-host.exe', ...dllNames, 'WebView2Loader.dll'];
const fonts = ['assets/fonts/MiSansVF.ttf', 'assets/fonts/MiSans-LICENSE.pdf'];
const skippedSourceAsset = /^(?:__fx_.*|node_modules|tests|tessdata|(?:electron|chromium|chrome|tesseract|node)(?:[._-].*)?)$|\.(?:exe|dll|pdb|obj|lib|asar|node|cs|csproj|sln)$/i;
const required = [
  ...binaries, ...fonts, 'src/index.html', 'src/webview2-bridge.js',
  'src/popup-panel.html', 'src/popup-panel.js', 'src/popup-panel.css',
  'src/popup-clipboard.html', 'src/popup-clipboard.js', 'src/popup-clipboard.css',
  'assets/icon.ico', 'assets/suira-icon-runtime.png', 'assets/licenses/miaoyan.txt',
  'assets/licenses/WebView2Loader.LICENSE.txt',
  'vendor/miaoyan-windows/lib/preview.mjs', 'package.json', 'manifest.json'
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listFiles(rootDir, relative = '') {
  return fs.readdirSync(path.join(rootDir, relative), { withFileTypes: true }).flatMap(entry => {
    assert.doesNotMatch(entry.name, /^(?:__fx_.*|node_modules|tests|tessdata|(?:electron|chromium|chrome|tesseract|node)(?:[._-].*)?)$|\.(?:pdb|obj|asar|node|cs|csproj|sln)$/i);
    const file = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(rootDir, file);
    assert.ok(entry.isFile(), `Unpacked file must be a regular file: ${file}`);
    assert.ok(required.includes(file) || /^(?:src\/|assets\/(?:fonts|licenses)\/)/.test(file),
      `Unexpected payload: ${file}`);
    if (/\.(?:exe|dll|lib)$/i.test(file)) assert.ok(binaries.includes(file), `Unexpected binary: ${file}`);
    return [file];
  });
}

function sourceUiFiles(relative = '') {
  return fs.readdirSync(path.join(root, 'src', relative), { withFileTypes: true }).flatMap(entry => {
    if (skippedSourceAsset.test(entry.name)) return [];
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return sourceUiFiles(child);
    return entry.isFile() ? [`src/${child}`] : [];
  });
}

function validatePayload(output) {
  const files = listFiles(output);
  for (const file of required) assert.ok(files.includes(file), `Missing payload: ${file}`);
  for (const file of sourceUiFiles()) assert.ok(files.includes(file), `Missing packaged UI source: ${file}`);
  const { name, version, description } = require('../package.json');
  assert.deepEqual(readJson(path.join(output, 'package.json')), { name, version, description });
  for (const font of fonts) {
    assert.equal(sha256(path.join(output, font)), sha256(path.join(root, font)), `Source mismatch: ${font}`);
  }
  const loader = 'WebView2Loader.dll';
  assert.equal(sha256(path.join(output, loader)),
    sha256(path.join(root, 'native/vendor/webview2/1.0.4370.26/x64', loader)), 'WebView2 Loader source mismatch');
  const manifest = readJson(path.join(output, 'manifest.json'));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  assert.deepEqual(manifest.files.map(entry => entry.path).sort(), files.filter(file => file !== 'manifest.json').sort());
  for (const entry of manifest.files) {
    const file = path.join(output, entry.path);
    assert.equal(entry.bytes, fs.statSync(file).size, `Manifest size mismatch: ${entry.path}`);
    assert.equal(entry.sha256, sha256(file), `Manifest hash mismatch: ${entry.path}`);
  }
  const sizeOf = file => fs.statSync(path.join(output, file)).size;
  const binaryBytes = binaries.reduce((sum, file) => sum + sizeOf(file), 0);
  const totalBytes = files.reduce((sum, file) => sum + sizeOf(file), 0);
  assert.ok(binaryBytes < 3_000_000, `Native binaries exceed 3 MB: ${binaryBytes} bytes`);
  assert.ok(totalBytes < 26 * 1024 ** 2, `Unpacked package exceeds 26 MiB: ${totalBytes} bytes`);
  return { binaryBytes, totalBytes };
}

function launchPackagedHost(output, scratch) {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$hostProcess = $null
try {
  # Warm the process provider before launching the short-lived smoke test.
  $null = Get-CimInstance Win32_Process -Filter "Name = 'suira-host.exe'"
  $arguments = '--background --smoke-test --ipc-selftest --quit-after-ms=1200 --instance-id=' +
    $env:SUIRA_DIST_TEST_INSTANCE + ' "--user-data-dir=' + $env:SUIRA_DIST_TEST_PROFILE +
    '" "--diag-out=' + $env:SUIRA_DIST_TEST_REPORT + '"'
  $start = [System.Diagnostics.ProcessStartInfo]::new($env:SUIRA_DIST_TEST_EXE, $arguments)
  $start.WorkingDirectory = $env:SUIRA_DIST_TEST_DIR
  $start.UseShellExecute = $false
  $hostProcess = [System.Diagnostics.Process]::Start($start)
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  while (!(Test-Path -LiteralPath $env:SUIRA_DIST_TEST_REPORT) -and
      !$hostProcess.HasExited -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 15
  }
  if (!(Test-Path -LiteralPath $env:SUIRA_DIST_TEST_REPORT)) {
    throw "Packaged host did not write diagnostic report (PID $($hostProcess.Id))"
  }

  $live = Get-Process -Id $hostProcess.Id
  $privateBytes = $live.PrivateMemorySize64
  $workingSetBytes = $live.WorkingSet64
  $snapshot = @(Get-CimInstance Win32_Process -Filter "Name = 'suira-host.exe' OR ParentProcessId = $($hostProcess.Id)")
  $instanceFlag = '--instance-id=' + $env:SUIRA_DIST_TEST_INSTANCE
  $processCount = @($snapshot | Where-Object {
    $_.ProcessId -eq $hostProcess.Id -or $_.ParentProcessId -eq $hostProcess.Id -or
      ($_.CommandLine -and $_.CommandLine.Contains($instanceFlag))
  }).Count
  if (!$hostProcess.WaitForExit(7000)) { throw "Packaged host did not exit (PID $($hostProcess.Id))" }
  @{ pid = $live.Id; exitCode = $hostProcess.ExitCode; processCount = $processCount;
    privateBytes = $privateBytes; workingSetBytes = $workingSetBytes } | ConvertTo-Json -Compress
} finally {
  if ($null -ne $hostProcess) {
    if (!$hostProcess.HasExited) { $hostProcess.Kill(); $hostProcess.WaitForExit() }
    $hostProcess.Dispose()
  }
}`;
  const report = path.join(scratch, 'diagnostics.json');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true, timeout: 30_000,
    env: {
      ...process.env,
      SUIRA_DIST_TEST_EXE: path.join(output, 'suira-host.exe'),
      SUIRA_DIST_TEST_DIR: output,
      SUIRA_DIST_TEST_INSTANCE: `dist-smoke-${randomUUID()}`,
      SUIRA_DIST_TEST_PROFILE: path.join(scratch, '临时 配置'),
      SUIRA_DIST_TEST_REPORT: report
    }
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout || 'Could not sample the packaged host');
  return { live: JSON.parse(result.stdout), report: readJson(report) };
}

function mib(bytes) {
  return `${(bytes / 1024 ** 2).toFixed(3)} MiB (${bytes} bytes)`;
}

function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('Native distribution test requires Windows x64');
    return;
  }
  ensureNativeBinaries({ buildIfMissing: true });
  const tempRoot = fs.realpathSync(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(tempRoot, 'suira-native-dist-test-'));
  try {
    const output = path.join(scratch, '随序 发行包');
    fs.mkdirSync(output);
    const build = spawnSync(process.execPath, [path.join(root, 'tools', 'build-native-dist.js'),
      '--skip-build', `--out=${output}`], { cwd: root, stdio: 'inherit', windowsHide: true, timeout: 30_000 });
    if (build.error) throw build.error;
    assert.equal(build.status, 0, 'Native packaging failed');
    const { binaryBytes, totalBytes } = validatePayload(output);

    const { live, report } = launchPackagedHost(output, scratch);
    assert.equal(live.exitCode, 0, JSON.stringify(report));
    assert.equal(report.pid, live.pid);
    assert.equal(report.smokeTestPassed, true);
    assert.deepEqual([...report.loadedDlls].sort(), [...dllNames].sort());
    assert.equal(report.ipcSelfTest.passed, true);
    assert.equal(live.processCount, 1, 'Expected a single live packaged process');
    for (const [source, metrics] of [['startup diagnostics', report], ['live process', live]]) {
      assert.ok(metrics.privateBytes > 0 && metrics.privateBytes < 15 * 1024 ** 2,
        `Expected private memory under 15 MiB (${source}), got ${mib(metrics.privateBytes)}`);
    }
    assert.ok(live.workingSetBytes > 0);
    console.log(`Native binaries: ${mib(binaryBytes)}. Unpacked package: ${mib(totalBytes)}.`);
    console.log(`Packaged host: private memory ${mib(live.privateBytes)}, working set ${mib(live.workingSetBytes)}, ` +
      `${live.processCount} process, exit code ${live.exitCode}.`);
    console.log('Native distribution smoke test passed');
  } finally {
    if (path.dirname(scratch) === tempRoot) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main();
