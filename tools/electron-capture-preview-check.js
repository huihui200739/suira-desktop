'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { PNG } = require('pngjs');
const QRCode = require('qrcode');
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
  const dragged = path.join(tmp, 'dragged.json');
  const copied = path.join(tmp, 'clipboard.txt');
  const opened = path.join(tmp, 'opened.txt');
  const entry = path.join(tmp, 'app.js');
  const { SuiraStore } = require('../lib/store');
  const store = new SuiraStore(path.join(tmp, 'profile', 'suira-data.json'));
  await store.updateSettings({recordClipboard:false, globalShortcutsEnabled:false, panelGuideSeen:true});
  await store.save();
  fs.writeFileSync(entry, `
    const { app, clipboard, desktopCapturer, dialog, globalShortcut, nativeImage, screen, shell } = require('electron');
    app.on('web-contents-created', (_event, contents) => {
      contents.startDrag = ({ file, icon }) => require('node:fs').writeFileSync(${JSON.stringify(dragged)}, JSON.stringify({ file, icon: icon.getSize() }));
    });
    app.setPath('userData', ${JSON.stringify(path.join(tmp, 'profile'))});
    clipboard.read = async () => [];
    clipboard.readText = async () => '';
    clipboard.writeImage = () => {};
    clipboard.write = async () => {};
    clipboard.writeText = text => require('node:fs').writeFileSync(${JSON.stringify(copied)}, text);
    shell.openExternal = async url => require('node:fs').writeFileSync(${JSON.stringify(opened)}, url);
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
    if (overlay) overlay.ws.close();
    overlay = await page(t => t.url.endsWith('/overlay.html'), 'overlay');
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
  assert.ok(frameBox.shadow !== 'none' && frameBox.borderWidth > 0, 'preview frame must render a glass border and elevation shadow');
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
  async function checkControls(size) {
    assert.ok(await preview.evaluate(`(() => {
      const card = document.querySelector('#capture-preview-frame').getBoundingClientRect();
      const buttons = [...document.querySelectorAll('#capture-preview [data-action]')];
      const edit = document.querySelector('[data-action=edit]').getBoundingClientRect();
      return buttons.length === 4 && Math.abs(card.x + card.width/2 - edit.x - edit.width/2) < 3 &&
        Math.abs(card.y + card.height/2 - edit.y - edit.height/2) < 3 && buttons.every((button,i) => {
          const r = button.getBoundingClientRect();
          return r.left >= card.left && r.top >= card.top && r.right <= card.right && r.bottom <= card.bottom &&
            button.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2)) &&
            buttons.slice(i+1).every(other => {
              const t = other.getBoundingClientRect();
              return r.right <= t.left || r.left >= t.right || r.bottom <= t.top || r.top >= t.bottom;
            });
        });
    })()`), size);
  }
  await checkControls('860x520');
  await screenshot('capture-preview-hover');
  await click('close');

  for (const [w,h] of [[599,711],[1,1200],[16,16],[1200,1]]) {
    await capture(w,h);
    await wait(220);
    await move("document.querySelector('#capture-preview-image')");
    await wait(220);
    await checkControls(w+'x'+h);
    await screenshot('capture-preview-'+w+'x'+h);
    await click('close');
  }
  const item = await capture(1600, 28);
  await wait(220);
  await move("document.querySelector('#capture-preview-image')");
  await wait(220);
  assert.equal(await preview.evaluate(`getComputedStyle(${button('edit')}).visibility`), 'visible');
  await checkControls('1600x28');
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

  const ready = () => until(() => overlay.evaluate('state.image && loadingState.hidden'), 'capture pixels');
  const activePreview = () => until(() => preview.evaluate(active), 'updated preview');
  const finish = async action => {
    await overlay.evaluate(`finish(${JSON.stringify(action)})`);
    await until(() => overlay.evaluate('window.__overlayReleased && !state.payload'), 'released overlay');
    await activePreview();
  };
  assert.equal((await main.evaluate('window.suira.capture.start()')).ok, true);
  overlay.ws.close();
  overlay = await page(t => t.url.endsWith('/overlay.html'), 'overlay');
  await ready();
  const box = await overlay.evaluate(`(() => {
    const selection = { x: 80, y: 75, w: 320, h: 210 };
    setSelection(selection, false); state.selectionReady = true; renderSelection();
    addAnnotation({type:'ellipse',x:106,y:95,w:50,h:50,filled:true,color:themePaint('drawing-red'),width:4});
    return selection;
  })()`);
  await finish('copy');
  const originalPreview = await preview.evaluate('document.querySelector("#capture-preview-image").src');
  await click('edit');
  await ready();
  assert.deepEqual(await overlay.evaluate('state.selection'), box);
  assert.equal(await overlay.evaluate('state.payload.reedit && state.annotations[0].type === "ellipse"'), true);
  assert.equal(await overlay.evaluate('undo(); state.annotations.length'), 0);
  assert.equal(await overlay.evaluate('redo(); state.annotations.length'), 1);
  await overlay.evaluate(`addAnnotation({type:'line',from:{x:175,y:120},to:{x:300,y:190},color:themePaint('drawing-blue'),width:4,dashed:true}); true`);
  await finish('copy');
  assert.notEqual(await preview.evaluate('document.querySelector("#capture-preview-image").src'), originalPreview);
  await click('edit');
  await ready();
  assert.deepEqual(await overlay.evaluate('state.annotations.map(item => item.type)'), ['ellipse', 'line']);
  await overlay.evaluate('addAnnotation({type:"sticker",x:195,y:155,size:40,glyph:"👍"}); cancel(); true');
  await activePreview();

  const start = await move("document.querySelector('#capture-preview-frame')");
  const dragFrom = { x: start.x - 55, y: start.y + 28 };
  const mouse = (type, offset, extra) => preview.send('Input.dispatchMouseEvent', { ...dragFrom, x: dragFrom.x + offset, type, ...extra });
  await mouse('mousePressed', 0, { button: 'left', buttons: 1, clickCount: 1 });
  await mouse('mouseMoved', 4, { buttons: 1 });
  assert.equal(fs.existsSync(dragged), false);
  await mouse('mouseMoved', 12, { buttons: 1 });
  await mouse('mouseReleased', 12, { button: 'left', clickCount: 1 });
  const nativeDrag = await until(() => JSON.parse(fs.readFileSync(dragged, 'utf8')), 'native drag IPC');
  assert.ok(fs.existsSync(nativeDrag.file));
  assert.ok(Math.max(nativeDrag.icon.width, nativeDrag.icon.height) <= 64);
  await click('edit');
  await ready();
  assert.deepEqual(await overlay.evaluate('state.annotations.map(item => item.type)'), ['ellipse', 'line']);
  await finish('save');
  assert.ok(PNG.sync.read(fs.readFileSync(saved)).width > 0);

  const url = 'https://example.com/suira-capture-qr';
  const qr = await QRCode.toDataURL(url, { width: 240 });
  await click('edit');
  await ready();
  await overlay.evaluate(`(async () => {
    const image = new Image(); image.src = ${JSON.stringify(qr)}; await image.decode();
    state.image = image; state.annotations = []; state.scaleX = 1; state.scaleY = 1; resizeCanvases(true);
    document.querySelector('#tool-more').click();
    document.querySelector('[data-action="qr"]').click();
  })()`);
  await until(() => overlay.evaluate('!qrPanel.hidden && !document.querySelector("#qr-open").hidden'), 'decoded QR panel');
  assert.equal(await overlay.evaluate('document.querySelector("#qr-text").value'), url);
  await overlay.evaluate('document.querySelector("#qr-copy").click(); true');
  await until(() => fs.readFileSync(copied, 'utf8') === url, 'copied QR');
  await overlay.evaluate('document.querySelector("#qr-open").click(); true');
  await until(() => fs.readFileSync(opened, 'utf8') === url, 'opened QR');
  console.log('PASS preview hover and shadow, responsive controls and save, fallback editor, pin, original-region re-edit, history, cancel, copy/save, native drag IPC and QR actions');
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
