'use strict';

/**
 * 实机 Electron 端到端验收（覆盖全部主链路与 GPT 审查回归点）：
 * 1. 打码（马赛克/模糊）后的截图进入聚光模式并交接小窗时，真实像素保留打码、绝不恢复原图；
 * 2. 聚光模式下鼠标停在选区空白处按 Ctrl+C 复制全文而非取色色值；
 * 3. 真实鼠标点击选区右下角蓝色圆钮原地翻译，且翻译后按钮立即解除忙碌、真实鼠标再次点击可切回原图（译文缓存）；
 * 4. 按 Tab 弹出独立「提取文字结果」左图右文对照编辑窗，真实「加入任务」落入任务列表；
 * 5. 翻译失败清除忙碌态、迟到旧异步结果不覆盖新截图、4K 大图「适配窗口」不溢出窄视口。
 */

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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-ocr-spotlight-'));
const sockets = [];
let child;

async function until(probe, label, tries = 150) {
  for (let n = 0; n < tries; n++) {
    try { const result = await probe(); if (result) return result; } catch {}
    await wait(80);
  }
  throw new Error(`${label} did not become ready`);
}

async function mouseClick(conn, selector) {
  const box = await conn.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, pointerEvents: s.pointerEvents, busy: el.classList.contains('is-busy') };
  })()`);
  assert.ok(box, `missing element ${selector}`);
  assert.equal(box.pointerEvents, 'auto', `${selector} must accept real mouse pointer events`);
  assert.equal(box.busy, false, `${selector} must not remain in busy state`);
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 });
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
}

async function run() {
  const exe = [process.env.SUIRA_ELECTRON, 'C:\\suira-electron\\electron.exe', require('electron')].filter(Boolean).find(fs.existsSync);
  assert.ok(exe, 'Electron executable not found');
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));

  const clipLogPath = path.join(tmp, 'clip.txt');
  const translateCallsPath = path.join(tmp, 'translate-calls.txt');
  const translateModePath = path.join(tmp, 'translate-mode.txt');
  fs.writeFileSync(translateModePath, 'ok', 'utf8');
  const entry = path.join(tmp, 'app.js');

  fs.writeFileSync(entry, `
    const fs = require('node:fs');
    const path = require('node:path');
    const { app, clipboard, desktopCapturer, globalShortcut, nativeImage, screen } = require('electron');
    app.setPath('userData', ${JSON.stringify(path.join(tmp, 'profile'))});
    clipboard.read = async () => [];
    clipboard.readText = () => fs.existsSync(${JSON.stringify(clipLogPath)}) ? fs.readFileSync(${JSON.stringify(clipLogPath)}, 'utf8') : '';
    clipboard.writeText = (t) => fs.writeFileSync(${JSON.stringify(clipLogPath)}, String(t || ''), 'utf8');
    clipboard.write = (data) => { if (data?.text) fs.writeFileSync(${JSON.stringify(clipLogPath)}, String(data.text), 'utf8'); };
    globalShortcut.register = () => true;

    const { PNG } = require(${JSON.stringify(require.resolve('pngjs'))});
    const W = 960, H = 640;
    const png = new PNG({ width: W, height: H });
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const inCard = x >= 110 && x <= 850 && y >= 70 && y <= 550;
        const bg = inCard ? [248, 250, 252] : [235, 238, 244];
        png.data[i] = bg[0]; png.data[i + 1] = bg[1]; png.data[i + 2] = bg[2]; png.data[i + 3] = 255;
      }
    }
    const drawBar = (x0, y0, w, h, rgb) => {
      for (let y = y0; y < Math.min(H, y0 + h); y++) {
        for (let x = x0; x < Math.min(W, x0 + w); x++) {
          const i = (y * W + x) * 4;
          png.data[i] = rgb[0]; png.data[i + 1] = rgb[1]; png.data[i + 2] = rgb[2]; png.data[i + 3] = 255;
        }
      }
    };
    // 顶部明显彩色条（用于验证马赛克/模糊打码在交接小窗时真实生效、像素改变）
    drawBar(145, 118, 560, 14, [220, 38, 38]);
    drawBar(145, 148, 420, 14, [55, 65, 81]);
    drawBar(145, 226, 70, 14, [30, 41, 59]);
    drawBar(355, 226, 430, 14, [55, 65, 81]);
    drawBar(355, 254, 380, 14, [71, 85, 105]);
    drawBar(145, 326, 86, 14, [30, 41, 59]);
    drawBar(355, 326, 410, 14, [55, 65, 81]);
    drawBar(145, 426, 610, 14, [38, 45, 58]);
    const buf = PNG.sync.write(png);
    const thumb = nativeImage.createFromBuffer(buf);

    desktopCapturer.getSources = async () => screen.getAllDisplays().map(display => ({
      display_id: String(display.id), name: 'Screen', thumbnail: thumb
    }));
    const native = require(${JSON.stringify(path.join(root, 'lib/native-capture.js'))});
    native.captureNative = async () => [];
    native.captureWindowsNative = async () => [];

    const { OcrService } = require(${JSON.stringify(path.join(root, 'lib/ocr.js'))});
    OcrService.prototype.recognizeBuffer = async () => ({
      text: '已按清单审查并修改三篇文章，推送到 main 分支。\\n没有改官方源码仓库。\\nREW\\n修复失效的真机补丁链接\\nOlex2\\n补齐固定版本构建步骤',
      boxes: [
        { x: 0.04, y: 0.08, w: 0.80, h: 0.055, text: '已按清单审查并修改三篇文章，推送到 main 分支。' },
        { x: 0.04, y: 0.145, w: 0.56, h: 0.055, text: '没有改官方源码仓库，也没有重复投稿。' },
        { x: 0.04, y: 0.30, w: 0.10, h: 0.05, text: 'REW' },
        { x: 0.32, y: 0.30, w: 0.60, h: 0.05, text: '修复失效的真机补丁链接，区分历史构建步骤。' },
        { x: 0.32, y: 0.36, w: 0.54, h: 0.05, text: '只写已验证的启动与设置页显示。' },
        { x: 0.04, y: 0.52, w: 0.12, h: 0.05, text: 'Olex2' },
        { x: 0.32, y: 0.52, w: 0.58, h: 0.05, text: '补齐固定版本检出、构建和真机签名步骤。' }
      ]
    });

    const packs = require(${JSON.stringify(path.join(root, 'lib/offline-packs.js'))});
    const origPacks = packs.createModelPacks;
    packs.createModelPacks = root => ({ ...origPacks(root), ready: () => true });
    const tasks = require(${JSON.stringify(path.join(root, 'lib/offline-tasks.js'))});
    const origTasks = tasks.createLocalTasks;
    tasks.createLocalTasks = opts => ({ ...origTasks(opts), translate: text => fakeTranslate(text) });
    let tCalls = 0;
    const fakeTranslate = async text => {
      const mode = fs.existsSync(${JSON.stringify(translateModePath)}) ? fs.readFileSync(${JSON.stringify(translateModePath)}, 'utf8').trim() : 'ok';
      if (mode === 'fail') throw new Error('simulated translate failure');
      if (mode === 'slow') await new Promise(r => setTimeout(r, 320));
      tCalls += 1;
      fs.writeFileSync(${JSON.stringify(translateCallsPath)}, String(tCalls), 'utf8');
      const lines = String(text || '').split(/\\r?\\n/).map((line, i) => {
        const m = line.match(/^(⟪§+\\d+⟫)\\s*(.*)$/);
        return m ? (m[1] + ' Translated line ' + (i + 1)) : ('Translated: ' + line);
      });
      return { ok: true, text: lines.join('\\n'), rawText: lines.join('\\n') };
    };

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

  async function saveShot(conn, name) {
    if (!process.env.SUIRA_REVIEW_SHOTS) return;
    const shot = await conn.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(process.env.SUIRA_REVIEW_SHOTS, `${name}.png`), Buffer.from(shot.data, 'base64'));
  }

  const main = await page((t) => t.url.endsWith('/index.html'), 'main');
  await until(() => main.evaluate('Boolean(window.suira?.capture)'), 'capture API');
  assert.equal((await main.evaluate('window.suira.capture.start()')).ok, true);

  const overlay = await page((t) => t.url.endsWith('/overlay.html'), 'overlay');
  await until(() => overlay.evaluate('document.getElementById("loading-state").hidden === true'), 'overlay loaded');

  // 1. 框选区域，并在底部非文字区域画一笔模糊打码（验证小窗像素保留打码）
  await overlay.evaluate(`(() => {
    const root = document.getElementById('capture-root');
    root.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 110, clientY: 70, bubbles: true, pointerId: 1 }));
    root.dispatchEvent(new PointerEvent('pointermove', { clientX: 850, clientY: 550, bubbles: true, pointerId: 1 }));
    root.dispatchEvent(new PointerEvent('pointerup', { clientX: 850, clientY: 550, bubbles: true, pointerId: 1 }));
    return true;
  })()`);
  await until(() => overlay.evaluate('!document.getElementById("tool-dock").hidden'), 'tool dock visible');

  await overlay.evaluate('document.querySelector("#tool-more").click();true');
  await wait(180);
  assert.ok(await overlay.evaluate(`(() => {
    const button = document.getElementById('tool-more').getBoundingClientRect();
    const menu = document.getElementById('tool-menu').getBoundingClientRect();
    return button.x >= menu.left && button.right <= menu.right && menu.top >= 0 &&
      menu.bottom <= innerHeight && document.querySelector('.tool-button[data-action="long"]').checkVisibility() &&
      document.querySelector('#tool-menu [data-tool="sticker"]').checkVisibility();
  })()`), '更多菜单对齐按钮，长截图在主栏，贴纸在菜单内');
  await overlay.evaluate('document.querySelector("#tool-more").click();true');

  // 获取未打码时的选区 PNG，再分别施画马赛克与高斯模糊打码（验证两种打码均在小窗像素中真实保留）
  const unredactedDataUrl = await overlay.evaluate('compositeSelection({ withoutAnnotations: true, withoutBeautify: true }).toDataURL("image/png")');
  await overlay.evaluate(`(() => {
    document.querySelector('.tool-button[data-tool="mosaic"]').click();
    const root = document.getElementById('capture-root');
    root.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 150, clientY: 428, bubbles: true, pointerId: 2 }));
    root.dispatchEvent(new PointerEvent('pointermove', { clientX: 280, clientY: 438, bubbles: true, pointerId: 2 }));
    root.dispatchEvent(new PointerEvent('pointerup', { clientX: 280, clientY: 438, bubbles: true, pointerId: 2 }));
    return true;
  })()`);
  await wait(80);
  const afterMosaicDataUrl = await overlay.evaluate('compositeSelection({ redactionsOnly: true, withoutBeautify: true, withoutLiveOverlay: true }).toDataURL("image/png")');
  assert.notEqual(afterMosaicDataUrl, unredactedDataUrl, 'mosaic redaction must alter composite pixels');

  await overlay.evaluate(`(() => {
    document.querySelector('.tool-button[data-tool="mosaic"]').click();
    const blurBtn = document.querySelector('#tool-variants [data-variant="blur"]');
    if (!blurBtn) throw new Error('missing blur variant button: ' + document.getElementById('tool-variants').innerHTML);
    blurBtn.click();
    const root = document.getElementById('capture-root');
    root.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 200, clientY: 120, bubbles: true, pointerId: 3 }));
    root.dispatchEvent(new PointerEvent('pointermove', { clientX: 360, clientY: 132, bubbles: true, pointerId: 3 }));
    root.dispatchEvent(new PointerEvent('pointerup', { clientX: 360, clientY: 132, bubbles: true, pointerId: 3 }));
    return true;
  })()`);
  await wait(80);
  const redactedDataUrl = await overlay.evaluate('compositeSelection({ redactionsOnly: true, withoutBeautify: true, withoutLiveOverlay: true }).toDataURL("image/png")');
  assert.notEqual(redactedDataUrl, afterMosaicDataUrl, 'blur redaction must further alter composite pixels');
  assert.notEqual(redactedDataUrl, unredactedDataUrl, 'combined mosaic+blur redaction must alter composite pixels');

  // 2. 点击「识别文字」进入聚光模式
  await overlay.evaluate('document.querySelector(\'[data-action="ocr"]\').click(); true');
  await until(() => overlay.evaluate('!document.getElementById("overlay-live-layer").hidden && !document.getElementById("ocr-live-dock").hidden'), 'spotlight live text ready');
  await wait(160);

  // P2-1 回归：清空剪贴板后，鼠标移到选区空白处按 Ctrl+C 必须真正写入识别全文，不能复制色值也不能为空
  fs.rmSync(clipLogPath, { force: true });
  await overlay.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 125, y: 80 });
  await wait(60);
  const magnifierHiddenInLive = await overlay.evaluate('document.getElementById("magnifier").hidden');
  assert.equal(magnifierHiddenInLive, true, 'magnifier must stay hidden in spotlight OCR mode');
  await overlay.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'c', code: 'KeyC', modifiers: 2, windowsVirtualKeyCode: 67 });
  const copiedInLive = await until(
    () => (fs.existsSync(clipLogPath) ? fs.readFileSync(clipLogPath, 'utf8') : ''),
    'Ctrl+C in spotlight mode wrote clipboard text',
    40
  );
  assert.ok(!/^#[0-9A-F]{6}$/i.test(copiedInLive.trim()), `Ctrl+C in spotlight mode copied color hex: ${copiedInLive}`);
  assert.ok(
    copiedInLive.includes('REW') && copiedInLive.includes('Olex2'),
    `Ctrl+C in spotlight mode must copy recognized OCR text, got: ${copiedInLive}`
  );
  await saveShot(overlay, '01-spotlight-live');

  // 3. 回归：在提取文字模式下，点击右下角蓝钮 -> 关闭圈选显示纯原图 -> 再点击恢复圈选文字；
  // 再点工具栏翻译按钮进入截图翻译模式，此时右下角蓝钮切换原地译文 / 原图
  await mouseClick(overlay, '.live-translate-fab');
  await until(() => overlay.evaluate('document.getElementById("overlay-live-layer").dataset.overlayEnabled === "false" && document.querySelectorAll("#overlay-live-layer .live-text-box").length === 0'), 'OCR FAB toggled off text selection to pure original image');
  await mouseClick(overlay, '.live-translate-fab');
  await until(() => overlay.evaluate('document.getElementById("overlay-live-layer").dataset.overlayEnabled === "true" && document.querySelectorAll("#overlay-live-layer .live-text-box").length > 0'), 'OCR FAB toggled text selection back on');
  assert.equal(Number(fs.existsSync(translateCallsPath) ? fs.readFileSync(translateCallsPath, 'utf8') : '0'), 0, 'OCR FAB must toggle live selection, not trigger translation');

  await mouseClick(overlay, '#ocr-dock-translate');
  await until(() => overlay.evaluate('document.getElementById("overlay-live-layer").dataset.mode === "translate" && document.getElementById("overlay-live-layer").dataset.fabKind === "translate-toggle"'), 'in-place translated');
  await wait(160);
  await saveShot(overlay, '02-spotlight-translated');

  await mouseClick(overlay, '.live-translate-fab');
  await until(() => overlay.evaluate('document.getElementById("overlay-live-layer").dataset.overlayEnabled === "false"'), 'translate FAB toggled back to pure original');
  await mouseClick(overlay, '.live-translate-fab');
  await until(() => overlay.evaluate('document.getElementById("overlay-live-layer").dataset.overlayEnabled === "true"'), 'translate FAB restored translated overlay');
  assert.equal(Number(fs.readFileSync(translateCallsPath, 'utf8')), 1, 'toggle back must not re-call translate');

  // 切回提取文字模式后按 Tab 打开独立「提取文字结果」小窗
  await overlay.evaluate('handleOverlayLiveAction("mode-live"); true');
  await until(() => overlay.evaluate('document.getElementById("overlay-live-layer").dataset.mode === "live"'), 'returned to OCR live mode');
  await overlay.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  const ocrWin = await page((t) => t.url.endsWith('/ocr-window.html'), 'ocr-window');
  await until(() => ocrWin.evaluate('document.getElementById("ocr-win-img").naturalWidth > 0 && document.getElementById("ocr-win-editor").value.includes("REW")'), 'ocr window loaded');
  await wait(200);

  // P1-1 回归：小窗拿到的图片逐字节等于马赛克+高斯模糊双打码后版本，绝不等于未打码或仅打马赛克版本
  const handoffSrc = await ocrWin.evaluate('document.getElementById("ocr-win-img").getAttribute("src")');
  assert.equal(handoffSrc, redactedDataUrl, 'ocr-window image must preserve both mosaic and blur redactions');
  assert.notEqual(handoffSrc, afterMosaicDataUrl, 'ocr-window image must preserve blur redaction in addition to mosaic');
  assert.notEqual(handoffSrc, unredactedDataUrl, 'ocr-window must never leak unredacted pixels');
  await saveShot(ocrWin, '03-ocr-split-window');

  const toggle = '#ocr-view-mode';
  await ocrWin.evaluate(`document.querySelector('${toggle}').click();true`);
  assert.ok(await ocrWin.evaluate('document.getElementById("ocr-view-mode").textContent==="原图" && !document.querySelector("#ocr-win-live .live-text-box")'));
  await ocrWin.evaluate('document.getElementById("ocr-view-mode").click();true');
  assert.ok(await ocrWin.evaluate('document.getElementById("ocr-view-mode").textContent==="文字圈选" && getComputedStyle(document.querySelector("#ocr-win-live .live-text-box")).backgroundColor!=="rgba(0, 0, 0, 0)"'));

  await main.evaluate('window.suira.tasks.create("产品研究")');
  await main.evaluate('window.suira.tasks.create("临时收集")');
  const counts = () => main.evaluate('window.suira.tasks.list().then(tasks=>Object.fromEntries(tasks.map(t=>[t.title,t.itemIds.length])))');
  const pick = async () => {
    await ocrWin.evaluate('document.getElementById("ocr-shelf-btn").click();true');
    const picker = await page(t => t.url.endsWith('/task-picker.html'), 'picker');
    await until(() => picker.evaluate('document.querySelectorAll("#choices button").length===2'), 'picker ready');
    return picker;
  };
  console.log('PASS menu alignment and OCR selection toggle');
  const canceled = await pick();
  await saveShot(canceled, '04-task-picker');
  await canceled.evaluate('setTimeout(()=>document.getElementById("cancel").click(),50);true');
  await until(() => ocrWin.evaluate('document.getElementById("ocr-win-status").textContent==="已取消"'), 'cancel');
  assert.deepEqual(await counts(),{'临时收集':0,'产品研究':0});
  console.log('PASS cancel leaves tasks unchanged');
  const chosen = await pick();
  await chosen.evaluate('document.getElementById("search").value="研究";document.getElementById("search").dispatchEvent(new Event("input"));setTimeout(()=>document.querySelector("#choices button").click(),50);true');
  await until(() => ocrWin.evaluate('document.getElementById("ocr-win-status").textContent==="已加入「产品研究」"'), 'shelf status ok');
  assert.deepEqual(await counts(),{'临时收集':0,'产品研究':1});

  const translated = await main.evaluate(`window.suira.ocrWindow.open(${JSON.stringify({
    dataUrl:redactedDataUrl, width:740, height:480, mode:'translate', text:'第一段',
    translatedText:'First paragraph', closeOverlay:false
  })})`);
  assert.ok(translated.ok);
  await until(() => ocrWin.evaluate('document.getElementById("ocr-win-editor").value==="First paragraph"'), 'translation ready');
  await ocrWin.evaluate('document.getElementById("ocr-trans-shelf-btn").click();true');
  const newTask = await page(t => t.url.endsWith('/task-picker.html'), 'translation picker');
  await until(() => newTask.evaluate('document.querySelectorAll("#choices button").length===2'), 'translation picker ready');
  await newTask.evaluate('document.getElementById("search").value="译文收集";document.getElementById("search").dispatchEvent(new Event("input"));setTimeout(()=>document.getElementById("create").click(),50);true');
  await until(() => ocrWin.evaluate('document.getElementById("ocr-win-status").textContent==="已加入「译文收集」"'), 'translation saved');
  assert.deepEqual(await counts(),{'临时收集':0,'产品研究':1,'译文收集':1});
  assert.equal(await main.evaluate('window.suira.tasks.list().then(rows=>rows.find(t=>t.title==="译文收集").items[0].text)'), 'First paragraph');
  console.log('PASS translation creates a new task with the translated text only');

  // P1-2 小窗翻译失败后必须清除忙碌态，真实鼠标仍可点击翻译按钮（交接一份未译载荷以真实触发翻译请求）
  const openUntranslated = await main.evaluate(`window.suira.ocrWindow.open(${JSON.stringify({
    dataUrl: redactedDataUrl,
    width: 740,
    height: 480,
    text: '待翻译新文本 A',
    boxes: [{ x: 0.1, y: 0.1, w: 0.5, h: 0.08, text: '待翻译新文本 A', translated: '' }],
    closeOverlay: false
  })})`);
  assert.equal(openUntranslated.ok, true);
  await until(() => ocrWin.evaluate('document.getElementById("ocr-win-editor").value === "待翻译新文本 A"'), 'untranslated payload loaded');
  await wait(80);
  fs.writeFileSync(translateModePath, 'fail', 'utf8');
  await mouseClick(ocrWin, '#ocr-translate-btn');
  await until(() => ocrWin.evaluate('document.getElementById("ocr-win-status").dataset.tone === "error"'), 'translate error shown');
  const toggleBusyAfterFail = await ocrWin.evaluate('document.getElementById("ocr-view-mode").disabled');
  assert.equal(toggleBusyAfterFail, false, 'Preview toggle must not remain busy after failed translate');

  // P1-4 回归：延迟翻译结果不能覆盖新截图 + 4K 大图适配窗口不溢出
  const png4k = new PNG({ width: 3840, height: 2160 });
  png4k.data.fill(240);
  const dataUrl4k = 'data:image/png;base64,' + PNG.sync.write(png4k).toString('base64');
  fs.writeFileSync(translateModePath, 'slow', 'utf8');
  await mouseClick(ocrWin, '#ocr-translate-btn');
  await wait(40);
  // 翻译在途时立刻交接一张新截图（4K）
  const open2 = await main.evaluate(`window.suira.ocrWindow.open(${JSON.stringify({
    dataUrl: dataUrl4k,
    width: 3840,
    height: 2160,
    text: '新截图 4K 文本',
    boxes: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.08, text: '新截图 4K 文本' }],
    closeOverlay: false
  })})`);
  assert.equal(open2.ok, true);
  await until(() => ocrWin.evaluate('document.getElementById("ocr-win-editor").value === "新截图 4K 文本"'), 'new 4K payload loaded');
  await wait(450); // 等旧的慢翻译返回
  const editorAfterStale = await ocrWin.evaluate('document.getElementById("ocr-win-editor").value');
  assert.equal(editorAfterStale, '新截图 4K 文本', 'stale translation from previous screenshot must not overwrite new screenshot');

  // P2-4 回归：4K 大图适配后不超过左侧视口宽度
  const fitCheck = await ocrWin.evaluate(`(() => {
    const vp = document.getElementById('ocr-win-viewport');
    const img = document.getElementById('ocr-win-img').getBoundingClientRect();
    return { imgW: Math.round(img.width), vpW: Math.round(vp.clientWidth) };
  })()`);
  assert.ok(fitCheck.imgW <= fitCheck.vpW, `4K fitted image must not overflow viewport: ${JSON.stringify(fitCheck)}`);

  // 编辑修改文本并复制全文
  await ocrWin.evaluate(`(() => {
    const ed = document.getElementById('ocr-win-editor');
    ed.value = '人工校对后的最终文字\\nREW 已验证';
    ed.dispatchEvent(new Event('input'));
    document.getElementById('ocr-copy-all').click();
    return true;
  })()`);
  await until(() => fs.existsSync(clipLogPath) && fs.readFileSync(clipLogPath, 'utf8').includes('人工校对后的最终文字'), 'copied edited text');

  console.log('PASS all spotlight OCR, redaction preservation, real-mouse blue FAB, real task shelf, stale-response guard & 4K fit checks');
}

run().catch((error) => {
  console.error(error);
  const log = path.join(tmp, 'app.log');
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8').slice(-4000));
  process.exitCode = 1;
}).finally(async () => {
  for (const ws of sockets) ws.close();
  if (child && child.exitCode === null) {
    const done = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await done;
  }
  await wait(300);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
});
