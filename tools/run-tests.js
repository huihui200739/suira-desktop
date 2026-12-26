'use strict';

/**
 * Fast, low-priority unified test runner for Suira Desktop.
 *
 * Speeds up the full regression suite while keeping foreground desktop apps smooth:
 *   1. Runs pure JS unit tests in isolated worker_threads (eliminates ~70x Windows
 *      Node process cold starts and Defender re-scan spikes).
 *   2. Launches ONE shared low-priority headless Chrome daemon for all CDP UI tests,
 *      so each UI suite runs in an isolated BrowserContext tab (~20ms vs ~3000ms).
 *   3. Caps parallelism conservatively (<= half of logical CPU cores, max 4 by default)
 *      and lowers process priority to BELOW_NORMAL (or LOW with --gentle).
 *   4. Supports --changed to run only tests impacted by current git changes using a
 *      static require/asset dependency graph.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { startSharedBrowser, lowerPriority } = require('./cdp-browser');

const ROOT = path.resolve(__dirname, '..');
const PKG_PATH = path.join(ROOT, 'package.json');

// Tests that connect to headless Chrome via CDP (benefit from shared browser).
const CHROME_TESTS = new Set([
  'tests/test-agent-radar-ui.js',
  'tests/test-design-spec-rules.js',
  'tests/test-eight-ui-fixes.js',
  'tests/test-onboarding-stage.js',
  'tests/test-perf-hygiene.js',
  'tests/test-render.js',
  'tests/test-shelf-view.js',
  'tools/panel-shot.js',
  'tools/island-check.js',
  'tools/notes-check.js',
  'tools/text-layout-check.js',
  'tools/clipboardbar-check.js',
  'tools/confirm-check.js',
  'tools/overlay-check.js',
  'tools/shortcut-check.js'
]);

// Tests that launch real Electron, native Win32 FFI (koffi), or C#/PowerShell hosts
// where a dedicated child process is safer than worker_threads.
const CHILD_PROCESS_TESTS = new Set([
  'tests/test-ui-visual-system.js',
  'tests/test-native-clipboard-listener.js',
  'tests/test-native-input-core.js',
  'tests/test-dxgi-capture.js',
  'tests/test-simd-stitch.js',
  'tests/test-native-winocr.js',
  'tests/test-sqlite-store.js',
  'tests/test-electron-idle-diet.js',
  'tests/test-panel-native.js',
  'tests/test-native-capture.js',
  'tests/test-inject.js',
  'tests/test-foreground.js',
  'tests/test-key-watch.js',
  'tests/test-island-wake.js',
  'tools/ui-fixes-check.js',
  'tools/hardening-check.js',
  'tools/document-editor-check.js',
  'tools/document-modes-check.js',
  'tools/electron-pin-drag-check.js'
]);

// Real Electron E2E tests (run with conservative concurrency <= 2 to keep RAM/GPU smooth).
const ELECTRON_TESTS = new Set([
  'tests/test-ui-visual-system.js',
  'tools/ui-fixes-check.js',
  'tools/hardening-check.js',
  'tools/document-editor-check.js',
  'tools/document-modes-check.js',
  'tools/electron-pin-drag-check.js'
]);

// These Win32 probes measure process-wide resources or have a tight startup budget.
// Keep them clear of parallel graphics initialization, workers and browser cold starts.
const EXCLUSIVE_WINDOWS_UNIT_TESTS = new Set([
  'tests/test-native-input-core.js',
  'tests/test-foreground.js',
  'tests/test-dxgi-capture.js'
]);

const ALWAYS_RUN_ON_CHANGED = new Set([
  'tools/check-source-lines.js',
  'tools/token-lint.js',
  'tools/theme-css.js'
]);

function parseArgs(argv) {
  const opts = {
    unit: false,
    chrome: false,
    electron: false,
    changed: false,
    gentle: false,
    verbose: false,
    list: false,
    noSharedChrome: false,
    base: '',
    filter: '',
    files: [],
    jobs: 0
  };
  for (const arg of argv) {
    if (arg === '--unit') opts.unit = true;
    else if (arg === '--chrome') opts.chrome = true;
    else if (arg === '--electron') opts.electron = true;
    else if (arg === '--changed') opts.changed = true;
    else if (arg === '--gentle') opts.gentle = true;
    else if (arg === '--verbose' || arg === '-v') opts.verbose = true;
    else if (arg === '--list') opts.list = true;
    else if (arg === '--no-shared-chrome') opts.noSharedChrome = true;
    else if (arg.startsWith('--base=')) opts.base = arg.slice('--base='.length).trim();
    else if (arg.startsWith('--filter=')) opts.filter = arg.slice('--filter='.length).trim().toLowerCase();
    else if (arg.startsWith('--files=')) {
      opts.files = arg.slice('--files='.length).split(',').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
    }
    else if (arg.startsWith('--jobs=')) opts.jobs = Math.max(1, Number(arg.slice('--jobs='.length)) || 1);
  }
  if (!opts.jobs) {
    const envJobs = Number(process.env.SUIRA_TEST_JOBS || 0);
    const cpuCount = Math.max(1, os.cpus().length);
    const defaultJobs = opts.gentle ? 2 : Math.min(4, Math.max(2, Math.floor(cpuCount / 2)));
    opts.jobs = envJobs > 0 ? envJobs : defaultJobs;
  }
  return opts;
}

function loadManifest() {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const raw = pkg.scripts['test:serial'] || pkg.scripts.test || '';
  const entries = [];
  for (const part of raw.split('&&')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length || tokens[0] !== 'node' || !tokens[1]) continue;
    const relFile = tokens[1].replace(/\\/g, '/');
    const args = tokens.slice(2);
    let tier = 'unit';
    if (ELECTRON_TESTS.has(relFile)) tier = 'electron';
    else if (CHROME_TESTS.has(relFile)) tier = 'chrome';
    const mode = CHILD_PROCESS_TESTS.has(relFile) ? 'child' : 'worker';
    entries.push({ id: [relFile, ...args].join(' '), file: relFile, args, tier, mode });
  }
  return entries;
}

function normalizeRel(filePath) {
  return path.relative(ROOT, path.resolve(ROOT, filePath)).replace(/\\/g, '/');
}

/**
 * Build a static dependency graph from source files so --changed can accurately
 * map edited lib/src/tools/assets files to the tests that exercise them.
 */
function buildDependencyMap(entries) {
  const fileCache = new Map();
  const readCached = (rel) => {
    if (fileCache.has(rel)) return fileCache.get(rel);
    const full = path.join(ROOT, rel);
    let text = '';
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        text = fs.readFileSync(full, 'utf8');
      }
    } catch { text = ''; }
    fileCache.set(rel, text);
    return text;
  };

  const resolveLocalRequire = (fromRel, spec) => {
    if (!spec.startsWith('.')) return null;
    const baseDir = path.dirname(path.join(ROOT, fromRel));
    const rawTarget = path.resolve(baseDir, spec);
    for (const candidate of [rawTarget, `${rawTarget}.js`, `${rawTarget}.mjs`, `${rawTarget}.cjs`, path.join(rawTarget, 'index.js')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return normalizeRel(candidate);
      }
    }
    return null;
  };

  const extractDeps = (rel) => {
    const text = readCached(rel);
    const codeDeps = new Set();
    const assetRefs = new Set();
    if (!text) return { codeDeps, assetRefs };

    // 1. require('...') / import ... from '...' (followed transitively)
    for (const m of text.matchAll(/(?:require\(\s*['"]([^'"]+)['"]\s*\)|from\s+['"]([^'"]+)['"])/g)) {
      const spec = m[1] || m[2];
      const resolved = resolveLocalRequire(rel, spec);
      if (resolved) codeDeps.add(resolved);
    }

    // 2. Explicit string references to lib/*, src/*, assets/*, tools/*, main.js, preload.js
    //    (recorded as direct refs; not expanded transitively so static source checks on main.js
    //    don't pull in all 90 unrelated lib/* modules when only one module changes).
    for (const m of text.matchAll(/['"]((?:lib|src|assets|tools|tests)\/[A-Za-z0-9_./-]+\.(?:js|mjs|cjs|css|html|ps1|cs)|main\.js|preload\.js|pin-preload\.js|voice-preload\.js|toast-preload\.js)['"]/g)) {
      const candidate = m[1].replace(/\\/g, '/');
      if (fs.existsSync(path.join(ROOT, candidate))) assetRefs.add(candidate);
    }

    // 3. path.join(..., 'src', 'foo.js') or path.join(..., 'lib', 'bar.js')
    for (const m of text.matchAll(/['"](src|lib|assets|tools)['"]\s*,\s*['"]([A-Za-z0-9_.-]+\.(?:js|mjs|css|html|ps1|cs))['"]/g)) {
      const candidate = `${m[1]}/${m[2]}`;
      if (fs.existsSync(path.join(ROOT, candidate))) assetRefs.add(candidate);
    }

    return { codeDeps, assetRefs };
  };

  const transitiveCache = new Map();
  const collectTransitive = (rel) => {
    if (transitiveCache.has(rel)) return transitiveCache.get(rel);
    const visited = new Set([rel]);
    const queue = [rel];
    while (queue.length) {
      const cur = queue.shift();
      const { codeDeps, assetRefs } = extractDeps(cur);
      for (const ref of assetRefs) visited.add(ref);
      for (const dep of codeDeps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    transitiveCache.set(rel, visited);
    return visited;
  };

  const map = new Map();
  for (const entry of entries) {
    const dependencies = collectTransitive(entry.file);
    // These tests load the renderer through Electron, outside the require graph.
    if (['tools/document-editor-check.js', 'tools/document-modes-check.js'].includes(entry.file)) {
      for (const file of [
        'src/index.html', 'src/workspace.js', 'src/document-editor.css', 'src/workspace-mist.css',
        'src/markdown-format.js', 'tools/document-source-editor.mjs', 'tools/document-editor-entry.mjs',
        'tools/document-menu.mjs', 'src/vendor/document-source-editor.js', 'src/vendor/document-editor.js'
      ]) dependencies.add(file);
    }
    map.set(entry.id, dependencies);
  }
  return map;
}

function getChangedFiles(baseRef) {
  const files = new Set();
  const runGit = (args) => {
    try {
      return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return ''; }
  };

  if (baseRef) {
    for (const line of runGit(['diff', '--name-only', `${baseRef}...HEAD`]).split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim().replace(/\\/g, '/'));
    }
  }
  for (const line of runGit(['diff', '--name-only', 'HEAD']).split(/\r?\n/)) {
    if (line.trim()) files.add(line.trim().replace(/\\/g, '/'));
  }
  for (const line of runGit(['status', '--porcelain']).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const raw = line.slice(3).trim();
    const clean = raw.includes(' -> ') ? raw.split(' -> ').pop().trim() : raw;
    if (clean) files.add(clean.replace(/\\/g, '/'));
  }
  return [...files];
}

function selectChangedEntries(entries, changedFiles) {
  if (!changedFiles.length) return [];
  const changedSet = new Set(changedFiles);
  // Global config or shared test infrastructure changes warrant running matching suites.
  const runAll = changedFiles.some((f) => f === 'tools/run-tests.js' || f === 'tools/cdp-browser.js');
  if (runAll) return entries;

  const depMap = buildDependencyMap(entries);
  return entries.filter((entry) => {
    if (ALWAYS_RUN_ON_CHANGED.has(entry.file)) return true;
    if (changedSet.has(entry.file)) return true;
    const deps = depMap.get(entry.id);
    if (!deps) return false;
    for (const changed of changedFiles) {
      if (deps.has(changed)) return true;
    }
    return false;
  });
}

function setSelfPriority(gentle) {
  try {
    const level = gentle
      ? os.constants.priority.PRIORITY_LOW
      : os.constants.priority.PRIORITY_BELOW_NORMAL;
    os.setPriority(process.pid, level);
  } catch { /* best-effort */ }
}

function runInWorker(entry, extraEnv) {
  const start = Date.now();
  return new Promise((resolve) => {
    const scriptPath = path.join(ROOT, entry.file);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code, err) => {
      if (settled) return;
      settled = true;
      if (err) stderr += (stderr ? '\n' : '') + (err.stack || err.message || String(err));
      resolve({ entry, code, ms: Date.now() - start, stdout, stderr, runner: 'worker' });
    };

    const worker = new Worker(scriptPath, {
      argv: entry.args,
      env: { ...process.env, ...extraEnv },
      stdout: true,
      stderr: true
    });

    const timeoutMs = entry.tier === 'chrome' ? 90000 : 60000;
    const timer = setTimeout(() => {
      stderr += `\n[run-tests] timed out after ${timeoutMs}ms`;
      worker.terminate().catch(() => {});
      finish(124);
    }, timeoutMs);
    if (timer.unref) timer.unref();

    worker.stdout?.setEncoding('utf8');
    worker.stderr?.setEncoding('utf8');
    worker.stdout?.on('data', (chunk) => { stdout += chunk; });
    worker.stderr?.on('data', (chunk) => { stderr += chunk; });
    worker.on('error', (err) => {
      clearTimeout(timer);
      finish(1, err);
    });
    worker.on('exit', (code) => {
      clearTimeout(timer);
      finish(code ?? 0);
    });
  });
}

function runInChild(entry, extraEnv, gentle) {
  const start = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code, err) => {
      if (settled) return;
      settled = true;
      if (err) stderr += (stderr ? '\n' : '') + (err.stack || err.message || String(err));
      resolve({ entry, code, ms: Date.now() - start, stdout, stderr, runner: 'child' });
    };

    const child = spawn(process.execPath, [entry.file, ...entry.args], {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    try {
      const level = gentle
        ? os.constants.priority.PRIORITY_LOW
        : os.constants.priority.PRIORITY_BELOW_NORMAL;
      if (child.pid) os.setPriority(child.pid, level);
    } catch { /* best-effort */ }

    const timeoutMs = entry.tier === 'electron' ? 120000 : 90000;
    const timer = setTimeout(() => {
      stderr += `\n[run-tests] timed out after ${timeoutMs}ms`;
      try { child.kill(); } catch {}
      finish(124);
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish(1, err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code === null ? 1 : code);
    });
  });
}

async function runPool(items, concurrency, workerFn) {
  const results = [];
  let cursor = 0;
  const count = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      const res = await workerFn(items[index]);
      results[index] = res;
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  setSelfPriority(opts.gentle);

  let entries = loadManifest();
  if (opts.unit || opts.chrome || opts.electron) {
    entries = entries.filter((e) =>
      (opts.unit && e.tier === 'unit') ||
      (opts.chrome && e.tier === 'chrome') ||
      (opts.electron && e.tier === 'electron')
    );
  }
  if (opts.files.length) {
    entries = selectChangedEntries(entries, opts.files);
    console.log(`定向增量测试：针对 ${opts.files.length} 个文件，匹配 ${entries.length} 项测试`);
  } else if (opts.changed) {
    const changedFiles = getChangedFiles(opts.base);
    if (!changedFiles.length) {
      console.log('未检测到改动文件，跳过增量测试（如需全量请运行 npm test）。');
      return;
    }
    entries = selectChangedEntries(entries, changedFiles);
    console.log(`增量测试：检测到 ${changedFiles.length} 个改动文件，匹配 ${entries.length} 项测试`);
  }
  if (opts.filter) {
    entries = entries.filter((e) => e.id.toLowerCase().includes(opts.filter));
  }

  if (opts.list) {
    for (const e of entries) {
      console.log(`${e.tier.padEnd(8)} ${e.mode.padEnd(6)} ${e.id}`);
    }
    console.log(`Total: ${entries.length}`);
    return;
  }

  if (!entries.length) {
    console.log('没有匹配的测试项。');
    return;
  }

  const unitEntries = entries.filter((e) => e.tier === 'unit');
  const chromeEntries = entries.filter((e) => e.tier === 'chrome');
  const electronEntries = entries.filter((e) => e.tier === 'electron');

  const totalStart = Date.now();
  const allResults = [];
  let failedCount = 0;

  const report = (res) => {
    allResults.push(res);
    const ok = res.code === 0;
    if (!ok) failedCount += 1;
    const tag = ok ? 'PASS' : 'FAIL';
    const msStr = `${res.ms}ms`.padStart(6);
    console.log(`  ${tag}  ${msStr}  [${res.entry.tier}/${res.runner}] ${res.entry.id}`);
    if (!ok || opts.verbose) {
      if (res.stdout.trim()) process.stdout.write(res.stdout.trimEnd() + '\n');
      if (res.stderr.trim()) process.stderr.write(res.stderr.trimEnd() + '\n');
    }
  };

  console.log(
    `Suira Test Runner: ${entries.length} 项` +
    ` (unit=${unitEntries.length}, chrome=${chromeEntries.length}, electron=${electronEntries.length})` +
    ` | 并发=${opts.jobs} | 优先级=${opts.gentle ? 'LOW' : 'BELOW_NORMAL'}`
  );

  const exclusiveUnits = process.platform === 'win32'
    ? unitEntries.filter((entry) => EXCLUSIVE_WINDOWS_UNIT_TESTS.has(entry.file))
    : [];
  for (const entry of exclusiveUnits) {
    report(await runInChild(entry, {}, opts.gentle));
  }

  // Kick off shared headless Chrome startup in parallel with the remaining unit tests.
  let sharedBrowserPromise = null;
  if (chromeEntries.length > 0 && !opts.noSharedChrome) {
    sharedBrowserPromise = startSharedBrowser().catch((err) => {
      console.warn(`共享无头浏览器启动失败，将回退单测独立模式: ${err.message}`);
      return null;
    });
  }

  // Phase 1: Pure JS unit tests & static checks (worker_threads pool + native child fallbacks).
  if (unitEntries.length > 0) {
    const unitWorkers = unitEntries.filter((e) => e.mode === 'worker');
    const unitChildren = unitEntries.filter((e) => e.mode === 'child' && !exclusiveUnits.includes(e));

    // Run worker tests with configured concurrency, and native child tests alongside capped at 2.
    await Promise.all([
      runPool(unitWorkers, opts.jobs, async (entry) => {
        const res = await runInWorker(entry, {});
        report(res);
        return res;
      }),
      runPool(unitChildren, Math.min(2, opts.jobs), async (entry) => {
        const res = await runInChild(entry, {}, opts.gentle);
        report(res);
        return res;
      })
    ]);
  }

  // Phase 2: Headless Chrome UI checks sharing ONE single low-priority Chrome process.
  let sharedBrowser = null;
  try {
    if (chromeEntries.length > 0) {
      sharedBrowser = sharedBrowserPromise ? await sharedBrowserPromise : null;
      const chromeEnv = sharedBrowser ? { SUIRA_SHARED_CHROME_PORT: String(sharedBrowser.port) } : {};
      // panel-shot runs a real-time 250px/s keycap pointer sweep sensitive to compositor contention;
      // run it solo on the already-warm shared browser after the parallel Chrome batch completes.
      const exclusiveChrome = chromeEntries.filter((e) => e.file === 'tools/panel-shot.js');
      const parallelChrome = chromeEntries.filter((e) => e.file !== 'tools/panel-shot.js');
      const chromeConcurrency = sharedBrowser ? Math.min(3, opts.jobs) : 1;
      await runPool(parallelChrome, chromeConcurrency, async (entry) => {
        const res = entry.mode === 'worker'
          ? await runInWorker(entry, chromeEnv)
          : await runInChild(entry, chromeEnv, opts.gentle);
        report(res);
        return res;
      });
      for (const entry of exclusiveChrome) {
        // Real-time pointer sweep tests (up to 1400px/s) need normal timer cadence to avoid skipping keycaps.
        try { os.setPriority(process.pid, os.constants.priority.PRIORITY_NORMAL); } catch {}
        if (sharedBrowser?.child?.pid) {
          try { os.setPriority(sharedBrowser.child.pid, os.constants.priority.PRIORITY_NORMAL); } catch {}
        }
        try {
          const res = entry.mode === 'worker'
            ? await runInWorker(entry, chromeEnv)
            : await runInChild(entry, chromeEnv, false);
          report(res);
        } finally {
          setSelfPriority(opts.gentle);
          if (sharedBrowser?.child?.pid) lowerPriority(sharedBrowser.child.pid);
        }
      }
    }
  } finally {
    if (sharedBrowser) await sharedBrowser.close().catch(() => {});
  }

  // Phase 3: Real Electron E2E checks use one window at a time to avoid desktop input and focus contention.
  if (electronEntries.length > 0) {
    const pinDrag = electronEntries.filter((e) => e.file === 'tools/electron-pin-drag-check.js');
    const otherElectron = electronEntries.filter((e) => e.file !== 'tools/electron-pin-drag-check.js');
    for (const entry of otherElectron) {
      const res = await runInChild(entry, {}, opts.gentle);
      report(res);
    }
    // Pin drag tests window focus/bounds; run isolated after other Electron windows close.
    for (const entry of pinDrag) {
      const res = await runInChild(entry, {}, opts.gentle);
      report(res);
    }
  }

  const totalMs = Date.now() - totalStart;
  const passedCount = allResults.length - failedCount;
  const slowest = [...allResults].sort((a, b) => b.ms - a.ms).slice(0, 5);
  console.log(`\n========== ${passedCount} 通过 / ${failedCount} 失败 | 总耗时 ${(totalMs / 1000).toFixed(2)}s ==========`);
  if (slowest.length) {
    console.log('最慢 5 项:');
    for (const item of slowest) {
      console.log(`  ${String(item.ms).padStart(6)}ms  ${item.entry.id}`);
    }
  }
  process.exit(failedCount ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
