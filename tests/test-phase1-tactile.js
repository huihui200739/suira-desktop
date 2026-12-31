'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findChrome, openPageSession } = require('../tools/cdp-browser');
const { contrast } = require('../lib/palette');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log('  PASS  ' + name);
}

function parseRgb(str) {
  const srgb = String(str || '').match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
  if (srgb) return [Math.round(Number(srgb[1]) * 255), Math.round(Number(srgb[2]) * 255), Math.round(Number(srgb[3]) * 255)];
  const m = String(str || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

async function evaluate(send, expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed');
  }
  return r.result ? r.result.value : undefined;
}

(async () => {
  console.log('\n== 一阶段：底层样式硬伤修复 + 托盘排序静态校验 ==');

  await check('所有业务 CSS 文件均声明 @layer', () => {
    const cssFiles = fs.readdirSync(path.join(ROOT, 'src')).filter((f) => f.endsWith('.css'));
    const unlayered = cssFiles.filter((f) => !/@layer\s+\w+/.test(fs.readFileSync(path.join(ROOT, 'src', f), 'utf8')));
    assert.deepEqual(unlayered, [], '存在未声明 @layer 的样式文件: ' + unlayered.join(', '));
  });

  await check('ocr-window.css 已修复未定义的 --tier-paper-bg', () => {
    const css = fs.readFileSync(path.join(ROOT, 'src', 'ocr-window.css'), 'utf8');
    assert.ok(!css.includes('--tier-paper-bg'), 'ocr-window.css 仍引用未定义的 --tier-paper-bg');
    assert.ok(css.includes('--tier-paper-canvas'), 'ocr-window.css 应使用 --tier-paper-canvas');
  });

  await check('main.js 托盘右键菜单第一分组顺序正确', () => {
    const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const block = mainJs.match(/function buildTrayMenu\(\)[\s\S]*?return Menu\.buildFromTemplate\(\[([\s\S]*?)\]\);/)?.[1] || '';
    const firstGroup = block.split("{ type: 'separator' }")[0] || '';
    const idxCapture = firstGroup.indexOf('开始截图');
    const idxLong = firstGroup.indexOf('滚动长截图');
    const idxClip = firstGroup.indexOf('剪贴板历史');
    const idxQuick = firstGroup.indexOf('随手面板');
    assert.ok(idxCapture >= 0 && idxLong > idxCapture && idxClip > idxLong && idxQuick > idxClip,
      '托盘第一分组顺序应为：开始截图 -> 滚动长截图 -> 剪贴板历史 -> 随手面板');
    assert.ok(mainJs.includes("beginScreenCapture('tray', { intent: 'long' })"), '托盘滚动长截图应触发 intent=long');
  });

  const chrome = findChrome();
  assert.ok(chrome, '需要本机 Chrome/Edge 以运行真实渲染断言');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-phase1-'));
  const session = await openPageSession({ width: 800, height: 600, deviceScaleFactor: 1 });
  const { send } = session;

  try {
    console.log('\n== 一阶段：theme.css 文字层级与无障碍对比度（浅色 / 深色）==');
    for (const file of ['theme.css', 'overlay.css', 'image-editor.css', 'ui-motion.css', 'ui-motion.js', 'capture-mark.js', 'overlay-annotations.js', 'text-spacing.js', 'translate-language.js', 'overlay.js', 'pin.css', 'pin.js', 'icons.js', 'island.css', 'island.js']) {
      fs.copyFileSync(path.join(ROOT, 'src', file), path.join(tmp, file));
    }
    fs.mkdirSync(path.join(tmp, 'components'), { recursive: true });
    for (const comp of ['display-scale.js', 'live-text-layer.js', 'pin-ruler-diff.js']) {
      fs.copyFileSync(path.join(ROOT, 'src', 'components', comp), path.join(tmp, 'components', comp));
    }

    const overlayMock = `
      window.suira = {
        capture: {
          getData: async () => {
            const c = document.createElement('canvas'); c.width = 800; c.height = 600;
            const x = c.getContext('2d'); x.fillStyle = '#e8edf5'; x.fillRect(0, 0, 800, 600);
            return { dataUrl: c.toDataURL('image/png'), size: { width: 800, height: 600 }, bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1, intent: '', displays: [{ id: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1 }] };
          },
          finish: async (p) => { window.__finish = p; return { ok: true }; },
          cancel: async () => ({ ok: true }),
          onShown: (cb) => { window.__fireShown = cb; return () => {}; },
          onRelease: () => () => {}
        },
        content: { addText: async () => ({ ok: true, item: { id: 't1' } }), list: async () => [] },
        actions: { run: async () => ({ ok: true }) },
        translate: { status: async () => ({ configured: true }), run: async () => ({ ok: true, text: 'ok' }) },
        returnTo: { commit: async () => ({ ok: true }) },
        textTools: { configure: async () => ({ ok: true }) },
        quick: { hide: async () => ({ ok: true }) }
      };
    `;
    fs.writeFileSync(path.join(tmp, '__ov_mock.js'), overlayMock, 'utf8');
    const ovHtml = fs.readFileSync(path.join(ROOT, 'src', 'overlay.html'), 'utf8')
      .replace('<script src="overlay.js"></script>', '<script src="__ov_mock.js"></script><script src="overlay.js"></script>');
    fs.writeFileSync(path.join(tmp, 'overlay.html'), ovHtml, 'utf8');

    await send('Page.navigate', { url: 'file:///' + path.join(tmp, 'overlay.html').replace(/\\/g, '/') });
    await sleep(250);
    await evaluate(send, 'window.__fireShown(), true');
    await sleep(250);

    for (const scheme of ['light', 'dark']) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      await sleep(80);
      await check(`theme.css ${scheme} 四级文字色阶独立且对比度 >= 4.5:1`, async () => {
        const res = await evaluate(send, `(() => {
          const probe = (prop, colorProp = 'color') => {
            const el = document.createElement('span');
            el.style[colorProp] = 'var(' + prop + ')';
            document.body.appendChild(el);
            const v = getComputedStyle(el)[colorProp];
            el.remove();
            return v;
          };
          return {
            paper: probe('--paper', 'backgroundColor'),
            ink: probe('--ink'),
            soft: probe('--ink-soft'),
            muted: probe('--ink-muted'),
            faint: probe('--ink-faint')
          };
        })()`);
        const unique = new Set([res.ink, res.soft, res.muted, res.faint]);
        assert.equal(unique.size, 4, `${scheme} 四级字色必须互不相同: ${JSON.stringify(res)}`);
        const bg = parseRgb(res.paper);
        for (const key of ['ink', 'soft', 'muted', 'faint']) {
          const ratio = contrast(parseRgb(res[key]), bg);
          assert.ok(ratio >= 4.5, `${scheme} ${key} 对比度 ${ratio.toFixed(2)}:1 < 4.5:1 (${res[key]} on ${res.paper})`);
        }
      });
    }
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });

    console.log('\n== 一阶段：截图覆盖层双胶囊、三分线、小选区贴边与主出口按钮 ==');
    await check('三分线仅在拖拽框选/调手柄期间显现，松手标注态自动隐藏', async () => {
      const during = await evaluate(send, `(() => {
        const rootEl = document.getElementById('capture-root');
        rootEl.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 120, clientY: 120, bubbles: true, pointerId: 1 }));
        rootEl.dispatchEvent(new PointerEvent('pointermove', { clientX: 420, clientY: 320, bubbles: true, pointerId: 1 }));
        return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => {
          const grid = document.querySelector('.selection-grid');
          r({ adjusting: rootEl.classList.contains('is-selection-adjusting'), gridOpacity: parseFloat(getComputedStyle(grid).opacity) });
        })));
      })()`);
      assert.ok(during.adjusting && during.gridOpacity > 0.3, JSON.stringify(during));

      const after = await evaluate(send, `(() => {
        const rootEl = document.getElementById('capture-root');
        rootEl.dispatchEvent(new PointerEvent('pointerup', { clientX: 420, clientY: 320, bubbles: true, pointerId: 1 }));
        return new Promise((r) => setTimeout(() => {
          const grid = document.querySelector('.selection-grid');
          r({ adjusting: rootEl.classList.contains('is-selection-adjusting'), gridOpacity: parseFloat(getComputedStyle(grid).opacity) });
        }, 160));
      })()`);
      assert.ok(!after.adjusting && after.gridOpacity === 0, JSON.stringify(after));
    });

    await check('小选区与贴底/贴顶边缘时浮条与二级属性条不遮挡手柄、不溢出视口', async () => {
      const edgeCases = [
        { name: '中间选区', x: 220, y: 130, w: 300, h: 200 },
        { name: '下方不足两行', x: 220, y: 322, w: 300, h: 200 },
        { name: '贴底小选区', x: 700, y: 540, w: 72, h: 46 },
        { name: '贴顶小选区', x: 16, y: 8, w: 68, h: 42 },
        { name: '近全屏选区', x: 10, y: 10, w: 780, h: 580 }
      ];
      for (const tc of edgeCases) {
        const geo = await evaluate(send, `(() => {
          state.selection = ${JSON.stringify({ x: tc.x, y: tc.y, w: tc.w, h: tc.h })};
          state.selectionReady = true;
          state.selecting = false;
          setTool('pen');
          renderSelection();
          const dock = document.getElementById('tool-dock').getBoundingClientRect();
          const opt = document.getElementById('tool-options').getBoundingClientRect();
          const sel = document.getElementById('selection').getBoundingClientRect();
          const badge = document.getElementById('size-badge').getBoundingClientRect();
          return {
            dock: { l: dock.left, r: dock.right, t: dock.top, b: dock.bottom },
            opt: { l: opt.left, r: opt.right, t: opt.top, b: opt.bottom },
            sel: { l: sel.left, r: sel.right, t: sel.top, b: sel.bottom },
            badge: { l: badge.left, r: badge.right, t: badge.top, b: badge.bottom },
            dockSide: state.dockSide
          };
        })()`);
        assert.ok(geo.dock.l >= 0 && geo.dock.r <= 800 && geo.dock.t >= 0 && geo.dock.b <= 600, `${tc.name} dock 溢出: ${JSON.stringify(geo)}`);
        assert.ok(geo.opt.l >= 0 && geo.opt.r <= 800 && geo.opt.t >= 0 && geo.opt.b <= 600, `${tc.name} options 溢出: ${JSON.stringify(geo)}`);
        assert.ok(geo.badge.t >= 0, `${tc.name} size-badge 溢出顶边: ${JSON.stringify(geo)}`);
        if (geo.dockSide !== 'inside') assert.ok(geo.opt.t >= geo.sel.b + 10 || geo.opt.b <= geo.sel.t - 10, `${tc.name} 属性栏遮住选区`);
        if (geo.dockSide === 'bottom') assert.ok(geo.dock.t >= geo.sel.b + 10, `${tc.name} dock 紧贴遮挡底部手柄: ${JSON.stringify(geo)}`);
        if (geo.dockSide === 'top') assert.ok(geo.badge.b <= Math.min(geo.dock.t, geo.opt.t) || geo.badge.t >= geo.sel.t, `${tc.name} 尺寸标记被浮条遮挡`);
        if (geo.dockSide === 'top') assert.ok(geo.dock.b <= geo.sel.t - 10, `${tc.name} dock 紧贴遮挡顶部手柄: ${JSON.stringify(geo)}`);
      }
    });

    await check('键盘焦点在工具栏/属性条按钮上按 Enter 仅激活该按钮，不触发完成复制；在完成按钮或画布按 Enter 仅触发 1 次复制', async () => {
      const pressEnter = async () => {
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await sleep(80);
      };
      // Setup selection, count finish('copy') calls, draw 1 annotation via pen pointer drag
      const setup = await evaluate(send, `(() => {
        window.__copyCalls = 0;
        const origFinish = window.suira.capture.finish;
        window.suira.capture.finish = async (payload) => {
          if (payload?.action === 'copy') window.__copyCalls += 1;
          return origFinish(payload);
        };
        state.selection = { x: 100, y: 100, w: 400, h: 260 };
        state.selectionReady = true;
        state.selecting = false;
        state.annotations = [];
        state.undoStack = [];
        state.redoStack = [];
        setTool('pen');
        renderSelection();
        const rootEl = document.getElementById('capture-root');
        rootEl.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 150, clientY: 160, bubbles: true, pointerId: 7 }));
        rootEl.dispatchEvent(new PointerEvent('pointermove', { clientX: 210, clientY: 190, bubbles: true, pointerId: 7 }));
        rootEl.dispatchEvent(new PointerEvent('pointermove', { clientX: 280, clientY: 220, bubbles: true, pointerId: 7 }));
        rootEl.dispatchEvent(new PointerEvent('pointerup', { clientX: 280, clientY: 220, bubbles: true, pointerId: 7 }));
        return { count: state.annotations.length, undoDisabled: document.querySelector('[data-action="undo"]').disabled };
      })()`);
      assert.equal(setup.count, 1);
      assert.equal(setup.undoDisabled, false);

      // 1. Focus Undo button + real Enter -> annotations 1 -> 0, copyCalls === 0
      await evaluate(send, `document.querySelector('[data-action="undo"]').focus(); true`);
      await pressEnter();
      const afterUndo = await evaluate(send, `({ count: state.annotations.length, copyCalls: window.__copyCalls, redoDisabled: document.querySelector('[data-action="redo"]').disabled })`);
      assert.equal(afterUndo.count, 0, `Undo via Enter should clear annotation: ${JSON.stringify(afterUndo)}`);
      assert.equal(afterUndo.copyCalls, 0, `Enter on focused undo must NOT trigger copy: ${JSON.stringify(afterUndo)}`);
      assert.equal(afterUndo.redoDisabled, false);

      // 2. Focus Redo button + real Enter -> annotations 0 -> 1, copyCalls === 0
      await evaluate(send, `document.querySelector('[data-action="redo"]').focus(); true`);
      await pressEnter();
      const afterRedo = await evaluate(send, `({ count: state.annotations.length, copyCalls: window.__copyCalls })`);
      assert.equal(afterRedo.count, 1, `Redo via Enter should restore annotation: ${JSON.stringify(afterRedo)}`);
      assert.equal(afterRedo.copyCalls, 0, `Enter on focused redo must NOT trigger copy: ${JSON.stringify(afterRedo)}`);

      // 3. Focus #tool-options width pill + real Enter -> activates width pill, copyCalls === 0
      await evaluate(send, `document.querySelector('#tool-widths [data-width="8"]').focus(); true`);
      await pressEnter();
      const afterWidth = await evaluate(send, `({ active: document.querySelector('#tool-widths [data-width="8"]').classList.contains('is-active'), copyCalls: window.__copyCalls })`);
      assert.equal(afterWidth.active, true, `Width pill via Enter should become active: ${JSON.stringify(afterWidth)}`);
      assert.equal(afterWidth.copyCalls, 0, `Enter on focused width pill must NOT trigger copy: ${JSON.stringify(afterWidth)}`);

      // 4. Focus complete copy button + real Enter -> triggers copy EXACTLY ONCE
      await evaluate(send, `document.querySelector('[data-action="copy"]').focus(); true`);
      await pressEnter();
      await sleep(120);
      const afterCompleteBtn = await evaluate(send, `({ copyCalls: window.__copyCalls })`);
      assert.equal(afterCompleteBtn.copyCalls, 1, `Enter on focused complete button must trigger copy exactly once: ${JSON.stringify(afterCompleteBtn)}`);

      // 5. Blur focus back to body/canvas + real Enter -> triggers copy EXACTLY ONCE
      await evaluate(send, `(() => {
        window.__copyCalls = 0;
        state.selection = { x: 100, y: 100, w: 400, h: 260 };
        state.selectionReady = true;
        renderSelection();
        document.activeElement?.blur?.();
        return true;
      })()`);
      await pressEnter();
      await sleep(120);
      const afterCanvasEnter = await evaluate(send, `({ copyCalls: window.__copyCalls })`);
      assert.equal(afterCanvasEnter.copyCalls, 1, `Global Enter on canvas/body must trigger copy exactly once: ${JSON.stringify(afterCanvasEnter)}`);
    });

    console.log('\n== 一阶段：钉图窄窗响应式收纳（< 280px 常驻 <= 7 按钮且不裁切）==');
    const pinMock = `
      window.pinApi = {
        getData: async () => {
          const c = document.createElement('canvas'); c.width = 400; c.height = 300;
          const x = c.getContext('2d'); x.fillStyle = '#0d74ce'; x.fillRect(0, 0, 400, 300);
          return { ok: true, data: { kind: 'image', url: c.toDataURL('image/png'), width: 400, height: 300 } };
        },
        resize: () => {}, setOpacity: () => {}, collapse: () => {}, close: () => {},
        copy: async () => ({ ok: true }), save: async () => ({ ok: true }),
        toggleTop: async () => ({ ok: true, alwaysOnTop: true }),
        setPassthrough: async (v) => ({ ok: true, passthrough: v }),
        onPassthrough: () => {}
      };
    `;
    fs.writeFileSync(path.join(tmp, '__pin_mock.js'), pinMock, 'utf8');
    const pinHtml = fs.readFileSync(path.join(ROOT, 'src', 'pin.html'), 'utf8')
      .replace('<script src="pin.js"></script>', '<script src="__pin_mock.js"></script><script src="pin.js"></script>');
    fs.writeFileSync(path.join(tmp, 'pin.html'), pinHtml, 'utf8');
    await send('Page.navigate', { url: 'file:///' + path.join(tmp, 'pin.html').replace(/\\/g, '/') });
    await sleep(250);

    for (const [w, maxButtons, expectHidden] of [
      [520, 13, []],
      [360, 8, ['live-text-btn', 'in-place-translate-btn', 'diff-btn', 'ocr-btn', 'passthrough-btn']],
      [260, 7, ['live-text-btn', 'in-place-translate-btn', 'diff-btn', 'ocr-btn', 'passthrough-btn']],
      [220, 7, ['live-text-btn', 'in-place-translate-btn', 'diff-btn', 'ocr-btn', 'passthrough-btn']],
      [140, 2, ['copy', 'collapse', 'live-text-btn', 'in-place-translate-btn', 'diff-btn', 'ocr-btn', 'passthrough-btn']]
    ]) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: 220, deviceScaleFactor: 1, mobile: false });
      await sleep(80);
      await check(`钉图宽 ${w}px：常驻按钮 <= ${maxButtons}、无裁切且后增按钮收纳进溢出菜单`, async () => {
        const res = await evaluate(send, `(() => {
          const bar = document.querySelector('.pin-bar');
          const visible = [...bar.querySelectorAll('button')].filter((b) => getComputedStyle(b).display !== 'none' && b.getClientRects().length > 0).map((b) => b.id);
          const menuItems = [...document.querySelectorAll('#pin-menu [data-command]')].map((b) => b.dataset.command);
          return {
            visible,
            clipped: bar.scrollWidth > bar.clientWidth + 1,
            inViewport: bar.getBoundingClientRect().left >= 0 && bar.getBoundingClientRect().right <= innerWidth,
            menuHasAll: ['ocr', 'live', 'in-place-translate', 'diff', 'passthrough'].every((cmd) => menuItems.includes(cmd))
          };
        })()`);
        assert.ok(res.visible.length <= maxButtons, `${w}px 可见按钮过多: ${JSON.stringify(res.visible)}`);
        assert.ok(!res.clipped && res.inViewport, `${w}px 底部工具条发生裁切/溢出: ${JSON.stringify(res)}`);
        assert.ok(res.menuHasAll, '溢出菜单缺少低频动作');
        for (const id of expectHidden) {
          assert.ok(!res.visible.includes(id), `${w}px 时 ${id} 应被收纳进溢出菜单`);
        }
      });
    }

    console.log('\n== 一阶段：浮引岛底栏不拥挤且「批量」弹出菜单功能完整 ==');
    const islandMock = `
      window.__bundleCalls = [];
      window.suira = {
        island: {
          getState: async () => ({
            items: [
              { id: '1', name: '演示文稿.pptx', path: 'C:/tmp/a.pptx', kind: 'document', addedAt: 1 },
              { id: '2', name: '截图.png', path: 'C:/tmp/b.png', kind: 'image', addedAt: 2 }
            ],
            policy: 'copy', mode: 'sheet', expanded: true, maxItems: 24, canUndo: false, pinned: false
          }),
          setMode: async (m) => ({ ok: true, mode: m }),
          ping: () => {},
          packZip: async () => { window.__bundleCalls.push('packZip'); return { ok: true }; },
          stitchImages: async () => { window.__bundleCalls.push('stitchImages'); return { ok: true }; },
          toNote: async () => { window.__bundleCalls.push('toNote'); return { ok: true }; },
          onState: () => () => {},
          onMode: () => () => {},
          onExpanded: () => () => {}
        }
      };
    `;
    fs.writeFileSync(path.join(tmp, '__island_mock.js'), islandMock, 'utf8');
    const islandHtml = fs.readFileSync(path.join(ROOT, 'src', 'island.html'), 'utf8')
      .replace('<script src="island.js"></script>', '<script src="__island_mock.js"></script><script src="island.js"></script>');
    fs.writeFileSync(path.join(tmp, 'island.html'), islandHtml, 'utf8');
    await send('Emulation.setDeviceMetricsOverride', { width: 520, height: 148, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: 'file:///' + path.join(tmp, 'island.html').replace(/\\/g, '/') });
    await sleep(250);

    await check('浮引岛 520×148 底栏零横向溢出，「批量」弹出菜单向上展开且三项功能均可触发', async () => {
      const res = await evaluate(send, `(async () => {
        const foot = document.querySelector('.sheet-foot');
        const toggle = document.getElementById('bundle-toggle');
        const menu = document.getElementById('bundle-menu');
        const footOverflow = foot.scrollWidth > foot.clientWidth + 1;
        const menuInitiallyHidden = menu.hidden === true;
        toggle.click();
        await new Promise((r) => setTimeout(r, 40));
        const rect = menu.getBoundingClientRect();
        const menuOpenInBounds = !menu.hidden && rect.top >= 0 && rect.bottom <= 148 && rect.left >= 0 && rect.right <= 520;
        document.getElementById('bundle-zip').click();
        await new Promise((r) => setTimeout(r, 30));
        const closedAfterClick = menu.hidden === true;
        toggle.click();
        document.getElementById('bundle-stitch').click();
        await new Promise((r) => setTimeout(r, 30));
        toggle.click();
        document.getElementById('bundle-note').click();
        await new Promise((r) => setTimeout(r, 30));
        return { footOverflow, menuInitiallyHidden, menuOpenInBounds, closedAfterClick, calls: window.__bundleCalls };
      })()`);
      assert.equal(res.footOverflow, false, '底栏仍有横向溢出');
      assert.ok(res.menuInitiallyHidden && res.menuOpenInBounds && res.closedAfterClick, JSON.stringify(res));
      assert.deepEqual(res.calls, ['packZip', 'stitchImages', 'toNote'], JSON.stringify(res));
    });

    console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
  } finally {
    await session.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
})().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
