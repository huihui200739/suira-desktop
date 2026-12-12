'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { version } = require('../package.json');
const { SqliteSuiraStore } = require('../lib/sqlite-store');

const nativeDir = path.resolve(__dirname, '..', 'native');
const output = path.join(nativeDir, 'bin', 'win32-x64', 'suira-host.exe');
const dllNames = ['input', 'capture', 'stitch', 'winocr'].map(name => `suira_${name}.dll`);
const temporaryRoot = fs.realpathSync(os.tmpdir());

function compile() {
  const builder = path.resolve(__dirname, '..', 'tools', 'build-native.js');
  const result = spawnSync(process.execPath, [builder, '--target=host'], {
    cwd: path.resolve(__dirname, '..'), stdio: 'inherit', windowsHide: true, timeout: 120_000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Unified native host compilation failed');
}

function sampleProcess(env) {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$first = $null
$duplicate = $null
$idle = $null
function Start-Host([string] $arguments) {
  $start = [System.Diagnostics.ProcessStartInfo]::new($env:SUIRA_TEST_EXE, $arguments)
  $start.UseShellExecute = $false
  return [System.Diagnostics.Process]::Start($start)
}
function Wait-ForReport($process, [string] $report) {
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  while (!(Test-Path -LiteralPath $report) -and !$process.HasExited -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 15
  }
  if (!(Test-Path -LiteralPath $report)) { throw "Host diagnostic was never written (PID $($process.Id))" }
}
function Read-Metrics($child) {
  $sample = Get-Process -Id $child.Id
  return @{ pid = $sample.Id; privateBytes = $sample.PrivateMemorySize64; workingSetBytes = $sample.WorkingSet64
    handleCount = $sample.HandleCount; threadCount = $sample.Threads.Count }
}
function Wait-ForExit($process) {
  if (!$process.WaitForExit(7000)) { throw "Host did not exit (PID $($process.Id))" }
  return $process.ExitCode
}
try {
  # Initialize the OS process queries before the short-lived host starts.
  $null = Get-CimInstance Win32_Process -Filter "Name = 'suira-host.exe'"
  $label = $env:SUIRA_TEST_INSTANCE
  $profile = '"--user-data-dir=' + $env:SUIRA_TEST_PROFILE + '"'
  $first = Start-Host ('--background --diag --ipc-selftest --instance-id=' + $label + ' ' + $profile +
    ' "--diag-out=' + $env:SUIRA_TEST_REPORT + '" --quit-after-ms=1500')
  Wait-ForReport $first $env:SUIRA_TEST_REPORT
  $live = Read-Metrics $first
  $snapshot = @(Get-CimInstance Win32_Process -Filter "Name = 'suira-host.exe' OR ParentProcessId = $($first.Id)")
  $live.processCount = @($snapshot | Where-Object {
    $_.ProcessId -eq $first.Id -or $_.ParentProcessId -eq $first.Id -or
    ($_.CommandLine -and $_.CommandLine.Contains('--instance-id=' + $label + ' '))
  }).Count
  $exitCode = Wait-ForExit $first
  $idle = Start-Host ('--background --smoke-test --instance-id=' + $label + ' ' + $profile +
    ' "--diag-out=' + $env:SUIRA_TEST_IDLE + '" --quit-after-ms=5000')
  Wait-ForReport $idle $env:SUIRA_TEST_IDLE
  $idleMetrics = Read-Metrics $idle
  $duplicate = Start-Host ('--background --diag --instance-id=' + $label + ' ' + $profile +
    ' "--diag-out=' + $env:SUIRA_TEST_DUPLICATE + '"')
  $duplicateExitCode = Wait-ForExit $duplicate
  if ($idle.HasExited) { throw 'First instance exited before mutex test completed' }
  $idleExitCode = Wait-ForExit $idle
  @{ live = $live; idle = $idleMetrics; exitCode = $exitCode; duplicateExitCode = $duplicateExitCode
    idleExitCode = $idleExitCode } | ConvertTo-Json -Depth 3 -Compress
} finally {
  foreach ($child in @($first, $duplicate, $idle)) {
    if ($null -ne $child) {
      if (!$child.HasExited) { $child.Kill(); $child.WaitForExit() }
      $child.Dispose()
    }
  }
}`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true, timeout: 45_000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout || 'Windows process sampling failed');
  return JSON.parse(result.stdout);
}

function mib(bytes) { return (bytes / 1024 ** 2).toFixed(3); }

async function verifyEnabledHotkeys(executable, directory) {
  const profile = path.join(directory, 'hotkeys-enabled');
  const store = new SqliteSuiraStore(profile);
  try {
    await store.updateSettings({
      encryptContent: false,
      globalShortcutsEnabled: true,
      shortcutCapture: 'Ctrl+F10',
      shortcutClipboardBar: 'Ctrl+F9',
      shortcutQuick: 'Ctrl+F11'
    });
  } finally {
    await store.dispose();
  }
  const reportPath = path.join(directory, 'hotkeys-enabled.json');
  const result = spawnSync(executable, ['--diag', '--user-data-dir=' + profile,
    '--instance-id=hotkeys-' + randomUUID(), '--diag-out=' + reportPath, '--quit-after-ms=1200'],
    { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout || 'Enabled hotkey host did not exit cleanly');
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.globalShortcutsEnabled, true);
  assert.equal(report.registeredHotkeys, 3, JSON.stringify(report.hotkeyErrors));
  assert.deepEqual(report.hotkeyErrors, [0, 0, 0]);
  console.log('Enabled custom shortcuts register at host startup (3/3)');
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('Native host daemon test requires Windows x64');
    return;
  }
  const temporary = fs.mkdtempSync(path.join(temporaryRoot, 'suira-native-host-'));
  try {
    for (const dll of dllNames) assert.ok(fs.existsSync(path.join(path.dirname(output), dll)), `${dll} is required`);
    compile();
    const size = fs.statSync(output).size;
    assert.ok(size < 1_500_000, `Expected < 1.5 MB for full unified host with Direct2D surfaces, got ${size} bytes`);
    const reportPath = path.join(temporary, 'diagnostic.json');
    const duplicatePath = path.join(temporary, 'duplicate.json');
    const idlePath = path.join(temporary, 'idle.json');
    const measured = sampleProcess({
      SUIRA_TEST_EXE: output, SUIRA_TEST_INSTANCE: `test-${randomUUID()}`,
      SUIRA_TEST_PROFILE: path.join(temporary, '测试配置'), SUIRA_TEST_REPORT: reportPath,
      SUIRA_TEST_DUPLICATE: duplicatePath, SUIRA_TEST_IDLE: idlePath
    });
    const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    const report = read(reportPath);
    const idle = read(idlePath);
    assert.equal(measured.exitCode, 0, JSON.stringify(report));
    assert.equal(measured.duplicateExitCode, 0);
    assert.deepEqual(read(duplicatePath), { alreadyRunning: true });
    assert.equal(measured.idleExitCode, 0, JSON.stringify(idle));
    assert.equal(idle.smokeTestPassed, true);
    assert.equal(report.pid, measured.live.pid);
    assert.equal(idle.pid, measured.idle.pid);
    assert.equal(measured.live.processCount, 1);
    for (const metrics of [measured.live, measured.idle, report, idle]) {
      assert.ok(metrics.privateBytes > 0 && metrics.privateBytes < 15 * 1024 ** 2,
        `Expected private commit < 15 MiB, got ${mib(metrics.privateBytes)} MiB`);
      assert.ok(metrics.workingSetBytes > 0 && metrics.threadCount > 0 && metrics.handleCount > 0);
    }
    for (const diagnostic of [report, idle]) {
      assert.equal(diagnostic.clipboardActive, true);
      if (diagnostic.shellTrayPresent) assert.equal(diagnostic.trayActive, true);
      assert.deepEqual(diagnostic.loadedDlls, dllNames);
      assert.equal(diagnostic.globalShortcutsEnabled, false, 'Fresh profile keeps system-wide shortcuts disabled');
      assert.equal(diagnostic.hotkeyErrors.length, 3);
      assert.equal(diagnostic.registeredHotkeys, 0, 'Disabled profile must not register native hotkeys');
      assert.ok(diagnostic.hotkeyErrors.every(code => code === 0), JSON.stringify(diagnostic.hotkeyErrors));
    }
    await verifyEnabledHotkeys(output, temporary);
    const { passed, replies } = report.ipcSelfTest;
    assert.equal(passed, true, JSON.stringify(replies));
    assert.equal(replies.appInfo.type, 'reply');
    assert.equal(replies.appInfo.result.version, version);
    assert.equal(replies.appInfo.result.runtime, 'suira-native-host');
    assert.equal(replies.appInfo.result.pid, report.pid);
    assert.equal(replies.appInfo.result.userData, path.join(temporary, '测试配置'));
    for (const name of ['unknown', 'unauthorized', 'roleSpoofing', 'restrictedSettings', 'hostOnly', 'updatesUnauthorized']) {
      assert.equal(replies[name].ok, false);
      assert.equal(replies[name].error.code, 'IPC_FORBIDDEN');
    }
    assert.equal(replies.malformed.error.code, 'IPC_INVALID_REQUEST');
    assert.equal(replies.updatesState.result.supported, true);
    assert.equal(replies.unicodeId.id, '随序🚀');
    assert.ok(replies.captureWindows.ok && Number.isInteger(replies.captureWindows.windowCount));
    assert.ok(replies.ocrLanguages.ok && Array.isArray(replies.ocrLanguages.result));
    assert.equal(replies.settingsUpdate.ok, true);
    assert.equal(replies.settingsUpdate.result.ok, true);
    assert.equal(replies.settingsUpdate.result.settings.theme, 'dark');
    assert.equal(replies.shortcutsGet.result.globalEnabled, false);
    assert.equal(replies.shortcutsGet.result.editable, true);
    assert.deepEqual(replies.shortcutsGet.result.editableNames, ['quick', 'capture', 'clipboardBar']);
    assert.deepEqual(replies.shortcutsGet.result.bindings,
      { capture: 'Alt+C', clipboardBar: 'Alt+V', quick: 'Alt+F1' });
    assert.equal(replies.shortcutsGet.result.startupCheck.length, 3);
    assert.equal(replies.shortcutsGet.result.status.capture.localOnly, true);
    assert.ok(Array.isArray(replies.shortcutsCheck.result.entries));
    assert.equal(replies.shortcutsRetry.result.ok, false);
    assert.equal(replies.shortcutsCaptureStart.result.ok, true);
    assert.equal(replies.shortcutsSet.result.ok, true);
    assert.equal(replies.shortcutsDuplicate.ok, false);
    assert.equal(replies.shortcutsDuplicate.error.code, 'SHORTCUT_DUPLICATE');
    assert.equal(replies.shortcutsClear.result.ok, true);
    assert.equal(replies.shortcutsRestoreDefault.result.ok, true);
    assert.equal(replies.shortcutsCaptureStop.result.ok, true);
    assert.equal(replies.shortcutsGetRestored.result.bindings.quick, 'Alt+F1');
    assert.equal(replies.contentAddText.ok, true);
    assert.equal(replies.contentAddText.result.text, '随序原生存储自检');
    assert.equal(replies.contentList.ok, true);
    assert.ok(Array.isArray(replies.contentList.result) && replies.contentList.result.length >= 1);
    assert.equal(replies.contentList.result[0].text, '随序原生存储自检');
    assert.ok(fs.existsSync(path.join(temporary, '测试配置', 'suira.db')), 'Unified host should persist encrypted suira.db');
    const standalone = path.join(temporary, 'suira-host.exe');
    const standaloneReport = path.join(temporary, 'without-dlls.json');
    fs.copyFileSync(output, standalone);
    const bare = spawnSync(standalone, ['--diag', `--diag-out=${standaloneReport}`, `--instance-id=test-${randomUUID()}`],
      { windowsHide: true, timeout: 10_000 });
    if (bare.error) throw bare.error;
    assert.equal(bare.status, 0, 'Host without Phase 1 DLLs could not start and exit');
    assert.deepEqual(read(standaloneReport).loadedDlls, []);
    console.log(`suira-host.exe ${size} bytes (${(size / 1000).toFixed(3)} KB)`);
    for (const [label, metrics] of [['Idle', measured.idle], ['After IPC self-test', measured.live]]) {
      console.log(`${label}: Private Commit ${mib(metrics.privateBytes)} MiB, Working Set ${mib(metrics.workingSetBytes)} MiB, ` +
        `${metrics.threadCount} thread(s), ${metrics.handleCount} handles`);
    }
    console.log(`Processes ${measured.live.processCount}, hotkeys ${report.registeredHotkeys}/3, ` +
      `capture:windows ${replies.captureWindowsUs} µs, OCR languages ${replies.ocrLanguages.result.length}`);
    for (const [index, shortcut] of ['Alt+C', 'Alt+V', 'Alt+F1'].entries()) {
      if (report.globalShortcutsEnabled && report.hotkeyErrors[index]) {
        console.log(`${shortcut}: Win32 error ${report.hotkeyErrors[index]}`);
      }
    }
    console.log('Native host daemon test passed');
  } finally {
    if (path.dirname(temporary) === temporaryRoot) fs.rmSync(temporary, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
