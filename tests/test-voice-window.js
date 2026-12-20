'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createVoiceWindow } = require('../lib/voice-window');

function fixture({ requireTrial, runVoiceAi, readClipboardText, prepareVoice, primeVoice, cancelRecording, transcribe = async () => ({ ok: true, text: 'fixture' }) } = {}) {
  const handlers = new Map();
  const main = {}, panel = { isVisible: () => true }, target = { hwnd: '42', focusHwnd: '43' };
  const calls = [];
  let win, checkPermission, requestPermission;
  const makeWindow = (role, options) => {
    assert.equal(role, 'voice');
    assert.equal(options.focusable, false);
    assert.equal(options.webPreferences.sandbox, true);
    const created = new EventEmitter();
    let closed = false;
    Object.assign(created, {
      webContents: { owner: created, send: channel => calls.push(['send', channel]) },
      close() { closed = true; this.emit('closed'); },
      isDestroyed: () => closed,
      setPosition: () => {}, setMenuBarVisibility: () => {},
      loadFile: async file => assert.match(file, /voice-input\.html$/),
      showInactive: () => calls.push(['show'])
    });
    win = created;
    return created;
  };
  const permissionSession = {
    setPermissionCheckHandler: fn => { checkPermission = fn; },
    setPermissionRequestHandler: fn => { requestPermission = fn; }
  };
  const voice = createVoiceWindow({
    windowIpc: { create: makeWindow, handle: (name, fn) => handlers.set(name, fn) },
    BrowserWindow: { fromWebContents: sender => sender.owner || null },
    screen: { getCursorScreenPoint: () => ({}), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 800, height: 600 } }) },
    session: { fromPartition: name => { assert.equal(name, 'suira-voice'); return permissionSession; } },
    getSettings: () => ({ voiceApiKeyEnc: 'opaque' }),
    decryptSecret: () => 'fixture credential',
    getMainWindow: () => main, getPanelWindow: () => panel, getForeground: () => target,
    captureTarget: (foreground, options) => { assert.equal(options.selectionMethod, 'voice'); return foreground; },
    hideQuickPanel: () => calls.push(['hide']), showSettings: () => calls.push(['settings']),
    writeClipboardText: async text => calls.push(['clipboard', text]),
    pasteTo: async (to, options) => { calls.push(['paste', to, options]); return { ok: true }; },
    requireTrial, runVoiceAi, readClipboardText, prepareVoice, primeVoice, cancelRecording, transcribe
  });
  voice.registerIpc();
  return {
    main, panel, target, calls, open: voice.open, window: () => win,
    invoke: (channel, owner, payload) => handlers.get(`voice:${channel}`)({ sender: { owner } }, payload),
    check: (...args) => checkPermission(...args),
    request: (contents, permission, details) => new Promise(resolve => requestPermission(contents, permission, resolve, details))
  };
}

test('voice session only grants audio to its own top frame', async () => {
  const f = fixture();
  assert.equal(f.invoke('status', null).ok, false);
  assert.equal(f.invoke('open', {}).ok, false);
  assert.equal((await f.invoke('open', f.main)).ok, true);
  const contents = f.window().webContents;
  assert.equal(f.check(contents, 'media', '', { isMainFrame: true, mediaType: 'audio' }), true);
  assert.equal(await f.request(contents, 'media', { isMainFrame: true, mediaTypes: ['audio'] }), true);
  for (const [sender, details] of [[{}, { isMainFrame: true, mediaTypes: ['audio'] }],
    [contents, { isMainFrame: false, mediaTypes: ['audio'] }], [contents, { isMainFrame: true, mediaTypes: ['audio', 'video'] }]]) {
    assert.equal(await f.request(sender, 'media', details), false);
  }
  assert.equal(f.invoke('status', f.window()).configured, true);
  assert.equal(Object.hasOwn(f.invoke('status', f.window()), 'apiKey'), false);
  assert.equal(f.invoke('open-settings', f.main).ok, false);
  assert.equal(f.invoke('open-settings', f.window()).ok, true);
  assert.deepEqual(f.calls.slice(-1), [['settings']]);
  assert.equal(await f.request(contents, 'media', { isMainFrame: true, mediaTypes: ['audio'] }), false);
});

test('preview only copies; panel dictation pastes without activating another window', async () => {
  const f = fixture();
  await f.invoke('open', f.main);
  assert.deepEqual(await f.invoke('transcribe', f.window()), { ok: true, pasted: false });
  assert.deepEqual(f.calls.slice(-1), [['clipboard', 'fixture']]);
  f.invoke('close', f.window());
  await f.invoke('open', f.panel);
  f.window().__openedAt = 0;
  await f.invoke('open', f.panel);
  await f.invoke('open', f.panel);
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'send'), [['send', 'voice:stop']]);
  assert.deepEqual(await f.invoke('transcribe', f.window()), { ok: true, pasted: true });
  assert.deepEqual(f.calls.slice(-2), [['clipboard', 'fixture'], ['paste', f.target, { stayInForeground: true }]]);
});

test('voice only debits successful output and checks quota before sending audio', async () => {
  let used = 0, calls = 0;
  const f = fixture({
    requireTrial: async (_, options) => {
      if (used) return { ok: false, exhausted: true };
      if (!options?.checkOnly) used++;
      return null;
    },
    transcribe: async () => (++calls === 1 ? { ok: false } : { ok: true, text: 'hello' })
  });
  await f.invoke('open', f.panel);
  assert.equal(used, 0);
  assert.equal((await f.invoke('transcribe', f.window())).ok, false);
  assert.equal(used, 0);
  assert.equal((await f.invoke('transcribe', f.window())).ok, true);
  assert.equal(used, 1);
  assert.equal((await f.invoke('transcribe', f.window())).exhausted, true);
  assert.equal(calls, 2);
});

test('closing during recognition aborts and ignores any late answer', async () => {
  let finish, signal;
  const f = fixture({ transcribe: options => {
    signal = options.signal;
    return new Promise(resolve => { finish = resolve; });
  } });
  await f.invoke('open', f.panel);
  const win = f.window();
  const pending = f.invoke('transcribe', win);
  assert.equal((await f.invoke('transcribe', win)).ok, false);
  f.invoke('close', win);
  assert.ok(signal.aborted);
  finish({ ok: true, text: 'late' });
  assert.deepEqual(await pending, { ok: false, cancelled: true });
  assert.ok(!f.calls.some(([kind]) => kind === 'clipboard' || kind === 'paste'));
});

test('voice summary uses the voice budget even when typed writing is exhausted', async () => {
  const license = require('../lib/license-service');
  const settings = {};
  const store = { getSettings: () => settings, updateSettings: patch => Object.assign(settings, patch) };
  for (let i = 0; i < 10; i++) await license.consumeTrial(store, 'writing');
  let prepared = 0;
  const f = fixture({
    prepareVoice: () => prepared++,
    cancelRecording: () => prepared--,
    requireTrial: async (_, options) => {
      const trial = await license.consumeTrial(store, 'voice', options);
      return trial.allowed ? null : { ok: false, exhausted: true };
    },
    readClipboardText: async () => '会议通知',
    transcribe: async () => ({ ok: true, text: '帮我总结这段文字。' }),
    runVoiceAi: async (mode, input) => ({ ok: mode === 'summarize' && input === '会议通知', text: '摘要' })
  });
  await f.invoke('open', f.panel);
  assert.equal(prepared, 1);
  await f.invoke('status', f.window());
  await f.invoke('status', f.window());
  assert.equal(prepared, 1);
  const out = await f.invoke('transcribe', f.window());
  assert.equal(out.voiceActionMode, 'summarize');
  f.invoke('close', f.window());
  assert.equal(prepared, 0);
  const counts = license.getTrialSummary(store);
  assert.equal(counts.voice.used, 1);
  assert.equal(counts.writing.used, 10);
});

test('a held dictation key starts once, then a second physical press stops', async () => {
  const f = fixture();
  let pressed = true;
  const press = () => f.open({ toggle:true, held:() => pressed });
  await press();
  assert.equal((await f.invoke('status', f.window())).toggle, true);
  f.window().__openedAt = 0;
  await press();
  assert.ok(!f.calls.some(([kind]) => kind === 'send'));
  pressed = false;
  await new Promise(resolve => setTimeout(resolve, 60));
  await press();
  await press();
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'send'), [['send','voice:stop']]);
  f.invoke('close', f.window());
});

test('function keys are opt-in for voice only, regular typing stays available', () => {
  const {validateAccelerator} = require('../lib/shortcuts');
  for (const key of ['F1','F8','F11']) {
    assert.ok(validateAccelerator(key, 'voice').ok);
    assert.ok(!validateAccelerator(key, 'capture').ok);
  }
  for (const key of ['Control','Shift','a','1','Space','F12']) assert.ok(!validateAccelerator(key, 'voice').ok);
  assert.ok(validateAccelerator('Alt+H','voice').ok);
});

test('changing clipboard contents after recognition prevents pasting someone else’s text', async () => {
  const f = fixture({ readClipboardText:async () => 'changed' });
  await f.open({toggle:true});
  const result = await f.invoke('transcribe', f.window());
  assert.equal(result.pasted,false);
  assert.ok(!f.calls.some(([kind]) => kind === 'paste'));
  f.invoke('close', f.window());
});

test('only active voice overlay can prime local audio and cannot receive a transcript', async () => {
  const received = [];
  const f = fixture({primeVoice(pcm){ received.push(pcm); return true; }});
  await f.open({toggle:true});
  const pcm = new ArrayBuffer(960000);
  assert.equal(f.invoke('prime',{}, {pcm}), false);
  assert.equal(f.invoke('prime',f.window(), {pcm}), true);
  assert.deepEqual(received,[pcm]);
  f.invoke('close', f.window());
});
