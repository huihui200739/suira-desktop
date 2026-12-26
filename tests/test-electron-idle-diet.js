'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { connectWs } = require('../tools/cdp-browser');
const { resolveElectronExe } = require('../tools/dev-start');

const root = path.resolve(__dirname, '..');
const forbiddenHosts = ['foreground-host.exe', 'key-watch-host.exe', 'island-pointer-host.exe', 'capture-host.exe'];

function checkSource(source) {
  const body = name => {
    const match = source.match(new RegExp('^(?:async )?function ' + name + '\\([^\\n]*\\{\\r?\\n([\\s\\S]*?)^}', 'm'));
    assert.ok(match, name + '() must be defined');
    return match[1];
  };
  const initialize = body('initialize');
  assert.doesNotMatch(initialize, /\b(?:warmQuick|warmClipboard|createQuickWindow|createClipboardBarWindow)\b/,
    'Startup must not prewarm hidden launcher renderers');
  assert.match(initialize, /setTimeout\(\(\) => \{\s*if \(!isQuitting\) appIndex\.ensure\(\{background:true\}\)/,
    'Keep application indexing deferred');
  assert.doesNotMatch(initialize, /session\.defaultSession|voice\.registerPreload\(/,
    'Boot must not create a session just to install the theme preload');
  assert.match(source, /app\.on\('session-created',[\s\S]*?registerPreloadScript\([^;\n]*'theme-preload\.js'/);
  const idleExpression = source.match(/^const HOT_LAUNCHER_IDLE_MS\s*=\s*([\d_ *]+);/m)?.[1];
  assert.ok(idleExpression, 'Define the launcher idle timeout in milliseconds');
  const idleMs = idleExpression.split('*').map(value => Number(value.replaceAll('_', '')))
    .reduce((total, value) => total * value, 1);
  assert.ok(idleMs > 0 && idleMs <= 30_000, 'Hidden launchers must be released within 30 seconds');
  assert.match(body('showQuickPanel'), /\bcreateQuickWindow\(\)/);
  assert.match(body('showClipboardBar'), /\bcreateClipboardBarWindow\(\)/);
  for (const name of ['hideQuickPanel', 'hideClipboardBar']) {
    assert.match(body(name), /scheduleIdleTeardown\([^;\n]+HOT_LAUNCHER_IDLE_MS\)/);
  }

  assert.match(body('nativeInputBridgeAvailable'), /try\s*\{\s*return require\('\.\/lib\/native-input-bridge'\)\.isAvailable\(\)/);
  assert.match(initialize, /if \(!nativeInputBridgeAvailable\(\)\) \{\s*foregroundProbe\.nativeHostReady = nativeHost\('foreground-host'\)/);
  assert.match(initialize, /foregroundProbe\.start\(\)/);
  const pointer = body('setupIslandPointer');
  assert.match(pointer, /const useNative = nativeInputBridgeAvailable\(\)/);
  assert.match(pointer, /useNative \? undefined : await nativeHost\('island-pointer-host'\)/);
  assert.match(pointer, /new IslandPointerProbe\(\{\s*executable, useNative,/);
  for (const name of ['setupAltPeekProbe', 'setupMomentaryProbe']) {
    const probe = body(name);
    assert.match(probe, /const useNative = nativeInputBridgeAvailable\(\)/);
    assert.match(probe, /useNative \? '' : await nativeHost\('key-watch-host'\)/);
    assert.match(probe, /new KeyWatchProbe\(\{[^}]*\bnativeHost: keyWatchHost \|\| '',\s*useNative,/);
  }
  assert.doesNotMatch(initialize, /\b(?:prepareCaptureHost|readyCaptureHost)\s*\(/);
  assert.match(body('readyCaptureHost'), /if\s*\(\s*!captureHost\s*\)\s*captureHost\s*=\s*prepareCaptureHost\(\)/);
  console.log('PASS startup contracts, on-demand launchers and ' + idleMs + ' ms launcher timeout');
}

function sampleProcessTree(pid) {
  const query = [
    "$ErrorActionPreference = 'Stop'",
    '$snapshot = Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId,CommandLine,WorkingSetSize,PrivatePageCount',
    '$tree = @($snapshot | Where-Object ProcessId -eq ' + pid + ')',
    'for ($index = 0; $index -lt $tree.Count; $index++) {',
    '  $tree += @($snapshot | Where-Object ParentProcessId -eq $tree[$index].ProcessId)',
    '}',
    '$rows = @($tree | Select-Object ProcessId,Name,WorkingSetSize,PrivatePageCount,',
    "  @{Name='Renderer';Expression={$_.CommandLine -match '(?:^|\\s)--type=renderer(?:\\s|$)'}},",
    "  @{Name='LegacyInputScript';Expression={$_.CommandLine -match '(?:foreground-helper|key-watch)\\.ps1'}})",
    'ConvertTo-Json -InputObject $rows -Compress'
  ].join('\n');
  const json = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000
  });
  return JSON.parse(json);
}

async function waitForStartup(child, profile) {
  const deadline = Date.now() + 15_000;
  const store = path.join(profile, 'suira.db');
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    if (fs.existsSync(store)) return;
    await delay(50);
  }
  assert.fail('Electron did not initialize its isolated user data');
}

async function closeElectron(child, exited, profile) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  let connection;
  try {
    const [port, endpoint] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
    connection = await connectWs('ws://127.0.0.1:' + port + endpoint, 1500);
    await connection.send('Browser.close').catch(() => {});
    await Promise.race([exited, delay(2000, null, { ref: false })]);
  } catch {
    // A failed startup may leave no DevTools endpoint to close.
  } finally {
    connection?.ws.close();
  }
  if (child.exitCode === null && child.signalCode === null) {
    execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true, timeout: 5000
    });
    await exited;
  }
}

async function checkLive() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('SKIP live Electron idle process sampling requires Windows x64');
    return;
  }
  assert.ok(require('../lib/native-input-bridge').isAvailable(), 'Build suira_input.dll before testing the native idle path');
  const executable = resolveElectronExe();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-electron-idle-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, [root, '--no-sandbox', '--background', '--remote-debugging-port=0',
    '--user-data-dir=' + profile], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let launchError;
  child.on('error', error => { launchError = error; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('close', resolve));
  try {
    await Promise.race([waitForStartup(child, profile), exited.then(() => {
      throw launchError || new Error('Electron quit during startup with code ' + child.exitCode);
    })]);
    await delay(3000);
    const processes = sampleProcessTree(child.pid);
    assert.equal(processes[0]?.ProcessId, child.pid, 'Electron main process must be alive at sampling time');
    const memory = property => (processes.reduce((sum, entry) => sum + entry[property], 0) / 1024 ** 2).toFixed(2);
    const counts = Object.fromEntries(forbiddenHosts.map(host => [host,
      processes.filter(entry => entry.Name.toLowerCase() === host).length]));
    const renderers = processes.filter(entry => entry.Renderer).length;
    const legacyInputScripts = processes.filter(entry => entry.LegacyInputScript).length;
    console.log('Idle process tree  ' + processes.length + ' processes, Working Set ' + memory('WorkingSetSize') +
      ' MB, Private Commit ' + memory('PrivatePageCount') + ' MB');
    console.log([...Object.entries(counts).map(([name, count]) => name + '=' + count),
      'renderers=' + renderers, 'legacy input scripts=' + legacyInputScripts].join(', '));
    const measuredChildren = JSON.stringify(processes);
    for (const [host, count] of Object.entries(counts)) assert.equal(count, 0, host + '  ' + measuredChildren);
    assert.equal(renderers, 0, 'Hidden Chromium renderers  ' + measuredChildren);
    assert.equal(legacyInputScripts, 0, 'Unexpected input PowerShell fallback  ' + measuredChildren);
  } catch (error) {
    if (stderr.trim()) console.error(stderr.trim());
    throw error;
  } finally {
    try {
      await closeElectron(child, exited, profile);
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  assert.equal(child.exitCode, 0, 'Electron should exit cleanly after the sample');
  console.log('PASS real Electron idle process tree');
}

async function main() {
  checkSource(fs.readFileSync(path.join(root, 'main.js'), 'utf8'));
  await checkLive();
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
