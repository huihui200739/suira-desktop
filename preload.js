'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, callback) {
  const handler = (_event, value) => callback(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

/**
 * 从渲染进程的 File 对象取真实磁盘路径。
 * Electron 32 起 File.path 被移除，必须走 webUtils.getPathForFile；
 * 老版本回落到 file.path，取不到就返回空串（调用方负责过滤）。
 */
function pathForFile(file) {
  try {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      return webUtils.getPathForFile(file) || '';
    }
    return (file && file.path) || '';
  } catch {
    return '';
  }
}

contextBridge.exposeInMainWorld('suira', {
  license: {
    status: () => ipcRenderer.invoke('license:status'),
    verify: () => ipcRenderer.invoke('license:status', { verify: true }),
    consumeTrial: featureId => ipcRenderer.invoke('license:consume-trial', featureId),
    activate: licenseKey => ipcRenderer.invoke('license:activate', licenseKey),
    deactivate: () => ipcRenderer.invoke('license:deactivate'),
    openBuy: hintKey => ipcRenderer.invoke('license:open-buy', hintKey),
    promptPro: reason => ipcRenderer.invoke('license:prompt-pro', reason),
    onUpdated: callback => subscribe('license:updated', callback)
  },
  dates:{parse:text=>ipcRenderer.invoke('dates:parse',text)},
  relay:{onRequest:callback=>subscribe('relay:request',callback),reply:payload=>ipcRenderer.invoke('relay:reply',payload)},
  theme: { state: () => ipcRenderer.invoke('theme:state'), onChanged: callback => subscribe('theme:changed', callback) },
  material:{preferences:()=>ipcRenderer.invoke('material:preferences')},
  updates:{state:()=>ipcRenderer.invoke('updates:state'),check:()=>ipcRenderer.invoke('updates:check'),download:()=>ipcRenderer.invoke('updates:download'),install:()=>ipcRenderer.invoke('updates:install'),onState:callback=>subscribe('updates:state',callback)},
  window: {
    reset: () => ipcRenderer.invoke('window:reset'),
    pin: () => ipcRenderer.invoke('window:pin'),
    minimize: () => ipcRenderer.invoke('window:minimize'),
    maximize: () => ipcRenderer.invoke('window:maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    hide: () => ipcRenderer.invoke('window:hide'),
    isMaximized: () => ipcRenderer.invoke('window:is-maximized')
  },
  quick: {
    onSelection:callback=>subscribe('quick:selection',callback),
    background: () => ipcRenderer.invoke('quick:background'),
    presentation: () => ipcRenderer.invoke('quick:presentation'),
    setPresentation: (mode,options) => ipcRenderer.invoke('quick:presentation:set', mode,options),
    onPresentation: callback => subscribe('quick:presentation-changed', callback),
    hide: () => ipcRenderer.invoke('quick:hide'),
    show: () => ipcRenderer.invoke('quick:show'),
    toggle: () => ipcRenderer.invoke('quick:toggle'),
    capture: () => ipcRenderer.invoke('quick:capture'),
    openMain: (page) => ipcRenderer.invoke('quick:open-main', page),
    showMain: (page) => ipcRenderer.invoke('quick:show-main', page),
    openApp: (filePath) => ipcRenderer.invoke('quick:open-app', filePath),
    onShown: (callback) => subscribe('quick:shown', callback),
    onPrepare: callback => subscribe('quick:prepare', callback),
    prepared: token => ipcRenderer.send('quick:prepared', token),
    dragStart: () => ipcRenderer.send('quick:drag-start'),
    dragMove: () => ipcRenderer.send('quick:drag-move'),
    dragEnd: () => ipcRenderer.send('quick:drag-end'),
    resetPosition: () => ipcRenderer.send('quick:reset-position'),
    // 主进程轮换面板布局时下发目标模式（动作 / 应用 / 工具箱）
    onMode: (callback) => subscribe('quick:mode', callback),
    onPeek: (callback) => subscribe('quick:peek', callback)
  },
  onboarding: {
    presets: () => ipcRenderer.invoke('onboarding:presets'),
    apply: (payload) => ipcRenderer.invoke('onboarding:apply', payload),
    open: (options) => ipcRenderer.invoke('onboarding:open', options),
    close: (payload) => ipcRenderer.invoke('onboarding:close', payload)
  },
  lanTransfer: {
    start: () => ipcRenderer.invoke('lan:start'),
    stop: () => ipcRenderer.invoke('lan:stop'),
    status: () => ipcRenderer.invoke('lan:status'),
    open: (options) => ipcRenderer.invoke('lan:open', options),
    shareText: text => ipcRenderer.invoke('lan:share-text',text),
    shareClipboardImage: () => ipcRenderer.invoke('lan:share-clipboard-image'),
    pickFiles: () => ipcRenderer.invoke('lan:pick-files'),
    removeShared: (id) => ipcRenderer.invoke('lan:remove-shared', id),
    onStatus: (callback) => subscribe('lan:status', callback)
  },
  snippets: {
    list: () => ipcRenderer.invoke('snippets:list'),
    save: (snippet) => ipcRenderer.invoke('snippets:save', snippet),
    remove: (id) => ipcRenderer.invoke('snippets:remove', id),
    expand: (id) => ipcRenderer.invoke('snippets:expand', id)
  },
  scripts: {
    pick: () => ipcRenderer.invoke('scripts:pick'),
    run: (scriptPath) => ipcRenderer.invoke('scripts:run', { scriptPath })
  },
  windowSnap: {
    apply: (mode) => ipcRenderer.invoke('window:snap', { mode }),
    layout: (layoutId) => ipcRenderer.invoke('window:layout', { layoutId }),
    focusMode: () => ipcRenderer.invoke('window:focus-mode')
  },
  recorder: {
    access: () => ipcRenderer.invoke('recorder:access'),
    open: () => ipcRenderer.invoke('recorder:open'),
    sources: (screensOnly = false) => ipcRenderer.invoke('recorder:sources', screensOnly),
    directory: (pick = false) => ipcRenderer.invoke('recorder:directory', pick),
    setMode: (mode, options = {}) => ipcRenderer.invoke('recorder:set-mode', { mode, sourceBounds: options?.sourceBounds, hideIcons: options?.hideIcons === true }),
    onProgress: (callback) => subscribe('recorder:progress', callback),
    save: (payload) => ipcRenderer.invoke('recorder:save', payload),
    startHud: (options) => ipcRenderer.invoke('recorder:start-hud', options),
    stopHud: () => ipcRenderer.invoke('recorder:stop-hud'),
    onHudEvent: (callback) => subscribe('recorder:hud-event', callback)
  },
  stepshot: {
    open: () => ipcRenderer.invoke('stepshot:open'),
    state: () => ipcRenderer.invoke('stepshot:state'),
    start: () => ipcRenderer.invoke('stepshot:start'),
    stop: () => ipcRenderer.invoke('stepshot:stop'),
    updateStep: (payload) => ipcRenderer.invoke('stepshot:update-step', payload),
    deleteStep: (payload) => ipcRenderer.invoke('stepshot:delete-step', payload),
    restoreStep: () => ipcRenderer.invoke('stepshot:restore-step'),
    moveStep: (payload) => ipcRenderer.invoke('stepshot:move-step', payload),
    clear: () => ipcRenderer.invoke('stepshot:clear'),
    exportPdf: () => ipcRenderer.invoke('stepshot:pdf'),
    exportMarkdown: (payload) => ipcRenderer.invoke('stepshot:export-markdown', payload),
    openInMarkdown: (payload) => ipcRenderer.invoke('stepshot:open-in-markdown', payload),
    copyLongImage: (payload) => ipcRenderer.invoke('stepshot:copy-long-image', payload),
    exportLongImage: (payload) => ipcRenderer.invoke('stepshot:export-long-image', payload),
    onStep: (callback) => subscribe('stepshot:step', callback),
    onStatus: (callback) => subscribe('stepshot:status', callback),
    onError: (callback) => subscribe('stepshot:error', callback)
  },
  // 浮引岛：文件中转浮层。只传路径与元数据，文件本体不进渲染进程。
  collection: {
    control: (action,data) => ipcRenderer.invoke('collect:control',{action,data}),
    status: () => ipcRenderer.invoke('collect:status'),
    session: (id,minutes) => ipcRenderer.invoke('collect:session',{id,minutes}),
    clipboard: () => ipcRenderer.invoke('collect:clipboard'),
    drop: payload => ipcRenderer.invoke('collect:drop',payload),
    browser: command => ipcRenderer.invoke('collect:browser',command),
    onChanged: callback => subscribe('collect:changed',callback)
  },
  island: {
    getState: () => ipcRenderer.invoke('island:get-state'),
    addPaths: (paths) => ipcRenderer.invoke('island:add-paths', paths),
    pathForFile,
    removeItem: (id) => ipcRenderer.invoke('island:remove-item', id),
    clear: () => ipcRenderer.invoke('island:clear'),
    undo: () => ipcRenderer.invoke('island:undo'),
    setPolicy: (policy) => ipcRenderer.invoke('island:set-policy', policy),
    setExpanded: (expanded) => ipcRenderer.invoke('island:set-expanded', expanded),
    // 三态：sleep（隐形热区）/ rail（胶囊）/ sheet（暂存卡片）
    setMode: (mode) => ipcRenderer.invoke('island:set-mode', mode),
    // 交互心跳：渲染层还有动作时，把主进程「回休眠」的计时往后推
    ping: () => ipcRenderer.send('island:ping'),
    openItem: (id) => ipcRenderer.invoke('island:open-item', id),
    revealItem: (id) => ipcRenderer.invoke('island:reveal-item', id),
    startDrag: (id) => ipcRenderer.invoke('island:start-drag', id),
    startDragAll: ids => ipcRenderer.invoke('island:start-drag-all',ids),
    pickFiles: () => ipcRenderer.invoke('island:pick-files'),
    setPinned: (pinned) => ipcRenderer.invoke('island:set-pinned', Boolean(pinned)),
    packZip: ids => ipcRenderer.invoke('island:pack-zip',ids),
    stitchImages: ids => ipcRenderer.invoke('island:stitch-images',ids),
    toNote: ids => ipcRenderer.invoke('island:to-note',ids),
    toggle: () => ipcRenderer.invoke('island:toggle'),
    onState: (callback) => subscribe('island:state', callback),
    onExpanded: (callback) => subscribe('island:expanded', callback),
    onMode: (callback) => subscribe('island:mode', callback)
  },
  // 速记（Quick Note）：纯文本笔记，一条一个窗口，可钉在桌面
  notes: {
    list: () => ipcRenderer.invoke('notes:list'),
    get: (id) => ipcRenderer.invoke('notes:get', id),
    open: (id) => ipcRenderer.invoke('notes:open', id),
    openLatest: () => ipcRenderer.invoke('notes:open-latest'),
    create: () => ipcRenderer.invoke('notes:create'),
    update: (payload) => ipcRenderer.invoke('notes:update', payload),
    pickFile: () => ipcRenderer.invoke('notes:pick-file'),
    revealFile: (file) => ipcRenderer.invoke('notes:reveal-file', file),
    togglePin: (id) => ipcRenderer.invoke('notes:toggle-pin', id),
    remove: (id) => ipcRenderer.invoke('notes:delete', id),
    minimizeWindow: () => ipcRenderer.invoke('notes:minimize-window'),
    hideWindow: () => ipcRenderer.invoke('notes:hide-window'),
    onOpened: (callback) => subscribe('notes:opened', callback),
    onChanged: (callback) => subscribe('notes:changed', callback)
  },
  // 38 键动作面板：键位表与执行通道
  panel: {
    state: () => ipcRenderer.invoke('panel:state'),
    conflicts: () => ipcRenderer.invoke('panel:conflicts'),
    onChanged: (callback) => subscribe('panel:changed', callback),
    onResult: (callback) => subscribe('panel:result', callback),
    run: (actionId, options) => ipcRenderer.invoke('panel:run', actionId, options),
    // 自定义键位绑定：设置/清除（binding 传 null 表示清除）与选择本机目标
    setBinding: (payload) => ipcRenderer.invoke('panel:binding:set', payload),
    moveBinding: (payload) => ipcRenderer.invoke('panel:binding:move', payload),
    pickPath: (options) => ipcRenderer.invoke('panel:binding:pick', options),
    inspectDrop: (payload) => ipcRenderer.invoke('panel:binding:inspect-drop', payload),
    pathForFile: (file) => pathForFile(file),
    listFolders: (options) => ipcRenderer.invoke('panel:folders:list', options),
    resolveFolder: (target) => ipcRenderer.invoke('panel:folders:resolve', target),
    exportKeymap: () => ipcRenderer.invoke('panel:keymap:export'),
    importKeymap: () => ipcRenderer.invoke('panel:keymap:import'),
    copyPoster: (dataUrl) => ipcRenderer.invoke('panel:poster:copy', { dataUrl }),
    savePoster: (dataUrl) => ipcRenderer.invoke('panel:poster:save', { dataUrl })
  },
  // 应用面板：开始菜单应用目录（图标按需取，保证首帧快）
  apps: {
    search: (query, refresh = false) => ipcRenderer.invoke('apps:search', query, refresh),
    list: () => ipcRenderer.invoke('apps:list'),
    layout: () => ipcRenderer.invoke('apps:layout'),
    saveLayout: layout => ipcRenderer.invoke('apps:save-layout', layout),
    icons: (filePaths) => ipcRenderer.invoke('apps:icons', filePaths)
  },
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    openDataDir: () => ipcRenderer.invoke('app:open-data-dir'),
    openFontLicense: () => ipcRenderer.invoke('app:font-license'),
    restart: () => ipcRenderer.invoke('app:restart'),
    quit: () => ipcRenderer.invoke('app:quit'),
    feedback: () => ipcRenderer.invoke('app:feedback'),
    releases: () => ipcRenderer.invoke('app:releases'),
    onNavigate: (callback) => subscribe('app:navigate', callback),
    onToast: (callback) => subscribe('app:toast', callback)
  },
  capture: {
    start: (options) => ipcRenderer.invoke('capture:start', options),
    getData: () => ipcRenderer.invoke('capture:get-data'),
    setWatermark: mark => ipcRenderer.invoke('capture:watermark', mark),
    finish: (payload) => ipcRenderer.invoke('capture:finish', payload),
    reselect: () => ipcRenderer.invoke('capture:reselect'),
    scanQr: (dataUrl) => ipcRenderer.invoke('capture:scan-qr', dataUrl),
    qrAction: (action, text) => ipcRenderer.invoke('capture:qr-action', { action, text }),
    cancel: () => ipcRenderer.invoke('capture:cancel'),
    // 覆盖层是预热常驻窗口：每次唤起主进程发这个事件，渲染层 reset 后重新拉画面
    onShown: (callback) => subscribe('capture:shown', callback),
    // 覆盖层隐藏时主进程发这个事件：渲染层立刻丢掉整屏画面与 canvas 后备缓冲，
    // 别让一张 4K 截图在后台白占几十 MB
    onRelease: (callback) => subscribe('capture:release', callback)
  },
  imageEditor: {
    scanQr: (dataUrl) => ipcRenderer.invoke('capture:scan-qr', dataUrl),
    qrAction: (action, text) => ipcRenderer.invoke('capture:qr-action', { action, text }),
    open: options => ipcRenderer.invoke('image-editor:open', options),
    pathForFile,
    getData: () => ipcRenderer.invoke('image-editor:data'),
    setWatermark: mark => ipcRenderer.invoke('capture:watermark', mark),
    finish: payload => ipcRenderer.invoke('image-editor:finish', payload),
    cancel: () => ipcRenderer.invoke('image-editor:window', 'close'),
    window: command => ipcRenderer.invoke('image-editor:window', command),
    onShown: callback => subscribe('image-editor:changed', callback)
  },
  longCapture: {
    onPickerShown: callback => subscribe('long-picker:shown',callback),
    pickerReady: revision => ipcRenderer.invoke('long-picker:ready',revision),
    cancelPicker: () => ipcRenderer.invoke('long-picker:cancel'),
    start: selection => ipcRenderer.invoke('capture:start-long',selection),
    state: () => ipcRenderer.invoke('long-capture:state'),
    command: command => ipcRenderer.invoke('long-capture:command',command),
    toggleAutoScroll: () => ipcRenderer.invoke('longCapture:toggleAutoScroll'),
    onState: callback => subscribe('long-capture:state',callback),
    // 右下角预览窗：主进程只推缩略图与尺寸，渲染层不碰原始像素
    onPreview: callback => subscribe('long-capture:preview',callback)
  },
  // 剪贴板历史条（屏幕底部浮层）
  clipboardBar: {
    batch: payload => ipcRenderer.invoke('clipboard-bar:batch',payload),
    sourceIcons: names => ipcRenderer.invoke('clipboardbar:source-icons', names),
    show: () => ipcRenderer.invoke('clipboard-bar:show'),
    hide: () => ipcRenderer.invoke('clipboard-bar:hide'),
    setDraftState: dirty => ipcRenderer.invoke('clipboard-bar:draft-state', dirty),
    toggle: () => ipcRenderer.invoke('clipboard-bar:toggle'),
    setPinned: pinned => ipcRenderer.invoke('clipboard-bar:set-pinned', pinned),
    copyImages: ids => ipcRenderer.invoke('clipboard-bar:copy-images', ids),
    sendImages: ids => ipcRenderer.invoke('clipboard-bar:send-images', ids),
    copyText: text => ipcRenderer.invoke('clipboard-bar:copy-text', { text }),
    saveImage: id => ipcRenderer.invoke('clipboard-bar:save-image', id),
    openPreview: payload => ipcRenderer.invoke('clipboard-bar:open-preview', payload),
    onShown: (callback) => subscribe('clipboard-bar:shown', callback)
  },
  clipboardPreview: {
    getData: () => ipcRenderer.invoke('clipboard-preview:data'),
    navigate: delta => ipcRenderer.invoke('clipboard-preview:navigate', delta),
    close: expected => ipcRenderer.invoke('clipboard-preview:close', expected),
    move: point => ipcRenderer.send('clipboard-preview:move', point),
    startDrag: () => ipcRenderer.sendSync('clipboard-preview:drag-start'),
    endDrag: () => ipcRenderer.sendSync('clipboard-preview:drag-end'),
    onDragMoved: (callback) => subscribe('clipboard-preview:drag-moved', callback),
    onDragEnded: (callback) => subscribe('clipboard-preview:drag-ended', callback),
    resize: payload => ipcRenderer.invoke('clipboard-preview:resize', payload),
    showContextMenu: payload => ipcRenderer.invoke('clipboard-preview:context-menu', payload),
    onShown: (callback) => subscribe('clipboard-preview:shown', callback)
  },
  agents: {
    snapshot: options => ipcRenderer.invoke('agents:snapshot', options),
    watch: active => ipcRenderer.invoke('agents:watch', { active: Boolean(active) }),
    action: payload => ipcRenderer.invoke('agents:action', payload),
    updateSettings: patch => ipcRenderer.invoke('agents:settings:update', patch),
    onUpdated: callback => subscribe('agents:updated', callback)
  },
  content: {
    page: options => ipcRenderer.invoke('content:page',options),
    batch: options => ipcRenderer.invoke('content:batch',options),
    list: (options) => ipcRenderer.invoke('content:list', options),
    get: (id) => ipcRenderer.invoke('content:get', id),
    addText: (payload) => ipcRenderer.invoke('content:add-text', payload),
    remove: (id) => ipcRenderer.invoke('content:remove', id),
    undoRemove: token => ipcRenderer.invoke('content:undo-remove', token),
    togglePin: (id) => ipcRenderer.invoke('content:toggle-pin', id),
    setTags: (id, tags) => ipcRenderer.invoke('content:set-tags', { id, tags }),
    setImageNotes: (id, previous, notes) => ipcRenderer.invoke('content:set-image-notes', { id, previous, notes }),
    clearClipboard: () => ipcRenderer.invoke('content:clear-clipboard'),
    openOriginal: (id) => ipcRenderer.invoke('content:open-original', id),
    onChanged: (callback) => subscribe('content:changed', callback)
  },
  actions: {
    list: (itemId) => ipcRenderer.invoke('actions:list', itemId),
    run: (itemId, actionId) => ipcRenderer.invoke('actions:run', typeof itemId==='object'?{item:itemId,actionId}:{itemId,actionId})
  },
  colors:{pick:hex=>ipcRenderer.invoke('colors:pick',hex),list:()=>ipcRenderer.invoke('colors:list'),onChanged:callback=>subscribe('colors:changed',callback)},
  recipes: {
    catalog:()=>ipcRenderer.invoke('recipes:catalog'),
    save:recipe=>ipcRenderer.invoke('recipes:save',recipe),
    remove:id=>ipcRenderer.invoke('recipes:remove',id),
    list: (kind) => ipcRenderer.invoke('recipes:list', kind),
    run: (payload) => ipcRenderer.invoke('recipes:run', payload),
    preview: (payload) => ipcRenderer.invoke('recipes:preview', payload)
  },
  search: {
    openResult: id => ipcRenderer.invoke('search:open-result',id),
    execute:query=>ipcRenderer.invoke('search:execute',query),
    query: (query, options) => ipcRenderer.invoke('search:query', query, options)
  },
  returnTo: {
    target: () => ipcRenderer.invoke('return:target'),
    commit: (payload) => ipcRenderer.invoke('return:commit', payload)
  },
  shortcuts: {
    capture: active => ipcRenderer.invoke('shortcuts:capture', Boolean(active)),
    retry: () => ipcRenderer.invoke('shortcuts:retry'),
    check: () => ipcRenderer.invoke('shortcuts:check'),
    get: () => ipcRenderer.invoke('shortcuts:get'),
    set: (payload) => ipcRenderer.invoke('shortcuts:set', payload),
    restoreDefault: (payload) => ipcRenderer.invoke('shortcuts:restore-default', payload),
    clear: (payload) => ipcRenderer.invoke('shortcuts:clear', payload),
    onChanged: (callback) => subscribe('shortcuts:changed', callback)
  },
  // 翻译（图片取词翻译）：密钥只在主进程解密，渲染层只看到「是否已配置」
  models: {
    installMissing: () => ipcRenderer.invoke('models:install-missing'),
    cancelBatch: () => ipcRenderer.invoke('models:cancel-batch'),
    status: () => ipcRenderer.invoke('models:status'),
    importFolder: () => ipcRenderer.invoke('models:import'),
    install: id => ipcRenderer.invoke('models:install', id),
    cancel: id => ipcRenderer.invoke('models:cancel', id)
  },
  translate: {
    status: () => ipcRenderer.invoke('translate:status'),
    run: (payload) => ipcRenderer.invoke('translate:run', payload),
    test: () => ipcRenderer.invoke('translate:test'),
    onStatus: (callback) => subscribe('translate:status', callback)
  },
  voice: { open: () => ipcRenderer.invoke('voice:open') },
  ocr: {
    recognizeItem: (itemId, layout) => ipcRenderer.invoke('ocr:recognize-item', itemId, layout),
    redactBoxes: (dataUrl) => ipcRenderer.invoke('ocr:redact-boxes', { dataUrl }),
    extractTable: (payload) => ipcRenderer.invoke('ocr:extractTable', payload),
    onProgress: (callback) => subscribe('ocr:progress', callback)
  },
  ocrWindow: {
    open: (payload) => ipcRenderer.invoke('ocr-window:open', payload),
    getData: () => ipcRenderer.invoke('ocr-window:data'),
    onData: (callback) => subscribe('ocr-window:data', callback),
    setPinned: (pinned) => ipcRenderer.invoke('ocr-window:pin', Boolean(pinned)),
    copyText: (text) => ipcRenderer.invoke('ocr-window:copy-text', text),
    copyImage: (dataUrl) => ipcRenderer.invoke('ocr-window:copy-image', dataUrl),
    toShelf: (payload) => ipcRenderer.invoke('ocr-window:to-shelf', payload)
  },
  textTools: {
    open: payload => ipcRenderer.invoke('text-tools:open',payload),
    initial: () => ipcRenderer.invoke('text-tools:initial'),
    transform: (text,operation) => ipcRenderer.invoke('text-tools:transform',text,operation),
    configure: () => ipcRenderer.invoke('text-tools:configure'),
    capture: payload => ipcRenderer.invoke('text-tools:capture',payload),
    onInput: callback => subscribe('text-tools:input',callback)
  },
  workspace: {
    related: (id,open) => ipcRenderer.invoke('workspace:related',id,open),
    capture:payload=>ipcRenderer.invoke('workspace:capture',payload),
    activeDocument:id=>ipcRenderer.send('workspace:active-document',id),
    calendarDraft:()=>ipcRenderer.invoke('workspace:calendar-draft'),
    onCalendarDraft:callback=>subscribe('workspace:calendar-draft',callback),
    recent: (action,id) => ipcRenderer.invoke('workspace:recent',action,id),
    confirmClose: id => ipcRenderer.invoke('workspace:confirm-close',id),
    confirmCalendarClose: count => ipcRenderer.invoke('workspace:confirm-calendar-close',count),
    openedFile: () => ipcRenderer.invoke('workspace:opened-file'),
    saveFile: id => ipcRenderer.invoke('workspace:save-file',id),
    onFileOpened: callback => subscribe('workspace:file-opened',callback),
    clipboard: () => ipcRenderer.invoke('workspace:clipboard'),
    open: (type,id) => ipcRenderer.invoke('workspace:open',type,id),
    onClosing: callback => subscribe('workspace:closing',callback),
    closeReady: () => ipcRenderer.invoke('workspace:close-ready'),
    cancelClose: () => ipcRenderer.invoke('workspace:cancel-close'),
    calendarExport: () => ipcRenderer.invoke('workspace:calendar-export'),
    calendarImportIcs: () => ipcRenderer.invoke('workspace:calendar-import-ics'),
    calendarSubsList: () => ipcRenderer.invoke('workspace:calendar-subs-list'),
    calendarSubsAdd: (payload) => ipcRenderer.invoke('workspace:calendar-subs-add', payload),
    calendarSubsRemove: (id) => ipcRenderer.invoke('workspace:calendar-subs-remove', id),
    calendarSubsSync: (id) => ipcRenderer.invoke('workspace:calendar-subs-sync', id),
    calendarBillingList: () => ipcRenderer.invoke('workspace:calendar-billing-list'),
    calendarBillingSave: (payload) => ipcRenderer.invoke('workspace:calendar-billing-save', payload),
    calendarBillingRemove: (id) => ipcRenderer.invoke('workspace:calendar-billing-remove', id),
    calendarBillingParse: (text) => ipcRenderer.invoke('workspace:calendar-billing-parse', text),
    calendarBillingCapture: () => ipcRenderer.invoke('workspace:calendar-billing-capture'),
    calendarQuotaList: () => ipcRenderer.invoke('workspace:calendar-quota-list'),
    calendarQuotaSave: (payload) => ipcRenderer.invoke('workspace:calendar-quota-save', payload),
    calendarQuotaRemove: (id) => ipcRenderer.invoke('workspace:calendar-quota-remove', id),
    calendarQuotaParse: (text) => ipcRenderer.invoke('workspace:calendar-quota-parse', text),
    calendarQuotaCapture: () => ipcRenderer.invoke('workspace:calendar-quota-capture'),
    calendarGetWindowMode: () => ipcRenderer.invoke('workspace:calendar-window-mode-get'),
    calendarSetWindowMode: (mode) => ipcRenderer.invoke('workspace:calendar-window-mode', mode),
    previewImages: (id,references) => ipcRenderer.invoke('workspace:preview-images',id,references),
    openLink: url => ipcRenderer.invoke('workspace:open-link',url),
    list: type => ipcRenderer.invoke('workspace:list',type),
    save: (type,payload) => ipcRenderer.invoke('workspace:save',type,payload),
    remove: (type,id) => ipcRenderer.invoke('workspace:remove',type,id),
    import: () => ipcRenderer.invoke('workspace:import'),
    export: (id,format) => ipcRenderer.invoke('workspace:export',id,format),
    folders: () => ipcRenderer.invoke('workspace:folders'),
    createFolder: options => ipcRenderer.invoke('workspace:create-folder',options),
    openFolder: options => ipcRenderer.invoke('workspace:open-folder',options),
    unmountFolder: folder => ipcRenderer.invoke('workspace:unmount-folder',folder),
    createInFolder: payload => ipcRenderer.invoke('workspace:create-in-folder',payload),
    pasteImage: payload => ipcRenderer.invoke('workspace:paste-image',payload)
  },
  taskPicker: {
    list: () => ipcRenderer.invoke('task-picker:list'),
    select: choice => ipcRenderer.invoke('task-picker:select', choice)
  },
  tasks: {
    collect: payload => ipcRenderer.invoke('tasks:collect', payload),
    compose: payload => ipcRenderer.invoke('tasks:compose', payload),
    decorate: payload => ipcRenderer.invoke('tasks:decorate', payload),
    status: payload => ipcRenderer.invoke('tasks:status',payload),
    list: (options) => ipcRenderer.invoke('tasks:list', options),
    create: (title) => ipcRenderer.invoke('tasks:create', title),
    rename: (payload) => ipcRenderer.invoke('tasks:rename', payload),
    remove: (id) => ipcRenderer.invoke('tasks:delete', id),
    addItem: (payload) => ipcRenderer.invoke('tasks:add-item', payload),
    removeItem: (payload) => ipcRenderer.invoke('tasks:remove-item', payload),
    copyText: (taskId) => ipcRenderer.invoke('tasks:copy-text', taskId),
    export: (taskId) => ipcRenderer.invoke('tasks:export', taskId),
    captureContext: (taskId) => ipcRenderer.invoke('tasks:captureContext', taskId),
    suspendContext: (taskId) => ipcRenderer.invoke('tasks:suspendContext', taskId),
    restoreContext: (taskId, options) => ipcRenderer.invoke('tasks:restoreContext', { taskId, ...(options || {}) }),
    onChanged: (callback) => subscribe('tasks:changed', callback)
  },
  executions: {
    list: (limit) => ipcRenderer.invoke('executions:list', limit),
    // 处理轨迹里失败记录的重试：用同一条输入再执行一次原动作
    retry: (executionId) => ipcRenderer.invoke('executions:retry', executionId),
    onChanged: (callback) => subscribe('executions:changed', callback)
  },
  settings: {
    painted: () => ipcRenderer.send('settings:painted'),
    maintenance: (action,options) => ipcRenderer.invoke('library:maintenance',action,options),
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch) => ipcRenderer.invoke('settings:update', patch),
    pickImageDir: () => ipcRenderer.invoke('settings:pick-image-dir'),
    openImageDir: () => ipcRenderer.invoke('settings:open-image-dir'),
    onChanged: (callback) => subscribe('settings:changed', callback)
  }
});

// Frameless Windows surfaces use page-owned resize hit areas. Keeping the system
// thick frame would reintroduce its rectangular gray backdrop outside CSS corners.
window.addEventListener('DOMContentLoaded', () => {
  if(location.pathname.endsWith('/index.html') || location.pathname.endsWith('/ocr-window.html')){
    const update=state=>{document.documentElement.dataset.windowActive=String(Boolean(state.focused));document.documentElement.dataset.windowMaximized=String(Boolean(state.maximized));};
    ipcRenderer.on('window:state',(_event,state)=>update(state));
    ipcRenderer.invoke('window:state').then(update).catch(()=>{});
  }
  if (process.platform !== 'win32') return;
  const page = location.pathname.split('/').pop();
  const searchParams = new URLSearchParams(location.search);
  const isCompactEditor = page === 'overlay.html' && searchParams.get('mode') === 'image-editor' && searchParams.get('compact') === '1';
  if (!['index.html', 'notes.html', 'ocr-window.html'].includes(page) && !(page === 'overlay.html' && searchParams.get('mode') === 'image-editor' && !isCompactEditor)) return;
  const style = document.createElement('style');
  style.textContent = `.suira-resize{position:fixed;z-index:2147483647;-webkit-app-region:no-drag;touch-action:none}
  .suira-resize[data-edge=n],.suira-resize[data-edge=s]{left:24px;right:24px;height:6px;cursor:ns-resize}
  .suira-resize[data-edge=n]{top:0}.suira-resize[data-edge=s]{bottom:0}
  .suira-resize[data-edge=e],.suira-resize[data-edge=w]{top:24px;bottom:24px;width:6px;cursor:ew-resize}
  .suira-resize[data-edge=e]{right:0}.suira-resize[data-edge=w]{left:0}
  .suira-resize[data-edge=ne],.suira-resize[data-edge=nw],.suira-resize[data-edge=se],.suira-resize[data-edge=sw]{width:24px;height:24px}
  .suira-resize[data-edge=ne]{right:0;top:0;cursor:nesw-resize}.suira-resize[data-edge=nw]{left:0;top:0;cursor:nwse-resize}
  .suira-resize[data-edge=se]{right:0;bottom:0;cursor:nwse-resize}.suira-resize[data-edge=sw]{left:0;bottom:0;cursor:nesw-resize}`;
  document.head.appendChild(style);
  for (const edge of ['n','s','e','w','ne','nw','se','sw']) {
    const handle = document.createElement('div');
    handle.className = 'suira-resize'; handle.dataset.edge = edge; handle.setAttribute('aria-hidden', 'true');
    let dragging = false, moved = false, startX = 0, startY = 0, frame = 0;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault(); dragging = true; moved = false; startX = event.screenX; startY = event.screenY;
      handle.setPointerCapture(event.pointerId);
      ipcRenderer.send('window:resize-start', edge);
    });
    handle.addEventListener('pointermove', event => {
      if (!dragging) return;
      if (!moved && Math.abs(event.screenX - startX) < 2 && Math.abs(event.screenY - startY) < 2) return;
      moved = true;
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; if (dragging && moved) ipcRenderer.send('window:resize-step'); });
    });
    const finish = () => {
      if (!dragging) return;
      const didMove = moved;
      dragging = false; moved = false; cancelAnimationFrame(frame); frame = 0;
      if (didMove) ipcRenderer.send('window:resize-step');
      ipcRenderer.send('window:resize-end');
    };
    handle.addEventListener('pointerup', finish); handle.addEventListener('pointercancel', finish); handle.addEventListener('lostpointercapture', finish);
    document.body.appendChild(handle);
  }
});
