'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { registerRecorderIpc } = require('../lib/recorder-ipc');

const root = path.resolve(__dirname, '..');
const handlers = new Map();
const windows = [];
const excludeCalls = [];
const displays = [
  { id: 1, bounds: { x: 0, y: 0, width: 1600, height: 900 }, workArea: { x: 0, y: 28, width: 1600, height: 872 } },
  { id: 2, bounds: { x: 1600, y: 0, width: 1280, height: 800 }, workArea: { x: 1600, y: 32, width: 1280, height: 768 } }
];

class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.webContents = {};
    this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
    this.destroyed = false;
    this.alwaysOnTop = false;
  }
  isDestroyed() { return this.destroyed; }
  setMenuBarVisibility() {}
  setContentProtection(value) { this.contentProtection = value; }
  setMinimumSize(width, height) { this.minimumSize = { width, height }; }
  setAlwaysOnTop(value, level) { this.alwaysOnTop = value; this.alwaysOnTopLevel = level; }
  setBounds(bounds) { this.bounds = bounds; this.emit('resize'); }
  getBounds() { return this.bounds; }
  getMediaSourceId() { return 'window:999:0'; }
  async loadFile() {}
  show() { this.emit('show'); }
  focus() {}
  destroy() { this.destroyed = true; this.emit('closed'); }
}

async function main() {
  const desktop = { list: 10, explorer: 20, visible: true };
  const writes = [];
  const desktopIcons = require('../lib/desktop-icons').createDesktopIcons({ connect: () => ({
    read: () => ({ ...desktop }),
    setVisible: (list, visible) => {
      assert.equal(list, desktop.list);
      writes.push(visible);
      desktop.visible = visible;
      return true;
    }
  }) });
  const controller = registerRecorderIpc({
    desktopIcons,
    windowIpc: {
      create(_role, options) { const win = new FakeWindow(options); windows.push(win); return win; },
      handle(channel, fn) { handlers.set(channel, fn); }
    },
    desktopCapturer: {
      async getSources() {
        return [
          { id: 'screen:2:0', display_id: '2', name: 'Secondary Display' },
          { id: 'window:999:0', name: '随序 · 轻量美化录屏' },
          { id: 'screen:1:0', display_id: '1', name: 'Primary Display' },
          { id: 'window:200:0', name: 'Editor' }
        ];
      }
    },
    dialog: {}, shell: {}, app: { getPath: () => root },
    screen: {
      getPrimaryDisplay: () => displays[0],
      getAllDisplays: () => displays,
      getDisplayMatching(bounds) {
        return bounds.x >= 1600 ? displays[1] : displays[0];
      }
    },
    panelNative: { setExcludeFromCapture(win, exclude) { excludeCalls.push({ win, exclude }); return true; } },
    getMainWindow: () => null,
    addIslandPaths: async () => {},
    resolveHudHost: async () => null,
    srcDir: path.join(root, 'src')
  });

  const opened = await handlers.get('recorder:open')({ sender: {} });
  assert.equal(opened.ok, true);
  const win = windows[0];
  assert.equal(win.options.width, 620, 'setup opens compact instead of the previous large preview window');
  assert.equal(win.options.height, 382, 'show both microphone and high frame rate options without clipping');
  assert.equal(win.options.skipTaskbar, true);
  assert.equal(excludeCalls.length, 0, 'setup can be captured');

  const sourceResult = await handlers.get('recorder:sources')();
  assert.deepEqual(sourceResult.sources.map(source => source.id), ['screen:2:0', 'screen:1:0', 'window:200:0']);
  assert.equal(sourceResult.sources.find(source => source.id === 'screen:1:0').primary, true);
  assert.equal(sourceResult.sources.find(source => source.id === 'screen:2:0').primary, false);

  const event = { sender: win.webContents };
  const invalid = handlers.get('recorder:set-mode');
  const beforeInvalid = win.bounds;
  assert.equal((await invalid(event, { mode: 'maximized' })).ok, false, 'mode is a strict enum');
  assert.deepEqual(win.bounds, beforeInvalid, 'invalid modes cannot resize the window');
  assert.equal((await invalid({ sender: {} }, { mode: 'recording' })).ok, false, 'only the recorder window can control its modes');

  const flow = [
    ['setup', null],
    ['recording', { x: 1900, y: 160, width: 680, height: 500 }],
    ['review', { x: 1900, y: 160, width: 680, height: 500 }],
    ['setup', { x: 1900, y: 160, width: 680, height: 500 }]
  ];
  for (const [mode, sourceBounds] of flow) {
    const result = await invalid(event, { mode, sourceBounds });
    assert.equal(result.ok, true, `${mode} state should apply`);
    assert.equal(result.mode, mode);
    assert.equal(win.alwaysOnTop, mode === 'recording', 'only the recording pill is always-on-top');
    const area = mode === 'setup' && !sourceBounds ? displays[0].workArea : displays[1].workArea;
    assert.ok(result.bounds.x >= area.x && result.bounds.y >= area.y, `${mode} stays within workArea origin`);
    assert.ok(result.bounds.x + result.bounds.width <= area.x + area.width, `${mode} stays within workArea right edge`);
    assert.ok(result.bounds.y + result.bounds.height <= area.y + area.height, `${mode} stays within workArea bottom edge`);
    assert.equal(excludeCalls.at(-1).exclude, mode === 'recording', 'only the live toolbar is excluded');
  }
  assert.equal(win.alwaysOnTop, false, 'discard returns the window to normal stacking');
  const hide = () => invalid(event, { mode: 'recording', hideIcons: true });
  assert.deepEqual(writes, [], 'default recording leaves Explorer untouched');
  assert.equal((await hide()).ok, true);
  assert.equal(desktop.visible, false);
  await invalid(event, {mode: 'review'});
  assert.deepEqual(writes, [false, true]);
  desktop.visible = false;
  await hide();
  await invalid(event, {mode: 'setup'});
  assert.deepEqual(writes, [false, true], 'never reveal icons already hidden by the user');
  desktop.visible = true;
  await desktopIcons.toggle();
  await hide();
  await invalid(event, {mode: 'setup'});
  assert.equal(desktop.visible, false, 'manual presentation mode outlives a recording');
  await desktopIcons.toggle();
  assert.equal(desktop.visible, true);
  await hide();
  desktop.explorer++;
  desktopIcons.endRecording();
  assert.equal(desktop.visible, false, 'do not change a replacement shell');
  desktop.visible = true;
  await hide();
  win.destroy();
  assert.equal(desktop.visible, true, 'closing mid-recording restores icons');

  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  const roleIpc = fs.readFileSync(path.join(root, 'lib', 'window-ipc.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(root, 'src', 'recorder.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'recorder.html'), 'utf8');
  const styles = fs.readFileSync(path.join(root, 'src', 'recorder.css'), 'utf8');
  assert.match(preload, /setMode:.*recorder:set-mode/);
  assert.match(roleIpc, /recorder: '.*recorder:set-mode/);
  assert.ok(html.includes('id="rec-recording-controls"') && html.includes('id="rec-pause"') && html.includes('id="rec-cancel"'));
  assert.ok(html.includes('id="rec-canvas" width="960" height="540" hidden'), 'compositor canvas is hidden outside review');
  assert.ok(renderer.includes('function toggleRecordingPause') && renderer.includes('recorder.pause()') && renderer.includes('recorder.resume()'));
  assert.ok(renderer.includes('if (recordingPaused) return;') && renderer.includes('now + 1 < nextFrameAt') && !renderer.includes('gifTimerId'), 'GIF frame sampling pauses along with the elapsed timer');
  assert.ok(renderer.includes("await setRecorderMode('recording')") && renderer.includes("void setRecorderMode('review')") && renderer.includes("void setRecorderMode('setup')"));
  assert.ok(renderer.includes("$('rec-discard')?.addEventListener('click'") && renderer.includes('clearReviewState()'));
  assert.ok(styles.includes('.rec-shell[data-stage="recording"]') && styles.includes('-webkit-app-region: no-drag'));

  await verifyRecorderRendererInteractions(renderer);
  await verifyVideoWorker();

  controller.cleanup();
  console.log('PASS recorder flow: compact setup → recording pill → pause/resume/cancel/zero-frame GIF/stop-race → review → discard/setup, bounded IPC and capture exclusion');
}

async function verifyVideoWorker() {
  const channels = new Map();
  const sender = new EventEmitter();
  let job, progress;
  sender.isDestroyed = () => false;
  sender.send = (channel, value) => { assert.equal(channel, 'recorder:progress'); progress = value; };
  const video = require('../lib/video-job').createVideoJobs({
    handle: (channel, fn) => channels.set(channel, fn),
    create(role, options) {
      assert.equal(role, 'videoWorker');
      assert.equal(options.show, false);
      job = new FakeWindow(options);
      job.webContents = new EventEmitter();
      return job;
    }
  }, root);
  const edit = { start: 1, end: 2, radius: 16, colors: null };
  const input = { bytes: new ArrayBuffer(16), format: 'webm', edit };
  for (const invalid of [{end: 0}, {start: NaN}, {radius: 50}, {colors: ['one']}]) {
    assert.equal((await video.run(sender, {...input, edit: {...edit, ...invalid}})).ok, false);
  }
  assert.equal(job, undefined);
  const pending = video.run(sender, input);
  assert.equal((await video.run(sender, input)).ok, false);
  const event = { sender: job.webContents };
  const take = channels.get('video:take');
  const update = channels.get('video:update');
  assert.equal(take({sender}), null);
  assert.equal(take(event).bytes, input.bytes);
  assert.equal(take(event), null);
  assert.equal(update({sender}, {progress: 25}), false);
  assert.equal(update(event, {progress: 30}), true);
  assert.equal(progress, 30);
  sender.emit('destroyed');
  assert.match((await pending).error, /取消/);
  assert.equal(job.isDestroyed(), true);
  const retry = video.run(sender, input);
  assert.equal(update(event, {error: 'late response'}), false);
  job.webContents.emit('render-process-gone');
  assert.match((await retry).error, /异常退出/);
  assert.equal(sender.listenerCount('destroyed'), 0);
  assert.equal(job.isDestroyed(), true);
}

function createMockElement(id, initial = {}) {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    innerHTML: '',
    style: {},
    dataset: {},
    options: [],
    width: 960,
    height: 540,
    videoWidth: 1280,
    videoHeight: 720,
    muted: true,
    readyState: 4,
    currentTime: 0,
    ended: false,
    onclick: null,
    ...initial,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) || [])]) fn({ ...event, target: this, currentTarget: this });
    },
    click() {
      if (this.disabled) return;
      if (typeof this.onclick === 'function') this.onclick();
      for (const fn of [...(listeners.get('click') || [])]) fn({ target: this, currentTarget: this });
    },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.get(name) ?? null; },
    removeAttribute(name) { attrs.delete(name); },
    appendChild(child) {
      if (this.options) this.options.push(child);
      return child;
    },
    replaceChildren(...children) {
      this.options = children;
      if (children.length && !this.value) this.value = children[0].value;
    },
    play: async () => {},
    pause: () => {},
    load: () => {},
    getContext: () => ({
      save() {}, restore() {}, clearRect() {}, fillRect() {}, drawImage() {},
      beginPath() {}, arc() {}, arcTo() {}, fill() {}, stroke() {}, clip() {}, moveTo() {},
      lineTo() {}, quadraticCurveTo() {}, closePath() {},
      createLinearGradient: () => ({ addColorStop() {} }),
      createImageData: (width,height) => ({width,height,data:new Uint8ClampedArray(width*height*4)}),
      putImageData() {},
      getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(Math.max(4, w * h * 4)) })
    }),
    captureStream: () => ({
      getTracks: () => [{ readyState: 'live', stop() {} }]
    })
  };
  return el;
}

async function verifyRecorderRendererInteractions(rendererSource) {
  const modeCalls = [];
  const preparing = [];
  const recorderInstances = [];
  const constraints = [];
  const profiles = ['light','normal','gif'].map(profile => createMockElement(profile,{dataset:{profile}}));
  let throwOnNextStop = false;

  const elements = new Map([
    ['rec-shell', createMockElement('rec-shell', { dataset: { stage: 'setup', recording: 'false' } })],
    ['rec-stage', createMockElement('rec-stage', { hidden: true })],
    ['rec-stage-badge', createMockElement('rec-stage-badge')],
    ['rec-canvas', createMockElement('rec-canvas', { hidden: true })],
    ['rec-review-video', createMockElement('rec-review-video', { hidden: true })],
    ['rec-source', createMockElement('rec-source', { value: 'screen:1:0' })],
    ['rec-format', createMockElement('rec-format', { value: 'webm' })],
    ['rec-beautify', createMockElement('rec-beautify', { checked: false })],
    ['rec-bg-preset', createMockElement('rec-bg-preset', { value: 'mist' })],
    ['rec-cursor-zoom', createMockElement('rec-cursor-zoom', { checked: false })],
    ['rec-zoom-level', createMockElement('rec-zoom-level', { value: '1.6' })],
    ['rec-key-hud', createMockElement('rec-key-hud', { checked: false })],
    ['rec-cursor-ripple', createMockElement('rec-cursor-ripple', { checked: false })],
    ['rec-live-controls', createMockElement('rec-live-controls', { hidden: false })],
    ['rec-recording-controls', createMockElement('rec-recording-controls', { hidden: true })],
    ['rec-studio-review', createMockElement('rec-studio-review', { hidden: true })],
    ['rec-delay',createMockElement('rec-delay')],
    ['rec-profiles',createMockElement('rec-profiles',{querySelectorAll:()=>profiles})],
    ['rec-start', createMockElement('rec-start', { disabled: false,lastElementChild:{textContent:'开始录屏'} })],
    ['rec-stop', createMockElement('rec-stop', { disabled: true })],
    ['rec-pause', createMockElement('rec-pause', { disabled: false, textContent: '暂停' })],
    ['rec-cancel', createMockElement('rec-cancel', { disabled: false })],
    ['rec-pill-label', createMockElement('rec-pill-label', { textContent: '正在录制' })],
    ['rec-pill-timer', createMockElement('rec-pill-timer', { textContent: '00:00' })],
    ['rec-timer', createMockElement('rec-timer', { textContent: '00:00' })],
    ['rec-status', createMockElement('rec-status')],
    ['rec-refresh', createMockElement('rec-refresh')],
    ['rec-review-format', createMockElement('rec-review-format', { value: 'webm' })],
    ['rec-review-bg', createMockElement('rec-review-bg', { value: 'none' })],
    ['rec-review-radius', createMockElement('rec-review-radius', { value: '16' })],
    ['rec-radius-val', createMockElement('rec-radius-val')],
    ['rec-trim-start', createMockElement('rec-trim-start', { value: '0' })],
    ['rec-trim-end', createMockElement('rec-trim-end', { value: '1' })],
    ['rec-trim-span', createMockElement('rec-trim-span')],
    ['rec-trim-readout', createMockElement('rec-trim-readout')],
    ['rec-play-toggle', createMockElement('rec-play-toggle')],
    ['rec-discard', createMockElement('rec-discard')],
    ['rec-export', createMockElement('rec-export')],
    ['rec-win-min', createMockElement('rec-win-min')],
    ['rec-win-close', createMockElement('rec-win-close')]
  ]);

  const timers = new Set();
  const pendingTimeouts = new Map();
  let nextTimeoutId = 1;
  const clearAllTimers = () => {
    for (const id of timers) clearInterval(id);
    timers.clear();
    for (const entry of pendingTimeouts.values()) clearTimeout(entry.nativeId);
    pendingTimeouts.clear();
  };
  const flushStopFallbacks = () => {
    for (const [id, entry] of [...pendingTimeouts.entries()]) {
      if (entry.ms >= 1000) {
        clearTimeout(entry.nativeId);
        pendingTimeouts.delete(id);
        entry.fn();
      }
    }
  };

  class FakeMediaRecorder {
    static isTypeSupported() { return true; }
    constructor(_stream, opts) {
      this.bitrate = opts.videoBitsPerSecond;
      this.mimeType = opts?.mimeType || 'video/webm';
      this.state = 'inactive';
      this.pauseCalls = 0;
      this.resumeCalls = 0;
      this.stopCalls = 0;
      this.ondataavailable = null;
      this.onstop = null;
      recorderInstances.push(this);
    }
    start() { this.state = 'recording'; }
    pause() {
      assert.equal(this.state, 'recording');
      this.state = 'paused';
      this.pauseCalls += 1;
    }
    resume() {
      assert.equal(this.state, 'paused');
      this.state = 'recording';
      this.resumeCalls += 1;
    }
    stop() {
      this.stopCalls += 1;
      if (throwOnNextStop) {
        throwOnNextStop = false;
        this.state = 'inactive';
        throw new Error('InvalidStateError: recorder already inactive');
      }
      this.state = 'inactive';
      if (typeof this.onstop === 'function') this.onstop();
    }
  }

  let nextFrame, savedGif, animationClock = 1000;
  const advance = ms => { animationClock += ms; const callback = nextFrame; nextFrame = null; callback?.(animationClock); };
  const createdBlobs = [];
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Map,
    Set,
    Promise,
    Uint8Array,
    Uint8ClampedArray,
    Blob: class FakeBlob {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = opts?.type || '';
        createdBlobs.push(this);
      }
    },
    Option: class FakeOption { constructor(text, value) { this.text = text; this.value = value; this.disabled = false; } },
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    btoa: str => Buffer.from(str, 'binary').toString('base64'),
    SuiraStudioCamera: require('../src/components/studio-camera'),
    performance: { now: () => animationClock },
    MediaRecorder: FakeMediaRecorder,
    requestAnimationFrame: callback => { nextFrame = callback; return 1; },
    cancelAnimationFrame: id => { if (id === 1) nextFrame = null; },
    setInterval: (fn, ms) => {
      const id = setInterval(fn, Math.max(200, ms));
      id.unref?.();
      timers.add(id);
      return id;
    },
    clearInterval: (id) => { timers.delete(id); clearInterval(id); },
    setTimeout: (fn, ms = 0) => {
      const id = nextTimeoutId++;
      const nativeId = setTimeout(() => {
        pendingTimeouts.delete(id);
        fn();
      }, ms);
      nativeId.unref?.();
      pendingTimeouts.set(id, { fn, ms, nativeId });
      return id;
    },
    clearTimeout: (id) => {
      const entry = pendingTimeouts.get(id);
      if (entry) {
        clearTimeout(entry.nativeId);
        pendingTimeouts.delete(id);
      }
    },
    getComputedStyle: () => ({ getPropertyValue: () => '#888888' }),
    document: {
      documentElement: {},
      getElementById: id => elements.get(id) || null,
      createElement: tag => createMockElement(`created-${tag}`)
    },
    navigator: {
      mediaDevices: {
        async getUserMedia(options) {
          constraints.push(options.video.mandatory);
          const track = { readyState: 'live', stop() { this.readyState = 'ended'; }, addEventListener() {} };
          return {
            getTracks: () => [track],
            getVideoTracks: () => [track]
          };
        }
      }
    },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.confirm = () => true;
  sandbox.addEventListener = () => {};
  sandbox.suira = {
    recorder: {
      async sources() {
        return { ok: true, sources: [{ id: 'screen:1:0', name: 'Primary', kind: 'screen', primary: true }] };
      },
      async setMode(mode) {
        modeCalls.push(mode);
        if (mode === 'recording') preparing.push([
          elements.get('rec-shell').dataset.phase, elements.get('rec-pill-label').textContent,
          elements.get('rec-pause').disabled, elements.get('rec-stop').disabled
        ]);
        return { ok: true, mode };
      },
      async access(){return {pro:true,voice:true};},
      async save(data) { savedGif = data.gif; return { ok:true, name:"demo.gif" }; },
      async startHud() { return { ok: true }; },
      async stopHud() { return { ok: true }; },
      onHudEvent: () => () => {}
    },
    window: { minimize() {}, close() {} }
  };

  try {
    sandbox.SuiraGifPalette = require('../src/gif-palette');
    vm.runInNewContext(rendererSource, sandbox, { filename: 'src/recorder.js' });
    await new Promise(resolve => setTimeout(resolve, 25));

    const startBtn = elements.get('rec-start');
    const stopBtn = elements.get('rec-stop');
    const pauseBtn = elements.get('rec-pause');
    const cancelBtn = elements.get('rec-cancel');
    const shell = elements.get('rec-shell');
    const liveControls = elements.get('rec-live-controls');
    const recControls = elements.get('rec-recording-controls');
    const pillLabel = elements.get('rec-pill-label');
    const timer = elements.get('rec-timer');
    const formatSel = elements.get('rec-format');
    const statusEl = elements.get('rec-status');

    const pick = elements.get('rec-refresh');
    const listSources = sandbox.suira.recorder.sources;
    let scans = 0;
    sandbox.suira.recorder.sources = async screensOnly => {
      assert.equal(screensOnly, false);
      scans++;
      return { ok:false, error:'暂时不可用' };
    };
    pick.click();
    pick.click();
    assert.equal(pick.getAttribute('aria-busy'), 'true');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(scans, 1);
    assert.match(statusEl.textContent, /选择录制来源/);
    assert.equal(pick.disabled, false);
    assert.equal(pick.getAttribute('aria-busy'), 'false');
    sandbox.suira.recorder.sources = listSources;
    pick.click();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(elements.get('rec-source').value, 'screen:1:0');

    // 1) Start video recording and verify #rec-pause click toggles pause & resume
    const delayBtn=elements.get('rec-delay');
    const selectProfile = index => elements.get('rec-profiles').onclick({target:{closest:()=>profiles[index]}});
    selectProfile(0);
    delayBtn.click();
    startBtn.click();
    assert.equal(elements.get('rec-source').disabled,true);
    assert.equal(formatSel.disabled,true);
    startBtn.click();
    assert.equal(constraints.length,0);
    assert.equal(formatSel.disabled,false);
    assert.equal(elements.get('rec-source').disabled,false);
    delayBtn.click();delayBtn.click();
    startBtn.click();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(shell.dataset.stage, 'recording');
    assert.equal(recControls.hidden, false);
    assert.equal(recorderInstances.length, 1);
    const firstRec = recorderInstances[0];
    assert.equal(firstRec.bitrate, 1_800_000);
    assert.equal(constraints[0].maxWidth,1280);
    assert.equal(constraints[0].maxHeight,720);
    assert.equal(constraints[0].maxFrameRate,15);
    assert.equal(firstRec.state, 'recording');
    assert.deepEqual(preparing[0], ['preparing','准备录制',true,true]);
    assert.equal(shell.dataset.phase, 'recording');

    pauseBtn.click();
    assert.equal(nextFrame, null, '暂停录制后停止逐帧回调');
    assert.equal(timers.size, 0, '暂停录制后停止计时刷新');
    assert.equal(firstRec.pauseCalls, 1, '#rec-pause click must invoke MediaRecorder.pause()');
    assert.equal(pauseBtn.textContent, '继续');
    assert.equal(pillLabel.textContent, '已暂停');
    assert.equal(shell.dataset.phase, 'paused');

    pauseBtn.click();
    assert.equal(typeof nextFrame, 'function');
    assert.equal(timers.size, 1);
    assert.equal(firstRec.resumeCalls, 1, 'second #rec-pause click must invoke MediaRecorder.resume()');
    assert.equal(shell.dataset.phase, 'recording');
    assert.equal(pauseBtn.textContent, '暂停');
    assert.equal(pillLabel.textContent, '正在录制');

    // 2) Cancel while MediaRecorder.stop() throws (inactive race): must recover cleanly to setup & allow restart
    throwOnNextStop = true;
    sandbox.confirm = () => false;
    const previousCalls = firstRec.stopCalls;
    cancelBtn.click();
    assert.equal(firstRec.stopCalls, previousCalls, 'keeping the recording must not stop it');
    sandbox.confirm = () => true;
    cancelBtn.click();
    assert.equal(firstRec.stopCalls, 1, '#rec-cancel click must attempt MediaRecorder.stop()');
    assert.equal(shell.dataset.stage, 'setup', 'cancel after stop-race error must return stage to setup');
    assert.equal(shell.dataset.phase, 'idle');
    assert.equal(recControls.hidden, true);
    assert.equal(liveControls.hidden, false);
    assert.equal(startBtn.disabled, false);
    assert.equal(pauseBtn.disabled, false);
    assert.equal(timer.textContent, '00:00');
    assert.equal(modeCalls.at(-1), 'setup');
    // Even if a delayed stale onstop fires later, it must NOT open review mode
    firstRec.onstop?.();
    assert.equal(shell.dataset.stage, 'setup', 'stale onstop after cancel must be ignored');

    // 3) Restart as GIF and stop immediately with 0 frames: must NOT strand stopping=true or recording stage
    selectProfile(2);
    assert.equal(formatSel.value,'gif');
    startBtn.click();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(shell.dataset.stage, 'recording');
    assert.equal(recControls.hidden, false);

    stopBtn.click();
    assert.equal(shell.dataset.stage, 'setup', 'zero-frame GIF stop must reset stage to setup');
    assert.equal(constraints[1].maxFrameRate,25);
    assert.equal(liveControls.hidden, false, 'zero-frame GIF stop must restore setup controls');
    assert.equal(recControls.hidden, true, 'zero-frame GIF stop must hide recording pill controls');
    assert.equal(startBtn.disabled, false);
    assert.equal(stopBtn.disabled, true);
    assert.equal(pauseBtn.disabled, false);
    assert.equal(timer.textContent, '00:00');
    assert.equal(modeCalls.at(-1), 'setup');
    assert.match(statusEl.textContent, /未采集到 GIF/);

    // 4) Blink inactive-before-stop race:
    //    - #rec-pause while inactive must NOT flip UI to paused or call pause()
    //    - #rec-stop while inactive must preserve session & chunks for queued dataavailable+stop -> review
    selectProfile(1);
    assert.equal(formatSel.value,'webm');
    startBtn.click();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(shell.dataset.stage, 'recording', 'recorder must be restartable after zero-frame GIF stop');
    const raceRec = recorderInstances.at(-1);
    assert.equal(constraints[2].maxFrameRate,30);
    assert.equal(constraints[2].maxHeight,1080);
    raceRec.ondataavailable?.({ data: { size: 128, tag: 'chunk-1' } });
    raceRec.state = 'inactive';

    pauseBtn.click();
    assert.equal(raceRec.pauseCalls, 0, 'pause must not be called when MediaRecorder is inactive');
    assert.equal(pauseBtn.textContent, '暂停', 'UI must stay unpaused when MediaRecorder is inactive');
    assert.equal(pillLabel.textContent, '正在录制');

    const blobsBefore = createdBlobs.length;
    stopBtn.click();
    assert.equal(shell.dataset.stage, 'recording', 'stop during inactive-before-onstop must wait for queued stop instead of discarding');
    assert.equal(shell.dataset.phase, 'stopping');
    assert.equal(pillLabel.textContent, '正在整理');
    assert.ok(stopBtn.disabled && pauseBtn.disabled);
    assert.equal(statusEl.textContent, '正在整理成片预览…');
    raceRec.ondataavailable?.({ data: { size: 256, tag: 'chunk-2' } });
    raceRec.onstop?.();
    assert.equal(shell.dataset.stage, 'review', 'queued onstop must enter review mode with recorded video');
    assert.equal(shell.dataset.phase, 'idle');
    assert.equal(createdBlobs.length, blobsBefore + 1);
    assert.equal(createdBlobs.at(-1).parts.length, 2, 'both earlier and final queued chunks must be preserved');

    // Discard review back to setup
    sandbox.confirm = () => false;
    elements.get('rec-discard').click();
    assert.equal(shell.dataset.stage, 'review', 'review stays open when discard is canceled');
    sandbox.confirm = () => true;
    elements.get('rec-discard').click();
    assert.equal(shell.dataset.stage, 'setup');

    // 5) Missing-onstop fallback: if MediaRecorder becomes inactive and never dispatches stop,
    //    fallback timer cleans up cleanly to setup (with 0 chunks) and leaves recorder restartable.
    startBtn.click();
    await new Promise(resolve => setTimeout(resolve, 25));
    const silentRec = recorderInstances.at(-1);
    silentRec.state = 'inactive';
    stopBtn.click();
    assert.equal(shell.dataset.stage, 'recording');
    flushStopFallbacks();
    assert.equal(shell.dataset.stage, 'setup', 'fallback timer must recover to setup if stop event never fires');
    assert.equal(startBtn.disabled, false);
    assert.equal(liveControls.hidden, false);

    // 6) Paused -> inactive race on resume: #rec-pause click must NOT falsely show resumed
    startBtn.click();
    await new Promise(resolve => setTimeout(resolve, 25));
    const pausedRaceRec = recorderInstances.at(-1);
    pauseBtn.click();
    assert.equal(pausedRaceRec.pauseCalls, 1);
    assert.equal(pauseBtn.textContent, '继续');
    pausedRaceRec.state = 'inactive';
    pauseBtn.click();
    assert.equal(pausedRaceRec.resumeCalls, 0, 'resume must not be called when MediaRecorder is inactive');
    assert.equal(pauseBtn.textContent, '继续', 'UI must remain paused when resume is skipped on inactive recorder');
    assert.equal(pillLabel.textContent, '已暂停');
    cancelBtn.click();
    assert.equal(shell.dataset.stage, 'setup');

    // A 60 Hz paint loop must yield exactly 25 GIF samples per active second.
    selectProfile(2);
    startBtn.click();
    await new Promise(resolve => setTimeout(resolve, 25));
    for (let i=0;i<30;i++) advance(1000/60);
    pauseBtn.click();
    for (let i=0;i<30;i++) advance(1000/60);
    pauseBtn.click();
    for (let i=0;i<30;i++) advance(1000/60);
    stopBtn.click();
    assert.equal(shell.dataset.stage,'review');
    assert.equal(elements.get('rec-trim-end').value,'1.00');
    const play = elements.get('rec-play-toggle');
    play.click();
    assert.equal(nextFrame, null, '暂停 GIF 预览后没有空转的帧回调');
    assert.equal(play.textContent, '播放');
    play.click();
    assert.equal(typeof nextFrame, 'function');
    assert.equal(play.textContent, '暂停');
    const exportGif = async () => {
      savedGif = null;
      elements.get('rec-export').click();
      for (let tick = 0; tick < 200 && !savedGif; tick++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(savedGif, 'GIF export did not finish');
    };
    await exportGif();
    assert.equal(savedGif.framesBase64.length,25);
    assert.equal(savedGif.delayCs,4);
    assert.equal(savedGif.indexed,true);
    assert.equal(savedGif.width,640);
    formatSel.value='gif-fast';
    startBtn.click();
    await new Promise(resolve => setTimeout(resolve,25));
    for(let i=0;i<60;i++) advance(1000/60);
    stopBtn.click();
    await exportGif();
    assert.equal(savedGif.delayCs,2);
    assert.equal(savedGif.framesBase64.length,50);
    assert.equal(savedGif.width,1280);
    assert.equal(savedGif.height,720);
    assert.equal(savedGif.changes,true);
    assert.equal(Buffer.from(savedGif.paletteBase64,'base64').length,768);
    assert.equal(Buffer.from(savedGif.framesBase64[0],'base64').length,1280*720);
    assert.equal(Buffer.from(savedGif.framesBase64[1],'base64').length,1);
    startBtn.click();
    await new Promise(resolve=>setTimeout(resolve,25));
    for(let i=0;i<10;i++) advance(20);
    advance(120);
    for(let i=0;i<10;i++) advance(20);
    stopBtn.click();
    const trim=elements.get('rec-trim-start');
    trim.value='0.10';
    trim.dispatchEvent({type:'change'});
    await exportGif();
    assert.equal(savedGif.framesBase64.length,21);
    assert.equal(Buffer.from(savedGif.framesBase64[0],'base64').length,1280*720,'裁剪后第一帧必须是完整画面');
    formatSel.value='gif-detail';
    startBtn.click();
    await new Promise(resolve => setTimeout(resolve,25));
    for(let i=0;i<60;i++) advance(1000/60);
    stopBtn.click();
    await exportGif();
    assert.equal(savedGif.delayCs,5);
    assert.equal(savedGif.framesBase64.length,20);
    assert.equal(savedGif.width,960);
    assert.equal(Buffer.from(savedGif.framesBase64[0],'base64').length,savedGif.width*savedGif.height);
  } finally {
    clearAllTimers();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
