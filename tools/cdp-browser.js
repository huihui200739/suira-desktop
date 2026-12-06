'use strict';

/**
 * Shared / fallback headless Chrome CDP helper for UI regression tests.
 *
 * - When SUIRA_SHARED_CHROME_PORT is provided (e.g. by tools/run-tests.js),
 *   attaches to the already-running headless Chrome instance and creates an
 *   isolated BrowserContext + Page target in ~20ms instead of cold-starting
 *   a whole Chromium process per test.
 * - When invoked standalone (no shared browser env), spawns a dedicated
 *   low-priority headless Chrome instance on an ephemeral port and tears it
 *   down on close().
 * - Always lowers browser process priority to BELOW_NORMAL on Windows so UI
 *   tests avoid starving foreground desktop applications.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findChrome() {
  if (process.env.SUIRA_CHROME && fs.existsSync(process.env.SUIRA_CHROME)) {
    return process.env.SUIRA_CHROME;
  }
  return CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate)) || null;
}

function lowerPriority(pid) {
  if (!pid) return;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Best-effort: restricted sandboxes or already-exited children can ignore.
  }
}

function connectWs(wsUrl, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    const listeners = new Map();
    let nextId = 0;

    ws.addEventListener('open', () => {
      const send = (method, params = {}) => new Promise((res, rej) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`CDP timeout: ${method}`));
        }, timeoutMs);
        if (timer.unref) timer.unref();
        pending.set(id, { res, rej, timer });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          rej(err);
        }
      });

      const on = (eventMethod, handler) => {
        let set = listeners.get(eventMethod);
        if (!set) {
          set = new Set();
          listeners.set(eventMethod, set);
        }
        set.add(handler);
        return () => set.delete(handler);
      };

      const evaluate = async (expression) => {
        const result = await send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true
        });
        if (result.exceptionDetails) {
          const msg = result.exceptionDetails.exception?.description ||
            result.exceptionDetails.text || 'evaluate failed';
          throw new Error(msg);
        }
        return result.result ? result.result.value : undefined;
      };

      resolve({ ws, send, on, evaluate });
    });

    ws.addEventListener('error', (err) => reject(err?.error || new Error('CDP WebSocket error')));

    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.res(msg.result);
        return;
      }
      if (msg.method && listeners.has(msg.method)) {
        for (const fn of listeners.get(msg.method)) {
          try { fn(msg.params); } catch { /* ignore listener errors */ }
        }
      }
    });

    ws.addEventListener('close', () => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.rej(new Error('CDP WebSocket closed'));
      }
      pending.clear();
    });
  });
}

async function waitForActivePort(profileDir, child, maxMs = 15000) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`Chrome exited prematurely with code ${child.exitCode}`);
    }
    try {
      const text = fs.readFileSync(portFile, 'utf8');
      const first = Number(String(text).split(/\r?\n/)[0].trim());
      if (Number.isFinite(first) && first > 0) return first;
    } catch { /* not written yet */ }
    await sleep(25);
  }
  throw new Error('Chrome 调试端口未就绪');
}

async function waitForBrowserVersion(port, maxMs = 12000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) {
        const info = await res.json();
        if (info && info.webSocketDebuggerUrl) return info;
      }
    } catch { /* not ready yet */ }
    await sleep(30);
  }
  throw new Error('Chrome 调试目标未就绪');
}

/**
 * Start a long-lived headless Chrome daemon meant to be shared across multiple tests.
 */
async function startSharedBrowser(options = {}) {
  const chromePath = options.chromePath || findChrome();
  if (!chromePath) throw new Error('未找到 Chrome/Edge');
  const profileDir = options.profileDir || fs.mkdtempSync(path.join(os.tmpdir(), 'suira-shared-chrome-'));
  const ownsProfile = !options.profileDir;

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--hide-scrollbars',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ];

  const child = spawn(chromePath, args, { stdio: 'ignore', windowsHide: true });
  lowerPriority(child.pid);

  let port;
  let version;
  try {
    port = await waitForActivePort(profileDir, child);
    version = await waitForBrowserVersion(port);
  } catch (err) {
    try { child.kill(); } catch {}
    if (ownsProfile) {
      try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
    }
    throw err;
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    const exited = new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('close', resolve);
    });
    try {
      const browserConn = await connectWs(version.webSocketDebuggerUrl, 4000);
      await browserConn.send('Browser.close').catch(() => {});
      try { browserConn.ws.close(); } catch {}
    } catch {
      try { child.kill(); } catch {}
    }
    await Promise.race([exited, sleep(1500)]);
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
      await Promise.race([exited, sleep(500)]);
    }
    if (ownsProfile) {
      try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }); } catch {}
    }
  };

  return { port, wsUrl: version.webSocketDebuggerUrl, child, profileDir, close };
}

/**
 * Open an isolated page session.
 * Automatically reuses SUIRA_SHARED_CHROME_PORT when present; otherwise starts
 * a dedicated low-priority headless Chrome and closes it when session.close() runs.
 */
async function openPageSession(options = {}) {
  const sharedPort = Number(options.port || process.env.SUIRA_SHARED_CHROME_PORT || 0);
  const width = Number(options.width) || 1280;
  const height = Number(options.height) || 800;
  const deviceScaleFactor = Number(options.deviceScaleFactor) || 1;

  if (sharedPort > 0) {
    const version = await waitForBrowserVersion(sharedPort, 8000);
    const browserConn = await connectWs(version.webSocketDebuggerUrl);
    let browserContextId = null;
    let targetId = null;
    let pageConn = null;
    try {
      const ctx = await browserConn.send('Target.createBrowserContext', { disposeOnDetach: true });
      browserContextId = ctx.browserContextId;
      const created = await browserConn.send('Target.createTarget', {
        url: 'about:blank',
        width,
        height,
        browserContextId
      });
      targetId = created.targetId;
      const pageWsUrl = `ws://127.0.0.1:${sharedPort}/devtools/page/${targetId}`;
      pageConn = await connectWs(pageWsUrl);
      await pageConn.send('Page.enable');
      await pageConn.send('Runtime.enable');
      if (options.width || options.height || options.deviceScaleFactor) {
        await pageConn.send('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor,
          mobile: false
        });
      }
      if (options.colorScheme) {
        await pageConn.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: options.colorScheme }]
        });
      }
    } catch (err) {
      if (pageConn) try { pageConn.ws.close(); } catch {}
      if (targetId) await browserConn.send('Target.closeTarget', { targetId }).catch(() => {});
      if (browserContextId) await browserConn.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      try { browserConn.ws.close(); } catch {}
      throw err;
    }

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try { pageConn.ws.close(); } catch {}
      try { await browserConn.send('Target.closeTarget', { targetId }); } catch {}
      try { await browserConn.send('Target.disposeBrowserContext', { browserContextId }); } catch {}
      try { browserConn.ws.close(); } catch {}
    };

    return {
      shared: true,
      port: sharedPort,
      child: null,
      ws: pageConn.ws,
      send: pageConn.send,
      on: pageConn.on,
      evaluate: pageConn.evaluate,
      close
    };
  }

  // Standalone fallback: launch a dedicated low-priority browser.
  const browser = await startSharedBrowser({
    chromePath: options.chromePath,
    profileDir: options.profileDir
  });
  try {
    const session = await openPageSession({
      ...options,
      port: browser.port
    });
    const innerClose = session.close;
    session.shared = false;
    session.child = browser.child;
    session.close = async () => {
      await innerClose();
      await browser.close();
    };
    return session;
  } catch (err) {
    await browser.close();
    throw err;
  }
}

/**
 * Fast replacement for `chrome --headless --virtual-time-budget=... --dump-dom`.
 * Runs inside an isolated tab on the shared browser (or standalone fallback),
 * advancing virtual time deterministically until budget expires or probe matches.
 */
async function dumpDomVirtual(targetUrl, options = {}) {
  const width = Number(options.width) || 1180;
  const height = Number(options.height) || 820;
  const budget = Number(options.virtualTimeBudget) || 6000;
  const session = await openPageSession({
    port: options.port,
    width,
    height,
    deviceScaleFactor: Number(options.deviceScaleFactor) || 1,
    colorScheme: options.colorScheme
  });
  try {
    let loadedDone;
    const loadedPromise = new Promise((resolve) => { loadedDone = resolve; });
    session.on('Page.loadEventFired', () => loadedDone());

    let budgetDone;
    const budgetPromise = new Promise((resolve) => { budgetDone = resolve; });
    session.on('Emulation.virtualTimeBudgetExpired', () => budgetDone());

    await session.send('Page.navigate', { url: targetUrl });
    await Promise.race([loadedPromise, sleep(8000)]);

    await session.send('Emulation.setVirtualTimePolicy', {
      policy: 'advance',
      budget,
      maxVirtualTimeTaskStarvationCount: 10000
    });

    await Promise.race([budgetPromise, sleep(Math.max(15000, budget * 2))]);
    const html = await session.evaluate('document.documentElement ? document.documentElement.outerHTML : ""');
    return String(html || '');
  } finally {
    await session.close();
  }
}

module.exports = {
  CHROME_CANDIDATES,
  findChrome,
  lowerPriority,
  connectWs,
  startSharedBrowser,
  openPageSession,
  dumpDomVirtual
};
