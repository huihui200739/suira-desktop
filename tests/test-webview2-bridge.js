'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const bridgeFile = 'src/webview2-bridge.js';
const run = (file, context) => vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
const json = value => JSON.parse(JSON.stringify(value));
const syncResults = {
  'clipboard-preview:drag-start': true,
  'clipboard-preview:drag-end': true,
  'pin:drag-start': true,
  'pin:drag-end': true,
  'pin:bounds': { x: 25, y: 50, width: 400, height: 300 }
};

function electron(file, webUtils = { getPathForFile: file => file.path }) {
  const exposed = {};
  const calls = [];
  const listeners = new Map();
  const ipcRenderer = {
    invoke(channel, ...args) { calls.push({ type: 'invoke', channel, args }); return Promise.resolve(); },
    send(channel, ...args) { calls.push({ type: 'send', channel, args }); },
    sendSync(channel, ...args) { calls.push({ type: 'sync', channel, args }); return syncResults[channel]; },
    on(channel, handler) { calls.push({ type: 'on', channel }); listeners.set(channel, handler); return ipcRenderer; },
    removeListener(channel, handler) { assert.equal(listeners.get(channel), handler); listeners.delete(channel); }
  };
  run(file, {
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } }, ipcRenderer, webUtils };
    },
    window: { addEventListener() {} }
  });
  return { exposed, calls, emit: (channel, args) => listeners.get(channel)?.({}, ...args) };
}

function webview(page = 'index.html', { window: extraWindow = {}, native = true, ...globals } = {}) {
  const calls = [];
  const errors = [];
  const timers = new Map();
  let nextTimer = 0;
  let handler;
  const window = {
    location: { pathname: `/src/${page}`, search: '' },
    chrome: { webview: {
      addEventListener(type, listener) {
        assert.equal(type, 'message');
        assert.equal(handler, undefined, 'bridge registers a single message handler');
        handler = listener;
      },
      postMessage(packet) { calls.push(json(packet)); },
      postMessageWithAdditionalObjects(packet, files) { calls.push({ ...json(packet), files: Array.from(files) }); },
      hostObjects: native ? { sync: { suira: { invokeSync(channel) {
        calls.push({ type: 'sync', channel, args: [] });
        return JSON.stringify(syncResults[channel]);
      } } } } : undefined
    } },
    ...extraWindow
  };
  const context = {
    window,
    console: { error: (...args) => errors.push(args) },
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    queueMicrotask,
    URLSearchParams,
    ...globals
  };
  run(bridgeFile, context);
  return {
    window, calls, errors, timers, context,
    listenerInstalled: () => Boolean(handler),
    receive: data => handler({ data }),
    event: (channel, ...args) => handler({ data: { type: 'event', channel, args } }),
    reply: (id, result) => handler({ data: { type: 'reply', id, ok: true, result } })
  };
}

const surfaces = [
  ['preload.js', 'index.html', 'suira'],
  ['pin-preload.js', 'pin.html', 'pinApi'],
  ['toast-preload.js', 'toast-overlay.html', 'toastApi'],
  ['voice-preload.js', 'voice-input.html', 'suiraVoice']
];

function compareApi(electronApi, bridgeApi, name, methods) {
  assert.ok(bridgeApi, name);
  assert.deepEqual(Object.keys(bridgeApi).sort(), Object.keys(electronApi).sort(), name);
  let namespaces = 0;
  for (const [key, value] of Object.entries(electronApi)) {
    const label = `${name}.${key}`;
    const bridgeValue = bridgeApi[key];
    assert.equal(typeof bridgeValue, typeof value, label);
    if (typeof value === 'function') {
      assert.equal(bridgeValue.length, value.length, `${label} function arity`);
      methods.push({ label, value, bridgeValue });
    } else if (value && typeof value === 'object') {
      namespaces += 1 + compareApi(value, bridgeValue, label, methods);
    } else {
      assert.equal(bridgeValue, value, label);
    }
  }
  return namespaces;
}

async function compareMethod(method, reference, bridge, args) {
  const { label, value, bridgeValue } = method;
  reference.calls.length = bridge.calls.length = 0;
  const electronEvents = [];
  if (args === null) args = [(...values) => electronEvents.push(values)];
  const expectedResult = value(...args);
  const operation = reference.calls[0];
  if (operation?.type === 'on') {
    const bridgeEvents = [];
    const stopBridge = bridgeValue((...values) => bridgeEvents.push(values));
    assert.equal(typeof stopBridge, 'function', label);
    assert.deepEqual(bridge.calls, [], label);
    for (const args of [[false, 'extra'], [{ marker: 7 }, 'extra'], []]) {
      reference.emit(operation.channel, args);
      bridge.event(operation.channel, ...args);
    }
    assert.equal(electronEvents.length, 3, label);
    assert.deepEqual(bridgeEvents, electronEvents, label);
    if (typeof expectedResult === 'function') expectedResult();
    stopBridge();
    bridge.event(operation.channel, 'after unsubscribe');
    assert.equal(bridgeEvents.length, 3, label);
    return;
  }

  const result = bridgeValue(...args);
  if (operation?.type === 'invoke') {
    assert.equal(typeof result.then, 'function', label);
    assert.equal(bridge.calls.length, 1, label);
    const { id, ...packet } = bridge.calls[0];
    assert.ok(Number.isSafeInteger(id), label);
    assert.deepEqual(packet, json(operation), label);
    const response = { matched: label };
    bridge.reply(id, response);
    assert.equal(await result, response, label);
  } else {
    assert.deepEqual(bridge.calls, reference.calls.map(json), label);
    assert.deepEqual(result && typeof result === 'object' ? json(result) : result, expectedResult, label);
  }
}

test('matches every Electron preload key, arity, IPC channel, argument and event callback', async t => {
  let namespaceCount = 0;
  let methodCount = 0;
  for (const [file, page, name] of surfaces) {
    const reference = electron(file);
    const bridge = webview(page);
    const methods = [];
    const namespaces = compareApi(reference.exposed[name], bridge.window[name], name, methods);
    namespaceCount += namespaces;
    methodCount += methods.length;
    for (const method of methods) {
      const subscription = method.label.split('.').pop().startsWith('on');
      await compareMethod(method, reference, bridge, subscription ? null : ['first', 'second', 'ignored']);
      if (!subscription) {
        await compareMethod(method, reference, bridge, []);
        await compareMethod(method, reference, bridge, [{ path: 'C:\\example.png', id: 3 }, { hoverUnlock: true, noCopy: true }]);
      }
    }
    t.diagnostic(`${name}: ${namespaces} nested namespaces, ${methods.length} methods`);
  }
  t.diagnostic(`Matched ${namespaceCount} nested namespaces across ${surfaces.length} globals and ${methodCount} methods`);
});

test('installs only in top-level WebView2 and preserves the Electron API', () => {
  const suira = { existing: true };
  const protectedWindow = { suira, get chrome() { throw Error('Electron guard should run first'); } };
  run(bridgeFile, { window: protectedWindow });
  assert.equal(protectedWindow.suira, suira);
  for (const window of [{}, { chrome: {} }, { chrome: { webview: {} }, top: {} }]) {
    run(bridgeFile, { window });
    assert.equal(window.suira, undefined);
    assert.equal(window.__suiraBridge, undefined);
  }
  for (const [,, name] of surfaces.slice(1)) assert.equal(webview().window[name], undefined);
  const bridge = webview('pin.html');
  const original = bridge.window.suira;
  run(bridgeFile, bridge.context);
  assert.equal(bridge.window.suira, original);
  assert.equal(bridge.window.__suiraBridge.runtime, 'webview2');
  assert.equal(bridge.window.__suiraBridge.version, 1);
});

test('exposes popup IPC on popup pages through the existing suira namespace', async () => {
  for (const page of ['popup-panel.html', 'popup-clipboard.html']) {
    const bridge = webview(page);
    const { popup } = bridge.window.suira;
    assert.deepEqual(Object.keys(popup).sort(), ['execute', 'hide', 'onShown', 'search'], page);
    assert.equal(Object.isFrozen(popup), true, page);

    const query = 'calendar';
    const search = popup.search(query);
    assert.deepEqual(bridge.calls[0], {
      type: 'invoke', id: 1, channel: 'popup:search', args: [query]
    }, page);
    bridge.reply(1, [{ id: 'calendar', title: 'Calendar' }]);
    assert.deepEqual(await search, [{ id: 'calendar', title: 'Calendar' }]);

    const execution = popup.execute('app', 'calendar');
    assert.deepEqual(bridge.calls[1], {
      type: 'invoke', id: 2, channel: 'popup:execute', args: ['app', 'calendar']
    }, page);
    bridge.reply(2, true);
    assert.equal(await execution, true);

    const shownEvents = [];
    const stop = popup.onShown(payload => shownEvents.push(payload));
    bridge.event('popup:shown', { query });
    assert.deepEqual(shownEvents, [{ query }]);
    stop();
    bridge.event('popup:shown', { query: 'ignored' });
    assert.deepEqual(shownEvents, [{ query }]);

    const hidden = popup.hide();
    assert.deepEqual(bridge.calls[2], {
      type: 'invoke', id: 3, channel: 'window:hide', args: []
    }, page);
    bridge.reply(3, true);
    assert.equal(await hidden, true);
  }

  assert.equal(webview('index.html').window.suira.popup, undefined);
});

test('resolves concurrent requests out of order and preserves native error details', async () => {
  const bridge = webview();
  const { suira, __suiraBridge: metadata } = bridge.window;
  const first = suira.app.info();
  const second = suira.settings.get();
  const third = suira.app.quit();
  assert.equal(metadata.pendingCount(), 3);
  assert.equal(new Set(bridge.calls.map(call => call.id)).size, 3);
  const rejected = assert.rejects(third, { message: 'Forbidden', code: 'IPC_FORBIDDEN' });
  bridge.receive({ type: 'reply', id: bridge.calls[2].id, ok: false, error: { message: 'Forbidden', code: 'IPC_FORBIDDEN' } });
  bridge.receive(JSON.stringify({ type: 'reply', id: bridge.calls[1].id, ok: true, result: false }));
  assert.equal(await second, false);
  await rejected;
  bridge.receive('{not JSON');
  bridge.receive(null);
  bridge.receive({ type: 'reply', id: String(bridge.calls[0].id), ok: true, result: 'wrong ID type' });
  bridge.receive({ type: 'reply', id: bridge.calls[0].id, ok: 'yes', result: 'wrong status type' });
  bridge.reply(99999, 'unknown');
  assert.equal(metadata.pendingCount(), 1);
  bridge.reply(bridge.calls[0].id, 'first');
  bridge.reply(bridge.calls[0].id, 'duplicate');
  assert.equal(await first, 'first');
  assert.equal(metadata.pendingCount(), 0);
  assert.equal(bridge.timers.size, 0);
});

test('uses a configurable timeout per request and cleans up on timeout or posting failure', async () => {
  const bridge = webview();
  const { suira, __suiraBridge: metadata } = bridge.window;
  const first = suira.app.info();
  bridge.window.__SUIRA_BRIDGE_TIMEOUT_MS__ = 15;
  const timeout = suira.app.info();
  const [defaultTimer, customTimer] = bridge.timers.values();
  assert.equal(defaultTimer.delay, 60_000);
  assert.equal(customTimer.delay, 15);
  const rejected = assert.rejects(timeout, { code: 'IPC_TIMEOUT', message: /15 ms.*app:info/ });
  customTimer.callback();
  await rejected;
  bridge.reply(bridge.calls[1].id, 'late');
  assert.equal(metadata.pendingCount(), 1);
  bridge.reply(bridge.calls[0].id, 'on time');
  assert.equal(await first, 'on time');
  const failure = Error('postMessage failed');
  bridge.window.chrome.webview.postMessage = () => { throw failure; };
  await assert.rejects(suira.app.info(), error => error === failure);
  assert.equal(metadata.pendingCount(), 0);
  assert.equal(bridge.timers.size, 0);
});

test('isolates listener failures and supports repeated subscriptions and immediate removal', async () => {
  const bridge = webview();
  const { onNavigate } = bridge.window.suira.app;
  const seen = [];
  let removeDuringDispatch;
  const disposeThrowing = onNavigate(() => { removeDuringDispatch(); throw Error('sync listener'); });
  const disposeAsync = onNavigate(async () => { throw Error('async listener'); });
  removeDuringDispatch = onNavigate(() => seen.push('removed'));
  const listener = value => seen.push(value);
  const disposeFirst = onNavigate(listener);
  const disposeSecond = onNavigate(listener);
  bridge.receive({ type: 'event', channel: 'app:navigate', args: 'invalid' });
  bridge.event('app:toast', 'other channel');
  bridge.event('app:navigate', 1, 'ignored');
  disposeThrowing();
  disposeAsync();
  disposeFirst();
  disposeFirst();
  bridge.event('app:navigate', 2);
  disposeSecond();
  const disposeNew = onNavigate(listener);
  disposeSecond();
  bridge.event('app:navigate', 3);
  disposeNew();
  bridge.event('app:navigate', 4);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [1, 1, 2, 3]);
  assert.deepEqual(bridge.errors.map(([, error]) => error.message), ['sync listener', 'async listener']);
});

test('preserves synchronous drag return types without a native host object', () => {
  const { window, calls } = webview('pin.html', { native: false });
  assert.equal(window.pinApi.startDrag(), false);
  assert.equal(window.pinApi.endDrag(), false);
  assert.equal(window.pinApi.bounds(), null);
  assert.equal(window.suira.clipboardPreview.startDrag(), false);
  assert.equal(window.suira.clipboardPreview.endDrag(), false);
  assert.deepEqual(calls, []);
});

test('forwards dropped files as WebView2 File objects and PCM as JSON bytes', async () => {
  class File {}
  const island = webview('island.html', { window: { File } });
  const { pathForFile, addPaths } = island.window.suira.island;
  const file = new File();
  const token = pathForFile(file);
  assert.ok(token);
  const addition = addPaths(['C:\\example.png', token]);
  assert.deepEqual(island.calls[0], {
    type: 'invoke', id: 1, channel: 'island:add-paths', args: [['C:\\example.png', null]], files: [file]
  });
  island.reply(1, true);
  assert.equal(await addition, true);
  assert.equal(island.window.suira.imageEditor.pathForFile(file), '');
  assert.equal(pathForFile({ get path() { throw Error('unreadable path'); } }), '');

  const voice = webview('voice-input.html', { ArrayBuffer, Uint8Array });
  const buffer = Uint8Array.of(0, 255, 128).buffer;
  const transcribe = voice.window.suiraVoice.transcribe(buffer);
  assert.deepEqual(voice.calls[0], { type: 'invoke', id: 1, channel: 'voice:transcribe', args: [{ pcm: [0, 255, 128] }] });
  voice.reply(1, { text: 'speech' });
  assert.deepEqual(await transcribe, { text: 'speech' });
});

function themeDocument(hasRoot = true) {
  const styles = new Map();
  const events = new Map();
  const classes = new Set();
  const root = {
    dataset: {}, classList: { add: value => classes.add(value), contains: value => classes.has(value) },
    style: { setProperty: (name, color) => styles.set(name, color), removeProperty: name => styles.delete(name) }
  };
  const document = { documentElement: hasRoot ? root : null, addEventListener() {} };
  const media = { matches: false, addEventListener: (event, listener) => events.set(event, listener) };
  const window = { document, addEventListener() {}, matchMedia: () => media, MutationObserver: class {
    constructor(callback) { events.set('mutation', callback); }
    observe() {}
    disconnect() { events.delete('mutation'); }
  } };
  return { root, document, window, media, events, styles };
}

test('paints the injected theme synchronously and handles early documents and theme changes', () => {
  const initial = {
    revision: 2, preset: 'mist', accentSource: 'custom', forcedSolid: false, material: 'glass',
    palette: {
      dark: { slate: ['#121212'], accent: Array(12).fill('#000000') },
      light: { slate: ['#fefefe'], accent: Array(12).fill('#ffffff') }
    }
  };
  for (const page of ['quickpanel.html', 'pin.html']) {
    const dom = themeDocument();
    const bridge = webview(page, { window: { ...dom.window, __SUIRA_INITIAL_THEME__: initial } });
    assert.equal(dom.root.dataset.themeRevision, '2');
    assert.equal(dom.root.dataset.glassMode, page === 'quickpanel.html' ? 'glass' : 'solid');
    assert.equal(dom.styles.get('--slate-1'), '#fefefe');
    assert.equal(dom.styles.get('--on-accent'), '#000000');
    assert.deepEqual(bridge.calls, []);
    bridge.event('theme:changed', { ...initial, revision: 1, accentSource: 'old' });
    assert.equal(dom.root.dataset.accentSource, 'custom');
    dom.media.matches = true;
    dom.events.get('change')();
    assert.equal(dom.styles.get('--slate-1'), '#121212');
    assert.equal(dom.styles.get('--on-accent'), '#ffffff');
    dom.root.classList.add('workbench');
    bridge.event('theme:changed', { ...initial, revision: 3, accentSource: 'preset', forcedSolid: true });
    assert.equal(dom.root.dataset.themeRevision, '3');
    assert.equal(dom.root.dataset.glassMode, 'solid');
    assert.equal(dom.styles.has('--accent-9'), false);
    assert.equal(dom.styles.has('--on-accent'), false);
  }

  const early = themeDocument(false);
  webview('index.html', { window: { ...early.window, __SUIRA_INITIAL_THEME__: initial } });
  early.document.documentElement = early.root;
  early.events.get('mutation')();
  assert.equal(early.root.dataset.themeRevision, '2');
  assert.equal(early.events.has('mutation'), false);

  const noSnapshot = themeDocument();
  webview('index.html', { window: noSnapshot.window });
  assert.equal(noSnapshot.root.dataset.theme, 'mist');
});

test('preserves main window state and frameless resize notifications', async () => {
  const surfaces = [
    ['index.html', '', true],
    ['notes.html', '', true],
    ['ocr-window.html', '', true],
    ['overlay.html', '?mode=image-editor', true],
    ['overlay.html', '?mode=image-editor&compact=1', false],
    ['overlay.html', '', false],
    ['quickpanel.html', '', false]
  ];
  for (const [page, search, hasHandles] of surfaces) {
    const dom = themeDocument();
    const ready = [];
    const handles = [];
    const styles = [];
    const frames = new Map();
    let nextFrame = 0;
    Object.assign(dom.document, {
      createElement() {
        const events = {};
        return {
          events, dataset: {}, setAttribute() {}, setPointerCapture() {},
          addEventListener(name, listener) { events[name] = listener; }
        };
      },
      head: { appendChild: style => styles.push(style) },
      body: { appendChild: handle => handles.push(handle) }
    });
    const bridge = webview(page, {
      window: {
        ...dom.window,
        location: { pathname: `/src/${page}`, search },
        addEventListener(type, listener) { if (type === 'DOMContentLoaded') ready.push(listener); }
      },
      requestAnimationFrame(callback) { frames.set(++nextFrame, callback); return nextFrame; },
      cancelAnimationFrame(id) { frames.delete(id); }
    });
    for (const listener of ready) listener();
    assert.deepEqual(handles.map(handle => handle.dataset.edge), hasHandles ? ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] : [], page + search);
    assert.equal(styles.length, Number(hasHandles), page + search);
    if (page === 'index.html') {
      assert.deepEqual(bridge.calls.shift(), { type: 'invoke', id: 1, channel: 'window:state', args: [] });
      bridge.reply(1, { focused: true, maximized: false });
      await Promise.resolve();
      assert.equal(dom.root.dataset.windowActive, 'true');
      assert.equal(dom.root.dataset.windowMaximized, 'false');
      bridge.event('window:state', { focused: false, maximized: true });
      assert.equal(dom.root.dataset.windowActive, 'false');
      assert.equal(dom.root.dataset.windowMaximized, 'true');
      const handle = handles[0];
      handle.events.pointerdown({ button: 0, pointerId: 11, screenX: 30, screenY: 50, preventDefault() {} });
      handle.events.pointermove({ screenX: 31, screenY: 50 });
      assert.equal(frames.size, 0);
      handle.events.pointermove({ screenX: 32, screenY: 50 });
      handle.events.pointermove({ screenX: 33, screenY: 50 });
      assert.equal(frames.size, 1);
      handle.events.pointerup();
      handle.events.lostpointercapture();
      assert.equal(frames.size, 0);
      assert.deepEqual(bridge.calls, [
        { type: 'send', channel: 'window:resize-start', args: ['n'] },
        { type: 'send', channel: 'window:resize-step', args: [] },
        { type: 'send', channel: 'window:resize-end', args: [] }
      ]);
    }
  }
});
