'use strict';

const fs = require('node:fs');
const path = require('node:path');

const WATCHED_EXTS = new Set(['.css', '.html', '.js']);

function classifyAssetChange(filename) {
  const clean = String(filename || '').replace(/\\/g, '/').trim();
  if (!clean) return null;
  const base = path.posix.basename(clean);
  if (!base || base.startsWith('.') || base.startsWith('__fx_') || base.endsWith('~') || base.endsWith('.tmp')) {
    return null;
  }
  const ext = path.posix.extname(base).toLowerCase();
  if (!WATCHED_EXTS.has(ext)) return null;
  return { kind: ext === '.css' ? 'css' : 'reload', file: base, relPath: clean };
}

function buildCssSwapScript(cssFile, stamp) {
  const safeFile = JSON.stringify(String(cssFile || ''));
  const safeStamp = JSON.stringify(String(stamp || Date.now()));
  return `(() => {
    const target = ${safeFile};
    const stamp = ${safeStamp};
    let swapped = 0;
    for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
      const raw = link.getAttribute('href') || '';
      const clean = raw.split('?')[0].split('#')[0];
      const base = clean.split('/').pop();
      if (base !== target) continue;
      link.setAttribute('href', clean + '?_hr=' + stamp);
      swapped += 1;
    }
    return swapped;
  })();`;
}

/**
 * 开发预览模式前端热刷新器（仅在未打包开发态按需启用）。
 * - .css 变动：原地更新对应 <link rel="stylesheet"> 的查询戳，0 闪烁保留滚动与页面状态；
 * - .html / .js 变动：对当前存活窗口执行 reloadIgnoringCache()。
 */
function startDevHotReload({
  srcDir,
  getWindows,
  debounceMs = 180,
  onReload = null
} = {}) {
  if (!srcDir || typeof getWindows !== 'function') return { close() {} };
  let closed = false;
  let timer = null;
  const pendingCss = new Set();
  let needsFullReload = false;
  let watcher = null;

  const flush = () => {
    timer = null;
    if (closed) return;
    const doFull = needsFullReload;
    const cssFiles = [...pendingCss];
    needsFullReload = false;
    pendingCss.clear();
    const windows = (getWindows() || []).filter((win) => win && !win.isDestroyed?.() && !win.webContents?.isDestroyed?.());
    if (!windows.length) return;
    if (doFull) {
      for (const win of windows) {
        try { win.webContents.reloadIgnoringCache(); } catch {}
      }
      if (typeof onReload === 'function') onReload({ kind: 'reload', files: cssFiles });
      return;
    }
    const stamp = Date.now();
    for (const cssFile of cssFiles) {
      const script = buildCssSwapScript(cssFile, stamp);
      for (const win of windows) {
        try { win.webContents.executeJavaScript(script, true).catch(() => {}); } catch {}
      }
    }
    if (typeof onReload === 'function') onReload({ kind: 'css', files: cssFiles });
  };

  try {
    watcher = fs.watch(srcDir, { recursive: true }, (_eventType, filename) => {
      if (closed) return;
      const change = classifyAssetChange(filename);
      if (!change) return;
      if (change.kind === 'css') pendingCss.add(change.file);
      else needsFullReload = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, debounceMs);
      if (timer.unref) timer.unref();
    });
    watcher.on('error', () => {});
  } catch {
    watcher = null;
  }

  return {
    close() {
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try { watcher?.close(); } catch {}
      watcher = null;
    }
  };
}

module.exports = {
  classifyAssetChange,
  buildCssSwapScript,
  startDevHotReload
};
