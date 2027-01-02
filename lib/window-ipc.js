'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const roleChannels = {
  main: `
    app:info app:open-data-dir app:font-license app:restart app:releases
    agents:snapshot agents:watch agents:action agents:settings:update
    updates:state updates:check updates:download library:maintenance settings:get settings:update settings:pick-image-dir settings:open-image-dir
    shortcuts:get shortcuts:capture shortcuts:check shortcuts:retry shortcuts:set shortcuts:restore-default shortcuts:clear panel:conflicts
    panel:state panel:conflicts panel:run panel:binding:set panel:binding:move panel:binding:pick panel:binding:inspect-drop panel:folders:list panel:folders:resolve apps:search apps:list apps:icons
    quick:show quick:toggle quick:show-main quick:presentation quick:presentation:set quick:capture
    capture:start image-editor:open clipboard-bar:show clipboard-bar:toggle island:toggle
    content:page content:batch content:list content:get content:add-text content:remove content:undo-remove content:toggle-pin content:set-tags content:set-image-notes content:open-original content:clear-clipboard
    actions:list actions:run colors:list colors:pick recipes:catalog recipes:save recipes:remove recipes:list recipes:run recipes:preview search:query search:execute
    onboarding:presets onboarding:apply
    lan:start lan:stop lan:status lan:open lan:share-clipboard-image lan:pick-files lan:remove-shared models:status models:import models:install models:cancel recorder:open
    snippets:list snippets:save snippets:remove snippets:expand scripts:pick scripts:run window:snap window:layout window:focus-mode
    notes:list notes:get notes:open notes:open-latest notes:create notes:update notes:pick-file notes:toggle-pin notes:delete
    tasks:collect tasks:compose tasks:decorate tasks:status tasks:list tasks:create tasks:rename tasks:delete tasks:add-item tasks:remove-item tasks:copy-text tasks:export
    executions:list executions:retry ocr:recognize-item return:target return:commit dates:parse
    text-tools:open text-tools:transform translate:status translate:run translate:test voice:open
    workspace:open workspace:list workspace:save workspace:remove workspace:calendar-export workspace:calendar-import-ics workspace:confirm-calendar-close
    workspace:calendar-subs-list workspace:calendar-subs-add workspace:calendar-subs-remove workspace:calendar-subs-sync
    workspace:calendar-billing-list workspace:calendar-billing-save workspace:calendar-billing-remove workspace:calendar-billing-parse workspace:calendar-billing-capture
    workspace:calendar-quota-list workspace:calendar-quota-save workspace:calendar-quota-remove workspace:calendar-quota-parse workspace:calendar-quota-capture
    workspace:calendar-window-mode workspace:calendar-window-mode-get
    workspace:confirm-close workspace:opened-file workspace:save-file workspace:preview-images workspace:open-link workspace:capture
    workspace:clipboard workspace:recent workspace:import workspace:export workspace:active-document workspace:calendar-draft
    workspace:folders workspace:create-folder workspace:open-folder workspace:unmount-folder workspace:create-in-folder workspace:paste-image relay:reply`,
  panel: `
    settings:get settings:update quick:background quick:presentation quick:presentation:set quick:prepared quick:hide
    quick:drag-start quick:drag-move quick:drag-end quick:reset-position
    quick:show quick:toggle quick:open-main quick:show-main quick:capture quick:open-app app:feedback app:quit app:restart app:releases
    updates:state updates:check updates:download updates:install apps:search apps:list apps:icons apps:layout apps:save-layout
    panel:state panel:conflicts panel:run panel:binding:set panel:binding:move panel:binding:pick panel:binding:inspect-drop panel:folders:list panel:folders:resolve clipboard-bar:show clipboard-bar:toggle island:toggle
    shortcuts:retry
    onboarding:presets onboarding:apply
    lan:start lan:stop lan:status lan:open snippets:list snippets:expand scripts:run window:snap window:layout window:focus-mode recorder:open
    content:list content:get content:add-text content:open-original actions:list actions:run recipes:list recipes:run
    search:open-result search:query search:execute translate:status translate:run workspace:open return:target return:commit`,
  calendar: `workspace:opened-file settings:get settings:update content:undo-remove workspace:list workspace:save workspace:remove workspace:confirm-calendar-close
    workspace:open-link workspace:calendar-export workspace:calendar-import-ics workspace:calendar-subs-list workspace:calendar-subs-add workspace:calendar-subs-remove workspace:calendar-subs-sync
    workspace:calendar-billing-list workspace:calendar-billing-save workspace:calendar-billing-remove workspace:calendar-billing-parse workspace:calendar-billing-capture
    workspace:calendar-quota-list workspace:calendar-quota-save workspace:calendar-quota-remove workspace:calendar-quota-parse workspace:calendar-quota-capture
    workspace:calendar-window-mode workspace:calendar-window-mode-get workspace:calendar-draft workspace:close-ready workspace:cancel-close relay:reply`,
  markdown: `settings:get settings:update workspace:list workspace:save workspace:remove content:undo-remove workspace:close-ready workspace:cancel-close
    workspace:confirm-close workspace:opened-file workspace:save-file workspace:preview-images workspace:open-link workspace:capture
    workspace:clipboard workspace:recent workspace:import workspace:export workspace:active-document
    workspace:folders workspace:create-folder workspace:open-folder workspace:unmount-folder workspace:create-in-folder workspace:paste-image relay:reply`,
  notes: `notes:list notes:get notes:open notes:create notes:update notes:pick-file notes:reveal-file notes:toggle-pin notes:delete
    notes:hide-window notes:minimize-window dates:parse actions:list actions:run workspace:save workspace:open workspace:open-link relay:reply`,
  clipboard: `clipboard-bar:batch clipboard-bar:hide clipboard-bar:draft-state clipboard-bar:set-pinned clipboard-bar:copy-images clipboard-bar:send-images clipboard-bar:copy-text clipboard-bar:save-image clipboard-bar:open-preview clipboardbar:source-icons
    content:list content:get content:add-text content:toggle-pin content:set-tags image-editor:open actions:list actions:run quick:show-main return:commit lan:open`,
  clipboardPreview: `clipboard-preview:data clipboard-preview:navigate clipboard-preview:close clipboard-preview:move clipboard-preview:drag-start clipboard-preview:drag-end clipboard-preview:resize clipboard-preview:context-menu clipboard-bar:save-image
    image-editor:open actions:list actions:run return:commit`,
  island: `island:get-state island:add-paths island:remove-item island:clear island:undo island:set-policy island:set-expanded
    island:set-mode island:ping island:open-item island:reveal-item island:start-drag island:start-drag-all island:pick-files island:set-pinned island:pack-zip island:stitch-images island:to-note`,
  stepshot: `stepshot:state stepshot:start stepshot:stop stepshot:update-step stepshot:delete-step stepshot:restore-step stepshot:move-step
    stepshot:clear stepshot:pdf stepshot:export-markdown stepshot:open-in-markdown stepshot:copy-long-image stepshot:export-long-image`,
  recorder: 'recorder:access recorder:directory recorder:sources recorder:set-mode recorder:save recorder:start-hud recorder:stop-hud',
  videoWorker: 'video:take video:update',
  voice: 'voice:status voice:ready voice:open-settings voice:prime voice:transcribe voice:close',
  toast: 'toast:action toast:dismiss toast:hover toast:drag',
  onboarding: 'onboarding:presets onboarding:apply onboarding:close settings:get settings:update models:status models:install-missing models:cancel-batch',
  pin: 'pin:data pin:copy pin:copy-data pin:save pin:save-data pin:clipboard-image pin:top pin:move pin:drag-start pin:drag-end pin:resize pin:menu-space pin:opacity pin:collapse pin:passthrough pin:ocr pin:translate pin:bounds pin:close actions:list actions:run',
  overlay: `capture:watermark capture:get-data capture:cancel capture:finish capture:reselect capture:start-long content:add-text actions:list actions:run ocr:redact-boxes
    colors:list colors:pick return:commit text-tools:configure translate:run translate:status`,
  editor: `capture:watermark image-editor:data image-editor:open image-editor:finish image-editor:window content:add-text actions:list actions:run ocr:redact-boxes
    colors:list colors:pick return:commit text-tools:configure translate:run translate:status`,
  text: `text-tools:initial text-tools:capture text-tools:transform text-tools:configure translate:status translate:run
    workspace:clipboard content:list content:add-text ocr:recognize-item return:commit actions:list actions:run`,
  picker: 'long-picker:ready long-picker:cancel capture:start-long',
  longCapture: 'long-capture:state long-capture:command longCapture:toggleAutoScroll',
  lanShare: 'lan:share-text lan:start lan:stop lan:status lan:open lan:share-clipboard-image lan:pick-files lan:remove-shared',
  collectionBar: 'collect:control collect:status collect:session',
  taskPicker: 'task-picker:list task-picker:select',
  ocrWindow: `ocr-window:data ocr-window:pin ocr-window:copy-text ocr-window:copy-image ocr-window:to-shelf
    ocr:extractTable translate:status translate:run`,
  settings: `
    settings:painted
    app:info app:open-data-dir app:font-license app:restart app:releases
    updates:state updates:check updates:download
    onboarding:presets onboarding:apply library:maintenance settings:get settings:update settings:pick-image-dir settings:open-image-dir
    shortcuts:get shortcuts:capture shortcuts:check shortcuts:retry shortcuts:set shortcuts:restore-default shortcuts:clear panel:conflicts
    colors:list colors:pick recipes:catalog recipes:save recipes:remove recipes:list recipes:preview
    lan:start lan:stop lan:status lan:open models:status models:import models:install models:cancel
    snippets:list snippets:save snippets:remove snippets:expand scripts:pick scripts:run window:snap window:layout window:focus-mode
    translate:status translate:test voice:open
    license:status license:activate license:deactivate license:open-buy license:consume-trial`,
  longOutline: '',
  longPreview: '',
  export: '',
  clipboardListener: ''
};

const pages = {
  main: 'index.html', settings: 'index.html?tool=settings', calendar: 'index.html?tool=calendar', markdown: 'index.html?tool=markdown', panel: 'quickpanel.html',
  notes: 'notes.html', clipboard: 'clipboardbar.html', clipboardPreview: 'clipboard-preview.html', island: 'island.html', voice: 'voice-input.html', pin: 'pin.html',
  overlay: 'overlay.html', editor: 'overlay.html?mode=image-editor', text: 'text-tools.html', picker: 'long-picker.html',
  longCapture: 'long-capture.html', longPreview: 'long-preview.html', longOutline: 'long-outline.html', export: 'export.html',
  recorder: 'recorder.html',
  videoWorker: 'video-worker.html',
  lanShare: 'lan-share.html',
  collectionBar: 'collection-bar.html',
  taskPicker: 'task-picker.html',
  ocrWindow: 'ocr-window.html',
  stepshot: 'stepshot.html',
  toast: 'toast-overlay.html',
  onboarding: 'onboarding.html',
  clipboardListener: ''
};

const policies = new Map(Object.entries(roleChannels).map(([role, channels]) => [role, new Set(channels.trim().split(/\s+/).filter(Boolean))]));
const optionalChannels = new Set();
function grant(roles, channels) {
  for (const role of roles) for (const channel of channels.split(' ')) policies.get(role).add(channel);
}
grant([...policies.keys()].filter(role => pages[role]), 'theme:initial theme:state');
grant(['main', 'settings', 'calendar', 'markdown', 'notes', 'editor', 'ocrWindow'], 'window:resize-start window:resize-step window:resize-end');
grant(['main', 'settings', 'calendar', 'markdown', 'text', 'recorder', 'ocrWindow'], 'window:minimize window:maximize window:close window:state window:is-maximized');
grant(['lanShare'], 'window:close');
grant(['main', 'settings', 'calendar', 'markdown'], 'window:pin window:reset');
grant(['panel', 'notes', 'clipboard', 'clipboardPreview', 'island', 'editor', 'text', 'calendar', 'markdown', 'main', 'settings', 'ocrWindow', 'onboarding'], 'material:preferences');
grant(['main', 'panel', 'settings'], 'onboarding:open');
grant(['panel', 'clipboard'], 'window:hide');

grant(['panel'], 'models:status');
grant(['main', 'panel', 'settings'], 'models:install-missing models:cancel-batch');
grant(['main', 'panel'], 'stepshot:open ocr:extractTable panel:keymap:export panel:keymap:import panel:poster:copy panel:poster:save');
grant(['markdown', 'notes'], 'workspace:related');
grant(['main','island'], 'collect:status');
grant(['island'], 'collect:drop');
grant(['main'], 'collect:session collect:clipboard collect:control');
grant(['main','settings'], 'collect:browser');
grant(['main'], 'tasks:captureContext tasks:suspendContext tasks:restoreContext');
grant(['panel'], 'tasks:restoreContext');
grant(['overlay', 'editor'], 'ocr:extractTable ocr-window:open ocr-window:copy-text');
grant(['overlay', 'editor'], 'capture:scan-qr capture:qr-action');
grant(['main', 'panel'], 'ocr-window:open');
grant(['panel', 'overlay', 'editor'], 'ocr-window:to-shelf');
grant(['main', 'panel'], 'license:status license:activate license:deactivate license:open-buy license:consume-trial');
grant(['main', 'panel', 'settings', 'overlay', 'editor', 'ocrWindow'], 'license:prompt-pro');

const appearance = ['theme', 'themeChosen'];
const panelSettings = new Set([...appearance, 'panelCompact', 'panelMaterial', 'panelGuideSeen', 'shortcutPriority']);
const onboardingSettings = new Set(['panelGuideSeen']);
const workspaceSettings = new Set(appearance);

function allowedPayload(role, channel, args) {
  if (channel === 'settings:update' && role !== 'main' && role !== 'settings') {
    const patch = args[0];
    if (role === 'calendar' && typeof patch?.calendarShowLunar === 'boolean' &&
        !Array.isArray(patch) && Object.hasOwn(patch, 'calendarShowLunar') && Object.keys(patch).length === 1) return true;
    const allowedKeys = role === 'panel' ? panelSettings : role === 'onboarding' ? onboardingSettings : workspaceSettings;
    return patch && typeof patch === 'object' && !Array.isArray(patch) &&
      Object.keys(patch).every(key => allowedKeys.has(key));
  }
  if (['calendar', 'markdown'].includes(role) && ['workspace:list', 'workspace:save', 'workspace:remove'].includes(channel)) {
    return args[0] === role;
  }
  if (role === 'notes' && channel === 'workspace:open-link') {
    const url = typeof args[0] === 'string' && URL.parse(args[0]);
    return !!url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  }
  if (role === 'notes' && ['workspace:save', 'workspace:open'].includes(channel)) {
    return args[0] === 'markdown';
  }
  if (role === 'panel' && channel === 'tasks:restoreContext') {
    const payload = args[0];
    if (payload && typeof payload === 'object' && payload.openReferences === true) return false;
  }
  return true;
}

function createWindowBoundary({ ipcMain, BrowserWindow, srcDir, defaultIcon = null, defaultAppDetails = null, applyNativeIcon = null, confirmDiscard = null, report = null }) {
  const identities = new WeakMap();
  const registered = new Set();
  const allowedChannels = new Set([...policies.values()].flatMap(set => [...set]));
  const requiredChannels = new Set([...allowedChannels].filter(channel => !optionalChannels.has(channel)));

  function create(role, options) {
    if (!Object.hasOwn(pages, role)) throw new Error(`Unknown window role: ${role}`);
    const [file, query = ''] = pages[role].split('?');
    const resolvedIcon = options?.icon || (typeof defaultIcon === 'function' ? defaultIcon() : defaultIcon) || undefined;
    const winOptions = resolvedIcon ? { ...options, icon: resolvedIcon } : options;
    const win = new BrowserWindow({ ...winOptions, webPreferences: {
      ...winOptions.webPreferences, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false
    } });
    if (process.platform === 'win32' && !winOptions.skipTaskbar) {
      const applyBranding = () => {
        if (win.isDestroyed?.()) return;
        if (resolvedIcon && typeof applyNativeIcon === 'function') {
          try { applyNativeIcon(win, resolvedIcon); } catch {}
        }
        const resolvedDetails = typeof defaultAppDetails === 'function' ? defaultAppDetails() : defaultAppDetails;
        if (resolvedDetails && typeof win.setAppDetails === 'function') {
          try { win.setAppDetails(resolvedDetails); } catch {}
        }
      };
      if (resolvedIcon && typeof win.setIcon === 'function') {
        try { win.setIcon(resolvedIcon); } catch {}
      }
      applyBranding();
      if (typeof win.on === 'function') {
        win.on('ready-to-show', applyBranding);
        win.on('show', applyBranding);
      }
    }
    // A dirty renderer vetoes beforeunload. Only the native window owner may override that veto.
    if (confirmDiscard && ['recorder', 'ocrWindow', 'text', 'stepshot', 'lanShare', 'taskPicker', 'clipboard'].includes(role)) {
      win.webContents.on('will-prevent-unload', event => {
        if (confirmDiscard(win, role)) event.preventDefault();
      });
    }
    identities.set(win.webContents, { role, url: pathToFileURL(path.join(srcDir, file)).href, query: new URLSearchParams(query) });
    return win;
  }

  function allowed(event, channel, args) {
    const identity = identities.get(event.sender);
    const frame = event.senderFrame;
    if (!identity || !frame || frame !== event.sender.mainFrame || !policies.get(identity.role).has(channel)) return false;
    try {
      const url = new URL(frame.url);
      if ([...identity.query].some(([key, value]) => url.searchParams.get(key) !== value)) return false;
      url.search = '';
      url.hash = '';
      return url.href === identity.url && allowedPayload(identity.role, channel, args);
    } catch { return false; }
  }

  function register(method, channel, handler, sync = false) {
    if (!allowedChannels.has(channel)) throw new Error(`Missing IPC policy for ${channel}`);
    registered.add(channel);
    function failed(error) {
      report?.('error',sync?'ipc-sync':method==='handle'?'ipc-request':'ipc-event',error);
      // Preserve rejection semantics for callers that expect a response.
      if(method==='handle'||!report) throw error;
    }
    function invoke(event,args) {
      try {
        const result=handler(event,...args);
        return result?.then ? Promise.resolve(result).catch(failed) : result;
      } catch(error) {return failed(error);}
    }
    ipcMain[method](channel, (event, ...args) => {
      if (sync) {
        let reply = null;
        try {
          if (allowed(event, channel, args)) reply = invoke(event,args) ?? null;
        } finally {
          event.returnValue = reply;
        }
        return;
      }
      if (allowed(event, channel, args)) return invoke(event,args);
      if (method === 'handle') return { ok: false, code: 'IPC_FORBIDDEN', error: '此窗口不能执行该操作' };
    });
  }

  return {
    create,
    roleOf: (sender) => identities.get(sender)?.role || '',
    handle: (channel, handler) => register('handle', channel, handler),
    handleSync: (channel, handler) => register('on', channel, handler, true),
    on: (channel, handler) => register('on', channel, handler),
    assertCoverage() {
      for (const channel of requiredChannels) if (!registered.has(channel)) throw new Error(`Unused IPC policy for ${channel}`);
    }
  };
}

function blockNavigation(contents) {
  const deny = event => event.preventDefault();
  contents.on('will-navigate', deny);
  contents.on('will-frame-navigate', deny);
  contents.on('will-redirect', deny);
  contents.on('will-attach-webview', deny);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

module.exports = { createWindowBoundary, blockNavigation };
