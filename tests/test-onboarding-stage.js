'use strict';

/**
 * Verification suite for the upgraded desktop-stage Onboarding experience:
 * - Window controller lifecycle (on-demand create, reuse, destroy)
 * - IPC security boundary for the `onboarding` role
 * - Live Chromium rendering across all 4 steps in light & dark mode
 *   (hero keycaps, mock OCR/color scan practice, live keycap flip stage,
 *   compact readiness step, mute toggle, and tray-exit close handshake).
 */

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { createWindowBoundary } = require('../lib/window-ipc');
const { createOnboardingWindowController } = require('../lib/onboarding-window');
const { listOnboardingPresets } = require('../lib/onboarding-presets');
const { openPageSession, findChrome } = require('../tools/cdp-browser');

const ROOT = path.resolve(__dirname, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ttf': 'font/ttf'
};

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL  ${name}\n    ${error.stack || error.message}`);
  }
}

function startStaticServer(mockScript) {
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (rel === '__mock.js') {
      res.writeHead(200, { 'Content-Type': MIME['.js'] });
      res.end(mockScript);
      return;
    }
    const candidates = [path.join(ROOT, 'src', rel), path.join(ROOT, rel)];
    const filePath = candidates.find((p) => p.startsWith(ROOT) && fs.existsSync(p) && fs.statSync(p).isFile());
    if (!filePath) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    if (ext === '.html') {
      const html = fs.readFileSync(filePath, 'utf8');
      res.end(html.replace('<head>', '<head><script src="/__mock.js"></script>'));
      return;
    }
    res.end(fs.readFileSync(filePath));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function until(fn, timeoutMs = 6000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await wait(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

(async () => {
  console.log('\n== 独立桌面临场 Onboarding 验收 ==');

  await test('窗口控制器按需创建、复用并支持彻底销毁', async () => {
    const created = [];
    const fakeWindowIpc = {
      create(role, options) {
        assert.equal(role, 'onboarding');
        assert.equal(options.transparent, true);
        assert.equal(options.frame, false);
        assert.equal(options.show, false);
        const emitter = new EventEmitter();
        const win = Object.assign(emitter, {
          options,
          destroyed: false,
          shown: 0,
          focused: 0,
          loaded: [],
          webContents: Object.assign(new EventEmitter(), { setWindowOpenHandler() {} }),
          isDestroyed() { return this.destroyed; },
          isMinimized() { return false; },
          setMenuBarVisibility() {},
          show() { this.shown += 1; },
          focus() { this.focused += 1; },
          destroy() { this.destroyed = true; this.emit('closed'); },
          loadFile(file, opts) { this.loaded.push({ file, opts }); return Promise.resolve(); }
        });
        created.push(win);
        return win;
      }
    };
    const fakeScreen = {
      getCursorScreenPoint: () => ({ x: 500, y: 400 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } })
    };
    const ctrl = createOnboardingWindowController({ windowIpc: fakeWindowIpc, screen: fakeScreen });
    assert.equal(ctrl.isOpen(), false);
    const first = ctrl.open({ replay: false });
    assert.equal(first.ok, true);
    assert.equal(first.reused, false);
    assert.equal(ctrl.isOpen(), true);
    assert.equal(created.length, 1);
    created[0].emit('ready-to-show');
    assert.equal(created[0].shown, 1);

    const second = ctrl.open({ replay: true });
    assert.equal(second.reused, true);
    assert.equal(created.length, 1);
    assert.equal(created[0].focused, 2);

    ctrl.close();
    assert.equal(ctrl.isOpen(), false);
    assert.equal(created[0].destroyed, true);
  });

  await test('onboarding 窗口 IPC 边界只允许最小权限集合并拒绝越权设置写入', async () => {
    const ipcMain = new EventEmitter();
    const handlers = new Map();
    ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
    const srcDir = path.resolve(ROOT, 'src');
    const boundary = createWindowBoundary({
      ipcMain,
      srcDir,
      BrowserWindow: class { constructor() { this.webContents = {}; } }
    });
    const makeSender = (role, file) => {
      const contents = boundary.create(role, {}).webContents;
      contents.mainFrame = { url: pathToFileURL(path.join(srcDir, file)).href };
      return contents;
    };
    const onboarding = makeSender('onboarding', 'onboarding.html');
    const main = makeSender('main', 'index.html');

    boundary.handle('onboarding:presets', () => ({ ok: true }));
    boundary.handle('onboarding:close', () => ({ ok: true }));
    boundary.handle('onboarding:open', () => ({ ok: true }));
    boundary.handle('settings:update', (_e, patch) => ({ ok: true, patch }));
    boundary.handle('panel:run', () => ({ ok: true }));

    const invoke = (ch, sender, ...args) => handlers.get(ch)({ sender, senderFrame: sender.mainFrame }, ...args);

    assert.equal((await invoke('onboarding:presets', onboarding)).ok, true);
    assert.equal((await invoke('onboarding:close', onboarding, { completed: true })).ok, true);
    assert.equal((await invoke('onboarding:close', main, {})).code, 'IPC_FORBIDDEN');
    assert.equal((await invoke('onboarding:open', main, { replay: true })).ok, true);
    assert.equal((await invoke('onboarding:open', onboarding, {})).code, 'IPC_FORBIDDEN');
    assert.equal((await invoke('settings:update', onboarding, { panelGuideSeen: true })).ok, true);
    assert.equal((await invoke('settings:update', onboarding, { globalShortcutsEnabled: false })).code, 'IPC_FORBIDDEN');
    assert.equal((await invoke('panel:run', onboarding, 'capture')).code, 'IPC_FORBIDDEN');
  });

  if (findChrome()) {
    const presets = listOnboardingPresets();
    const mockScript = `(() => {
      window.__errors = [];
      window.addEventListener('error', e => window.__errors.push(String(e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason)));
      window.__applied = null;
      window.__closed = null;
      window.suira = {
        settings: {
          get: async () => ({ panelGuideSeen: false, onboardingPreset: 'balanced', globalShortcutsEnabled: true, altHoldPeek: true }),
          update: async (patch) => ({ ok: true, settings: patch })
        },
        onboarding: {
          presets: async () => ({
            ok: true,
            presets: ${JSON.stringify(presets)},
            globalEnabled: true,
            altHoldPeek: true,
            conflictPreview: [{ name: 'capture', accelerator: 'Alt+C', state: 'available' }]
          }),
          apply: async (payload) => { window.__applied = payload; return { ok: true, preset: payload.presetId }; },
          close: async (payload) => { window.__closed = payload; return { ok: true }; }
        },
        models: {
          status: async () => [{ id: 'voice', label: '语音模型', size: 128000000, ready: false }],
          installMissing: async () => ({ ok: true }),
          cancelBatch: async () => ({ ok: true, cancelled: true })
        }
      };
    })();`;

    const { server, port } = await startStaticServer(mockScript);
    const shotDir = process.env.SUIRA_ONBOARDING_SHOTS || '';
    if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

    try {
      await test('独立 onboarding.html 四步全流程、键帽翻牌、扫光提字取色、暗色主题与退场闭环', async () => {
        const session = await openPageSession({ width: 796, height: 604 });
        try {
          await session.send('Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-color-scheme', value: 'light' }]
          });
          await session.send('Page.navigate', { url: `http://127.0.0.1:${port}/onboarding.html` });
          await until(
            () => session.evaluate('Boolean(document.getElementById("panel-guide")?.open && document.querySelectorAll(".tour-hero-key").length === 4)'),
            6000,
            'standalone onboarding open'
          );
          // Start measuring the hitbox after the entrance animation and font layout,
          // without waiting for decorative infinite animations or masking hover motion.
          await session.evaluate('document.fonts.ready.then(()=>true)');
          await until(()=>session.evaluate(`(()=>{
            for(let el=document.querySelector('.tour-hero-key');el;el=el.parentElement){
              if(el.getAnimations().some(a=>a.playState==='running' && Number.isFinite(a.effect.getComputedTiming().endTime)))return false;
            }
            return true;
          })()`),3000,'guide entrance settled');

          const snap = async (name) => {
            if (!shotDir) return;
            await wait(240);
            const shot = await session.send('Page.captureScreenshot', { format: 'png' });
            fs.writeFileSync(path.join(shotDir, `${name}.png`), Buffer.from(shot.data, 'base64'));
          };

          // Step 0: Hero keycaps stay rock-steady under edge hover (zero hitbox jitter) + zero overflow
          for (const slot of ['0', '3']) {
            const beforeRect = await session.evaluate(`document.querySelector(".tour-hero-key[data-slot='${slot}']").getBoundingClientRect().toJSON()`);
            await session.send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: beforeRect.x + beforeRect.width / 2,
              y: beforeRect.bottom - 2
            });
            await wait(240);
            const hoverCheck = await session.evaluate(`(() => {
              const btn = document.querySelector(".tour-hero-key[data-slot='${slot}']");
              const rect = btn.getBoundingClientRect().toJSON();
              return { hovered: btn.matches(':hover'), rect };
            })()`);
            assert.equal(hoverCheck.hovered, true, `Slot ${slot} must remain hovered at bottom edge without jitter`);
            assert.ok(Math.abs(hoverCheck.rect.top - beforeRect.top) < 0.5, `Slot ${slot} hitbox must not shift on hover`);
            assert.ok(Math.abs(hoverCheck.rect.left - beforeRect.left) < 0.5, `Slot ${slot} hitbox must not shift horizontally on hover`);
          }
          await session.evaluate('document.querySelector(".tour-hero-key[data-slot=\'1\']").click(); true');
          const step0 = await session.evaluate(`(() => {
            const card = document.querySelector('.guide-card');
            return {
              step: document.getElementById('panel-guide').dataset.step,
              hint: document.getElementById('tour-hero-hint').textContent,
              muteVisible: !document.getElementById('tour-mute').hidden,
              overflow: card.scrollHeight > card.clientHeight + 1
            };
          })()`);
          assert.equal(step0.step, '0');
          assert.ok(step0.hint.includes('Alt + C'), `Hero key click should update hint: ${step0.hint}`);
          assert.equal(step0.muteVisible, true);
          assert.equal(step0.overflow, false);
          await snap('step0-light');

          // Step 1: Drag selection triggers OCR + color feedback and live dimensions
          await session.evaluate('document.getElementById("guide-apply").click(); true');
          await wait(420);
          const area = await session.evaluate('document.getElementById("tour-practice").getBoundingClientRect().toJSON()');
          for (const [type, fx, fy] of [['mousePressed', 0.14, 0.3], ['mouseMoved', 0.62, 0.78], ['mouseReleased', 0.62, 0.78]]) {
            await session.send('Input.dispatchMouseEvent', {
              type,
              x: area.x + area.width * fx,
              y: area.y + area.height * fy,
              button: 'left',
              buttons: type === 'mouseReleased' ? 0 : 1,
              clickCount: 1
            });
          }
          const step1 = await session.evaluate(`(() => {
            const card = document.querySelector('.guide-card');
            return {
              phase: document.getElementById('tour-practice').dataset.phase,
              dims: document.getElementById('tour-dims').textContent,
              ocr: document.getElementById('tour-result-ocr').textContent,
              color: document.getElementById('tour-result-color').textContent,
              overflow: card.scrollHeight > card.clientHeight + 1
            };
          })()`);
          assert.equal(step1.phase, 'done');
          assert.match(step1.dims, /^\d+\s×\s\d+$/);
          assert.ok(step1.ocr.includes('提取文字'));
          assert.ok(step1.color.includes('取色'));
          assert.equal(step1.overflow, false);
          await snap('step1-light');

          // Step 2: Scene selection flips live mini keycap stage
          await session.evaluate('document.getElementById("guide-apply").click(); true');
          await wait(380);
          await session.evaluate('document.querySelector("[data-preset-id=developer]").click(); true');
          await wait(160);
          const devCaps = await session.evaluate(`({
            caps: [...document.querySelectorAll('#tour-keystage .tour-mini-cap')].map(el => el.textContent),
            detail: document.getElementById('tour-detail').textContent,
            overflow: document.querySelector('.guide-card').scrollHeight > document.querySelector('.guide-card').clientHeight + 1
          })`);
          assert.equal(devCaps.caps.length, 5);
          assert.ok(devCaps.caps[0].includes('JSON'), `Developer keystage cap 0: ${devCaps.caps[0]}`);
          assert.ok(devCaps.detail.includes('JSON'));
          assert.equal(devCaps.overflow, false);
          await snap('step2-dev-light');

          await session.evaluate('document.querySelector("[data-preset-id=minimal]").click(); true');
          await wait(120);
          const ghostCount = await session.evaluate('document.querySelectorAll("#tour-keystage .tour-mini-cap.is-ghost").length');
          assert.equal(ghostCount, 2, 'Minimal preset should dim the extra 2 keycaps to preview compact mode');
          await session.evaluate('document.querySelector("[data-preset-id=designer]").click(); true');

          // Switch to dark mode to also verify dark glass contrast and layout
          await session.send('Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-color-scheme', value: 'dark' }]
          });
          await snap('step2-designer-dark');

          // Step 3: Compact readiness pill, mute toggle, and finish -> close handshake
          await session.evaluate('document.getElementById("guide-apply").click(); true');
          await wait(360);
          const step3 = await session.evaluate(`(() => {
            const card = document.querySelector('.guide-card');
            return {
              status: document.getElementById('tour-status-text').textContent,
              warn: document.getElementById('tour-status-pill').classList.contains('is-warn'),
              modelInfo: document.getElementById('tour-model-info').textContent,
              overflow: card.scrollHeight > card.clientHeight + 1
            };
          })()`);
          assert.equal(step3.warn, false);
          assert.ok(step3.status.includes('Alt + C'));
          assert.ok(step3.modelInfo.includes('128 MB'));
          assert.equal(step3.overflow, false);
          await snap('step3-dark');

          await session.evaluate('document.getElementById("tour-mute").click(); true');
          assert.equal(await session.evaluate('document.getElementById("tour-mute").getAttribute("aria-pressed")'), 'true');

          await session.evaluate('document.getElementById("guide-apply").click(); true');
          await until(() => session.evaluate('Boolean(window.__closed)'), 4000, 'onboarding close handshake');
          const finishState = await session.evaluate('({ applied: window.__applied, closed: window.__closed, errors: window.__errors })');
          assert.equal(finishState.applied.presetId, 'designer');
          assert.equal(finishState.closed.completed, true);
          assert.equal(finishState.closed.skipped, false);
          assert.deepEqual(finishState.errors, []);
        } finally {
          await session.close();
        }
      });
    } finally {
      server.close();
    }
  } else {
    console.log('  SKIP  Chromium not found; skipped live onboarding stage check');
  }

  console.log(`\n========== ${passed} 通过 / ${failed} 失败 ==========`);
  if (failed > 0) process.exitCode = 1;
})();
