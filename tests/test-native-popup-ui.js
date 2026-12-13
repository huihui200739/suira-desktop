'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { findChrome, openPageSession } = require('../tools/cdp-browser');

const root = path.resolve(__dirname, '..');
const files = {
  panelHtml: path.join(root, 'src', 'popup-panel.html'),
  panelCss: path.join(root, 'src', 'popup-panel.css'),
  panelJs: path.join(root, 'src', 'popup-panel.js'),
  clipboardHtml: path.join(root, 'src', 'popup-clipboard.html'),
  clipboardCss: path.join(root, 'src', 'popup-clipboard.css'),
  clipboardJs: path.join(root, 'src', 'popup-clipboard.js')
};

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function assertStrictHtml(file, scriptName, cssName) {
  const html = read(file);
  assert.match(html, /Content-Security-Policy/i, `${file} declares CSP`);
  assert.match(html, /default-src 'none'/, `${file} denies unspecified sources`);
  assert.match(html, /script-src 'self'/, `${file} uses same-origin scripts`);
  assert.match(html, /style-src 'self'/, `${file} uses external styles only`);
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval/, `${file} keeps CSP strict`);
  assert.match(html, new RegExp(`<link[^>]+href=["']${cssName}["']`), `${file} links its stylesheet`);
  assert.match(html, new RegExp(`<script[^>]+src=["']${scriptName}["'][^>]*defer`), `${file} loads its script externally`);
  assert.doesNotMatch(html, /<style\b/i, `${file} has no inline style block`);
  assert.doesNotMatch(html, /<script\b(?![^>]+\bsrc=)[^>]*>/i, `${file} has no inline script`);
  assert.doesNotMatch(html, /\bon[a-z]+\s*=/i, `${file} has no inline event handler`);
}

function assertSurfaceScript(file, words) {
  const source = read(file);
  for (const word of words) assert.match(source, word, `${file} contains ${word}`);
  assert.doesNotMatch(source, /innerHTML\s*=/, `${file} does not render untrusted HTML`);
  assert.doesNotMatch(source, /(?:localStorage|sessionStorage|indexedDB|navigator\.clipboard|sqlite)/i,
    `${file} does not own clipboard persistence or copying`);
}

function contrastRatio(foreground, background) {
  const channels = value => {
    const match = String(value).match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    const srgb = String(value).match(/^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
    assert.ok(match || srgb, `Expected a computed RGB color, got ${value}`);
    const raw = match ? match.slice(1).map(Number).map(channel => channel / 255) : srgb.slice(1).map(Number);
    return raw.map(normalized => {
      return normalized <= 0.04045
        ? normalized / 12.92
        : ((normalized + 0.055) / 1.055) ** 2.4;
    });
  };
  const luminance = color => {
    const [red, green, blue] = channels(color);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

async function startPopupServer() {
  const mimeTypes = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.ttf': 'font/ttf'
  };
  const mock = `window.suira = { popup: {
    search: function () { return Promise.resolve([
      { id: 'first', kind: 'text', title: '主要文字', detail: '辅助说明' },
      { id: 'second', kind: 'image', title: '第二条结果', detail: '另一条说明' }
    ]); },
    execute: function (kind, id) {
      window.__executed = { kind: kind, id: id };
      return Promise.resolve({ ok: true });
    },
    close: function () { window.__closed = true; return Promise.resolve({ ok: true }); },
    onShown: function (callback) { window.__shown = callback; return function () {}; }
  } };`;
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/__mock.js') {
      response.writeHead(200, { 'Content-Type': mimeTypes['.js'] });
      response.end(mock);
      return;
    }

    const relative = decodeURIComponent(pathname).replace(/^\/+/, '');
    const file = path.resolve(root, relative);
    if (!file.startsWith(`${root}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      response.writeHead(404);
      response.end();
      return;
    }

    const extension = path.extname(file).toLowerCase();
    response.writeHead(200, { 'Content-Type': mimeTypes[extension] || 'application/octet-stream' });
    if (extension === '.html') {
      response.end(read(file));
      return;
    }
    response.end(fs.readFileSync(file));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, port: server.address().port, mock };
}

test('popup surfaces use strict external-resource CSP', () => {
  assertStrictHtml(files.panelHtml, 'popup-panel.js', 'popup-panel.css');
  assertStrictHtml(files.clipboardHtml, 'popup-clipboard.js', 'popup-clipboard.css');
});

test('popup styles map to shared semantic theme tokens', () => {
  for (const file of [files.panelCss, files.clipboardCss]) {
    const css = read(file);
    assert.match(css, /^@import url\("theme\.css"\) layer\(shared-theme\);/);
    for (const token of [
      '--paper', '--surface-raised', '--paper-raised', '--ink', '--ink-muted', '--ink-faint',
      '--line', '--line-strong', '--kind-blue', '--kind-blue-bg', '--danger', '--shadow-float'
    ]) assert.ok(css.includes(`var(${token})`), `${file} references ${token}`);
    assert.doesNotMatch(css, /--popup-[\w-]+:\s*(?:#[\da-f]{3,8}\b|rgba?\()/i,
      `${file} does not define duplicate literal color values`);
    assert.match(css, /prefers-color-scheme:\s*dark/);
  }
});

test('popup panel delegates search and execution to the host bridge', () => {
  assertSurfaceScript(files.panelJs, [
    /suira\?\.popup/,
    /\.search\(query\)/,
    /\.execute\(item\.kind, item\.id\)/,
    /onShown/,
    /setTimeout\(/,
    /compositionstart/,
    /compositionend/,
    /ArrowDown/,
    /ArrowUp/,
    /Enter/,
    /Escape/,
    /textContent/
  ]);
});

test('clipboard popup delegates read and return flow without local clipboard state', () => {
  assertSurfaceScript(files.clipboardJs, [
    /suira\?\.popup/,
    /\.search\(query\)/,
    /\.execute\(item\.kind, item\.id\)/,
    /onShown/,
    /compositionstart/,
    /compositionend/,
    /aria-selected/,
    /result-thumb/,
    /data:image\\\//
  ]);
  assert.match(read(files.clipboardHtml), /由宿主回贴到目标窗口/);
});

test('popup styles provide dense focusable states and reduced-motion fallback', () => {
  for (const file of [files.panelCss, files.clipboardCss]) {
    const css = read(file);
    assert.match(css, /:focus-visible/);
    assert.match(css, /prefers-reduced-motion/);
    assert.match(css, /prefers-color-scheme: dark/);
    assert.match(css, /MiSansVF\.ttf/);
  }
});

test('popup search exposes combobox and keyboard instructions to assistive technology', () => {
  for (const file of [files.panelHtml, files.clipboardHtml]) {
    const html = read(file);
    assert.match(html, /<input[^>]+role="combobox"/);
    assert.match(html, /aria-haspopup="listbox"/);
    assert.match(html, /aria-expanded="false"/);
    assert.match(html, /class="result-list"[^>]+role="listbox"/);
    assert.match(html, /class="keyboard-hint"[^>]*>[^<]*(?:↑↓)[^<]*Enter[^<]*Esc/);
    assert.doesNotMatch(html, /class="keyboard-hint"[^>]+aria-label=/);
  }
  for (const file of [files.panelJs, files.clipboardJs]) {
    const source = read(file);
    assert.match(source, /button\.tabIndex = -1/);
    assert.match(source, /queryInput\.setAttribute\('aria-expanded', String\(buttons\.length > 0\)\)/);
    assert.match(source, /queryInput\.setAttribute\('aria-activedescendant', selected\.id\)/);
    assert.match(source, /queryInput\.removeAttribute\('aria-activedescendant'\)/);
  }
});

test('popup colors meet text contrast and keyboard interaction in light and dark themes', {
  skip: !findChrome() && 'Chrome or Edge is unavailable'
}, async () => {
  const { server, port, mock } = await startPopupServer();
  let session;
  try {
    session = await openPageSession({ width: 760, height: 640, colorScheme: 'light' });
    await session.send('Page.addScriptToEvaluateOnNewDocument', { source: mock });
    for (const scheme of ['light', 'dark']) {
      await session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: scheme }]
      });
      for (const [page, expectedKind] of [
        ['popup-panel.html', 'image'],
        ['popup-clipboard.html', 'image']
      ]) {
        await session.send('Page.navigate', { url: `http://127.0.0.1:${port}/src/${page}` });
        const deadline = Date.now() + 10000;
        let rendered = false;
        while (Date.now() < deadline) {
          rendered = await session.evaluate('document.readyState === "complete" && document.querySelectorAll(".result-row").length === 2');
          if (rendered) break;
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        const pageState = rendered ? '' : await session.evaluate(`JSON.stringify({
          href: location.href,
          readyState: document.readyState,
          title: document.title,
          body: document.body?.innerText,
          status: document.querySelector('#popup-status')?.textContent,
          bridge: typeof window.suira,
          search: typeof window.suira?.popup?.search,
          execute: typeof window.suira?.popup?.execute,
          resources: [...document.querySelectorAll('script,link')].map(element => ({
            tag: element.tagName, source: element.src || element.href
          }))
        })`);
        assert.ok(rendered, `${scheme} ${page} results render: ${pageState}`);

        const colors = await session.evaluate(`(() => {
          const shell = getComputedStyle(document.querySelector('.popup-shell')).backgroundColor;
          const row = document.querySelector('.result-row[data-selected="true"]');
          const query = document.querySelector('#popup-query');
          const pair = (element, background) => ({
            label: element.className || element.id || element.tagName,
            foreground: getComputedStyle(element).color,
            background
          });
          const pairs = [
            pair(document.querySelector('.header-copy p'), shell),
            pair(document.querySelector('.host-badge'), shell),
            pair(document.querySelector('.status'), shell),
            pair(document.querySelector('.keyboard-hint'), shell),
            pair(row.querySelector('.result-title'), getComputedStyle(row).backgroundColor),
            pair(row.querySelector('.result-detail'), getComputedStyle(row).backgroundColor),
            pair(document.querySelector('.popup-footer'), shell),
            pair(query, getComputedStyle(document.querySelector('.search-bar')).backgroundColor),
            pair(document.querySelector('.result-icon'), getComputedStyle(document.querySelector('.result-icon')).backgroundColor)
          ];
          const placeholder = getComputedStyle(query, '::placeholder');
          pairs.push({label: 'placeholder', foreground: placeholder.color,
            background: getComputedStyle(document.querySelector('.search-bar')).backgroundColor});
          const status = document.querySelector('.status');
          status.dataset.state = 'error';
          pairs.push(pair(status, shell));
          status.removeAttribute('data-state');
          query.focus();
          const focus = getComputedStyle(document.querySelector('.search-bar'));
          return { pairs, focusBorder: focus.borderTopColor, focusShadow: focus.boxShadow,
            accent: getComputedStyle(document.querySelector('.surface-mark')).color };
        })()`);

        for (const pair of colors.pairs) {
          const ratio = contrastRatio(pair.foreground, pair.background);
          assert.ok(ratio >= 4.5, `${scheme} ${page} ${pair.label} contrast is ${ratio.toFixed(2)}:1`);
        }
        assert.notEqual(colors.focusShadow, 'none', `${scheme} ${page} search focus has a visible ring`);
        assert.equal(await session.evaluate('document.activeElement.id'), 'popup-query');

        await session.send('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40
        });
        const selected = await session.evaluate(`({
          active: document.activeElement.id,
          expanded: document.querySelector('#popup-query').getAttribute('aria-expanded'),
          descendant: document.querySelector('#popup-query').getAttribute('aria-activedescendant'),
          selected: document.querySelector('.result-row[data-selected="true"]')?.dataset.id,
          optionsUntabbable: [...document.querySelectorAll('.result-row')].every(row => row.tabIndex === -1)
        })`);
        assert.equal(selected.active, 'popup-query');
        assert.equal(selected.expanded, 'true');
        assert.equal(selected.descendant, 'popup-result-1');
        assert.equal(selected.selected, 'second');
        assert.equal(selected.optionsUntabbable, true);

        await session.send('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13
        });
        await session.evaluate('new Promise(resolve => setTimeout(resolve, 0))');
        assert.deepEqual(await session.evaluate('window.__executed'), { kind: expectedKind, id: 'second' });

        await session.send('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27
        });
        await session.evaluate('new Promise(resolve => setTimeout(resolve, 0))');
        assert.equal(await session.evaluate('window.__closed'), true);
      }
    }
  } finally {
    if (session) await session.close();
    await new Promise(resolve => server.close(resolve));
  }
});

for (const file of Object.values(files)) {
  assert.ok(fs.statSync(file).isFile(), `${file} exists`);
}

