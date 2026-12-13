'use strict';

(() => {
  if (window.suira) return;
  const webview = window.chrome?.webview;
  if (!webview || (window.top && window.top !== window)) return;

  const pending = new Map();
  const subscriptions = new Map();
  const droppedFiles = new Map();
  const defaultTimeoutMs = 60_000;
  let nextId = 0;
  let nextFileId = 0;

  function forgetRequest(id) {
    const request = pending.get(id);
    if (request) {
      pending.delete(id);
      clearTimeout(request.timer);
    }
    return request;
  }

  function invoke(channel, ...args) {
    return request(channel, args);
  }

  function request(channel, args, files) {
    const id = ++nextId;
    const configuredTimeout = window.__SUIRA_BRIDGE_TIMEOUT_MS__;
    const timeoutMs = Number.isInteger(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 2_147_483_647
      ? configuredTimeout : defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        forgetRequest(id);
        const error = new Error(`IPC request timed out after ${timeoutMs} ms (${channel})`);
        error.code = 'IPC_TIMEOUT';
        reject(error);
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        const packet = { type: 'invoke', id, channel, args };
        if (files) webview.postMessageWithAdditionalObjects(packet, files);
        else webview.postMessage(packet);
      } catch (error) {
        forgetRequest(id);
        reject(error);
      }
    });
  }

  function send(channel, ...args) {
    webview.postMessage({ type: 'send', channel, args });
  }

  // Pointer handlers consume these results before deciding whether to capture the pointer.
  // The optional native host object returns a JSON-encoded result for these channels.
  function invokeSync(channel, fallback) {
    try {
      const native = webview.hostObjects?.sync?.suira;
      if (native) return JSON.parse(native.invokeSync(channel));
    } catch {
      // A host without native dragging can use the page's pointer-based dragging.
    }
    return fallback;
  }

  function on(channel, listener) {
    let listeners = subscriptions.get(channel);
    if (!listeners) subscriptions.set(channel, listeners = new Set());
    const entry = { listener };
    listeners.add(entry);
    return () => {
      if (!listeners.delete(entry)) return;
      if (listeners.size === 0) subscriptions.delete(channel);
    };
  }

  function subscribe(channel, callback) {
    return on(channel, value => callback(value));
  }

  function reportListenerError(channel, error) {
    console.error(`Error in IPC listener for ${channel}`, error);
  }

  webview.addEventListener('message', ({ data }) => {
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { return; }
    }
    if (data?.type === 'reply' && Number.isSafeInteger(data.id) && typeof data.ok === 'boolean') {
      const request = forgetRequest(data.id);
      if (!request) return;
      if (data.ok) {
        request.resolve(data.result);
      } else {
        const error = new Error(data.error?.message ?? 'IPC request failed');
        if (data.error?.code !== undefined) error.code = data.error.code;
        request.reject(error);
      }
    }
    if (data?.type === 'event' && typeof data.channel === 'string' && Array.isArray(data.args)) {
      const listeners = subscriptions.get(data.channel);
      if (!listeners) return;
      for (const entry of [...listeners]) {
        if (!listeners.has(entry)) continue;
        try {
          Promise.resolve(entry.listener(...data.args)).catch(error => reportListenerError(data.channel, error));
        } catch (error) {
          reportListenerError(data.channel, error);
        }
      }
    }
  });

  function pathForFile(file) {
    try { return file?.path || ''; } catch { return ''; }
  }

  function pathForIslandFile(file) {
    const path = pathForFile(file);
    if (path || !window.File || !(file instanceof window.File)
      || typeof webview.postMessageWithAdditionalObjects !== 'function') return path;

    // island.js immediately passes the returned value to addPaths in its drop handler.
    // Keep the actual DOM File until it can be sent as an ICoreWebView2File.
    const token = `\0suira-file:${++nextFileId}`;
    droppedFiles.set(token, file);
    queueMicrotask(() => droppedFiles.delete(token));
    return token;
  }

  function addIslandPaths(paths) {
    if (!Array.isArray(paths) || !droppedFiles.size) return invoke('island:add-paths', paths);
    const files = [];
    const forwarded = paths.map(path => {
      const file = droppedFiles.get(path);
      if (!file) return path;
      files.push(file);
      return null;
    });
    // The host fills each null path in order from the accompanying native File objects.
    return request('island:add-paths', [forwarded], files.length ? files : undefined);
  }

  // WebView2 messages carry JSON. Preserve PCM bytes that JSON otherwise drops from an ArrayBuffer.
  function pcmForMessage(pcm) {
    if (ArrayBuffer.isView(pcm)) return Array.from(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    if (pcm instanceof ArrayBuffer) return Array.from(new Uint8Array(pcm));
    return pcm;
  }

  function freezeApi(api) {
    for (const value of Object.values(api)) {
      if (value && typeof value === 'object') freezeApi(value);
    }
    return Object.freeze(api);
  }

  function expose(name, api) {
    Object.defineProperty(window, name, { value: freezeApi(api), enumerable: true });
  }

  const page = window.location?.pathname?.split('/').pop();

  const suiraApi = {
    license: {
      status: () => invoke('license:status'),
      verify: () => invoke('license:status', { verify: true }),
      consumeTrial: featureId => invoke('license:consume-trial', featureId),
      activate: licenseKey => invoke('license:activate', licenseKey),
      deactivate: () => invoke('license:deactivate'),
      openBuy: hintKey => invoke('license:open-buy', hintKey),
      onUpdated: callback => subscribe('license:updated', callback)
    },
    dates: { parse: text => invoke('dates:parse', text) },
    relay: {
      onRequest: callback => subscribe('relay:request', callback),
      reply: payload => invoke('relay:reply', payload)
    },
    theme: { state: () => invoke('theme:state'), onChanged: callback => subscribe('theme:changed', callback) },
    material: { preferences: () => invoke('material:preferences') },
    updates: {
      state: () => invoke('updates:state'),
      check: () => invoke('updates:check'),
      download: () => invoke('updates:download'),
      install: () => invoke('updates:install'),
      onState: callback => subscribe('updates:state', callback)
    },
    window: {
      reset: () => invoke('window:reset'),
      pin: () => invoke('window:pin'),
      minimize: () => invoke('window:minimize'),
      maximize: () => invoke('window:maximize'),
      close: () => invoke('window:close'),
      hide: () => invoke('window:hide'),
      isMaximized: () => invoke('window:is-maximized')
    },
    quick: {
      onSelection: callback => subscribe('quick:selection', callback),
      background: () => invoke('quick:background'),
      presentation: () => invoke('quick:presentation'),
      setPresentation: (mode, options) => invoke('quick:presentation:set', mode, options),
      onPresentation: callback => subscribe('quick:presentation-changed', callback),
      hide: () => invoke('quick:hide'),
      show: () => invoke('quick:show'),
      toggle: () => invoke('quick:toggle'),
      capture: () => invoke('quick:capture'),
      openMain: (page) => invoke('quick:open-main', page),
      showMain: (page) => invoke('quick:show-main', page),
      openApp: (filePath) => invoke('quick:open-app', filePath),
      onShown: (callback) => subscribe('quick:shown', callback),
      onPrepare: callback => subscribe('quick:prepare', callback),
      prepared: token => send('quick:prepared', token),
      dragStart: () => send('quick:drag-start'),
      dragMove: () => send('quick:drag-move'),
      dragEnd: () => send('quick:drag-end'),
      resetPosition: () => send('quick:reset-position'),
      onMode: (callback) => subscribe('quick:mode', callback),
      onPeek: (callback) => subscribe('quick:peek', callback)
    },
    onboarding: {
      presets: () => invoke('onboarding:presets'),
      apply: (payload) => invoke('onboarding:apply', payload)
    },
    lanTransfer: {
      start: () => invoke('lan:start'),
      stop: () => invoke('lan:stop'),
      status: () => invoke('lan:status'),
      open: (options) => invoke('lan:open', options),
      shareClipboardImage: () => invoke('lan:share-clipboard-image'),
      pickFiles: () => invoke('lan:pick-files'),
      removeShared: (id) => invoke('lan:remove-shared', id),
      onStatus: (callback) => subscribe('lan:status', callback)
    },
    snippets: {
      list: () => invoke('snippets:list'),
      save: (snippet) => invoke('snippets:save', snippet),
      remove: (id) => invoke('snippets:remove', id),
      expand: (id) => invoke('snippets:expand', id)
    },
    scripts: {
      pick: () => invoke('scripts:pick'),
      run: (scriptPath) => invoke('scripts:run', { scriptPath })
    },
    windowSnap: {
      apply: (mode) => invoke('window:snap', { mode }),
      layout: (layoutId) => invoke('window:layout', { layoutId }),
      focusMode: () => invoke('window:focus-mode')
    },
    recorder: {
      open: () => invoke('recorder:open'),
      sources: () => invoke('recorder:sources'),
      save: (payload) => invoke('recorder:save', payload),
      startHud: (options) => invoke('recorder:start-hud', options),
      stopHud: () => invoke('recorder:stop-hud'),
      onHudEvent: (callback) => subscribe('recorder:hud-event', callback)
    },
    stepshot: {
      open: () => invoke('stepshot:open'),
      state: () => invoke('stepshot:state'),
      start: () => invoke('stepshot:start'),
      stop: () => invoke('stepshot:stop'),
      updateStep: (payload) => invoke('stepshot:update-step', payload),
      deleteStep: (payload) => invoke('stepshot:delete-step', payload),
      moveStep: (payload) => invoke('stepshot:move-step', payload),
      clear: () => invoke('stepshot:clear'),
      exportMarkdown: (payload) => invoke('stepshot:export-markdown', payload),
      openInMarkdown: (payload) => invoke('stepshot:open-in-markdown', payload),
      copyLongImage: (payload) => invoke('stepshot:copy-long-image', payload),
      exportLongImage: (payload) => invoke('stepshot:export-long-image', payload),
      onStep: (callback) => subscribe('stepshot:step', callback),
      onStatus: (callback) => subscribe('stepshot:status', callback),
      onError: (callback) => subscribe('stepshot:error', callback)
    },
    island: {
      getState: () => invoke('island:get-state'),
      addPaths: addIslandPaths,
      pathForFile: pathForIslandFile,
      removeItem: (id) => invoke('island:remove-item', id),
      clear: () => invoke('island:clear'),
      undo: () => invoke('island:undo'),
      setPolicy: (policy) => invoke('island:set-policy', policy),
      setExpanded: (expanded) => invoke('island:set-expanded', expanded),
      setMode: (mode) => invoke('island:set-mode', mode),
      ping: () => send('island:ping'),
      openItem: (id) => invoke('island:open-item', id),
      revealItem: (id) => invoke('island:reveal-item', id),
      startDrag: (id) => invoke('island:start-drag', id),
      startDragAll: () => invoke('island:start-drag-all'),
      pickFiles: () => invoke('island:pick-files'),
      setPinned: (pinned) => invoke('island:set-pinned', Boolean(pinned)),
      packZip: () => invoke('island:pack-zip'),
      stitchImages: () => invoke('island:stitch-images'),
      toNote: () => invoke('island:to-note'),
      toggle: () => invoke('island:toggle'),
      onState: (callback) => subscribe('island:state', callback),
      onExpanded: (callback) => subscribe('island:expanded', callback),
      onMode: (callback) => subscribe('island:mode', callback)
    },
    notes: {
      list: () => invoke('notes:list'),
      get: (id) => invoke('notes:get', id),
      open: (id) => invoke('notes:open', id),
      openLatest: () => invoke('notes:open-latest'),
      create: () => invoke('notes:create'),
      update: (payload) => invoke('notes:update', payload),
      pickFile: () => invoke('notes:pick-file'),
      revealFile: (file) => invoke('notes:reveal-file', file),
      togglePin: (id) => invoke('notes:toggle-pin', id),
      remove: (id) => invoke('notes:delete', id),
      minimizeWindow: () => invoke('notes:minimize-window'),
      hideWindow: () => invoke('notes:hide-window'),
      onOpened: (callback) => subscribe('notes:opened', callback),
      onChanged: (callback) => subscribe('notes:changed', callback)
    },
    panel: {
      state: () => invoke('panel:state'),
      onChanged: (callback) => subscribe('panel:changed', callback),
      onResult: (callback) => subscribe('panel:result', callback),
      run: (actionId, options) => invoke('panel:run', actionId, options),
      setBinding: (payload) => invoke('panel:binding:set', payload),
      moveBinding: (payload) => invoke('panel:binding:move', payload),
      pickPath: (options) => invoke('panel:binding:pick', options),
      listFolders: (options) => invoke('panel:folders:list', options),
      resolveFolder: (target) => invoke('panel:folders:resolve', target),
      exportKeymap: () => invoke('panel:keymap:export'),
      importKeymap: () => invoke('panel:keymap:import'),
      copyPoster: (dataUrl) => invoke('panel:poster:copy', { dataUrl }),
      savePoster: (dataUrl) => invoke('panel:poster:save', { dataUrl })
    },
    apps: {
      search: (query, refresh = false) => invoke('apps:search', query, refresh),
      list: () => invoke('apps:list'),
      icons: (filePaths) => invoke('apps:icons', filePaths)
    },
    app: {
      info: () => invoke('app:info'),
      openDataDir: () => invoke('app:open-data-dir'),
      openFontLicense: () => invoke('app:font-license'),
      restart: () => invoke('app:restart'),
      quit: () => invoke('app:quit'),
      releases: () => invoke('app:releases'),
      onNavigate: (callback) => subscribe('app:navigate', callback),
      onToast: (callback) => subscribe('app:toast', callback)
    },
    capture: {
      start: (options) => invoke('capture:start', options),
      getData: () => invoke('capture:get-data'),
      finish: (payload) => invoke('capture:finish', payload),
      reselect: () => invoke('capture:reselect'),
      scanQr: (dataUrl) => invoke('capture:scan-qr', dataUrl),
      qrAction: (action, text) => invoke('capture:qr-action', { action, text }),
      cancel: () => invoke('capture:cancel'),
      onShown: (callback) => subscribe('capture:shown', callback),
      onRelease: (callback) => subscribe('capture:release', callback)
    },
    imageEditor: {
      scanQr: (dataUrl) => invoke('capture:scan-qr', dataUrl),
      qrAction: (action, text) => invoke('capture:qr-action', { action, text }),
      open: options => invoke('image-editor:open', options),
      pathForFile,
      getData: () => invoke('image-editor:data'),
      finish: payload => invoke('image-editor:finish', payload),
      cancel: () => invoke('image-editor:window', 'close'),
      window: command => invoke('image-editor:window', command),
      onShown: callback => subscribe('image-editor:changed', callback)
    },
    longCapture: {
      onPickerShown: callback => subscribe('long-picker:shown',callback),
      pickerReady: revision => invoke('long-picker:ready',revision),
      cancelPicker: () => invoke('long-picker:cancel'),
      start: selection => invoke('capture:start-long',selection),
      state: () => invoke('long-capture:state'),
      command: command => invoke('long-capture:command',command),
      toggleAutoScroll: () => invoke('longCapture:toggleAutoScroll'),
      onState: callback => subscribe('long-capture:state',callback),
      onPreview: callback => subscribe('long-capture:preview',callback)
    },
    clipboardBar: {
      sourceIcons: names => invoke('clipboardbar:source-icons', names),
      show: () => invoke('clipboard-bar:show'),
      hide: () => invoke('clipboard-bar:hide'),
      toggle: () => invoke('clipboard-bar:toggle'),
      setPinned: pinned => invoke('clipboard-bar:set-pinned', pinned),
      copyImages: ids => invoke('clipboard-bar:copy-images', ids),
      copyText: text => invoke('clipboard-bar:copy-text', { text }),
      saveImage: id => invoke('clipboard-bar:save-image', id),
      openPreview: payload => invoke('clipboard-bar:open-preview', payload),
      onShown: (callback) => subscribe('clipboard-bar:shown', callback)
    },
    clipboardPreview: {
      getData: () => invoke('clipboard-preview:data'),
      navigate: delta => invoke('clipboard-preview:navigate', delta),
      close: () => invoke('clipboard-preview:close'),
      move: point => send('clipboard-preview:move', point),
      startDrag: () => invokeSync('clipboard-preview:drag-start', false),
      endDrag: () => invokeSync('clipboard-preview:drag-end', false),
      onDragMoved: (callback) => subscribe('clipboard-preview:drag-moved', callback),
      onDragEnded: (callback) => subscribe('clipboard-preview:drag-ended', callback),
      resize: payload => invoke('clipboard-preview:resize', payload),
      showContextMenu: payload => invoke('clipboard-preview:context-menu', payload),
      onShown: (callback) => subscribe('clipboard-preview:shown', callback)
    },
    content: {
      list: (options) => invoke('content:list', options),
      get: (id) => invoke('content:get', id),
      addText: (payload) => invoke('content:add-text', payload),
      remove: (id) => invoke('content:remove', id),
      undoRemove: token => invoke('content:undo-remove', token),
      togglePin: (id) => invoke('content:toggle-pin', id),
      setTags: (id, tags) => invoke('content:set-tags', { id, tags }),
      clearClipboard: () => invoke('content:clear-clipboard'),
      openOriginal: (id) => invoke('content:open-original', id),
      onChanged: (callback) => subscribe('content:changed', callback)
    },
    actions: {
      list: (itemId) => invoke('actions:list', itemId),
      run: (itemId, actionId) => invoke('actions:run', typeof itemId === 'object' ? { item: itemId, actionId } : { itemId, actionId })
    },
    colors: {
      pick: hex => invoke('colors:pick', hex),
      list: () => invoke('colors:list'),
      onChanged: callback => subscribe('colors:changed', callback)
    },
    recipes: {
      catalog: () => invoke('recipes:catalog'),
      save: recipe => invoke('recipes:save', recipe),
      remove: id => invoke('recipes:remove', id),
      list: (kind) => invoke('recipes:list', kind),
      run: (payload) => invoke('recipes:run', payload),
      preview: (payload) => invoke('recipes:preview', payload)
    },
    search: {
      execute: query => invoke('search:execute', query),
      query: (query, options) => invoke('search:query', query, options)
    },
    returnTo: {
      target: () => invoke('return:target'),
      commit: (payload) => invoke('return:commit', payload)
    },
    shortcuts: {
      capture: active => invoke('shortcuts:capture', Boolean(active)),
      retry: () => invoke('shortcuts:retry'),
      check: () => invoke('shortcuts:check'),
      get: () => invoke('shortcuts:get'),
      set: (payload) => invoke('shortcuts:set', payload),
      restoreDefault: (payload) => invoke('shortcuts:restore-default', payload),
      clear: (payload) => invoke('shortcuts:clear', payload),
      onChanged: (callback) => subscribe('shortcuts:changed', callback)
    },
    translate: {
      models: () => invoke('translate:models'),
      detectLocal: () => invoke('translate:detect-local'),
      status: () => invoke('translate:status'),
      run: (payload) => invoke('translate:run', payload),
      test: () => invoke('translate:test'),
      onStatus: (callback) => subscribe('translate:status', callback)
    },
    voice: { open: () => invoke('voice:open') },
    ocr: {
      recognizeItem: (itemId) => invoke('ocr:recognize-item', itemId),
      redactBoxes: (dataUrl) => invoke('ocr:redact-boxes', { dataUrl }),
      extractTable: (payload) => invoke('ocr:extractTable', payload),
      onProgress: (callback) => subscribe('ocr:progress', callback)
    },
    ocrWindow: {
      open: (payload) => invoke('ocr-window:open', payload),
      getData: () => invoke('ocr-window:data'),
      onData: (callback) => subscribe('ocr-window:data', callback),
      setPinned: (pinned) => invoke('ocr-window:pin', Boolean(pinned)),
      copyText: (text) => invoke('ocr-window:copy-text', text),
      copyImage: (dataUrl) => invoke('ocr-window:copy-image', dataUrl),
      toShelf: (payload) => invoke('ocr-window:to-shelf', payload)
    },
    textTools: {
      open: payload => invoke('text-tools:open',payload),
      initial: () => invoke('text-tools:initial'),
      transform: (text,operation) => invoke('text-tools:transform',text,operation),
      configure: () => invoke('text-tools:configure'),
      capture: payload => invoke('text-tools:capture',payload),
      onInput: callback => subscribe('text-tools:input',callback),
      onConfigure: callback => subscribe('settings:translation',callback)
    },
    workspace: {
      capture: payload => invoke('workspace:capture', payload),
      activeDocument: id => send('workspace:active-document', id),
      calendarDraft: () => invoke('workspace:calendar-draft'),
      onCalendarDraft: callback => subscribe('workspace:calendar-draft', callback),
      recent: (action,id) => invoke('workspace:recent',action,id),
      confirmClose: id => invoke('workspace:confirm-close',id),
      confirmCalendarClose: count => invoke('workspace:confirm-calendar-close',count),
      openedFile: () => invoke('workspace:opened-file'),
      saveFile: id => invoke('workspace:save-file',id),
      onFileOpened: callback => subscribe('workspace:file-opened',callback),
      clipboard: () => invoke('workspace:clipboard'),
      open: type => invoke('workspace:open',type),
      onClosing: callback => subscribe('workspace:closing',callback),
      closeReady: () => invoke('workspace:close-ready'),
      cancelClose: () => invoke('workspace:cancel-close'),
      calendarExport: () => invoke('workspace:calendar-export'),
      calendarImportIcs: () => invoke('workspace:calendar-import-ics'),
      calendarSubsList: () => invoke('workspace:calendar-subs-list'),
      calendarSubsAdd: (payload) => invoke('workspace:calendar-subs-add', payload),
      calendarSubsRemove: (id) => invoke('workspace:calendar-subs-remove', id),
      calendarSubsSync: (id) => invoke('workspace:calendar-subs-sync', id),
      previewImages: (id,references) => invoke('workspace:preview-images',id,references),
      openLink: url => invoke('workspace:open-link',url),
      list: type => invoke('workspace:list',type),
      save: (type,payload) => invoke('workspace:save',type,payload),
      remove: (type,id) => invoke('workspace:remove',type,id),
      import: () => invoke('workspace:import'),
      export: (id,format) => invoke('workspace:export',id,format),
      folders: () => invoke('workspace:folders'),
      openFolder: options => invoke('workspace:open-folder',options),
      unmountFolder: folder => invoke('workspace:unmount-folder',folder),
      createInFolder: payload => invoke('workspace:create-in-folder',payload),
      pasteImage: payload => invoke('workspace:paste-image',payload)
    },
    tasks: {
      status: payload => invoke('tasks:status',payload),
      list: (options) => invoke('tasks:list', options),
      create: (title) => invoke('tasks:create', title),
      rename: (payload) => invoke('tasks:rename', payload),
      remove: (id) => invoke('tasks:delete', id),
      addItem: (payload) => invoke('tasks:add-item', payload),
      removeItem: (payload) => invoke('tasks:remove-item', payload),
      copyText: (taskId) => invoke('tasks:copy-text', taskId),
      export: (taskId) => invoke('tasks:export', taskId),
      captureContext: (taskId) => invoke('tasks:captureContext', taskId),
      suspendContext: (taskId) => invoke('tasks:suspendContext', taskId),
      restoreContext: (taskId, options) => invoke('tasks:restoreContext', { taskId, ...(options || {}) }),
      onChanged: (callback) => subscribe('tasks:changed', callback)
    },
    executions: {
      list: (limit) => invoke('executions:list', limit),
      retry: (executionId) => invoke('executions:retry', executionId),
      onChanged: (callback) => subscribe('executions:changed', callback)
    },
    settings: {
      get: () => invoke('settings:get'),
      update: (patch) => invoke('settings:update', patch),
      pickImageDir: () => invoke('settings:pick-image-dir'),
      openImageDir: () => invoke('settings:open-image-dir'),
      onChanged: (callback) => subscribe('settings:changed', callback)
    }
  };

  if (page === 'popup-panel.html' || page === 'popup-clipboard.html') {
    suiraApi.popup = {
      search: query => invoke('popup:search', query),
      execute: (kind, id) => invoke('popup:execute', kind, id),
      onShown: callback => subscribe('popup:shown', callback),
      hide: () => invoke('window:hide')
    };
  }

  expose('suira', suiraApi);

  if (page === 'pin.html') {
    expose('pinApi', {
      actions: {
        list: item => invoke('actions:list', item),
        run: (item, actionId) => invoke('actions:run', typeof item === 'object' ? { item, actionId } : { itemId: item, actionId })
      },
      getData: () => invoke('pin:data'),
      copy: () => invoke('pin:copy'),
      copyImageData: (dataUrl) => invoke('pin:copy-data', { dataUrl }),
      save: () => invoke('pin:save'),
      saveImageData: (dataUrl) => invoke('pin:save-data', { dataUrl }),
      readClipboardImage: () => invoke('pin:clipboard-image'),
      toggleTop: () => invoke('pin:top'),
      move: point => send('pin:move', point),
      startDrag: () => invokeSync('pin:drag-start', false),
      endDrag: () => invokeSync('pin:drag-end', false),
      onDragMoved: callback => on('pin:drag-moved', () => callback()),
      onDragEnded: callback => on('pin:drag-ended', moved => callback(Boolean(moved))),
      resize: (width, height) => send('pin:resize', { width, height }),
      setOpacity: (value) => send('pin:opacity', value),
      collapse: (collapsed) => send('pin:collapse', Boolean(collapsed)),
      setPassthrough: (enabled, options) => invoke('pin:passthrough', { enabled: Boolean(enabled), hoverUnlock: Boolean(options?.hoverUnlock) }),
      onPassthrough: callback => on('pin:passthrough-changed', enabled => callback(Boolean(enabled))),
      ocrRegion: (dataUrl, options) => invoke('pin:ocr', { dataUrl, noCopy: Boolean(options?.noCopy) }),
      translate: (text, target) => invoke('pin:translate', { text, target }),
      bounds: () => invokeSync('pin:bounds', null),
      close: () => send('pin:close')
    });
  } else if (page === 'toast-overlay.html') {
    expose('toastApi', {
      onShow: callback => subscribe('toast:show', callback),
      trigger: (id, actionId) => invoke('toast:action', { id, actionId }),
      dismiss: (id) => send('toast:dismiss', { id }),
      startDrag: (id) => send('toast:drag', { id }),
      setHover: (id, hovering) => send('toast:hover', { id, hovering: Boolean(hovering) })
    });
  } else if (page === 'voice-input.html') {
    expose('suiraVoice', {
      status: () => invoke('voice:status'),
      onStop: callback => on('voice:stop', () => callback()),
      transcribe: pcm => invoke('voice:transcribe', { pcm: pcmForMessage(pcm) }),
      close: () => invoke('voice:close'),
      openSettings: () => invoke('voice:open-settings')
    });
  }

  expose('__suiraBridge', { runtime: 'webview2', version: 1, pendingCount: () => pending.size });

  const document = window.document;
  if (!document) return;

  // Apply the host snapshot synchronously, as lib/theme-preload.js does under Electron.
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let theme;

  function paintTheme() {
    const root = document.documentElement;
    if (!root) return;
    root.dataset.theme = theme?.preset || 'mist';
    root.dataset.accentSource = theme?.accentSource || 'preset';
    if (!theme) return;

    root.dataset.themeForcedSolid = String(theme.forcedSolid);
    root.dataset.glassMode = page === 'quickpanel.html' && !theme.forcedSolid ? theme.material : 'solid';
    const scales = theme.palette?.[media.matches ? 'dark' : 'light'];
    const accentFromCss = root.dataset.theme === 'mist' && root.dataset.accentSource === 'preset'
      && (root.classList.contains('workbench') || root.classList.contains('tool-window'));
    const validColor = color => typeof color === 'string' && /^#[\da-f]{6}$/i.test(color);
    for (const name of ['slate', 'accent']) {
      for (let index = 0; index < 12; index++) {
        const property = `--${name}-${index + 1}`;
        const color = scales?.[name]?.[index];
        if ((name !== 'accent' || !accentFromCss) && validColor(color)) root.style.setProperty(property, color);
        else root.style.removeProperty(property);
      }
    }
    const accent = scales?.accent?.[8];
    if (!accentFromCss && validColor(accent)) {
      const [red, green, blue] = [1, 3, 5].map(offset => {
        const channel = parseInt(accent.slice(offset, offset + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      const onAccent = '#' + (1.05 / (luminance + 0.05) >= (luminance + 0.05) / 0.05 ? 'ff' : '00').repeat(3);
      root.style.setProperty('--on-accent', onAccent);
    } else {
      root.style.removeProperty('--on-accent');
    }
    root.dataset.themeRevision = String(theme.revision);
  }

  function acceptTheme(value) {
    if (!Number.isFinite(value?.revision) || value.revision < (theme?.revision ?? -1)) return;
    theme = value;
    paintTheme();
  }

  subscribe('theme:changed', acceptTheme);
  acceptTheme(window.__SUIRA_INITIAL_THEME__);
  if (!theme) paintTheme();
  if (!document.documentElement) {
    const observer = new window.MutationObserver(() => {
      if (!document.documentElement) return;
      paintTheme();
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  }
  media.addEventListener('change', paintTheme);
  document.addEventListener('readystatechange', paintTheme, { once: true });
  document.addEventListener('DOMContentLoaded', paintTheme, { once: true });

  function updateWindowState(state) {
    const root = document.documentElement;
    if (!root || !state) return;
    root.dataset.windowActive = String(Boolean(state.focused));
    root.dataset.windowMaximized = String(Boolean(state.maximized));
  }

  // Frameless Windows surfaces use page-owned resize hit areas. Keeping the system
  // thick frame would reintroduce its rectangular gray backdrop outside CSS corners.
  window.addEventListener('DOMContentLoaded', () => {
    if (page === 'index.html') {
      subscribe('window:state', updateWindowState);
      invoke('window:state').then(updateWindowState).catch(() => {});
    }
    const nonDragSelector = 'button, a, input, select, textarea, [role="button"], .window-actions, .sidebar-toggle, .titlebar-center, .tool-top-actions, .suira-resize';
    const isTitlebarDragTarget = (target) => {
      if (!target || typeof target.closest !== 'function') return false;
      const bar = target.closest('.titlebar');
      if (!bar) return false;
      return !target.closest(nonDragSelector);
    };
    document.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || event.detail !== 1) return;
      if (!isTitlebarDragTarget(event.target)) return;
      send('window:start-drag');
    }, true);
    document.addEventListener('dblclick', (event) => {
      if (event.button !== 0) return;
      if (!isTitlebarDragTarget(event.target)) return;
      invoke('window:maximize').catch(() => {});
    }, true);
    const searchParams = new URLSearchParams(window.location?.search);
    const isFullEditor = page === 'overlay.html' && searchParams.get('mode') === 'image-editor' && searchParams.get('compact') !== '1';
    if (!isFullEditor && !['index.html', 'notes.html', 'ocr-window.html'].includes(page)) return;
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
      handle.className = 'suira-resize';
      handle.dataset.edge = edge;
      handle.setAttribute('aria-hidden', 'true');
      let dragging = false;
      let moved = false;
      let startX = 0;
      let startY = 0;
      let frame = 0;
      handle.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        event.preventDefault();
        dragging = true;
        moved = false;
        startX = event.screenX;
        startY = event.screenY;
        handle.setPointerCapture(event.pointerId);
        send('window:resize-start', edge);
      });
      handle.addEventListener('pointermove', event => {
        if (!dragging) return;
        if (!moved && Math.abs(event.screenX - startX) < 2 && Math.abs(event.screenY - startY) < 2) return;
        moved = true;
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (dragging && moved) send('window:resize-step');
        });
      });
      const finish = () => {
        if (!dragging) return;
        const didMove = moved;
        dragging = false;
        moved = false;
        cancelAnimationFrame(frame);
        frame = 0;
        if (didMove) send('window:resize-step');
        send('window:resize-end');
      };
      for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        handle.addEventListener(event, finish);
      }
      document.body.appendChild(handle);
    }
  });
})();
