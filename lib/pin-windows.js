'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const fsp = require('node:fs/promises');
const { fileURLToPath } = require('node:url');

const appRoot = path.resolve(__dirname, '..');

function pinFilePath(url) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return null;
  try { return fileURLToPath(url); } catch { return null; }
}

function createPinWindows({
  windowIpc, BrowserWindow, screen, nativeImage, dialog, app, panelNative, findImage, onClosed,
  prepareFloatingSurface, toastToUser, writeClipboardText, writeClipboardImage, recognizePinImage, translatePinText,
  readClipboardImage
}) {
  const pinWindows = new Set();
  const pinState = new WeakMap();
  const pinDrags = new WeakMap();
  let passthroughHoverTimer = null;

  // Windows can drop the native topmost flag during hide/show. Only a user
  // toggle changes the requested level, including while taking a snapshot.
  function applyPinLevel(win) {
    if (win.isDestroyed()) return;
    const { alwaysOnTop } = pinState.get(win);
    win.setAlwaysOnTop(alwaysOnTop, 'floating');
    // Electron may cache the requested level even if the native flag is lost.
    panelNative?.syncTopmost?.(win, alwaysOnTop);
  }

  function syncPassthroughHoverWatcher() {
    const activePins = [...pinWindows].filter((win) => win && !win.isDestroyed() && pinState.get(win)?.passthrough);
    if (!activePins.length) {
      if (passthroughHoverTimer) { clearInterval(passthroughHoverTimer); passthroughHoverTimer = null; }
      return;
    }
    if (passthroughHoverTimer) return;
    passthroughHoverTimer = setInterval(() => {
      const list = [...pinWindows].filter((win) => win && !win.isDestroyed() && pinState.get(win)?.passthrough);
      if (!list.length) {
        clearInterval(passthroughHoverTimer);
        passthroughHoverTimer = null;
        return;
      }
      let pt;
      try { pt = screen.getCursorScreenPoint(); } catch { return; }
      for (const win of list) {
        const st = pinState.get(win) || {};
        if (!win.isVisible()) {
          if (st.passthroughHovered) {
            st.passthroughHovered = false;
            pinState.set(win, st);
            win.webContents.send('pin:passthrough-hover', false);
          }
          continue;
        }
        const b = win.getBounds();
        const inside = pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height;
        if (Boolean(st.passthroughHovered) !== inside) {
          st.passthroughHovered = inside;
          pinState.set(win, st);
          win.webContents.send('pin:passthrough-hover', inside);
        }
      }
    }, 70);
    if (passthroughHoverTimer.unref) passthroughHoverTimer.unref();
  }

  function stopPinDrag(win) {
    const active = pinDrags.get(win);
    if (!active) return false;
    pinDrags.delete(win);
    return Boolean(active.stop());
  }

  // 每个钉图窗口的期望尺寸：透明窗在 Windows 上被拖动时可能被系统悄悄改大，
  // 移动/缩放后按这里记录的期望值核对，发现漂移立即拉回。
  const pinExpectedSize = new WeakMap();
  const PIN_COLLAPSED_HEIGHT = 32;

  function applyPinBounds(win, bounds) {
    if (pinState.get(win)?.collapsed && panelNative?.setCompactBounds?.(win, screen, bounds)) return;
    win.setBounds(bounds);
  }

  // Keep reachable pins where the user left them, including pins spanning
  // two screens. Hidden windows also need to recover before their next show.
  function recoverDisplays(displays = screen.getAllDisplays()) {
    const areas = displays.map(d => d.workArea || d.bounds).filter(a => a?.width > 0 && a.height > 0);
    if (!areas.length) return;
    for (const win of pinWindows) {
      if (win.isDestroyed()) continue;
      // Native drags cache the work areas from pointer-down.
      stopPinDrag(win);
      const state = pinState.get(win);
      const b = state.beforeMenu || win.getBounds();
      let best, distance = Infinity;
      for (const area of areas) {
        const overlapX = Math.min(b.x+b.width,area.x+area.width) - Math.max(b.x,area.x);
        const overlapY = Math.min(b.y+b.height,area.y+area.height) - Math.max(b.y,area.y);
        if (overlapX >= 40 && overlapY >= Math.min(40, b.height)) { best = null; break; }
        const x = Math.max(area.x, Math.min(b.x, area.x+area.width-b.width));
        const y = Math.max(area.y, Math.min(b.y, area.y+area.height-b.height));
        const delta = Math.hypot(x-b.x, y-b.y);
        if (delta < distance) { best = { x, y }; distance = delta; }
      }
      if (state.beforeMenu) {
        state.beforeMenu = { ...b, ...best };
        fitMenuSpace(win, state.beforeMenu);
      } else if (best) applyPinBounds(win, { ...b, ...best });
    }
  }

  // Only the temporary viewport grows. Zoom, drag size and snapshots use the pin itself.
  function fitMenuSpace(win, bounds) {
    const area = screen.getDisplayMatching(bounds).workArea;
    const width = Math.min(area.width, Math.max(256, bounds.width));
    const height = Math.min(area.height, Math.max(420, bounds.height));
    win.setBounds({
      width, height,
      x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))
    });
  }

  function restoreMenuSpace(win) {
    const state = pinState.get(win);
    if (!state?.beforeMenu || win.isDestroyed()) return;
    applyPinBounds(win, state.beforeMenu);
    delete state.beforeMenu;
  }

  function pinPosition(origin, area, width, height) {
    const right = area.x + area.width - width;
    const bottom = area.y + area.height - height;
    const x = Math.max(area.x, Math.min(origin.x + 12, right));
    const y = Math.max(area.y, Math.min(origin.y + 12, bottom));
    // Repeating a capture at the same location must leave a handle on the previous pin.
    const occupied = [...pinWindows].filter(win => !win.isDestroyed() && win.isVisible()).map(win => win.getBounds());
    const dx = x - area.x > right - x ? -24 : 24;
    const dy = y - area.y > bottom - y ? -24 : 24;
    for (let n = 0; n <= occupied.length; n++) {
      const left = Math.max(area.x, Math.min(x + dx*n, right));
      const top = Math.max(area.y, Math.min(y + dy*n, bottom));
      if (!occupied.some(p => Math.abs(p.x-left)<12 && Math.abs(p.y-top)<12)) return {x:left, y:top};
    }
    return {x,y};
  }

  function createPinWindow(dataUrl, size = {}, content = null, restoreOptions = null) {
    const file = pinFilePath(dataUrl);
    if (!content && file) content = findImage(file);
    const anchor = restoreOptions?.anchor;
    const { x, y, w, h } = anchor?.region || {};
    const bounds = anchor?.bounds;
    const valid = bounds && [bounds.x,bounds.y,bounds.width,bounds.height,x,y,w,h].every(Number.isFinite) && x >= 0 && y >= 0 &&
      w > 0 && h > 0 && x+w <= bounds.width+1 && y+h <= bounds.height+1;
    const origin = valid ? { x:Math.round(bounds.x+x), y:Math.round(bounds.y+y) } : null;
    const display=screen.getDisplayNearestPoint(origin
      ? {x:Math.round(origin.x+w/2),y:Math.round(origin.y+h/2)} : screen.getCursorScreenPoint());
    const ratio=(size.height||600)/Math.max(1,size.width||800);
    const defaultWidth=Math.max(100,Math.min(560,valid?w:(size.width||800),display.workArea.width-40,(display.workArea.height-60)/ratio));
    const defaultHeight=Math.max(60,Math.min(display.workArea.height-60,Math.round(defaultWidth*ratio)));
    const rb = restoreOptions?.bounds;
    const width = rb && Number.isFinite(rb.width) ? Math.max(80, Math.round(rb.width)) : Math.round(defaultWidth);
    const height = rb && Number.isFinite(rb.height) ? Math.max(60, Math.round(rb.height)) : defaultHeight;
    // Keep the source in view, with a small offset to distinguish the live pin from the original.
    const position = rb || (origin && pinPosition(origin, display.workArea, width, height));
    const alwaysOnTop = restoreOptions ? restoreOptions.alwaysOnTop !== false : true;
    const pin=windowIpc.create('pin',{
      // resizable 必须关：Windows 下 transparent + resizable 的无边框窗带 WS_THICKFRAME，
      // 程序化移动时系统会反复改写窗口尺寸，表现为「一拖就越来越大」。
      // 缩放一律走 zoom() → pin:resize 的 setBounds，不依赖原生边缘拖拽。
      ...(position && Number.isFinite(position.x) && Number.isFinite(position.y) ? { x: Math.round(position.x), y: Math.round(position.y) } : {}),
      width,height,frame:false,alwaysOnTop,resizable:false,maximizable:false,skipTaskbar:false,
      transparent:true,thickFrame:false,hasShadow:false,backgroundColor:'#00000000',title:'随序 · 钉图',
      webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,spellcheck:false,preload: path.join(appRoot, 'pin-preload.js')}
    });
    pinState.set(pin, { alwaysOnTop });
    applyPinLevel(pin);
    pin.webContents.once?.('did-finish-load', () => applyPinLevel(pin));
    pin.__snapshotId=restoreOptions?.pinId||randomUUID();
    pin.__pinData={url:String(dataUrl||''),width,height,kind:content?.kind||'image',text:content?.text||'',itemId:content?.id||''};
    pinExpectedSize.set(pin,{width,height});
    prepareFloatingSurface(pin);
    if (restoreOptions && Number.isFinite(restoreOptions.opacity)) {
      pin.setOpacity(Math.max(0.25, Math.min(1, Number(restoreOptions.opacity))));
    }
    pin.loadFile(path.join(appRoot, 'src', 'pin.html'));
    pinWindows.add(pin);
    if (restoreOptions?.passthrough) {
      pin.webContents.once('did-finish-load', () => {
        if (!pin.isDestroyed()) setWindowPassthrough(pin, true);
      });
    }
    pin.on('closed', () => {
      stopPinDrag(pin);
      pinWindows.delete(pin);
      syncPassthroughHoverWatcher();
      onClosed();
    });
    pin.on('hide', () => { stopPinDrag(pin); restoreMenuSpace(pin); });
    pin.webContents.on?.('did-start-loading', () => restoreMenuSpace(pin));
    return pin;
  }

  function togglePinnedVisibility() {
    const windows = [...pinWindows].filter((win) => win && !win.isDestroyed());
    if (!windows.length) {
      toastToUser('还没有钉图，截图框选后按 Q 即可贴图', 'warn');
      return { ok: false, error: '还没有钉图窗口' };
    }
    const visibleCount = windows.filter((win) => win.isVisible()).length;
    const passthroughCount = windows.filter((win) => pinState.get(win)?.passthrough).length;
    if (passthroughCount > 0 && visibleCount > 0) {
      for (const win of windows) setWindowPassthrough(win, false);
      toastToUser(`已解除 ${passthroughCount} 张钉图的鼠标穿透`, 'info');
      return { ok: true, hidden: false, passthroughCleared: passthroughCount, count: windows.length };
    }
    const shouldHide = visibleCount > 0;
    for (const win of windows) {
      if (shouldHide) win.hide();
      else {
        win.showInactive();
        applyPinLevel(win);
      }
    }
    toastToUser(shouldHide ? `已隐藏 ${windows.length} 张钉图` : `已恢复 ${windows.length} 张钉图`, 'info');
    return { ok: true, hidden: shouldHide, count: windows.length };
  }

  function setWindowPassthrough(win, enabled, hoverUnlock = false) {
    if (!win || win.isDestroyed()) return false;
    const state = pinState.get(win) || {};
    if (enabled && hoverUnlock && state.passthrough) {
      win.setIgnoreMouseEvents(false);
      return true;
    }
    const next = Boolean(enabled);
    if (next) win.setIgnoreMouseEvents(true, { forward: true });
    else win.setIgnoreMouseEvents(false);
    const changed = Boolean(state.passthrough) !== next;
    state.passthrough = next;
    if (!next) state.passthroughHovered = false;
    if (next) state.ocrToken = (state.ocrToken || 0) + 1;
    pinState.set(win, state);
    syncPassthroughHoverWatcher();
    if (changed) win.webContents.send('pin:passthrough-changed', next);
    return next;
  }

  function referencedFiles() {
    return [...pinWindows].map(win => pinFilePath(win.__pinData?.url)).filter(Boolean);
  }

  function getSnapshots() {
    const snapshots = [];
    for (const win of [...pinWindows]) {
      if (!win || win.isDestroyed()) continue;
      const data = win.__pinData || {};
      const state = pinState.get(win) || {};
      const current = state.beforeMenu || win.getBounds();
      const bounds = state.collapsed && state.savedBounds
        ? { ...state.savedBounds, x:current.x, y:current.y } : current;
      const filePath = pinFilePath(data.url) || '';
      snapshots.push({
        pinId: win.__snapshotId,
        kind: data.kind === 'text' ? 'text' : 'image',
        url: String(data.url || ''),
        filePath,
        text: String(data.text || ''),
        itemId: String(data.itemId || ''),
        bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
        alwaysOnTop: state.alwaysOnTop,
        passthrough: Boolean(state.passthrough),
        opacity: Number(state.collapsed && state.savedOpacity ? state.savedOpacity : win.getOpacity()) || 1
      });
    }
    return snapshots;
  }

  function closeSnapshots(ids) {
    const wanted = new Set(ids);
    let closed = 0;
    for (const win of [...pinWindows]) {
      if (!win || win.isDestroyed()) continue;
      if (!wanted.has(win.__snapshotId)) continue;
      win.close();
      closed += 1;
    }
    return closed;
  }

  function registerIpc() {
    const pinFromEvent = (event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      return win && pinWindows.has(win) ? win : null;
    };

    const pinOnly = handler => async(event,payload)=>{
      const win=pinFromEvent(event);if(!win||win.isDestroyed())return {ok:false,error:'钉图已关闭'};
      try{return await handler(win,payload);}catch(error){return {ok:false,error:error.message};}
    };
    const pinImage = win => {
      const url=win.__pinData?.url||'';
      const image=url.startsWith('file:')?nativeImage.createFromPath(fileURLToPath(url)):nativeImage.createFromDataURL(url);
      if(image.isEmpty())throw Error('图片无法读取');return image;
    };
    const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const MAX_PIN_SIDE = 8192;
    const MAX_PIN_PIXELS = 25_000_000;
    const decodePinPngDataUrl = (dataUrl) => {
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 24 * 1024 * 1024) {
        throw Error('图片数据无效或超出大小限制');
      }
      const raw = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
      if (raw.length < 24 || !raw.subarray(0, 8).equals(PNG_SIG) || raw.toString('ascii', 12, 16) !== 'IHDR') {
        throw Error('仅支持有效的 PNG 图片数据');
      }
      const headerW = raw.readUInt32BE(16);
      const headerH = raw.readUInt32BE(20);
      if (!headerW || !headerH || headerW > MAX_PIN_SIDE || headerH > MAX_PIN_SIDE || headerW * headerH > MAX_PIN_PIXELS) {
        throw Error('图片分辨率超出安全限制');
      }
      const img = nativeImage.createFromBuffer(raw);
      if (img.isEmpty()) throw Error('图片已损坏');
      const size = img.getSize();
      if (!size.width || !size.height || size.width > MAX_PIN_SIDE || size.height > MAX_PIN_SIDE || size.width * size.height > MAX_PIN_PIXELS) {
        throw Error('图片解码尺寸超出安全限制');
      }
      return img;
    };
    windowIpc.handle('pin:data',pinOnly(win=>({ok:true,data:win.__pinData,alwaysOnTop:pinState.get(win).alwaysOnTop})));
    windowIpc.handle('pin:copy',pinOnly(async win=>{if(win.__pinData?.kind==='text')await writeClipboardText(win.__pinData.text);else await writeClipboardImage(pinImage(win));return {ok:true};}));
    windowIpc.handle('pin:copy-data',pinOnly(async(_win,payload)=>{
      const image=decodePinPngDataUrl(payload?.dataUrl);
      await writeClipboardImage(image);
      return {ok:true};
    }));
    windowIpc.handle('pin:save',pinOnly(async win=>{
      if(win.__pinData?.kind==='text'){
        const result=await dialog.showSaveDialog(win,{title:'保存文字',defaultPath:path.join(app.getPath('documents'),'随序文字.txt'),filters:[{name:'文字',extensions:['txt']}]});
        if(result.canceled||!result.filePath)return {ok:false,canceled:true};await fsp.writeFile(result.filePath,win.__pinData.text,'utf8');return {ok:true};
      }
      const image=pinImage(win);
      const result=await dialog.showSaveDialog(win,{title:'保存钉图',defaultPath:path.join(app.getPath('pictures'),'随序钉图.png'),filters:[{name:'PNG 图片',extensions:['png']}]});
      if(result.canceled||!result.filePath)return {ok:false,canceled:true};
      await fsp.writeFile(result.filePath,image.toPNG());return {ok:true,filePath:result.filePath};
    }));
    windowIpc.handle('pin:save-data',pinOnly(async(win,payload)=>{
      const image=decodePinPngDataUrl(payload?.dataUrl);
      const result=await dialog.showSaveDialog(win,{title:'保存译文图片',defaultPath:path.join(app.getPath('pictures'),'随序译图.png'),filters:[{name:'PNG 图片',extensions:['png']}]});
      if(result.canceled||!result.filePath)return {ok:false,canceled:true};
      await fsp.writeFile(result.filePath,image.toPNG());
      return {ok:true,filePath:result.filePath};
    }));
    windowIpc.handle('pin:clipboard-image',pinOnly(async()=>{
      if(typeof readClipboardImage!=='function')return {ok:false,error:'当前无法读取剪贴板图片'};
      return await readClipboardImage();
    }));
    windowIpc.handle('pin:top', pinOnly(win => {
      const state = pinState.get(win);
      state.alwaysOnTop = !state.alwaysOnTop;
      applyPinLevel(win);
      return { ok: true, alwaysOnTop: state.alwaysOnTop };
    }));

    windowIpc.on('pin:move',(event,point)=>{
      const win=pinFromEvent(event);if(!win||win.isDestroyed()||![point?.x,point?.y].every(Number.isFinite))return;
      const x=Math.round(point.x),y=Math.round(point.y),area=screen.getDisplayNearestPoint({x,y}).workArea;
      const expected=pinExpectedSize.get(win);
      const w=expected?.width||win.getBounds().width;
      const nx=Math.max(area.x-w+40,Math.min(area.x+area.width-40,x));
      const visibleHeight=Math.min(40,expected?.height ?? 40);
      const ny=Math.max(area.y,Math.min(area.y+area.height-visibleHeight,y));
      if(panelNative?.moveWindow){
        const phys=screen.dipToScreenPoint?screen.dipToScreenPoint({x:nx,y:ny}):{x:nx,y:ny};
        if(panelNative.moveWindow(win,Math.round(phys.x),Math.round(phys.y)))return;
      }
      win.setPosition(nx,ny);
      if(expected){
        const current=win.getBounds();
        if(current.width!==expected.width||current.height!==expected.height){
          applyPinBounds(win,{x:current.x,y:current.y,width:expected.width,height:expected.height});
        }
      }
    });

    windowIpc.on('pin:menu-space', (event, open) => {
      const win = pinFromEvent(event);
      if (!win || win.isDestroyed()) return;
      if (!open) return restoreMenuSpace(win);
      const state = pinState.get(win);
      if (state.beforeMenu) return;
      // Fractional DPI can round getBounds() outwards by a DIP on every reopen.
      state.beforeMenu = { ...win.getBounds(), ...pinExpectedSize.get(win) };
      fitMenuSpace(win, state.beforeMenu);
    });
    windowIpc.on('pin:resize', (event, payload) => {
      const win = pinFromEvent(event);
      if (!win || win.isDestroyed()) return;
      if (pinState.get(win)?.collapsed) return;
      restoreMenuSpace(win);
      const width = Math.max(80, Math.min(4000, Math.round(Number(payload?.width) || 0)));
      const height = Math.max(60, Math.min(4000, Math.round(Number(payload?.height) || 0)));
      if (!width || !height) return;
      const bounds = win.getBounds();
      // 以左上角为锚点缩放，避免窗口跑到屏幕外
      win.setBounds({ x: bounds.x, y: bounds.y, width, height });
      pinExpectedSize.set(win, { width, height });
    });

    windowIpc.on('pin:opacity', (event, value) => {
      const win = pinFromEvent(event);
      if (!win || win.isDestroyed()) return;
      const opacity = Math.max(0.25, Math.min(1, Number(value) || 1));
      win.setOpacity(opacity);
    });

    windowIpc.on('pin:collapse', (event, collapsed) => {
      const win = pinFromEvent(event);
      if (!win || win.isDestroyed()) return;
      restoreMenuSpace(win);
      const state = pinState.get(win) || {};
      if (collapsed) {
        if (state.collapsed) return;
        if (state.passthrough) setWindowPassthrough(win, false);
        state.ocrToken = (state.ocrToken || 0) + 1;
        state.savedBounds = win.getBounds();
        state.savedSize = pinExpectedSize.get(win) || { width: state.savedBounds.width, height: state.savedBounds.height };
        state.savedOpacity = win.getOpacity();
        state.collapsed = true;
        pinState.set(win, state);
        const b = state.savedBounds;
        // 收起时同步缩小原生窗口，避免透明区域挡住桌面。最窄的钉图仍保持原宽。
        const size = { width: Math.min(state.savedSize.width, 88), height: PIN_COLLAPSED_HEIGHT };
        applyPinBounds(win, { x: b.x, y: b.y, ...size });
        pinExpectedSize.set(win, size);
        win.setOpacity(1);
      } else {
        if (!state.collapsed) return;
        state.collapsed = false;
        pinState.set(win, state);
        if (state.savedBounds) {
          // 收起后的位置可以改变：展开时保留当前位置，只恢复原来的尺寸。
          const current = win.getBounds();
          const area = screen.getDisplayNearestPoint({ x: current.x, y: current.y }).workArea;
          const size = state.savedSize || state.savedBounds;
          win.setBounds({ width: size.width, height: size.height,
            x: Math.max(area.x, Math.min(current.x, area.x + area.width - size.width)),
            y: Math.max(area.y, Math.min(current.y, area.y + area.height - size.height)) });
          pinExpectedSize.set(win, { width: size.width, height: size.height });
        }
        win.setOpacity(state.savedOpacity || 1);
      }
    });

    windowIpc.handle('pin:passthrough', pinOnly((win, payload) => {
      const state = pinState.get(win) || {};
      if (state.collapsed) return { ok: false, error: '收起状态下不支持鼠标穿透' };
      const passthrough = setWindowPassthrough(win, Boolean(payload?.enabled), Boolean(payload?.hoverUnlock));
      return { ok: true, passthrough };
    }));

    windowIpc.handle('pin:ocr', pinOnly(async (win, payload) => {
      if (win.__pinData?.kind === 'text') return { ok: false, error: '文字钉图可直接选中复制' };
      const state = pinState.get(win) || {};
      if (state.collapsed || state.passthrough) return { ok: false, canceled: true };
      if (typeof recognizePinImage !== 'function') return { ok: false, error: '本地文字识别尚未就绪' };
      const dataUrl = typeof payload?.dataUrl === 'string' ? payload.dataUrl : '';
      if (!dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 16 * 1024 * 1024) {
        return { ok: false, error: '识别区域图片数据无效' };
      }
      const rawBuffer = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
      if (!rawBuffer.length) return { ok: false, error: '识别区域为空' };
      const decoded = nativeImage?.createFromBuffer ? nativeImage.createFromBuffer(rawBuffer) : null;
      let cleanBuffer = rawBuffer;
      if (decoded) {
        if (decoded.isEmpty()) return { ok: false, error: '识别区域图片已损坏' };
        const size = decoded.getSize();
        if (size.width < 1 || size.height < 1 || size.width > 16384 || size.height > 16384 || size.width * size.height > 40_000_000) {
          return { ok: false, error: '识别区域尺寸超出上限' };
        }
        cleanBuffer = decoded.toPNG();
        if (!cleanBuffer.length) return { ok: false, error: '识别区域图片编码失败' };
      }
      const token = (state.ocrToken || 0) + 1;
      state.ocrToken = token;
      pinState.set(win, state);
      const result = await recognizePinImage(cleanBuffer);
      const current = pinState.get(win) || {};
      if (win.isDestroyed() || current.collapsed || current.passthrough || current.ocrToken !== token) {
        return { ok: false, canceled: true };
      }
      const text = String(result?.text || '').trim();
      const boxes = Array.isArray(result?.boxes) ? result.boxes : [];
      if (text && !payload?.noCopy) await writeClipboardText(text);
      return boxes.length ? { ok: true, text, boxes } : { ok: true, text };
    }));

    windowIpc.handle('pin:translate', pinOnly(async (_win, payload) => {
      if (typeof translatePinText !== 'function') return { ok: false, error: '翻译服务尚未就绪' };
      const text = String(payload?.text || '').trim();
      if (!text) return { ok: false, error: '没有可翻译的文字' };
      try {
        const result = await translatePinText(text, payload?.target);
        if (result && result.ok === false) {
          return { ok: false, error: result.error || '翻译失败' };
        }
        const rawText = typeof result?.rawText === 'string' ? result.rawText : String(result?.text || '');
        const translated = rawText.trim();
        if (!translated) return { ok: false, error: '翻译结果为空' };
        return { ok: true, text: translated, rawText };
      } catch (error) {
        return { ok: false, error: error.message || '翻译失败' };
      }
    }));

    windowIpc.handleSync('pin:drag-start', (event) => {
      const win = pinFromEvent(event);
      if (!win || win.isDestroyed() || typeof panelNative?.startNativeDrag !== 'function') return false;
      stopPinDrag(win);
      const dragHandle = panelNative.startNativeDrag(win, {
        screen,
        expectedSize: () => pinExpectedSize.get(win),
        applyBounds: applyPinBounds,
        thresholdPx: 4,
        minVisiblePx: 40,
        onMoved: () => {
          if (!win.isDestroyed()) {
            try { win.webContents.send('pin:drag-moved'); } catch {}
          }
        },
        onEnd: (moved) => {
          if (pinDrags.get(win) === dragHandle) pinDrags.delete(win);
          if (!win.isDestroyed()) {
            try { win.webContents.send('pin:drag-ended', Boolean(moved)); } catch {}
          }
        }
      });
      if (!dragHandle) return false;
      pinDrags.set(win, dragHandle);
      return true;
    });

    windowIpc.handleSync('pin:drag-end', (event) => {
      const win = pinFromEvent(event);
      if (!win) return false;
      return stopPinDrag(win);
    });

    windowIpc.handleSync('pin:bounds', (event) => {
      const win = pinFromEvent(event);
      return win && !win.isDestroyed() ? win.getBounds() : null;
    });

    windowIpc.on('pin:close', (event) => {
      const win = pinFromEvent(event);
      if (win && !win.isDestroyed()) win.close();
    });
  }

  return { create: createPinWindow, toggleVisibility: togglePinnedVisibility, recoverDisplays, referencedFiles, getSnapshots, closeSnapshots, registerIpc };
}

module.exports = { createPinWindows };
