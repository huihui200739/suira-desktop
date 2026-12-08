'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { PNG } = require('pngjs');
const { connect } = require('./runtime-client');

const root = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-capture-preview-'));
const sockets = [];
let child;

async function until(probe, label) {
  for (let n = 0; n < 150; n++) {
    try { const result = await probe(); if (result) return result; } catch {}
    await wait(80);
  }
  throw new Error(`${label} did not become ready`);
}

async function run() {
  const exe = [process.env.SUIRA_ELECTRON, 'C:\\suira-electron\\electron.exe', require('electron')].filter(Boolean).find(fs.existsSync);
  assert.ok(exe, 'Electron executable not found');
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const saved = path.join(tmp, 'saved.png');
  const entry = path.join(tmp, 'app.js');
  fs.writeFileSync(entry, `
    const { app, clipboard, desktopCapturer, dialog, globalShortcut, nativeImage, screen } = require('electron');
    app.setPath('userData', ${JSON.stringify(path.join(tmp, 'profile'))});
    clipboard.read = async () => [];
    clipboard.readText = async () => '';
    clipboard.write = async () => {};
    globalShortcut.register = () => true;
    desktopCapturer.getSources = async () => screen.getAllDisplays().map(display => ({
      display_id: String(display.id), name: 'Screen',
      thumbnail: nativeImage.createFromBitmap(Buffer.alloc(800 * 600 * 4, 255), { width: 800, height: 600 })
    }));
    const native = require(${JSON.stringify(path.join(root, 'lib/native-capture.js'))});
    native.captureNative = async () => [];
    native.captureWindowsNative = async () => [];
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: ${JSON.stringify(saved)} });
    require(${JSON.stringify(path.join(root, 'main.js'))});
  `);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const log = fs.openSync(path.join(tmp, 'app.log'), 'w');
  child = spawn(exe, [entry, `--remote-debugging-port=${port}`], { env, windowsHide: true, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  async function page(predicate, label) {
    const connection = await until(() => connect(port, predicate), label);
    sockets.push(connection.ws);
    return connection;
  }
  const main = await page(t => t.url.endsWith('/index.html'), 'main');
  await until(() => main.evaluate('Boolean(window.suira?.capture)'), 'capture API');
  let preview;
  let overlay;
  const active = `!document.querySelector('#capture-preview').hidden && document.querySelector('#capture-preview-image').naturalWidth > 0`;
  async function capture(width, height) {
    assert.equal((await main.evaluate('window.suira.capture.start()')).ok, true);
    overlay ??= await page(t => t.url.endsWith('/overlay.html'), 'overlay');
    const dataUrl = await main.evaluate(`(() => {
      const canvas = document.createElement('canvas');
      canvas.width = ${width}; canvas.height = ${height};
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#f3d46c'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#175c53'; ctx.fillRect(canvas.width / 2, 0, canvas.width / 2, canvas.height);
      return canvas.toDataURL();
    })()`);
    const result = await overlay.evaluate(`window.suira.capture.finish({ dataUrl: ${JSON.stringify(dataUrl)}, action: 'copy' })`);
    assert.equal(result.ok, true, JSON.stringify(result));
    preview ??= await page(t => t.url.endsWith('/toast-overlay.html'), 'preview');
    await until(() => preview.evaluate(active), 'preview image');
    return result.item;
  }
  const button = id => `document.querySelector('#capture-preview [data-action="${id}"]')`;
  async function move(target) {
    const { x, y } = await preview.evaluate(`(() => {
      const r = (${target}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await preview.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    return { x, y };
  }
  async function click(id) {
    await move("document.querySelector('#capture-preview-image')");
    const pos = await move(button(id));
    await preview.send('Input.dispatchMouseEvent', { ...pos, type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1 });
    await preview.send('Input.dispatchMouseEvent', { ...pos, type: 'mouseReleased', button: 'left', clickCount: 1 });
    await until(() => preview.evaluate('document.querySelector("#capture-preview").hidden'), 'dismissal');
  }
  async function screenshot(name) {
    const shot = await preview.send('Page.captureScreenshot', { format: 'png' });
    const bytes = Buffer.from(shot.data, 'base64');
    if (process.env.SUIRA_REVIEW_SHOTS) fs.writeFileSync(path.join(process.env.SUIRA_REVIEW_SHOTS, `${name}.png`), bytes);
    return PNG.sync.read(bytes);
  }

  await capture(860, 520);
  await wait(240);
  assert.equal(await preview.evaluate(`getComputedStyle(${button('edit')}).visibility`), 'hidden');
  const frameBox = await preview.evaluate(`(() => {
    const el = document.querySelector('#capture-preview-frame');
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, radius: parseFloat(s.borderRadius), shadow: s.boxShadow, borderWidth: parseFloat(s.borderTopWidth), borderStyle: s.borderTopStyle };
  })()`);
  assert.ok(frameBox.radius >= 12, 'preview frame must have rounded corners');
  assert.ok((frameBox.shadow && frameBox.shadow !== 'none') || (frameBox.borderWidth > 0 && frameBox.borderStyle !== 'none'), 'preview frame must render crisp border or elevation shadow');
  const idle = await screenshot('capture-preview-idle');
  const dpr = idle.width / await preview.evaluate('window.innerWidth');
  const pixel = (cssX, cssY) => {
    const px = Math.round(cssX * dpr);
    const py = Math.round(cssY * dpr);
    return [...idle.data.subarray((py * idle.width + px) * 4, (py * idle.width + px) * 4 + 4)];
  };
  assert.deepEqual(pixel(frameBox.x + 12, frameBox.y + 12), [243, 212, 108, 255]);
  assert.deepEqual(pixel(frameBox.right - 12, frameBox.bottom - 12), [23, 92, 83, 255]);
  await move("document.querySelector('#capture-preview-image')");
  await wait(220);
  assert.equal(await preview.evaluate(`getComputedStyle(${button('edit')}).visibility`), 'visible');
  await screenshot('capture-preview-hover');
  await click('close');

  const item = await capture(1600, 28);
  await wait(220);
  await move("document.querySelector('#capture-preview-image')");
  await wait(220);
  assert.equal(await preview.evaluate(`getComputedStyle(${button('edit')}).visibility`), 'visible');
  await screenshot('capture-preview-wide-hover');
  await click('save');
  const original = fs.readFileSync(item.filePath);
  await until(() => fs.readFileSync(saved).equals(original), 'byte-identical PNG download');

  await capture(48, 800);
  await click('edit');
  const editor = await page(t => t.url.includes('mode=image-editor'), 'editor');
  await until(() => editor.evaluate('state.image?.width === 48 && state.image?.height === 800 && state.tool === "pen"'), 'annotation tool');
  await editor.evaluate('window.suira.imageEditor.window("close")').catch(() => {});

  await capture(860, 520);
  await click('pin');
  const pin = await page(t => t.url.endsWith('/pin.html'), 'pin');
  await until(() => pin.evaluate('[...document.images].some(image => image.naturalWidth > 0)'), 'pinned image');
  console.log('PASS image-only preview, hover, close, wide PNG download, tall image annotation and pin');
}

run().catch(error => {
  console.error(error);
  const log = path.join(tmp, 'app.log');
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8').slice(-4000));
  process.exitCode = 1;
}).finally(async () => {
  for (const ws of sockets) ws.close();
  if (child && child.exitCode === null) {
    const done = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await done;
  }
  await wait(300);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
});
