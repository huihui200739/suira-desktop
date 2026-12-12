'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const root = path.resolve(__dirname, '..');
const hostExe = path.join(root, 'native', 'bin', 'win32-x64', 'suira-host.exe');
const tmpRoot = fs.realpathSync(os.tmpdir());

const EXPECTED_TOOLS = [
  'recorder', 'stepshot', 'voice', 'lan-share', 'notes',
  'text-tools', 'ocr-window', 'image-editor', 'long-preview',
  'calendar', 'markdown'
];

function mib(bytes) {
  return (bytes / (1024 ** 2)).toFixed(2);
}

function compileHost() {
  const result = spawnSync(process.execPath, [path.join(root, 'tools', 'build-native.js'), '--target=host'], {
    cwd: root, stdio: 'inherit', windowsHide: true, timeout: 120_000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'suira-host compilation failed');
}

function runPowerShell(script, env, timeout = 90_000) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true, timeout
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout || 'PowerShell acceptance probe failed');
  return JSON.parse(result.stdout);
}

function probeIdleAndTools(tempDir) {
  const idleReport = path.join(tempDir, 'idle.json');
  const toolReport = path.join(tempDir, 'tools.json');
  const profileDir = path.join(tempDir, 'profile');
  const mdFile = path.join(tempDir, 'acceptance-note.md');
  fs.writeFileSync(mdFile, '# 随序原生验收文档\n\n确认 .md 双击直开写入 SQLite。\n', 'utf8');

  const script = String.raw`
$ErrorActionPreference = 'Stop'
function Start-Host([string] $arguments) {
  $si = [System.Diagnostics.ProcessStartInfo]::new($env:SUIRA_EXE, $arguments)
  $si.UseShellExecute = $false
  return [System.Diagnostics.Process]::Start($si)
}
function Wait-Report($proc, [string] $file, [int] $seconds) {
  $deadline = [DateTime]::UtcNow.AddSeconds($seconds)
  while (!(Test-Path -LiteralPath $file) -and !$proc.HasExited -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 30
  }
  if (!(Test-Path -LiteralPath $file)) { throw "Missing report $file (PID $($proc.Id))" }
}
function Wait-Exit($proc, [int] $ms) {
  if (!$proc.WaitForExit($ms)) { $proc.Kill(); $proc.WaitForExit(); throw "Timed out waiting for PID $($proc.Id)" }
  return $proc.ExitCode
}
$p1 = $null; $p2 = $null; $p3 = $null
try {
  $profile = '"--user-data-dir=' + $env:SUIRA_PROFILE + '"'
  $p1 = Start-Host ('--background --smoke-test --instance-id=' + $env:SUIRA_ID1 + ' ' + $profile +
    ' "--diag-out=' + $env:SUIRA_IDLE_REPORT + '" --quit-after-ms=1800')
  Wait-Report $p1 $env:SUIRA_IDLE_REPORT 10
  $idleSample = Get-Process -Id $p1.Id
  $idleChildren = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($p1.Id)")
  $idleExit = Wait-Exit $p1 10000

  $p2 = Start-Host ('--ipc-tool-selftest --instance-id=' + $env:SUIRA_ID2 + ' ' + $profile +
    ' "--diag-out=' + $env:SUIRA_TOOL_REPORT + '"')
  $toolExit = Wait-Exit $p2 60000

  $p3 = Start-Host ('"' + $env:SUIRA_MD + '" --instance-id=' + $env:SUIRA_ID3 + ' ' + $profile + ' --quit-after-ms=3200')
  $mdExit = Wait-Exit $p3 15000

  @{
    idleExit = $idleExit
    idlePrivateBytes = $idleSample.PrivateMemorySize64
    idleWorkingSetBytes = $idleSample.WorkingSet64
    idleChildCount = $idleChildren.Count
    toolExit = $toolExit
    mdExit = $mdExit
  } | ConvertTo-Json -Compress
} finally {
  foreach ($p in @($p1, $p2, $p3)) {
    if ($null -ne $p) {
      if (!$p.HasExited) { $p.Kill(); $p.WaitForExit() }
      $p.Dispose()
    }
  }
}`;

  const result = runPowerShell(script, {
    SUIRA_EXE: hostExe,
    SUIRA_PROFILE: profileDir,
    SUIRA_IDLE_REPORT: idleReport,
    SUIRA_TOOL_REPORT: toolReport,
    SUIRA_MD: mdFile,
    SUIRA_ID1: `acc-idle-${randomUUID()}`,
    SUIRA_ID2: `acc-tools-${randomUUID()}`,
    SUIRA_ID3: `acc-md-${randomUUID()}`
  });

  return {
    result,
    idle: JSON.parse(fs.readFileSync(idleReport, 'utf8')),
    tools: JSON.parse(fs.readFileSync(toolReport, 'utf8')),
    profileDir
  };
}

function verifySourceContracts() {
  const traySrc = fs.readFileSync(path.join(root, 'native', 'src', 'host_tray.cpp'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(root, 'native', 'src', 'suira_host_main.cpp'), 'utf8');
  const wvSrc = fs.readFileSync(path.join(root, 'native', 'src', 'webview2_host.cpp'), 'utf8');
  const backendSrc = fs.readFileSync(path.join(root, 'native', 'src', 'host_backends.cpp'), 'utf8');

  for (const token of ['WM_POWERBROADCAST', 'WM_WTSSESSION_CHANGE', 'RecoverSystemIntegrations', 'SyncAutoLaunch']) {
    assert.ok(traySrc.includes(token), `host_tray.cpp missing ${token}`);
  }
  for (const token of ['SetUnhandledExceptionFilter', 'crash-native.log', 'suira://', 'pending-open-file.txt']) {
    assert.ok(mainSrc.includes(token) || traySrc.includes(token), `native host missing ${token}`);
  }
  assert.ok(wvSrc.includes('CreateCoreWebView2EnvironmentWithOptions'), 'public WebView2 Loader API missing');
  assert.ok(!wvSrc.includes('CreateWebViewEnvironmentWithOptionsInternal'), 'private WebView2 bootstrap must not return');
  assert.ok(wvSrc.includes('add_NewBrowserVersionAvailable'), 'runtime update recovery hook missing');
  for (const token of ['add_ProcessFailed', 'add_WindowCloseRequested', 'onReady', 'onClosed']) {
    assert.ok(wvSrc.includes(token), `webview2_host.cpp missing ${token}`);
  }
  assert.ok(backendSrc.includes('ERROR_FILE_NOT_FOUND'), 'host_backends.cpp missing WebView2 Runtime recovery');
  assert.ok(backendSrc.includes('developer.microsoft.com/microsoft-edge/webview2/'),
    'host_backends.cpp missing official Runtime download route');
  assert.ok(backendSrc.includes('HandleLicenseConsumeTrial'), 'host_backends.cpp missing Pro trial gate');

  for (const asset of ['assets/fonts/MiSansVF.ttf', 'assets/fonts/MiSans-LICENSE.pdf']) {
    const full = path.join(root, asset);
    assert.ok(fs.existsSync(full) && fs.statSync(full).size > 1000, `Required font asset missing: ${asset}`);
  }
}

function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('Native acceptance test requires Windows x64');
    return;
  }
  verifySourceContracts();
  compileHost();
  const tempDir = fs.mkdtempSync(path.join(tmpRoot, 'suira-native-accept-'));
  try {
    const { result, idle, tools, profileDir } = probeIdleAndTools(tempDir);
    assert.equal(result.idleExit, 0, 'Idle smoke run failed');
    assert.equal(idle.smokeTestPassed, true);
    assert.equal(result.idleChildCount, 0, `Expected 0 idle child processes, got ${result.idleChildCount}`);
    assert.ok(result.idlePrivateBytes < 30 * 1024 ** 2,
      `Expected idle private commit < 30 MiB, got ${mib(result.idlePrivateBytes)} MiB`);
    assert.ok(result.idleWorkingSetBytes < 40 * 1024 ** 2,
      `Expected idle working set < 40 MiB, got ${mib(result.idleWorkingSetBytes)} MiB`);

    assert.equal(result.toolExit, 0, JSON.stringify(tools));
    assert.equal(tools.ipcToolSelfTest?.passed, true, JSON.stringify(tools.ipcToolSelfTest));
    for (const id of EXPECTED_TOOLS) {
      const entry = tools.ipcToolSelfTest.tools[id];
      assert.deepEqual(entry, { accepted: true, ready: true, closed: true }, `Tool ${id} lifecycle failed`);
    }
    assert.ok(tools.privateBytes < 20 * 1024 ** 2,
      `Expected post-tool-close private commit < 20 MiB, got ${mib(tools.privateBytes)} MiB`);

    assert.equal(result.mdExit, 0, 'Markdown CLI open run failed');
    const dbPath = path.join(profileDir, 'suira.db');
    assert.ok(fs.existsSync(dbPath), 'suira.db should be created in profile');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, kind, title, text, pinned, encrypted FROM items').all();
      assert.equal(rows.length, 1, `CLI .md file open should import 1 document into SQLite (got ${rows.length})`);
      assert.equal(rows[0].kind, 'text');
      assert.equal(rows[0].pinned, 1);
      if (rows[0].encrypted === 1) {
        assert.ok(!String(rows[0].text || '').includes('随序原生验收文档'),
          'Encrypted SQLite row should not leak plaintext');
      } else {
        assert.ok(rows[0].title === 'acceptance-note' || String(rows[0].text || '').includes('随序原生验收文档'),
          'Unencrypted SQLite row should preserve markdown title/body');
      }
    } finally {
      db.close();
    }

    console.log(`Native acceptance passed: idle ${mib(result.idlePrivateBytes)} MiB commit / ${mib(result.idleWorkingSetBytes)} MiB WS (0 children), ` +
      `all ${EXPECTED_TOOLS.length} WebView2 tool windows opened+closed -> ${mib(tools.privateBytes)} MiB commit, CLI .md import verified.`);
  } finally {
    if (path.dirname(tempDir) === tmpRoot) {
      try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); } catch {}
    }
  }
}

main();
