'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_VERSION = 1;
let snapshotSequence = Date.now();
const KINDS = new Set(['text', 'image', 'files', 'link', 'collection']);
/** 浮引岛暂存上限：与 lib/island-model.js 的 MAX_ITEMS 保持一致。 */
const ISLAND_MAX = 24;
/** 速记条数上限：与 lib/notes.js 的 NOTE_LIMIT 保持一致。 */
const NOTE_MAX = 200;
const SHELF_KINDS = new Set(['image', 'document', 'archive', 'folder', 'file']);
const notesLib = require('./notes');
const { cleanBindingMap } = require('./panel-bindings');
const DEFAULT_SETTINGS = {
  globalShortcutsEnabled: false,
  shortcutPriority: false,
  agentRadarName: '',
  agentRadarNotifyWaiting: false,
  agentRadarDismissed: {},
  launchAtLogin: false,
  launchAtLoginSilent: true,
  launchAtLoginTx: null,
  altHoldPeek: true,
  onboardingPreset: '',
  snippetExpanderEnabled: false,
  captureWorkflow: 'off',
  recordClipboard: true,
  retentionDays: 30,
  maxItems: 2000,
  // 默认浅色：主窗口本就是银白底，浮层跟着系统走会在深色系统上出现
  // 「浅色主窗口 + 深色浮卡」的割裂感。要跟随系统可在设置里切回 system。
  theme: 'light',
  themePreset: 'mist',
  accentSource: 'preset',
  // 用户是否主动选过主题：false 时启动会做一次"旧默认 system → light"的迁移
  themeChosen: false,
  panelPresentation: 'window',
  calendarWindowMode: 'desk',
  calendarShowLunar: false,
  panelGuideSeen: false,
  panelMaterial: 'liquid',
  panelCompact: false,
  panelRecent: true,
  selectionEnabled: false,
  currencyEnabled: false,
  selectionExcludedApps: require('./selection').DEFAULT_SELECTION_EXCLUSIONS,
  glassSystemVersion:0,
  ocrLangs: 'chi_sim+eng',
  pauseSensitive: true,
  pasteAfterCopy: false,
  encryptContent: true,
  // 图片目录为空时由存储层回退到用户数据目录下的 images 文件夹。
  imageStorageDir: '',
  recordingDirectory: '',
  // 全局唤起键统一两键组合（一个修饰键 + 一个主键）；
  // 旧版三键默认值由 main.js 的 migrateShortcutDefaults 一次性迁移。
  shortcutQuick: 'Alt+F1',
  shortcutCapture: 'Alt+C',
  shortcutLongCapture: 'Alt+G',
  shortcutLaunchpad: 'Alt+F2',
  launchpadMouse: 'off',
  shortcutPanelCycle: 'Alt+F9',
  shortcutPinnedToggle: 'Alt+H',
  shortcutMomentary: '',
  shortcutClipboardBar: 'Alt+V',
  shortcutVoice: null,
  shortcutCollect: 'Alt+Q',
  shortcutCollectCapture: 'Alt+A',
  collectSuggest: true,
  collectPrivate: false,
  collectSelection: true,
  // 旧版服务商字段仅保留用于数据兼容。运行时只读取语言设置。
  translateProvider: 'none',
  translateSource: 'auto',
  translateTarget: 'zh',
  translateBaseUrl: '',
  translateModel: '',
  translateRegion: '',
  // 密钥单独用数据密钥加密后落盘，明文只在主进程内存里存在一次
  translateApiKeyEnc: null,
  // 保留旧语音设置，不参与本地识别。
  voiceProvider: 'deepseek',
  voiceBaseUrl: '',
  voiceModel: '',
  voiceLanguage: 'zh',
  voiceMic: 'near',
  voiceApiKeyEnc: null,
  markdownFolders: []
};

function makeId(prefix = 'item') {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function now() {
  return Date.now();
}

function textValue(value, limit = 200000) {
  return String(value ?? '').replace(/\u0000/g, '').slice(0, limit);
}

function isAbsoluteStoragePath(value) {
  return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);
}

function sourceValue(source) {
  if (!source || typeof source !== 'object') {
    return { type: textValue(source || 'unknown', 40), confidence: 'unknown' };
  }
  return {
    type: textValue(source.type || 'unknown', 40),
    appId: textValue(source.appId, 120),
    appName: textValue(source.appName, 120),
    windowTitle: textValue(source.windowTitle, 240),
    acquisitionMethod: textValue(source.acquisitionMethod, 60),
    confidence: ['certain', 'inferred', 'unknown'].includes(source.confidence) ? source.confidence : 'unknown'
  };
}

function cleanTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of tags) {
    const tag = textValue(raw, 16).replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 5) break;
  }
  return out;
}

function cleanItem(input) {
  if (!input || !input.id) return null;
  const kind = KINDS.has(input.kind) ? input.kind : 'text';
  const rawMeta = input.meta && typeof input.meta === 'object' ? { ...input.meta } : {};
  // 不得在未加密的 meta 中落盘任务正文/标题副本；加载或保存时一律剥离旧字段
  delete rawMeta.shelfText;
  delete rawMeta.shelfTitle;
  if (Object.prototype.hasOwnProperty.call(rawMeta, 'tags')) {
    const cleaned = cleanTags(rawMeta.tags);
    if (cleaned.length) rawMeta.tags = cleaned;
    else delete rawMeta.tags;
  }
  return {
    id: textValue(input.id, 120),
    kind,
    title: textValue(input.title || (kind === 'image' ? '图片' : kind === 'link' ? '链接' : '文字'), 160),
    text: textValue(input.text),
    filePath: textValue(input.filePath, 4096),
    thumbnail: textValue(input.thumbnail, 1500000),
    ...(kind === 'image' && typeof input.imageNotes === 'string' ? { imageNotes: input.imageNotes } : {}),
    source: sourceValue(input.source),
    ...(['screen-capture', 'long-capture', 'image-edit'].includes(input.managedFileMethod)
      ? { managedFileMethod: input.managedFileMethod } : {}),
    createdAt: Number(input.createdAt) || now(),
    updatedAt: Number(input.updatedAt) || now(),
    parentIds: Array.isArray(input.parentIds) ? input.parentIds.map((id) => textValue(id, 120)).filter(Boolean).slice(0, 32) : [],
    meta: rawMeta,
    pinned: Boolean(input.pinned),
    // 解密失败标记需要保留，界面据此提示「此内容无法解密」
    ...(input.decryptFailed ? { decryptFailed: true } : {})
  };
}

function forgetCaption(task, id) {
  if (!Object.hasOwn(task.imageCaptions || {}, id)) return;
  const captions = { ...task.imageCaptions };
  delete captions[id];
  if (Object.keys(captions).length) task.imageCaptions = captions;
  else delete task.imageCaptions;
}

function cleanTask(input) {
  if (!input || !input.id) return null;
  const { cleanTaskSnapshot } = require('./task-snapshot');
  const snapshot = cleanTaskSnapshot(input.snapshot);
  const captions = Object.entries(input.imageCaptions || {}).filter(([id,text]) =>
    Array.isArray(input.itemIds) && input.itemIds.includes(id) && typeof text === 'string' && text.length <= 20000);
  const folderStyle = input.folderStyle && require('../src/folder-catalog').normalize(input.folderStyle);
  return {
    id: textValue(input.id, 120),
    title: textValue(input.title || '未命名任务', 120),
    itemIds: Array.isArray(input.itemIds) ? [...new Set(input.itemIds.map((id) => textValue(id, 120)).filter(Boolean))] : [],
    recipeId: textValue(input.recipeId, 80),
    progress: textValue(input.progress || 'idle', 40),
    retentionPolicy: textValue(input.retentionPolicy || 'keep', 40),
    createdAt: Number(input.createdAt) || now(),
    updatedAt: Number(input.updatedAt) || now(),
    archived: Boolean(input.archived),
    ...(captions.length ? {imageCaptions:Object.fromEntries(captions)} : {}),
    ...(folderStyle ? { folderStyle } : {}),
    ...(snapshot ? { snapshot } : {})
  };
}

function cleanExecution(input) {
  if (!input || !input.id) return null;
  return {
    id: textValue(input.id, 120),
    jobId: textValue(input.jobId, 120),
    actionId: textValue(input.actionId, 80),
    inputIds: Array.isArray(input.inputIds) ? input.inputIds.map((id) => textValue(id, 120)).filter(Boolean) : [],
    outputIds: Array.isArray(input.outputIds) ? input.outputIds.map((id) => textValue(id, 120)).filter(Boolean) : [],
    status: ['queued', 'running', 'done', 'failed', 'cancelled'].includes(input.status) ? input.status : 'queued',
    error: textValue(input.error, 1000),
    startedAt: Number(input.startedAt) || now(),
    finishedAt: Number(input.finishedAt) || 0,
    meta: input.meta && typeof input.meta === 'object' ? input.meta : {}
  };
}

/**
 * 主窗口位置/尺寸的记忆。
 * 只保存数值与最大化开关；是否仍在屏幕内由主进程结合显示器判断（窗口可能被拔掉副屏）。
 */
function cleanWindowState(input) {
  if (!input || typeof input !== 'object') return null;
  const x = Number(input.x);
  const y = Number(input.y);
  const width = Number(input.width);
  const height = Number(input.height);
  const valid = (value) => Number.isFinite(value) && Math.abs(value) < 100000;
  if (!valid(x) || !valid(y) || !valid(width) || !valid(height)) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(320, Math.min(20000, Math.round(width))),
    height: Math.max(240, Math.min(20000, Math.round(height))),
    maximized: Boolean(input.maximized),
    ...(valid(Number(input.physicalWidth))&&Number(input.physicalWidth)>0&&valid(Number(input.physicalHeight))&&Number(input.physicalHeight)>0&&Number(input.scaleFactor)>=.5&&Number(input.scaleFactor)<=8?
      {physicalWidth:Math.round(Number(input.physicalWidth)),physicalHeight:Math.round(Number(input.physicalHeight)),scaleFactor:Number(input.scaleFactor)}:{})
  };
}

/**
 * 浮引岛（文件中转）的落盘结构。
 * 只保存引用，不复制文件本体；路径按元数据明文保存（与内容标题的处理一致）。
 */
function cleanIsland(input) {
  const rawItems = Array.isArray(input?.items) ? input.items : [];
  const items = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const filePath = textValue(raw.path, 4096);
    if (!filePath) continue;
    const fallbackName = filePath.split(/[\\/]/).filter(Boolean).pop() || '';
    items.push({
      id: textValue(raw.id, 120) || makeId('island'),
      name: textValue(raw.name || fallbackName, 160),
      path: filePath,
      kind: SHELF_KINDS.has(raw.kind) ? raw.kind : 'file',
      addedAt: Number(raw.addedAt) || now()
    });
    if (items.length >= ISLAND_MAX) break;
  }
  return { items, policy: input?.policy === 'move' ? 'move' : 'copy' };
}

/** 速记的落盘结构。正文与标题随内容加密一起落盘（与 items 同一编解码器）。 */
function cleanNote(input) {
  return notesLib.cleanNote(input, Date.now());
}

class SuiraStore {
  constructor(dataPath, options = {}) {
    this.dataPath = dataPath;
    this.data = {
      version: DATA_VERSION,
      items: [],
      tasks: [],
      executions: [],
      notes: [],
      recycle: [],
      island: cleanIsland(null),
      panelBindings: {},
      recipes: [],
      snippets: [],
      calendarSubs: [],
      calendarBilling: [],
      calendarQuotas: [],
      appUsage: {},
      launcherLayout: [],
      launcherLayoutVersion: 0,
      colorHistory: [],
      panelShortcutVersion: 2,
      windowState: null,
      settings: { ...DEFAULT_SETTINGS }
    };
    this._saveChain = Promise.resolve();
    this._configChain = Promise.resolve();
    this.managedImages = options.managedImages || null;
    this._removedImages = new Map();
    this._imageHolds = new Map();
    // 可选的落盘编解码器：内存中始终明文，仅磁盘上加密。
    // 这样搜索、排序、派生关系都不需要解密，符合「解密后的内存搜索」。
    this.codec = options.codec || null;
    this._getEncryptionKey = options.getEncryptionKey;
    this._serialize = this._getEncryptionKey ? require('./store-writer')() : null;
    this._scheduledSave = null;
    this.load();
    setImmediate(() => {
      this.sweepStaleTempFiles().catch(() => {});
    }).unref();
  }

  /** 是否启用加密（取决于编解码器是否就绪与设置）。 */
  isEncrypting() {
    if (!this.codec || !this.codec.isReady || !this.codec.isReady()) return false;
    return this.data.settings?.encryptContent !== false;
  }

  load() {
    const failLoad = (error) => {
      this._loadError = new Error('无法读取本地数据，已停止加载以保护原文件。请检查文件是否可读取，或从备份恢复后重试。', { cause: error });
      throw this._loadError;
    };
    let raw;
    try {
      raw = fs.readFileSync(this.dataPath, 'utf8');
    } catch (error) {
      // Only a genuinely missing file is a new library. Read failures must
      // never silently become an empty library that a later save can overwrite.
      if (error?.code === 'ENOENT') return this;
      failLoad(error);
    }
    try {
      const parsed = JSON.parse(raw);
      // 先解密再规范化：cleanItem 会把非字符串字段强制转成字符串，
      // 若先清理，加密信封会变成 "[object Object]"。
      const decodeItem = (this.codec && typeof this.codec.decode === 'function')
        ? (raw_) => this.codec.decode(raw_)
        : (raw_) => raw_;
      const decodeTask = (this.codec && typeof this.codec.decodeTask === 'function')
        ? (raw_) => this.codec.decodeTask(raw_)
        : (raw_) => raw_;
      // 速记正文走与内容相同的加密编解码器（字段名与 item 一致：id / title / text）
      const decodeNote = (this.codec && typeof this.codec.decode === 'function')
        ? (raw_) => this.codec.decode(raw_)
        : (raw_) => raw_;
      const hadLegacyShelfPlaintext = Array.isArray(parsed.items) && parsed.items.some(
        (entry) => entry?.meta && (Object.prototype.hasOwnProperty.call(entry.meta, 'shelfText') || Object.prototype.hasOwnProperty.call(entry.meta, 'shelfTitle'))
      );
      this.data.items = Array.isArray(parsed.items) ? parsed.items.map(decodeItem).map(cleanItem).filter(Boolean) : [];
      this._removedImages.clear();
      if (Array.isArray(parsed.pendingImageCleanup)) {
        for (const item of parsed.pendingImageCleanup) this.trackRemovedImage(item);
      }
      this.data.tasks = Array.isArray(parsed.tasks) ? parsed.tasks.map(decodeTask).map(cleanTask).filter(Boolean) : [];
      this.data.notes = Array.isArray(parsed.notes)
        ? this.capLooseNotes(parsed.notes.map(decodeNote).map(cleanNote).filter(Boolean))
        : [];
      this.data.executions = Array.isArray(parsed.executions) ? parsed.executions.map(cleanExecution).filter(Boolean).slice(-500) : [];
      this.data.island = cleanIsland(parsed.island);
      this.data.panelBindings = cleanBindingMap(parsed.panelBindings);
      this.data.recipes=(Array.isArray(parsed.recipes)?parsed.recipes:[]).map(require('./recipes').cleanRecipe).filter(Boolean).slice(0,50);
      this.data.snippets = Array.isArray(parsed.snippets)
        ? parsed.snippets.filter(s => s && typeof s.id === 'string' && typeof s.trigger === 'string' && typeof s.body === 'string').slice(0, 100)
        : [];
      this.data.calendarSubs = Array.isArray(parsed.calendarSubs)
        ? parsed.calendarSubs.map(require('./calendar-sync').cleanSubscription).filter(Boolean).slice(0, 20)
        : [];
      this.data.calendarBilling = Array.isArray(parsed.calendarBilling)
        ? parsed.calendarBilling.map(require('./calendar-billing').cleanBillingItem).filter(Boolean).slice(0, 100)
        : [];
      this.data.calendarQuotas = Array.isArray(parsed.calendarQuotas)
        ? parsed.calendarQuotas.map(require('./calendar-quota').cleanQuotaAccount).filter(Boolean).slice(0, 60)
        : [];
      this.data.launcherLayout = Array.isArray(parsed.launcherLayout) ? parsed.launcherLayout : [];
      this.data.launcherLayoutVersion = Number(parsed.launcherLayoutVersion) || 0;
      this.data.appUsage = parsed.appUsage && typeof parsed.appUsage === 'object' && !Array.isArray(parsed.appUsage)
        ? Object.fromEntries(Object.entries(parsed.appUsage).slice(0, 200).filter(([k, v]) => typeof k === 'string' && v && Number.isFinite(v.count)))
        : {};
      this.data.colorHistory=(Array.isArray(parsed.colorHistory)?parsed.colorHistory:[]).filter(color=>/^#[0-9A-F]{6}$/.test(color?.hex)&&Number.isFinite(color.at)).slice(0,24);
      this.data.panelShortcutVersion = Number(parsed.panelShortcutVersion) || 0;
      this.data.windowState = cleanWindowState(parsed.windowState);
      this.data.settings = { ...DEFAULT_SETTINGS, ...(parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}) };
      this.data.version = DATA_VERSION;
      if (hadLegacyShelfPlaintext) {
        this._legacyShelfCleanup = true;
        this.save().catch(() => {});
      }
    } catch (error) {
      failLoad(error);
    }
    this._loadError = null;
    return this;
  }

  save() {
    if (this._disposePromise) return Promise.reject(new Error('Data store is closed'));
    // load() is also callable on an existing store. If a caller catches a
    // reload failure, still prevent it from overwriting the unreadable file.
    if (this._loadError) return Promise.reject(this._loadError);
    // Keep one pending snapshot behind the current write. Each caller awaits
    // the write that includes its change, even if the current write fails.
    if (this._scheduledSave) return this._scheduledSave;
    this._scheduledSave = this._saveChain.catch(() => {}).then(() => {
      this._scheduledSave = null;
      const snapshot = this._snapshot();
      const payload = this._serialize ? undefined : JSON.stringify(snapshot.data);
      return this._writeSnapshot(snapshot, payload);
    });
    this._saveChain = this._scheduledSave;
    return this._scheduledSave;
  }

  async dispose() {
    while (!this._disposePromise) {
      const tail = this._saveChain;
      await tail;
      if (tail !== this._saveChain) continue;
      this._disposePromise ??= this._serialize?.dispose() ?? Promise.resolve();
    }
    return this._disposePromise;
  }

  _snapshot() {
    const encrypting = this.isEncrypting();
    const images = this.managedImages;
    const sweep = [...this._removedImages.entries()];
    const savedPaths = new Set(images ? this.data.items.map(item => images.keyFor(item.filePath)).filter(Boolean) : []);
    const data = {
      ...this.data,
      pendingImageCleanup: sweep.map(([, item]) => item),
      items: this.data.items.map(item => {
        const value = encrypting && !this._serialize ? this.codec.encode(item) : item;
        if (!value.thumbnail || !images?.owned(item)) return value;
        const { thumbnail, ...record } = value;
        return record;
      }),
      tasks: encrypting && !this._serialize && this.codec.encodeTask ? this.data.tasks.map((task) => this.codec.encodeTask(task)) : this.data.tasks,
      notes: encrypting && !this._serialize ? this.data.notes.map((note) => this.codec.encode(note)) : this.data.notes
    };
    const key = encrypting && this._serialize ? this._getEncryptionKey() : null;
    if (encrypting && this._serialize && !key) throw Error('Data encryption key unavailable');
    return { data, key, images, sweep, savedPaths };
  }

  async sweepStaleTempFiles(maxAgeMs = 24 * 60 * 60 * 1000) {
    const dir = path.dirname(this.dataPath);
    const prefix = `${path.basename(this.dataPath)}.`;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    const nowMs = Date.now();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
      const match = /^(\d+)(?:\.\d+)?\.tmp$/.exec(entry.name.slice(prefix.length));
      const pid = Number(match?.[1]);
      if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff || pid === process.pid) continue;
      const fullPath = path.join(dir, entry.name);
      let dead = false;
      try {
        process.kill(pid, 0);
      } catch (error) {
        // ESRCH is safe even for a recent file. EPERM may belong to a live writer.
        if (error.code === 'ESRCH') dead = true;
      }
      if (!dead && maxAgeMs > 0) {
        const stat = await fsp.stat(fullPath).catch(() => null);
        if (stat && nowMs - stat.mtimeMs >= maxAgeMs) dead = true;
      }
      if (dead) await fsp.unlink(fullPath).catch(() => {});
    }
  }

  async _writeSnapshot({ data, key, images, sweep, savedPaths }, payload) {
    if (this._loadError) throw this._loadError;
    if (payload === undefined) payload = await this._serialize(data, key);
    await fsp.mkdir(path.dirname(this.dataPath), { recursive: true });
    const temp = `${this.dataPath}.${process.pid}.${++snapshotSequence}.tmp`;
    const file = await fsp.open(temp, 'wx');
    try {
      try { await file.writeFile(payload, 'utf8'); }
      finally { await file.close(); }
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (this._loadError) throw this._loadError;
        try { await fsp.rename(temp, this.dataPath); break; }
        catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt === 3) throw error;
          await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)));
        }
      }
    } finally {
      await fsp.rm(temp, { force: true }).catch(error => console.warn('无法清理数据临时文件:', error.code));
    }
    for (const [key, item] of sweep) {
      if (this._removedImages.get(key) !== item) continue;
      try {
        const done = savedPaths.has(key) || await images.reclaim(item.filePath, candidate => this._imageHolds.has(candidate) ||
          this.data.items.some(item => images.keyFor(item.filePath) === candidate));
        if (done && this._removedImages.get(key) === item) this._removedImages.delete(key);
      } catch (error) { console.warn('无法回收历史图片:', error.code); }
    }
  }

  trackRemovedImage(item) {
    if (!this.managedImages?.owned(item)) return;
    const { id, kind, filePath } = item;
    this._removedImages.set(this.managedImages.keyFor(filePath), {
      id, kind, filePath, managedFileMethod: item.managedFileMethod,
      source: { acquisitionMethod: item.source?.acquisitionMethod }
    });
  }

  hasPendingImageCleanup() {
    return this._removedImages.size > 0;
  }

  holdImage(item) {
    const key = this.managedImages?.keyFor(item?.filePath);
    if (!key) return () => {};
    this._imageHolds.set(key, (this._imageHolds.get(key) || 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const remaining = this._imageHolds.get(key) - 1;
      if (remaining) this._imageHolds.set(key, remaining);
      else this._imageHolds.delete(key);
    };
  }

  getSettings() {
    return { ...DEFAULT_SETTINGS, ...this.data.settings };
  }

  _enqueueConfig(fn) {
    const run = this._configChain.catch(() => {}).then(fn);
    this._configChain = run.catch(() => {});
    return run;
  }

  async updateSettings(patch) {
    return this._enqueueConfig(async () => {
    const allowed = {};
    if (patch && typeof patch === 'object') {
      if (patch.captureMark) allowed.captureMark = require('../src/capture-mark').normalize(patch.captureMark);
      if (typeof patch.agentRadarName === 'string') {
        allowed.agentRadarName = patch.agentRadarName.trim().slice(0, 24);
      }
      if (typeof patch.agentRadarNotifyWaiting === 'boolean') {
        allowed.agentRadarNotifyWaiting = patch.agentRadarNotifyWaiting;
      }
      if (patch.agentRadarDismissed && typeof patch.agentRadarDismissed === 'object'
        && !Array.isArray(patch.agentRadarDismissed)) {
        allowed.agentRadarDismissed = Object.fromEntries(Object.entries(patch.agentRadarDismissed)
          .filter(([key, value]) => key.length <= 512 && Number.isFinite(Number(value)) && Number(value) > 0)
          .sort((a, b) => Number(b[1]) - Number(a[1]))
          .slice(0, 200)
          .map(([key, value]) => [key, Number(value)]));
      }
      if (patch.license === null || (patch.license && typeof patch.license === 'object' && !Array.isArray(patch.license))) {
        allowed.license = patch.license;
      }
      if (patch.proTrials && typeof patch.proTrials === 'object' && !Array.isArray(patch.proTrials)) {
        allowed.proTrials = patch.proTrials;
      }
      if (['window','fullscreen'].includes(patch.panelPresentation)) allowed.panelPresentation=patch.panelPresentation;
      if (['desk','lunar'].includes(patch.calendarWindowMode)) allowed.calendarWindowMode = patch.calendarWindowMode;
      if (typeof patch.calendarShowLunar === 'boolean') allowed.calendarShowLunar = patch.calendarShowLunar;
      if(typeof patch.panelGuideSeen==='boolean')allowed.panelGuideSeen=patch.panelGuideSeen;
      if(typeof patch.panelCompact==='boolean')allowed.panelCompact=patch.panelCompact;
      if(['liquid','soft','clear','solid'].includes(patch.panelMaterial))allowed.panelMaterial=patch.panelMaterial;
      if(typeof patch.panelRecent==='boolean')allowed.panelRecent=patch.panelRecent;
      if(typeof patch.collectSuggest==='boolean')allowed.collectSuggest=patch.collectSuggest;
      if(typeof patch.collectPrivate==='boolean')allowed.collectPrivate=patch.collectPrivate;
      if(typeof patch.collectSelection==='boolean')allowed.collectSelection=patch.collectSelection;
      if(typeof patch.selectionEnabled==='boolean')allowed.selectionEnabled=patch.selectionEnabled;
      if(typeof patch.currencyEnabled==='boolean')allowed.currencyEnabled=patch.currencyEnabled;
      if(Array.isArray(patch.selectionExcludedApps))allowed.selectionExcludedApps=require('./selection').cleanExclusions(patch.selectionExcludedApps);
      if(patch.glassSystemVersion===1)allowed.glassSystemVersion=1;
      if (typeof patch.globalShortcutsEnabled === 'boolean') allowed.globalShortcutsEnabled = patch.globalShortcutsEnabled;
      if (typeof patch.launchAtLogin === 'boolean') allowed.launchAtLogin = patch.launchAtLogin;
      if (typeof patch.launchAtLoginSilent === 'boolean') allowed.launchAtLoginSilent = patch.launchAtLoginSilent;
      if (patch.launchAtLoginTx === null) allowed.launchAtLoginTx = null;
      else if (patch.launchAtLoginTx && typeof patch.launchAtLoginTx === 'object'
        && patch.launchAtLoginTx.prevSnap && typeof patch.launchAtLoginTx.prevSnap === 'object') {
        const tx = patch.launchAtLoginTx;
        const snap = tx.prevSnap;
        allowed.launchAtLoginTx = {
          prevEnabled: Boolean(tx.prevEnabled),
          prevSilent: tx.prevSilent !== false,
          hasSilent: Boolean(tx.hasSilent),
          isSync: Boolean(tx.isSync),
          runOnly: typeof tx.runOnly === 'boolean' ? tx.runOnly : null,
          targetEnabled: Boolean(tx.targetEnabled),
          targetSilent: tx.targetSilent !== false,
          prevSnap: {
            ok: true,
            exists: Boolean(snap.exists),
            silentVariant: typeof snap.silentVariant === 'boolean' ? snap.silentVariant : null,
            approvedExists: typeof snap.approvedExists === 'boolean' ? snap.approvedExists : null,
            approvedDisabled: typeof snap.approvedDisabled === 'boolean' ? snap.approvedDisabled : null,
            disabledBySystem: Boolean(snap.disabledBySystem),
            requiresApproval: Boolean(snap.requiresApproval),
            rawPath: typeof snap.rawPath === 'string' ? snap.rawPath : null,
            rawArgs: Array.isArray(snap.rawArgs) ? snap.rawArgs.map((a) => String(a)) : null,
            rawCommandLine: typeof snap.rawCommandLine === 'string' ? snap.rawCommandLine : null,
            runType: typeof snap.runType === 'number' && Number.isInteger(snap.runType) ? snap.runType : null,
            runHex: typeof snap.runHex === 'string' ? snap.runHex : null,
            approvedType: typeof snap.approvedType === 'number' && Number.isInteger(snap.approvedType) ? snap.approvedType : null,
            approvedHex: typeof snap.approvedHex === 'string' ? snap.approvedHex : null
          }
        };
      }
      if (['off', 'back', 'forward'].includes(patch.launchpadMouse)) allowed.launchpadMouse = patch.launchpadMouse;
      if (typeof patch.shortcutPriority === 'boolean') allowed.shortcutPriority = patch.shortcutPriority;
      if (typeof patch.altHoldPeek === 'boolean') allowed.altHoldPeek = patch.altHoldPeek;
      if (typeof patch.snippetExpanderEnabled === 'boolean') allowed.snippetExpanderEnabled = patch.snippetExpanderEnabled;
      if (typeof patch.onboardingPreset === 'string' && ['', 'balanced', 'developer', 'designer', 'minimal', 'study'].includes(patch.onboardingPreset)) {
        allowed.onboardingPreset = patch.onboardingPreset;
      }
      if (['off','archive','translate'].includes(patch.captureWorkflow)) allowed.captureWorkflow = patch.captureWorkflow;
      if (typeof patch.recordClipboard === 'boolean') allowed.recordClipboard = patch.recordClipboard;
      if (typeof patch.pauseSensitive === 'boolean') allowed.pauseSensitive = patch.pauseSensitive;
      if (typeof patch.pasteAfterCopy === 'boolean') allowed.pasteAfterCopy = patch.pasteAfterCopy;
      if (typeof patch.encryptContent === 'boolean') allowed.encryptContent = patch.encryptContent;
      if (typeof patch.recordingDirectory === 'string' && patch.recordingDirectory.length <= 4096 &&
          !patch.recordingDirectory.includes('\0') && isAbsoluteStoragePath(patch.recordingDirectory)) {
        allowed.recordingDirectory = path.normalize(patch.recordingDirectory);
      }
      if (patch.imageStorageDir === '') {
        allowed.imageStorageDir = '';
      } else if (typeof patch.imageStorageDir === 'string' && patch.imageStorageDir.length <= 4096 &&
        !patch.imageStorageDir.includes('\0') && isAbsoluteStoragePath(patch.imageStorageDir)) {
        const normalized = path.normalize(patch.imageStorageDir);
        if (isAbsoluteStoragePath(normalized) && !normalized.startsWith('..')) allowed.imageStorageDir = normalized;
      }
      // 快捷键：允许空字符串，表示「已清除绑定」；空值必须能落盘，
      // 否则清除在重启后会被默认值悄悄顶回来。
      for (const key of ['shortcutQuick', 'shortcutCapture', 'shortcutLongCapture', 'shortcutLaunchpad', 'shortcutPanelCycle', 'shortcutPinnedToggle', 'shortcutMomentary', 'shortcutClipboardBar', 'shortcutVoice', 'shortcutCollect', 'shortcutCollectCapture']) {
        if (typeof patch[key] === 'string' && patch[key].length <= 64) {
          allowed[key] = patch[key].trim().slice(0, 64);
        }
      }
      if (['system', 'light', 'dark'].includes(patch.theme)) allowed.theme = patch.theme;
      if (require('./palette').PRESET_NAMES.includes(patch.themePreset)) allowed.themePreset = patch.themePreset;
      if (['preset', 'windows', 'wallpaper'].includes(patch.accentSource)) allowed.accentSource = patch.accentSource;
      if (typeof patch.themeChosen === 'boolean') allowed.themeChosen = patch.themeChosen;
      if (['chi_sim+eng', 'chi_sim', 'eng'].includes(patch.ocrLangs)) allowed.ocrLangs = patch.ocrLangs;
      // 翻译引擎：枚举必须白名单校验，避免把未知值写进设置里
      if (['none', 'openai', 'deepl', 'microsoft'].includes(patch.translateProvider)) {
        allowed.translateProvider = patch.translateProvider;
      }
      if (['auto', 'zh', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru'].includes(patch.translateSource)) {
        allowed.translateSource = patch.translateSource;
      }
      if (['zh', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru'].includes(patch.translateTarget)) {
        allowed.translateTarget = patch.translateTarget;
      }
      for (const key of ['translateBaseUrl', 'translateModel', 'translateRegion']) {
        if (typeof patch[key] === 'string') allowed[key] = patch[key].trim().slice(0, 200);
      }
      if (['near','soft'].includes(patch.voiceMic)) allowed.voiceMic=patch.voiceMic;
      if (['zh', 'en'].includes(patch.voiceLanguage)) allowed.voiceLanguage = patch.voiceLanguage;
      if (['deepseek', 'openai'].includes(patch.voiceProvider)) allowed.voiceProvider = patch.voiceProvider;
      for (const key of ['voiceBaseUrl', 'voiceModel']) {
        if (typeof patch[key] === 'string') allowed[key] = patch[key].trim().slice(0, 2048);
      }
      // 密钥只接受加密信封（{__enc:...}）或 null（清除）；明文永远不落盘
      if (patch.translateApiKeyEnc === null) allowed.translateApiKeyEnc = null;
      else if (patch.translateApiKeyEnc && typeof patch.translateApiKeyEnc === 'object'
        && typeof patch.translateApiKeyEnc.__enc === 'number') {
        allowed.translateApiKeyEnc = patch.translateApiKeyEnc;
      }
      if (patch.voiceApiKeyEnc === null) allowed.voiceApiKeyEnc = null;
      else if (patch.voiceApiKeyEnc && typeof patch.voiceApiKeyEnc === 'object'
        && typeof patch.voiceApiKeyEnc.__enc === 'number') {
        allowed.voiceApiKeyEnc = patch.voiceApiKeyEnc;
      }
      const days = Number(patch.retentionDays);
      if (Number.isFinite(days)) allowed.retentionDays = Math.max(1, Math.min(3650, Math.round(days)));
      const maxItems = Number(patch.maxItems);
      if (Number.isFinite(maxItems)) allowed.maxItems = Math.max(50, Math.min(20000, Math.round(maxItems)));
    }
    const prevSettings = this.data.settings;
    this.data.settings = { ...this.getSettings(), ...allowed };
    try {
      await this.save();
    } catch (error) {
      this.data.settings = prevSettings;
      throw error;
    }
    return this.getSettings();
    });
  }

  addItem(input) {
    const item = cleanItem({ ...input, id: input?.id || makeId('item'), createdAt: input?.createdAt || now(), updatedAt: now() });
    if (!item) return null;
    const index = this.data.items.findIndex((entry) => entry.id === item.id);
    let saved = item;
    if (index >= 0) {
      if (this.data.items[index].filePath !== item.filePath) this.trackRemovedImage(this.data.items[index]);
      saved = { ...this.data.items[index], ...item };
      this.data.items[index] = saved;
    } else this.data.items.unshift(item);
    this.prune();
    // prune() 可能删除过期项或按时间重排数组，不能再按写入前的下标取值，
    // 否则「保存文档」会返回另一条内容，界面随后跳到错误的条目。
    return this.getItem(item.id) || saved;
  }

  getItem(id) {
    return this.data.items.find((item) => item.id === id) || null;
  }

  listItems(options = {}) {
    const limit = Math.max(1, Math.min(500, Number(options.limit) || 80));
    const query = String(options.query || '').trim().toLowerCase();
    const kinds = Array.isArray(options.kinds) ? options.kinds : [];
    return this.data.items
      .filter((item) => !kinds.length || kinds.includes(item.kind))
      .filter((item) => !options.excludeWorkspace || !item.meta?.workspace)
      .filter((item) => !query || `${item.title} ${item.text} ${item.filePath} ${item.source.appName}`.toLowerCase().includes(query))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  updateItem(id, patch) {
    const item = this.getItem(id);
    if (!item) return null;
    if (typeof patch?.filePath === 'string' && patch.filePath !== item.filePath) this.trackRemovedImage(item);
    Object.assign(item, cleanItem({ ...item, ...patch, id, createdAt: item.createdAt, updatedAt: now() }) || {});
    item.updatedAt = now();
    return item;
  }

  removeItem(id) {
    const index = this.data.items.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const [removed] = this.data.items.splice(index, 1);
    this.trackRemovedImage(removed);
    for (const task of this.data.tasks) {
      task.itemIds = task.itemIds.filter((itemId) => itemId !== id);
      forgetCaption(task, id);
    }
    return removed;
  }

  detachItem(id) {
    const memberships = this.data.tasks.flatMap(task => {
      const index = task.itemIds.indexOf(id);
      return index < 0 ? [] : [{ taskId: task.id, index, ...(task.imageCaptions?.[id] ? {caption:task.imageCaptions[id]} : {}) }];
    });
    const item = this.removeItem(id);
    return item ? { item, memberships } : null;
  }

  restoreDetachedItem({ item, memberships }) {
    if (this.getItem(item.id)) return false;
    this.data.items.unshift(item);
    for (const { taskId, index, caption } of memberships) {
      const task = this.getTask(taskId);
      if (task && !task.itemIds.includes(item.id)) {
        task.itemIds.splice(index, 0, item.id);
        if (caption) task.imageCaptions = { ...task.imageCaptions, [item.id]:caption };
      }
    }
    return true;
  }

  /**
   * 把一条已有内容「置顶」：重新复制同一段文字/同一张图时，
   * 不新增重复条目，而是刷新时间让它回到列表最前（剪贴板历史去重语义）。
   */
  touchItem(id) {
    const item = this.getItem(id);
    if (!item) return null;
    item.createdAt = now();
    item.updatedAt = now();
    return item;
  }

  /* ---------- 主窗口状态记忆 ---------- */

  getWindowState() {
    return cleanWindowState(this.data.windowState);
  }

  /** 记住主窗口的边界与最大化状态；写盘与其它 store 操作一致，异步排队。 */
  setWindowState(state) {
    const cleaned = cleanWindowState(state);
    if (!cleaned) return null;
    this.data.windowState = cleaned;
    return cleaned;
  }

  prune() {
    const previous = this.data.items;
    const settings = this.getSettings();
    const cutoff = now() - settings.retentionDays * 86400000;
    const taskIds = new Set(this.data.tasks.flatMap((task) => task.itemIds));
    for(const item of this.data.items)if(taskIds.has(item.id)&&Array.isArray(item.meta?.collectionPhotos)){
      for(const id of item.meta.collectionPhotos)taskIds.add(id);
    }
    this.data.items = this.data.items.filter((item) => item.pinned || taskIds.has(item.id) || item.createdAt >= cutoff);
    if (this.data.items.length > settings.maxItems) {
      const pinned = this.data.items.filter((item) => item.pinned || taskIds.has(item.id));
      // touchItem() refreshes timestamps without moving the backing array.
      // Select by recency before applying the cap so a recently recopied item
      // is not evicted merely because it used to be near the array's end.
      const rest = this.data.items.filter((item) => !item.pinned && !taskIds.has(item.id))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, Math.max(0, settings.maxItems - pinned.length));
      this.data.items = [...pinned, ...rest].sort((a, b) => b.createdAt - a.createdAt);
    }
    this.data.executions = this.data.executions.slice(-500);
    const retained = new Set(this.data.items.map(item => item.id));
    const removed = previous.filter(item => !retained.has(item.id));
    for (const item of removed) this.trackRemovedImage(item);
    return removed;
  }

  createTask(title = '临时收集') {
    const task = cleanTask({ id: makeId('task'), title, itemIds: [], createdAt: now(), updatedAt: now() });
    this.data.tasks.unshift(task);
    return task;
  }

  getTask(id) {
    return this.data.tasks.find((task) => task.id === id) || null;
  }

  // Task membership is ordered. Note references share that order with material
  // IDs, but resolve against the live note rather than a second stored body.
  taskNote(ref) {
    if (typeof ref !== 'string' || !ref.startsWith('note:')) return null;
    const note = this.getNote(ref.slice(5));
    if (!note) return null;
    return { id: ref, kind: 'text', title: note.title, text: note.text,
      createdAt: note.createdAt, updatedAt: note.updatedAt, source: { type: 'user' },
      meta: { noteId: note.id } };
  }

  capLooseNotes(notes) {
    if (notes.length <= NOTE_MAX) return notesLib.sortNotes(notes);
    const linked = new Set(this.data.tasks.flatMap(t => t.itemIds.filter(id => id.startsWith('note:'))));
    const keep = notes.filter(n => linked.has('note:' + n.id));
    const loose = notes.filter(n => !linked.has('note:' + n.id));
    return notesLib.sortNotes([...keep, ...notesLib.capNotes(loose, NOTE_MAX)]);
  }

  listTasks(options = {}) {
    const byId = new Map(this.data.items.map(row=>[row.id,row]));
    const query = String(options.query || '').trim().toLowerCase();
    return this.data.tasks
      .filter((task) => options.includeArchived || !task.archived)
      .filter((task) => !query || task.title.toLowerCase().includes(query))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((task) => ({ ...task, items: task.itemIds.map((id) => byId.get(id) || this.taskNote(id)).filter(Boolean) }));
  }

  updateTask(id, patch = {}) {
    const task = this.getTask(id);
    if (!task) return null;
    if (typeof patch.title === 'string' && patch.title.trim()) task.title = textValue(patch.title.trim(), 120);
    if (typeof patch.recipeId === 'string') task.recipeId = textValue(patch.recipeId, 80);
    if (typeof patch.progress === 'string') task.progress = textValue(patch.progress, 40);
    if (typeof patch.archived === 'boolean') task.archived = patch.archived;
    if (Object.prototype.hasOwnProperty.call(patch, 'snapshot')) {
      const { cleanTaskSnapshot } = require('./task-snapshot');
      const cleaned = cleanTaskSnapshot(patch.snapshot);
      if (cleaned) task.snapshot = cleaned;
      else delete task.snapshot;
    }
    task.updatedAt = now();
    return task;
  }

  deleteTask(id) {
    const index = this.data.tasks.findIndex((task) => task.id === id);
    if (index < 0) return null;
    return this.data.tasks.splice(index, 1)[0];
  }

  addItemToTask(taskId, itemId) {
    const task = this.getTask(taskId);
    if (!task || !(this.getItem(itemId) || this.taskNote(itemId))) return null;
    if (!task.itemIds.includes(itemId)) task.itemIds.push(itemId);
    task.updatedAt = now();
    return task;
  }

  removeItemFromTask(taskId, itemId) {
    const task = this.getTask(taskId);
    if (!task) return null;
    task.itemIds = task.itemIds.filter((id) => id !== itemId);
    forgetCaption(task, itemId);
    task.updatedAt = now();
    return task;
  }

  recordExecution(execution) {
    const record = cleanExecution({ ...execution, id: execution?.id || makeId('exec'), startedAt: execution?.startedAt || now() });
    if (!record) return null;
    this.data.executions.push(record);
    this.data.executions = this.data.executions.slice(-500);
    return record;
  }

  listExecutions(limit = 100) {
    return this.data.executions.slice(-Math.max(1, Math.min(500, Number(limit) || 100))).reverse();
  }

  /* ---------- 浮引岛（文件中转） ---------- */

  /** 当前暂存状态（返回副本，避免调用方直接改内部数据）。 */
  getIsland() {
    const island = cleanIsland(this.data.island);
    return { items: island.items.map((item) => ({ ...item })), policy: island.policy };
  }

  /* ---------- 38 键面板的自定义键位绑定 ---------- */

  /** 当前覆盖表（返回副本）。 */
  getPanelBindings() {
    return { ...this.data.panelBindings };
  }

  /** 整表写入（覆盖表已由 panel-bindings 清洗过）；绑定变化要立刻落盘。 */
  async setPanelBindings(map) {
    return this.setPanelConfiguration(map);
  }

  /** 键位表、全局组合键、组合动作、引导设置与迁移版本一起保存，失败时一起回滚。 */
  async setPanelConfiguration(map, shortcutPatch = {}, version = this.data.panelShortcutVersion, recipes = null, extraSettings = null) {
    return this._enqueueConfig(async () => {
    const previous = this.data.panelBindings, settings = this.data.settings, previousVersion = this.data.panelShortcutVersion;
    const previousRecipes = this.data.recipes;
    const next = cleanBindingMap(map);
    this.data.panelBindings = next;
    const allowed = Object.fromEntries(Object.entries(shortcutPatch).filter(([key, value]) => key.startsWith('shortcut') && Object.hasOwn(DEFAULT_SETTINGS, key) && typeof value === 'string'));
    if (extraSettings && typeof extraSettings === 'object') {
      if (typeof extraSettings.panelCompact === 'boolean') allowed.panelCompact = extraSettings.panelCompact;
      if (typeof extraSettings.panelGuideSeen === 'boolean') allowed.panelGuideSeen = extraSettings.panelGuideSeen;
      if (typeof extraSettings.altHoldPeek === 'boolean') allowed.altHoldPeek = extraSettings.altHoldPeek;
      if (typeof extraSettings.globalShortcutsEnabled === 'boolean') allowed.globalShortcutsEnabled = extraSettings.globalShortcutsEnabled;
      if (typeof extraSettings.onboardingPreset === 'string' && ['', 'balanced', 'developer', 'designer', 'minimal', 'study'].includes(extraSettings.onboardingPreset)) {
        allowed.onboardingPreset = extraSettings.onboardingPreset;
      }
    }
    const nextSettings = { ...settings, ...allowed };
    this.data.settings = nextSettings;
    this.data.panelShortcutVersion = version;
    const nextRecipes = Array.isArray(recipes) ? recipes.map(require('./recipes').cleanRecipe).filter(Boolean).slice(0, 50) : null;
    if (nextRecipes) this.data.recipes = nextRecipes;
    try { await this.save(); }
    catch (error) {
      if (this.data.panelBindings === next) this.data.panelBindings = previous;
      if (this.data.settings === nextSettings) this.data.settings = settings;
      if (nextRecipes && this.data.recipes === nextRecipes) this.data.recipes = previousRecipes;
      this.data.panelShortcutVersion = previousVersion;
      throw error;
    }
    return this.getPanelBindings();
    });
  }

  async mutateRecipes(updater) {
    return this._enqueueConfig(async () => {
      const prevRecipes = Array.isArray(this.data.recipes) ? this.data.recipes.slice() : [];
      const prevBindings = JSON.parse(JSON.stringify(this.data.panelBindings || {}));
      const result = updater(this.data.recipes || [], this.data.panelBindings || {});
      if (result && result.ok === false) return result;
      try {
        await this.save();
      } catch (error) {
        this.data.recipes = prevRecipes;
        this.data.panelBindings = prevBindings;
        throw error;
      }
      return result;
    });
  }

  /**
   * 更新暂存状态。items 缺省则保留当前列表；policy 缺省则保留当前策略。
   * @param {{items?: object[], policy?: 'copy'|'move'}} patch
   */
  async updateIsland(patch = {}) {
    const current = this.getIsland();
    const items = Array.isArray(patch.items) ? patch.items : current.items;
    let policy = current.policy;
    if (patch.policy === 'move' || patch.policy === 'copy') policy = patch.policy;
    this.data.island = cleanIsland({ items, policy });
    await this.save();
    return this.getIsland();
  }

  findItemByRecordId(recordId) {
    return this.data.items.find((item) => item.meta?.recordId === recordId) || null;
  }

  /* ---------- 速记（Quick Note） ---------- */

  /** 速记列表（按最近编辑排序，返回副本）。 */
  listNotes() {
    return this.data.notes.map((note) => ({ ...note, bounds: note.bounds ? { ...note.bounds } : null }));
  }

  getNote(id) {
    const note = this.data.notes.find((entry) => entry.id === id);
    return note ? { ...note, bounds: note.bounds ? { ...note.bounds } : null } : null;
  }

  /** 最近编辑过的一条速记：面板 N 键直接接着上次的写，不每次都新建。 */
  latestNote() {
    return this.listNotes().sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
  }

  createNote(input = {}, { taskId } = {}) {
    if (taskId && !this.getTask(taskId)) return null;
    const stamp = now();
    const note = cleanNote({
      id: input.id || makeId('note'),
      text: input.text || '',
      createdAt: input.createdAt || stamp,
      updatedAt: input.updatedAt || stamp,
      pinned: Boolean(input.pinned),
      bounds: input.bounds
    });
    if (!note) return null;
    note.title = note.text.trim() ? notesLib.noteTitle(note.text) : notesLib.TITLE_FALLBACK;
    this.data.notes.unshift(note);
    // Establish membership before applying the independent notes limit.
    if (taskId) this.addItemToTask(taskId, 'note:' + note.id);
    this.data.notes = this.capLooseNotes(this.data.notes);
    return this.getNote(note.id);
  }

  /** 改正文和可选标题，保留位置和置顶状态。 */
  updateNoteText(id, text, title, richText) {
    const index = this.data.notes.findIndex((entry) => entry.id === id);
    if (index < 0) return null;
    const current = this.data.notes[index];
    const next = notesLib.applyNoteText(current, text ?? current.text, now(), title);
    if (typeof richText === 'string' && richText.length <= notesLib.RICH_TEXT_LIMIT) next.richText = richText;
    else if (text != null && next.text !== current.text) delete next.richText;
    if (!next) return null;
    this.data.notes[index] = { ...next, pinned: this.data.notes[index].pinned, bounds: this.data.notes[index].bounds };
    return this.getNote(id);
  }

  /** 记住窗口位置；非法值直接忽略，不覆盖已有记忆。 */
  setNoteBounds(id, bounds) {
    const index = this.data.notes.findIndex((entry) => entry.id === id);
    if (index < 0) return null;
    const cleaned = notesLib.cleanBounds(bounds);
    if (!cleaned) return null;
    this.data.notes[index] = { ...this.data.notes[index], bounds: cleaned };
    return this.getNote(id);
  }

  /** 桌面钉住：置顶是窗口属性，这里只记状态，主进程据此设置 alwaysOnTop。 */
  toggleNotePin(id) {
    const index = this.data.notes.findIndex((entry) => entry.id === id);
    if (index < 0) return null;
    this.data.notes[index] = { ...this.data.notes[index], pinned: !this.data.notes[index].pinned, updatedAt: now() };
    return this.getNote(id);
  }

  deleteNote(id) {
    const index = this.data.notes.findIndex((entry) => entry.id === id);
    if (index < 0) return null;
    return this.data.notes.splice(index, 1)[0];
  }

  getCalendarSubs() {
    return (this.data.calendarSubs || []).map(sub => ({ ...sub }));
  }

  async saveCalendarSub(sub) {
    const clean = require('./calendar-sync').cleanSubscription(sub);
    if (!clean) return { ok: false, error: '请输入有效的 https:// 或 webcal:// 日历订阅地址' };
    if (!Array.isArray(this.data.calendarSubs)) this.data.calendarSubs = [];
    const idx = this.data.calendarSubs.findIndex(s => s.id === clean.id || s.url === clean.url);
    if (idx >= 0) {
      this.data.calendarSubs[idx] = { ...this.data.calendarSubs[idx], ...clean, id: this.data.calendarSubs[idx].id };
    } else {
      if (this.data.calendarSubs.length >= 20) {
        return { ok: false, error: '日历订阅数量已达上限（最多 20 个），请先退订旧订阅' };
      }
      this.data.calendarSubs = [clean, ...this.data.calendarSubs];
    }
    await this.save();
    return { ok: true, subs: this.getCalendarSubs() };
  }

  async updateCalendarSub(id, patch = {}) {
    if (!Array.isArray(this.data.calendarSubs)) return null;
    const idx = this.data.calendarSubs.findIndex(s => s.id === id);
    if (idx < 0) return null;
    const current = this.data.calendarSubs[idx];
    const next = require('./calendar-sync').cleanSubscription({ ...current, ...patch, id: current.id, url: current.url });
    if (!next) return null;
    this.data.calendarSubs[idx] = next;
    await this.save();
    return { ...next };
  }

  async removeCalendarSub(id) {
    if (!Array.isArray(this.data.calendarSubs)) return [];
    this.data.calendarSubs = this.data.calendarSubs.filter(s => s.id !== id);
    await this.save();
    return this.getCalendarSubs();
  }

  getCalendarBilling() {
    return (this.data.calendarBilling || []).map((item) => ({
      ...item,
      paidMonths: Array.isArray(item.paidMonths) ? item.paidMonths.slice() : []
    }));
  }

  async saveCalendarBillingItem(raw) {
    const billing = require('./calendar-billing');
    const clean = billing.cleanBillingItem(raw);
    if (!clean) return { ok: false, error: '请填写有效的订阅名称' };
    if (!Array.isArray(this.data.calendarBilling)) this.data.calendarBilling = [];
    const idx = this.data.calendarBilling.findIndex((item) => item.id === clean.id);
    if (idx >= 0) {
      const prev = this.data.calendarBilling[idx];
      this.data.calendarBilling[idx] = {
        ...prev,
        ...clean,
        id: prev.id,
        createdAt: prev.createdAt || clean.createdAt,
        updatedAt: Date.now()
      };
    } else {
      if (this.data.calendarBilling.length >= billing.MAX_BILLING_ITEMS) {
        return { ok: false, error: `订阅数量已达上限（最多 ${billing.MAX_BILLING_ITEMS} 项），请先清理旧订阅` };
      }
      this.data.calendarBilling = [clean, ...this.data.calendarBilling];
    }
    await this.save();
    return { ok: true, item: clean, items: this.getCalendarBilling() };
  }

  async removeCalendarBillingItem(id) {
    if (!Array.isArray(this.data.calendarBilling)) return [];
    this.data.calendarBilling = this.data.calendarBilling.filter((item) => item.id !== id);
    await this.save();
    return this.getCalendarBilling();
  }

  getCalendarQuotas() {
    return (this.data.calendarQuotas || []).map((acc) => ({
      ...acc,
      windows: Array.isArray(acc.windows) ? acc.windows.map((w) => ({ ...w })) : []
    }));
  }

  async saveCalendarQuotaAccount(raw) {
    const quota = require('./calendar-quota');
    const clean = quota.cleanQuotaAccount(raw);
    if (!clean) return { ok: false, error: '请填写有效的账号名称' };
    if (!Array.isArray(this.data.calendarQuotas)) this.data.calendarQuotas = [];
    const idx = this.data.calendarQuotas.findIndex((item) => item.id === clean.id);
    if (idx >= 0) {
      const prev = this.data.calendarQuotas[idx];
      this.data.calendarQuotas[idx] = {
        ...prev,
        ...clean,
        id: prev.id,
        createdAt: prev.createdAt || clean.createdAt,
        updatedAt: Date.now()
      };
    } else {
      if (this.data.calendarQuotas.length >= quota.MAX_QUOTA_ACCOUNTS) {
        return { ok: false, error: `额度账号数量已达上限（最多 ${quota.MAX_QUOTA_ACCOUNTS} 个）` };
      }
      this.data.calendarQuotas = [...this.data.calendarQuotas, clean];
    }
    await this.save();
    return { ok: true, account: clean, accounts: this.getCalendarQuotas() };
  }

  async removeCalendarQuotaAccount(id) {
    if (!Array.isArray(this.data.calendarQuotas)) return [];
    this.data.calendarQuotas = this.data.calendarQuotas.filter((item) => item.id !== id);
    await this.save();
    return this.getCalendarQuotas();
  }

  getLauncherLayout() { return this.data.launcherLayout; }
  needsLauncherSort() { return this.data.launcherLayout.length > 0 && !this.data.launcherLayoutVersion; }

  async setLauncherLayout(layout) {
    const previous = this.data.launcherLayout;
    const previousVersion = this.data.launcherLayoutVersion;
    this.data.launcherLayout = layout;
    this.data.launcherLayoutVersion = 1;
    try { await this.save(); }
    catch (error) {
      if (this.data.launcherLayout === layout) {
        this.data.launcherLayout = previous;
        this.data.launcherLayoutVersion = previousVersion;
      }
      throw error;
    }
  }

  getAppUsage() {
    return { ...(this.data.appUsage || {}) };
  }

  recordAppLaunch(filePath) {
    const key = textValue(filePath, 1024).trim().toLowerCase();
    if (!key) return null;
    if (!this.data.appUsage || typeof this.data.appUsage !== 'object') this.data.appUsage = {};
    const prev = this.data.appUsage[key] || { count: 0, lastUsed: 0 };
    const next = { count: Math.min(99999, (Number(prev.count) || 0) + 1), lastUsed: now() };
    this.data.appUsage[key] = next;
    const keys = Object.keys(this.data.appUsage);
    if (keys.length > 200) {
      keys.sort((a, b) => (this.data.appUsage[b]?.lastUsed || 0) - (this.data.appUsage[a]?.lastUsed || 0));
      for (const drop of keys.slice(200)) delete this.data.appUsage[drop];
    }
    return next;
  }
}

module.exports = { SuiraStore, makeId, DEFAULT_SETTINGS };
