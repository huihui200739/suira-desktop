'use strict';

const electron = require('electron');

/*
 * 环境自检：ELECTRON_RUN_AS_NODE 会让 Electron 以纯 Node 模式启动。
 * 此时 require('electron') 返回的只是一个路径字符串，解构出来的 app 是 undefined，
 * 后面会在 app.setName() 处抛出难以理解的
 *   TypeError: Cannot read properties of undefined (reading 'setName')
 * 直接给出一句能看懂的说明，并告诉用户怎么修。
 */
if (!electron || typeof electron !== 'object' || !electron.app) {
  const reason = process.env.ELECTRON_RUN_AS_NODE
    ? '检测到环境变量 ELECTRON_RUN_AS_NODE 已设置，Electron 会以纯 Node 模式运行，无法创建窗口。'
    : '未能加载 Electron 运行时。';
  console.error([
    '',
    '随序启动失败：' + reason,
    '',
    '修复方式（在当前终端执行后重试）：',
    '  PowerShell:  Remove-Item Env:\\ELECTRON_RUN_AS_NODE',
    '  CMD:         set ELECTRON_RUN_AS_NODE=',
    '',
    '然后重新运行：npm start',
    ''
  ].join('\n'));
  process.exit(1);
}

const {
  app, BrowserWindow, ipcMain, screen, desktopCapturer, clipboard,
  nativeImage, ClipboardItem, globalShortcut, Tray, Menu, shell, dialog, nativeTheme, systemPreferences, session, safeStorage, Notification
} = electron;
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { createWindowBoundary, blockNavigation } = require('./lib/window-ipc');
const licenseService = require('./lib/license-service');
const { registerTaskIpc } = require('./lib/task-ipc');
const { registerClipboardPreviewIpc } = require('./lib/clipboard-preview-ipc');
const { registerWorkspaceFileIpc } = require('./lib/workspace-file-ipc');
const { registerContentIpc } = require('./lib/content-ipc');
const { registerTranslationIpc } = require('./lib/translation-ipc');
const { createRemovalUndo } = require('./lib/removal-undo');
const { createQuitCoordinator } = require('./lib/quit-coordinator');
const { flushRendererDrafts, runRendererScript } = require('./lib/renderer-flush');
const { recordDiagnostic } = require('./lib/diagnostic-log');
const windowIpc = createWindowBoundary({
  report: (...args)=>reportDiagnostic(...args),
  confirmDiscard(win, role) {
    const content = { recorder: '本次录制', ocrWindow: '文字修改', text: '原文或结果修改', stepshot: '步骤说明',
      clipboard: '剪贴板修改', lanShare: '互传草稿', taskPicker: '任务备注' }[role];
    const discard = dialog.showMessageBoxSync(win, {
      type: 'warning', message: '丢弃未保存的' + content + '？',
      detail: '关闭后将无法恢复。', buttons: ['返回', '丢弃并关闭'], defaultId: 0, cancelId: 0
    }) === 1;
    if (!discard) isQuitting = false;
    return discard;
  },
  ipcMain, BrowserWindow, srcDir: path.join(__dirname, 'src'),
  defaultIcon: () => appWindowIcon(),
  defaultAppDetails: () => appWindowDetails(),
  applyNativeIcon: (win, ico) => panelNative?.applyWindowIcon?.(win, ico)
});
const os = require('node:os');
const crypto = require('node:crypto');
const { createWindowMaterial, shouldEnableBlur,supportsSystemGlass } = require('./lib/window-material');
const SYSTEM_GLASS=supportsSystemGlass();
const windowMaterial = createWindowMaterial();
const {installFramelessMaximize}=require('./lib/frameless-maximize');
let recoveryCenter, desktopSession, stopEnvironment;
const { supportsDesktopUpdates, createDesktopUpdate } = require('./lib/desktop-update');
let updateController;
let nextUpdateCheck = 0;
let updateCheckInterval = null;
function scheduleUpdateCheck(delayMs = 2500) {
  if (!supportsDesktopUpdates(app) || Date.now() < nextUpdateCheck) return;
  const currentPhase = updateController?.snapshot?.().phase;
  if (['checking', 'available', 'downloading', 'ready', 'preparing', 'installing'].includes(currentPhase)) return;
  nextUpdateCheck = Date.now() + 30 * 60000;
  setTimeout(() => {
    if (isQuitting) return;
    updates().check().then(state => {
      if (state.phase === 'error') nextUpdateCheck = Date.now() + 10 * 60000;
    }).catch(error => reportDiagnostic('warn', 'update-check', error));
  }, delayMs).unref();
}
function startBackgroundUpdateChecks() {
  if (!supportsDesktopUpdates(app) || updateCheckInterval) return;
  scheduleUpdateCheck(12000);
  updateCheckInterval = setInterval(() => {
    if (!isQuitting) scheduleUpdateCheck(0);
  }, 30 * 60000);
  updateCheckInterval.unref();
}
let updateInstallPrepared=false;
function updates(){
  return updateController??=createDesktopUpdate({
    app,workspaces:workspaceWindows,recovery:recoveryCenter,broadcast,report:reportDiagnostic,
    windows:()=>[mainWindow,...workspaceWindows.values(),...noteDomain.activeWindows()],
    busy:()=>captureBusy||longCapture||isQuitting,
    flush:flushRendererDrafts,flushNotes,
    async calendarPending(){
      const calendar=workspaceWindows.get('calendar');
      return calendar&&!calendar.isDestroyed()&&(await runRendererScript(calendar, 'window.WorkspaceUI?.calendarBlocksUpdate()')||calendarDrafts.has(calendar.webContents.id));
    },
    setPrepared:value=>{isQuitting=value;updateInstallPrepared=value;}
  });
}
const { pathToFileURL, fileURLToPath } = require('node:url');
const { createPinWindows } = require('./lib/pin-windows');
const { createToastWindowController } = require('./lib/toast-window');
const { createOnboardingWindowController } = require('./lib/onboarding-window');
const { makeId } = require('./lib/store');
const { createAgentRadarService } = require('./lib/agent-radar');
const { registerAgentRadarIpc } = require('./lib/agent-radar-ipc');
const { createManagedImages, migrateManagedImages, resolveStorageDirectory, verifyWritableDirectory } = require('./lib/managed-images');
const { OcrService, validatePngBuffer } = require('./lib/ocr');
const { languages, createLocalTasks, createMeteredWriter } = require('./lib/offline-tasks');
const { createModelPacks } = require('./lib/offline-packs');
const { createVoiceWindow } = require('./lib/voice-window');
const { createActionRegistry, mergeLines, cleanText } = require('./lib/actions');
const { RECIPES, getRecipe, listRecipes, runRecipe } = require('./lib/recipes');
const { libraryPinyinMatches, searchCandidates, searchAppCandidates, COMMANDS } = require('./lib/search');
const { shouldExcludeCapture, summarizeLargeText } = require('./lib/clipboard-guard');
const { captureTarget, validateTarget, decideCommit, normalizeHwnd, ClipboardWriteLedger } = require('./lib/return-target');
const { AppIndex, sortAppsByUsage, validateLauncherLayout, isLowPrioritySystemApp } = require('./lib/app-index');
const { findNextUpcomingEvent } = require('./lib/ics-parser');
const { detectContextScene } = require('./lib/context-row');
const { runScriptCommand, snapForegroundWindow, applyWorkspaceLayout, toggleFocusMode } = require('./lib/snippets-scripts');
const { SnippetExpanderService } = require('./lib/snippet-expander');
const { registerRecorderIpc } = require('./lib/recorder-ipc');
const { registerStepShotIpc } = require('./lib/stepshot-ipc');
const { registerOcrWindowIpc } = require('./lib/ocr-window-ipc');
const { createTaskSnapshotService } = require('./lib/task-snapshot');
const { exportKeymapPackage, readKeymapPackage, mergeImportedKeymap } = require('./lib/keymap-share');
const { createAppLauncher } = require('./lib/app-launcher');
const { createAppIconLoader, extractResourceBatch } = require('./lib/app-icons');
const { createClipboardImageLoader } = require('./lib/clipboard-image-cache');
const { createAltPeekController } = require('./lib/alt-peek-controller');
const { createIconDiskCache } = require('./lib/icon-disk-cache');
const { captureNative, captureWindowsNative, nativeDesktopTiles, normalizeSnapRects } = require('./lib/native-capture');
const nativeCaptureV2 = require('./lib/native-capture-v2');
const { ForegroundProbe } = require('./lib/foreground-probe');
const { DEFAULT_BINDINGS, DEFAULT_MOMENTARY_BINDINGS, ShortcutManager, normalizeAccelerator, validateMomentaryAccelerator, momentaryConflict } = require('./lib/shortcuts');
const { DEDICATED_LABELS, diagnoseShortcutConflicts } = require('./lib/shortcut-conflicts');
const { KeyVault, decryptItem } = require('./lib/crypto-store');
const { unionBounds, maxScaleFactor, tileLayout, sameCaptureLayout, sanitizeWindowBounds, QUICK_PANEL_SIZE, quickPanelBounds,
  clampQuickPosition, clipboardShelfBounds, computeClipboardPreviewBounds, roundedWindowShape } = require('./lib/display-geometry');
const { InputInjector } = require('./lib/input-injector');
const {clipboardTarget,currentPasteTarget}=require('./lib/clipboard-session');
const { keyLayout, TOOLBOX_TOOLS, PANEL_ACTIONS, DEFAULT_KEY_BINDINGS, KEY_ROWS, normalizeKey, implementedPanelActions } = require('./lib/keybindings');
const { createPanelActions } = require('./lib/panel-actions');
// 38 键面板的自定义键位绑定：清洗与换位是纯模型，主进程只负责落盘与执行
const { assignPanelBinding, movePanelBinding, effectiveBinding, quicklinkVariables, resolveQuicklinkUrl, parseInternetShortcutUrl, classifyDroppedTarget } = require('./lib/panel-bindings');
const { buildBindingDialogOptions, resolveExistingDirectory, listBindableFolders } = require('./lib/panel-folder-picker');
const { upgradeCollectionKeys, singleVoiceKey, releaseVoiceSlot, PANEL_SHORTCUT_ACTIONS, actionKey, acceleratorKey, alignPanelShortcuts, shortcutPatchForPanel, clearShortcutPanelAction, migrateLegacyPanelBindings, panelGlobalBindings, panelShortcutName, panelAccelerator } = require('./lib/panel-shortcuts');
// 第三批：按住型唤起用常驻 PowerShell 助手拿「松开」事件；浮引岛纯模型负责暂存语义
const { KeyWatchProbe, ALT_PEEK_VK_CODES, ALT_PEEK_EXCLUDE_VK_CODES } = require('./lib/key-watch');
const { appNativeHost } = require('./lib/native-hosts');
const islandModel = require('./lib/island-model');
// 第三批第 4 项：速记的纯模型（标题推导 / 容量 / 位置校验）
const { summarizeNotes } = require('./lib/notes');
const { createNoteWindows } = require('./lib/note-windows');
const imageEditor = require('./lib/image-editor');
const {shortcutAdapter,shortcutReport}=require('./lib/shortcut-policy');
const {markdownPaths,createMarkdownFiles}=require('./lib/markdown-files');
const { EDGES: WINDOW_EDGES, resizeBounds, fitWorkArea, clipToWorkAreas } = require('./lib/window-resize');
const {LongCaptureSession,toggleAutoScroll,sameSource:sameLongCaptureSource}=require('./lib/long-capture-session');
const {AutoWheelScroller}=require('./lib/wheel-scroller');
const {RegionCapture}=require('./lib/region-capture');
const {longCaptureTarget,settledFirstFrame,sourceProbePoint}=require('./lib/long-capture-start');
const {
  contains, receiverBounds, receiverDisplay, readyReceiverDisplay,
  shouldArmReceiver, edgeWindowShape, IslandPointerProbe
} = require('./lib/island-wake');
// 核心框架：剪贴板捕获（文件引用/去重比较）的纯模型，便于单元测试
const clipboardCapture = require('./lib/clipboard-capture');
const { createClipboardHistory } = require('./lib/clipboard-history');
const {
  createAutoLaunchController,
  createAutoLaunchCoordinator,
  readWindowsLoginItem,
  writeWindowsRunValue,
  deleteWindowsRunValue,
  deleteWindowsStartupApproval,
  restoreWindowsLoginItem
} = require('./lib/auto-launch');
const { execFile } = require('node:child_process');
let autoLaunch = null;
function getAutoLaunch() {
  if (!autoLaunch) {
    autoLaunch = createAutoLaunchController({
      app,
      appRoot: __dirname,
      appId: APP_ID,
      readNamedEntry: process.platform === 'win32' ? readWindowsLoginItem : null,
      writeRunValue: process.platform === 'win32' ? writeWindowsRunValue : null,
      deleteRunValue: process.platform === 'win32' ? deleteWindowsRunValue : null,
      deleteStartupApproval: process.platform === 'win32' ? deleteWindowsStartupApproval : null,
      restoreWinEntry: process.platform === 'win32' ? restoreWindowsLoginItem : null
    });
  }
  return autoLaunch;
}
const autoLaunchCoordinator = createAutoLaunchCoordinator({
  getAutoLaunch,
  getStore: () => store,
  getPublicSettings: () => publicSettings(),
  broadcast: (channel, payload) => broadcast(channel, payload),
  refreshTrayMenu: () => refreshTrayMenu(),
  onSyncError: (message) => {
    console.warn('[suira] auto-launch sync failed:', message);
    toastToUser(`开机自启同步失败：${message}`, 'error');
    if (!process.argv.includes('--diag') && Notification?.isSupported?.()) {
      try {
        const note = new Notification({ title: '随序开机自启同步失败', body: message });
        note.on('click', () => showMain('settings'));
        note.show();
      } catch {}
    }
  }
});

const APP_NAME = '随序 SUIRA';
const IS_PREVIEW_MODE = Boolean(!app?.isPackaged && (process.argv.includes('--preview') || process.env.SUIRA_PREVIEW === '1'));
const PREVIEW_WITH_HOTKEYS = process.argv.includes('--with-hotkeys');
const HOT_RELOAD_ENABLED = Boolean(!app?.isPackaged && (IS_PREVIEW_MODE || process.argv.includes('--hot-reload')));
let devHotReloader = null;
const APP_ID = app && app.isPackaged ? 'com.suira.desktop' : 'com.suira.desktop.dev';
const MAIN_WIDTH = 1180;
const MAIN_HEIGHT = 820;
// 38 键面板需要装下 12/10/9/7 四行键位 + 搜索条 + 底部提示。
// 尺寸含 12px 阴影留白：卡片本体 720×620，窗口多留一圈，阴影才不会被裁掉变平。
const QUICK_WIDTH = QUICK_PANEL_SIZE.width;
const QUICK_HEIGHT = QUICK_PANEL_SIZE.height;
// 仅隐藏/贴边托盘两态。空接收区紧凑显示，有文件才展开；窗口不留阴影底板。
const ISLAND_SHEET = { width: 600, height: 196 };
const ISLAND_DROP = { width: 500, height: 126 };
const ISLAND_UI_REVISION = 'edge-shelf-20261203.1';
const ISLAND_MAX_ITEMS = 24;
// 岛在没有任何交互后回到休眠的等待时间（拖入后留足时间浏览/拖出）
const ISLAND_REST_MS = 5500;
const TEXT_HISTORY_LIMIT = 2000;
// 应用图标缓存：开始菜单路径 → data URL。图标是静态资源，随进程生命周期复用。
let appIconLoader = null;
let appIconHost = null;
let captureHost = null;
let captureHostError = '';
let longCapture = null;
let longCaptureStarting = false;
let longPickerWindow = null;
let longPickerPayload = null;
let longPickerEscape = false;
let longPickerRevision = 0;
let longPickerWorker = null;

let store = null;
let agentRadarService = null;
const {write:withImageStorageWrite,migrate:switchImageDirectory}=require('./lib/image-write-coordinator').createImageWriteCoordinator();
let licenseStore = null;
let dailyGrants;
let pendingLicenseKey = licenseService.extractProtocolKey(process.argv);
let licenseIpcReady = false;
let licenseMutation = Promise.resolve();
let themeController = null;
windowIpc.handleSync('theme:initial', () => themeController?.snapshot());
windowIpc.handle('theme:state', () => themeController?.snapshot() || null);
let ocr = null;
let actions = null;
let chooseTask, quickCollect, browserCollect, collectionBar, recentCopy;
let captureWorkflow,undoLastDeletion;
let mainWindow = null;
let settingsWindow = null;
let quickWindow = null;
let quickCustomPosition = null;
let quickDragState = null;
let contentRevision = 0;
let panelBindingPickerOpen = false;
let overlayWindow = null;
let tray = null;
let taskSnapshotServiceRef = null;

function listRecentTaskScenes(limit = 5) {
  if (!store) return [];
  return store.data.tasks
    .filter((task) => !task.archived && task.snapshot?.capturedAt)
    .sort((a, b) => {
      const aSus = a.snapshot?.suspended ? 1 : 0;
      const bSus = b.snapshot?.suspended ? 1 : 0;
      if (bSus !== aSus) return bSus - aSus;
      return (b.snapshot?.capturedAt || 0) - (a.snapshot?.capturedAt || 0);
    })
    .slice(0, limit)
    .map((task) => ({
      id: task.id,
      title: task.title,
      suspended: Boolean(task.snapshot?.suspended),
      summary: task.snapshot?.summary || '已保存工作现场',
      capturedAt: task.snapshot?.capturedAt || 0,
      hasRefs: Boolean(task.snapshot?.urls?.length || task.snapshot?.folders?.length)
    }));
}
let capturePayload = null;
const captureRegions=require('./lib/capture-region-memory').createRegionMemory();
let clipboardWatcherReady = Promise.resolve();
let isQuitting = false;
let captureBusy = false;
let captureReedit = null;
let finishingCapture = null;
function isCaptureSurfaceActive() {
  return Boolean(
    captureBusy || longCapture || longCaptureStarting
    || (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible())
    || (longPickerWindow && !longPickerWindow.isDestroyed() && longPickerWindow.isVisible())
  );
}
let regionCaptureRevision = 0;
let mainWasVisible = false;
const editorWindows = new Map();
// 浮引岛（文件中转）与按住型唤起的状态
let islandWindow = null;
// 岛的三态：'sleep' 隐形热区 / 'rail' 胶囊 / 'sheet' 暂存卡片
let islandMode = 'sleep';
let islandPinned = false;
let islandPickingFiles = false;
let islandRestTimer = null;
let islandDisplayId = null;
let islandPointerProbe = null;
let islandLastPointerPoint = null;
let islandDragOrigin = null;
let islandDragFgStart = null;
let islandWindowDragActive = false;
let islandWakeError = '';
let islandWakeReady = Promise.resolve();
// 最近 10 次引用变更；只在本次运行中保留，不复制或移动原文件。
const islandUndoStack = [];
// 剪贴板历史条（屏幕底部浮层）
let clipboardBarWindow = null;
let clipboardPreviewWindow = null;
let clipboardPreviewState = { itemIds: [], index: 0 };
let clipboardPreviewSession = 0;
let clipboardPreviewRequestSeq = 0;
let clipboardPreviewCurrentItemId = '';
let clipboardPreviewExpectedSize = null;
let quickShowRevision = 0;
let clipboardShowRevision = 0;
let clipboardShowPending = false;
let momentaryProbe = null;
let momentaryOpened = false;
let altPeekProbe = null;
const altPeek = createAltPeekController({
  holdDelayMs: 360,
  tapMaxMs: 360,
  isBusy: () => Boolean(captureBusy || longCapture || longCaptureStarting || shortcutCaptureActive),
  isPanelVisible: () => Boolean(quickWindow && !quickWindow.isDestroyed() && (quickWindow.isVisible() || quickWindow.__showRequested)),
  isPanelActuallyVisible: () => Boolean(quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible()),
  showPanel: (opts) => showQuickPanel(opts),
  hidePanel: () => hideQuickPanel(),
  sendPeek: (active) => {
    if (quickWindow && !quickWindow.isDestroyed()) quickWindow.webContents.send('quick:peek', Boolean(active));
  }
});
/** 最近一次按住型侦测启动失败的原因；成功时清空，设置页据此显示真实原因。 */
let momentaryError = '';
let shortcutCaptureActive = false;
let shortcutCaptureTimer = null;
/** 按住型侦测的启动 Promise：自检要等它落定，否则会把「正在启动」误报成「未运行」。 */
let momentaryReady = Promise.resolve({ ok: true });

// 放回子系统：唤起前的目标窗口，以及剪贴板自写回环账本
let returnTarget = null;
let quickInvocationTarget = null;
let clipboardSessionTarget = null;
let clipboardClickTarget = null;
const clipboardLedger = new ClipboardWriteLedger();
const appIndex = new AppIndex({ readShortcutLink: file => shell.readShortcutLink(file) });
const appLauncher = createAppLauncher({ shell });
const foregroundProbe = new ForegroundProbe({
  onWarn(message, error) {
    console.warn(message);
    reportDiagnostic('warn', 'foreground-helper', error);
  }
});
const panelNative=require('./lib/panel-native').createPanelNative();
const inputInjector = new InputInjector();
let shortcutManager = null;
let keyVault = null;

/** 前台助手闲置多久后释放（毫秒）。有人用时每次查询都会把它续期。 */
const FOREGROUND_IDLE_STOP_MS = 5 * 60 * 1000;
let foregroundIdleTimer = null;

/** 每次查询后重置闲置计时：到点就把常驻助手还回去。 */
function scheduleForegroundStop() {
  if (foregroundIdleTimer) clearTimeout(foregroundIdleTimer);
  // 原生后端保持就绪，只回收 PowerShell 兼容助手。
  if (foregroundProbe.nativeHost || foregroundProbe.usingNative) return;
  foregroundIdleTimer = setTimeout(() => {
    foregroundIdleTimer = null;
    if (foregroundProbe.nativeHost || foregroundProbe.usingNative) return;
    foregroundProbe.stop();
    console.log('[助手] 前台窗口查询助手闲置 5 分钟，已释放');
  }, FOREGROUND_IDLE_STOP_MS);
  if (foregroundIdleTimer.unref) foregroundIdleTimer.unref();
}

/** 查询前台窗口（负责拉起助手 + 续期闲置计时）。 */
async function queryForeground() {
  try {
    return await foregroundProbe.query();
  } catch (error) {
    reportDiagnostic('warn', 'foreground-query', error);
    return null;
  } finally {
    scheduleForegroundStop();
  }
}

/** 置前目标窗口后等待焦点稳定的时间（毫秒）。太短按键会落到随序自己身上。 */
const RETURN_FOCUS_DELAY = 120;

/**
 * 换肤：settings.theme 是唯一开关。
 * 主进程只写 nativeTheme.themeSource，三个浮层靠 CSS 的 prefers-color-scheme 自动跟随，
 * 渲染层不需要任何换肤 JS，也不会出现"某些窗口还停在旧主题"的中间态。
 */
/* ---------- 翻译引擎（图片取词翻译） ---------- */

// Keep old encrypted settings untouched on disk, never pass them into a job.
function publicSettings({ includeAutoLaunch = true } = {}) {
  const settings = store ? store.getSettings() : {};
  const { translateApiKeyEnc, voiceApiKeyEnc, launchAtLoginTx, license, proTrials, ...rest } = settings;
  for (const name of ['translateBaseUrl', 'translateModel', 'translateRegion', 'voiceBaseUrl', 'voiceModel']) delete rest[name];
  // Only settings consumers need a synchronous Windows login-item inspection.
  if (!includeAutoLaunch) return { ...rest, translateProvider: 'local', voiceProvider: 'local' };
  const baseAutoLaunch = getAutoLaunch().status({ silent: settings.launchAtLoginSilent !== false });
  const syncError = autoLaunchCoordinator.getLastSyncError();
  const autoLaunchStatus = syncError && (settings.launchAtLogin === true || Boolean(launchAtLoginTx))
    ? { ...baseAutoLaunch, syncError }
    : baseAutoLaunch;
  return {
    ...rest,
    translateProvider: 'local', voiceProvider: 'local',
    autoLaunchStatus
  };
}

function runTranslation(text, options = {}) {
  const { translateSource = 'auto', translateTarget = 'zh' } = store?.getSettings() || {};
  return localTasks.translate(text, { source: translateSource, target: translateTarget, ...options });
}

function translateStatus() {
  const { translateSource: source = 'auto', translateTarget: target = 'zh' } = store?.getSettings() || {};
  return {
    ok: true, provider: 'local', providerLabel: '本机离线',
    configured: modelPacks.ready('ai') || modelPacks.ready('en') || modelPacks.ready('zh'),
    source, target, sourceLabel: languages[source] || '自动识别', targetLabel: languages[target],
    targets: Object.entries(languages).map(([code, label]) => ({ code, label }))
  };
}

function applyTheme() {
  if (!nativeTheme) return 'light';
  const theme = store ? store.getSettings().theme : 'light';
  const source = ['system', 'light', 'dark'].includes(theme) ? theme : 'light';
  try { nativeTheme.themeSource = source; } catch { /* 旧版 Electron 无此能力时保持系统默认 */ }
  return source;
}

/** 从设置读取当前键位，回落到出厂默认。清除绑定（空串）的项不注册。 */
function shortcutBindings() {
  const settings = store ? store.getSettings() : {};
  const defaultVoiceKey = store ? actionKey(store.getPanelBindings(), 'voice') : 'U';
  const map = {
    quick: settings.shortcutQuick ?? DEFAULT_BINDINGS.quick,
    capture: settings.shortcutCapture ?? DEFAULT_BINDINGS.capture,
    longCapture: settings.shortcutLongCapture ?? (actionKey(store.getPanelBindings(),'long-capture') ? panelAccelerator(actionKey(store.getPanelBindings(),'long-capture')) : ''),
    collect: settings.shortcutCollect ?? DEFAULT_BINDINGS.collect,
    collectCapture: settings.shortcutCollectCapture ?? DEFAULT_BINDINGS.collectCapture,
    launchpad: settings.shortcutLaunchpad ?? DEFAULT_BINDINGS.launchpad,
    panelCycle: settings.shortcutPanelCycle ?? DEFAULT_BINDINGS.panelCycle,
    pinnedToggle: settings.shortcutPinnedToggle ?? DEFAULT_BINDINGS.pinnedToggle,
    clipboardBar: settings.shortcutClipboardBar ?? DEFAULT_BINDINGS.clipboardBar
  };
  // Old profiles derived Alt+letter from the panel only when that chord was free.
  const inheritedVoice = defaultVoiceKey ? panelAccelerator(defaultVoiceKey) : '';
  const taken = [...Object.values(map), settings.shortcutMomentary].some(value => value
    && normalizeAccelerator(value) === normalizeAccelerator(inheritedVoice));
  return { ...map, voice: settings.shortcutVoice ?? (taken ? '' : inheritedVoice) };
}

/** 快捷键名 → 设置字段。设置页与主进程共用同一张映射。 */
const SHORTCUT_SETTING_KEYS = {
  quick: 'shortcutQuick',
  capture: 'shortcutCapture',
  longCapture: 'shortcutLongCapture',
  collect: 'shortcutCollect',
  collectCapture: 'shortcutCollectCapture',
  launchpad: 'shortcutLaunchpad',
  panelCycle: 'shortcutPanelCycle',
  pinnedToggle: 'shortcutPinnedToggle',
  clipboardBar: 'shortcutClipboardBar',
  voice: 'shortcutVoice'
};

// 拖动、设置页改键和恢复默认都走同一条串行事务，避免两套映射再次分叉。
let panelConfigurationQueue = Promise.resolve();
function queuePanelConfiguration(task) {
  const next = panelConfigurationQueue.catch(() => {}).then(task);
  panelConfigurationQueue = next.catch(() => {});
  return next;
}

const PINNED_TOGGLE_VOICE_ALTERNATE = 'Alt+F8';
function voicePinConflict(voice, pinnedToggle) {
  return normalizeAccelerator(voice) === 'alt+h' && normalizeAccelerator(pinnedToggle) === 'alt+h';
}

async function commitPanelConfiguration(bindings, requested = {}, options = {}) {
  const before = store.getPanelBindings();
  const snapshot = shortcutManager.snapshot();
  const dedicated = { ...snapshot.bindings, ...shortcutPatchForPanel(before, bindings, snapshot.bindings), ...requested };
  bindings = releaseVoiceSlot(bindings, dedicated.voice);
  const movedPinnedToggle = dedicated.voice !== snapshot.bindings.voice && voicePinConflict(dedicated.voice, dedicated.pinnedToggle);
  if (movedPinnedToggle) dedicated.pinnedToggle = PINNED_TOGGLE_VOICE_ALTERNATE;
  const momentary = options.momentary ?? momentaryAccelerator();
  const allowLocal = Object.keys(requested).length === 0;
  const localKeys = [];
  if (allowLocal) {
    // 专用入口（例如钉图显隐）已有这个组合键时，移动的动作只占面板位置。
    for (const [name, action] of Object.entries(PANEL_SHORTCUT_ACTIONS)) {
      const value = dedicated[name];
      if (!value || value === snapshot.bindings[name]) continue;
      const conflict = Object.entries(dedicated).some(([other, chord]) =>
        other !== name && !other.startsWith('panelKey:') && chord && normalizeAccelerator(chord) === normalizeAccelerator(value));
      if (conflict || (momentary && normalizeAccelerator(value) === normalizeAccelerator(momentary))) {
        localKeys.push(actionKey(bindings, action));
        dedicated[name] = '';
      }
    }
  }
  const desired = panelGlobalBindings(bindings, dedicated, momentary);
  const patch=Object.fromEntries(Object.entries(desired).filter(([name,value])=>value!==(snapshot.bindings[name]||'')));
  if (momentary && Object.values(patch).some(value => value && normalizeAccelerator(value) === normalizeAccelerator(momentary))) {
    return { ok: false, error: '与「按住型唤起」的快捷键重复' };
  }
  const result = shortcutManager.rebindMany(patch, { notify: false, allowLocal });
  if (!result.ok) return result;
  const settingsPatch = Object.fromEntries(Object.entries(patch).filter(([name])=>SHORTCUT_SETTING_KEYS[name]).map(([name, value]) => [SHORTCUT_SETTING_KEYS[name], value]));
  if (options.momentary !== undefined) settingsPatch.shortcutMomentary = options.momentary;
  try { await store.setPanelConfiguration(bindings, settingsPatch, store.data.panelShortcutVersion, options.recipes || null, options.extraSettings || null); }
  catch (error) {
    shortcutManager.restoreSnapshot(snapshot, { notify: false });
    publishShortcutStatus();
    return { ok: false, error: error.message || '键位保存失败，已保留原绑定' };
  }
  broadcast('panel:changed');
  publishShortcutStatus();
  for (const name of result.unavailable) {
    if (!shortcutManager.status[name]?.ok && !shortcutManager.recovery?.active.has(name)) localKeys.push(acceleratorKey(desired[name]));
  }
  const local = localKeys.filter(Boolean).join('、');
  return { ok: true, status: shortcutManager.snapshot().status,
    ...(local ? { message: '已保存。全局组合键不可用，打开面板按 ' + local + ' 即可' } :
      movedPinnedToggle ? { message: 'Alt+H 已绑定语音输入，钉图显隐移至 Alt+F8' } : {}) };
}

function panelState() {
  const bindings = store.getPanelBindings();
  const layout = keyLayout(appIndexReady, bindings);
  const dedicatedKeys = new Map(Object.entries(PANEL_SHORTCUT_ACTIONS).map(([name, action]) => [actionKey(bindings, action), name]));
  const shortcuts = shortcutManager?.snapshot().bindings || shortcutBindings();
  const statusMap = shortcutManager?.status ? shortcutStatus(shortcutManager.status) : {};
  const globalEnabled = globalShortcutsEnabled();
  const seenConflictNames = new Set();
  const conflictPreview = [];
  for (const key of layout.keys) {
    if (key.state === 'bound' || key.state === 'custom') {
      const derived = panelShortcutName(key.key);
      const name = dedicatedKeys.get(key.key) || derived;
      if (quickCollect && ['collect','collect-capture'].includes(key.actionId)) {
        key.hint = (quickCollect.current()?'收进「' + quickCollect.destination().title + '」':'收集前选任务') + ' · ' + key.hint;
      }
      key.shortcutName = name;
      key.accelerator = shortcuts[name] || '';
      key.shortcutStatus = statusMap[name] || null;
      if (globalEnabled && key.shortcutStatus?.ok === false && !seenConflictNames.has(name)) {
        seenConflictNames.add(name);
        conflictPreview.push({
          name,
          key: key.key,
          scope: 'panel',
          label: key.label || key.key,
          accelerator: key.accelerator || `Alt+${key.key}`
        });
      }
    }
  }
  if (globalEnabled) {
    for (const [name, entry] of Object.entries(statusMap)) {
      if (entry?.ok === false && entry.accelerator && !seenConflictNames.has(name)) {
        seenConflictNames.add(name);
        conflictPreview.push({
          name,
          key: '',
          scope: 'global',
          label: DEDICATED_LABELS[name] || name,
          accelerator: entry.accelerator
        });
      }
    }
  }
  const conflictCount = seenConflictNames.size;
  const calendarEvents = store ? require('./lib/workspace').createWorkspace(store).list('calendar') : [];
  return {
    ...layout,
    actions: implementedPanelActions().filter(action => action.id !== 'voice' || !singleVoiceKey(shortcuts.voice)),
    tools: TOOLBOX_TOOLS.filter(tool => tool.id !== 'voice' || !singleVoiceKey(shortcuts.voice)),
    globalEnabled,
    shortcutPriority: store.getSettings().shortcutPriority === true,
    altHoldPeek: store.getSettings().altHoldPeek !== false,
    conflictCount,
    conflictPreview,
    nextEvent: findNextUpcomingEvent(calendarEvents),
    contextScene: detectContextScene(returnTarget?.appName, returnTarget?.windowTitle),
    recentScenes: listRecentTaskScenes(3)
  };
}

/** 按住型唤起当前键位（清除绑定后为空串）。 */
function momentaryAccelerator() {
  const settings = store ? store.getSettings() : {};
  if (settings.shortcutMomentary === undefined) return DEFAULT_MOMENTARY_BINDINGS.momentary;
  return String(settings.shortcutMomentary || '');
}

/**
 * 旧版出厂键位 → 两键键位的一次性迁移。
 * 每个键位可以列多个旧值：三键旧默认、以及本机探测发现被占用后换掉的中间默认值，
 * 只要「仍等于其中某个旧值」就迁移到当前默认；用户自己改过键的不动。
 * 按住型唤起不再默认启用（旧默认是四键组合，与「只用两键」的约定冲突），清空处理。
 */
async function migrateShortcutDefaults() {
  const settings = store.getSettings();
  const migrations = {
    shortcutQuick: { legacy: ['CommandOrControl+Alt+Space', 'Alt+Q', 'Alt+S'], next: DEFAULT_BINDINGS.quick },
    shortcutCapture: { legacy: ['CommandOrControl+Shift+A', 'Alt+A'], next: DEFAULT_BINDINGS.capture },
    shortcutPanelCycle: { legacy: ['CommandOrControl+Alt+Q', 'Alt+E'], next: DEFAULT_BINDINGS.panelCycle },
    shortcutPinnedToggle: { legacy: ['CommandOrControl+Alt+H'], next: DEFAULT_BINDINGS.pinnedToggle },
    shortcutClipboardBar: { legacy: ['CommandOrControl+Alt+V'], next: DEFAULT_BINDINGS.clipboardBar },
    shortcutMomentary: { legacy: ['CommandOrControl+Alt+Shift+Space'], next: DEFAULT_MOMENTARY_BINDINGS.momentary }
  };
  const patch = {};
  for (const [key, { legacy, next }] of Object.entries(migrations)) {
    if (settings[key] === undefined) continue;
    const current = normalizeAccelerator(settings[key]);
    if (legacy.some((value) => normalizeAccelerator(value) === current)) {
      patch[key] = next;
    }
  }
  if (Object.keys(patch).length) await store.updateSettings(patch);
}

app.setName(APP_NAME);
const modelRoot = path.join(app.getPath('userData'), 'offline-models');
const modelPacks = createModelPacks(modelRoot, {
  bundledRoot: path.join(process.resourcesPath, 'offline-models'),
  voiceMirror: true
});
const localTasks = createLocalTasks({ root: modelRoot, models: modelPacks, runJob: require('./lib/job-process').runJob,
  startJob: require('./lib/job-process').startJob,
  beforeLoad: () => {
    if ([mainWindow, clipboardBarWindow].some(win => win && !win.isDestroyed() && win.isVisible())) return;
    store?.previews?.release();
    trimClipboardImageCaches();
  }
});
app.once('will-quit', modelPacks.stop);
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

/* ---------- 后台常驻内存：Chromium 启动参数 ----------
 * 这些开关必须在 app ready 之前设置。它们不改变功能，只是不再为用不到的
 * Chromium 子系统付出常驻进程/线程成本：
 * - disable-breakpad：本机没有崩溃上报服务，Electron 仍会拉起
 *   crashpad-handler 子进程（debug.log 里一串 registration_protocol_win
 *   失败就是它），关掉省一个进程；应用级错误仍走 dialog/日志。
 * - disable-background-networking / component-update / domain-reliability：
 *   模型包由用户主动下载，不需要后台预取、组件热更
 *   与域可靠性上报，关掉能少一批后台定时器。
 * - no-pings：不做超链接 ping 上报。
 */
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('no-pings');
// Cold GPU tile raster stalls both launchers on Windows. Keep hardware canvas and compositing.
if (process.platform === 'win32' && !app.commandLine.hasSwitch('enable-gpu-rasterization') &&
    !app.commandLine.hasSwitch('disable-gpu-rasterization')) {
  app.commandLine.appendSwitch('disable-gpu-rasterization');
}

/*
 * 数据目录的回落。
 *
 * 之前 `initialize()` 第一行就是 ensureDirs()，而它直接 mkdir 不接异常：
 * 数据目录不可写时（受管控会话、AppData 被策略禁止写入等）整个应用起不来，
 * 用户只看到「程序打不开」加一段 stack。现在按候选顺序挑一个可写的目录，
 * 并把「落在非默认位置」这件事记录下来，界面与自检都能看到。
 */
let dataRoot = '';
let dataRootNotice = '';
const reportDiagnostic = (level, event, error) => recordDiagnostic(dataRoot, level, event, error);

function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-probe');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/** 挑一个可写的数据目录；默认位置不可写时依次回落。全部不可写返回 null。 */
function resolveDataRoot() {
  const candidates = [
    { dir: app.getPath('userData'), label: '' },
    { dir: path.join(app.getPath('temp'), APP_NAME), label: '系统临时目录' },
    { dir: path.join(path.dirname(app.getPath('exe')), 'data'), label: '程序同级 data 目录' }
  ];
  for (const candidate of candidates) {
    if (!candidate.dir) continue;
    if (isWritableDir(candidate.dir)) {
      dataRootNotice = candidate.label;
      return candidate.dir;
    }
  }
  return null;
}

const userRoot = () => dataRoot || app.getPath('userData');
const dataPath = () => path.join(userRoot(), 'suira-data.json');
const keyPath = () => path.join(userRoot(), 'suira-data.key');
const legacyHistoryPath = () => path.join(userRoot(), 'clipboard-history.json');
const legacyCapturesDir = () => path.join(userRoot(), 'captures');
const legacyClipboardImageDir = () => path.join(userRoot(), 'clipboard-images');
const imageStorageDir = () => resolveStorageDirectory({
  imageStorageDir: store?.getSettings?.()?.imageStorageDir || '',
  userDataDir: userRoot()
});
const capturesDir = () => imageStorageDir();
const clipboardImageDir = () => imageStorageDir();
async function rehomeImageToCurrentDirectory(filePath) {
  const sourcePath = path.resolve(filePath);
  const targetDirectory = imageStorageDir();
  const manager = store?.managedImages;
  const key = value => manager?.keyFor(value) || (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  if (key(path.dirname(sourcePath)) === key(targetDirectory)) return { filePath: sourcePath, sourcePath: '' };
  await fsp.mkdir(targetDirectory, { recursive: true });
  const sourceStat = await fsp.stat(sourcePath);
  const ext = path.extname(sourcePath);
  const base = path.basename(sourcePath, ext);
  for (let suffix = 1; ; suffix++) {
    const name = suffix === 1 ? path.basename(sourcePath) : base + ' (' + suffix + ')' + ext;
    const destination = path.join(targetDirectory, name);
    try {
      await fsp.copyFile(sourcePath, destination, fs.constants.COPYFILE_EXCL);
      const [copied, sourceAfter] = await Promise.all([fsp.stat(destination), fsp.stat(sourcePath)]);
      if (!copied.isFile() || copied.size !== sourceStat.size || sourceAfter.size !== sourceStat.size) {
        await fsp.unlink(destination).catch(() => {});
        throw new Error('Image copy verification failed');
      }
      return { filePath: destination, sourcePath };
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      await fsp.unlink(destination).catch(() => {});
      throw error;
    }
  }
}
async function finishImageRehome(move, committed) {
  if (!move?.sourcePath) return;
  const pathToRemove = committed ? move.sourcePath : move.filePath;
  await fsp.unlink(pathToRemove).catch(error => { if (error.code !== 'ENOENT') console.warn('Unable to clean rehomed image:', error.code); });
}
function managedImagesForDirectory(configuredDir = '') {
  return createManagedImages({
    captures: legacyCapturesDir(), clipboard: legacyClipboardImageDir(),
    imageStorageDir: configuredDir, userDataDir: userRoot(),
    references: () => [
      ...pins.referencedFiles(),
      ...(store?.recycle?.referencedFiles() || []),
      ...(store?.data.tasks || []).flatMap(task => (task.snapshot?.pins || []).map(pin => pin.filePath))
    ]
  });
}

let syncManagedImages = () => {};
const tessdataCacheDir = () => path.join(userRoot(), 'tessdata-cache');
const assetPath = (...parts) => {
  if (app.isPackaged) {
    const unpacked = path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', ...parts);
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return path.join(__dirname, 'assets', ...parts);
};

const nativeHost = (name, onError) => appNativeHost(name, {
  userRoot: userRoot(), sourceDir: assetPath(), resourcesPath: app.isPackaged ? process.resourcesPath : null, onError
});

function nativeInputBridgeAvailable() {
  try { return require('./lib/native-input-bridge').isAvailable(); }
  catch { return false; }
}

function hashBuffer(buffer) {
  return crypto.createHash('sha1').update(buffer).digest('hex');
}

async function addAgentSessionToShelf(session) {
  if (!store) throw new Error('存储尚未就绪');
  const task = store.getTask(await chooseTask());
  if (!task || task.archived) return { ok:false, canceled:true };
  const text = [session.title, session.statusLabel, session.summary, session.cwd]
    .filter(Boolean).join('\n');
  const item = store.addItem({
    kind: 'text', title: `AI 会话 · ${session.title}`, text,
    source: { appName: session.providerName || 'SUIRA AI 看板' }
  });
  if (!item) throw new Error('无法加入任务');
  store.addItemToTask(task.id, item.id);
  await store.save();
  broadcast('content:changed', { itemId: item.id });
  broadcast('tasks:changed', { taskId: task.id });
  return { ok:true, message:'已加入「' + task.title + '」' };
}

function broadcast(channel, payload) {
  if(channel==='tasks:changed')quickCollect?.syncSession();
  if (channel === 'content:changed') {
    contentRevision += 1;
    if (clipboardPreviewWindow && !clipboardPreviewWindow.isDestroyed() && clipboardPreviewWindow.isVisible() && clipboardPreviewState.itemIds.length) {
      clipboardPreviewWindow.webContents.send('clipboard-preview:shown');
    }
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function getLicenseStore() {
  const profile = app.commandLine.getSwitchValue('user-data-dir') || path.join(app.getPath('appData'), 'suira-desktop');
  const activeProfile = app.getPath('userData');
  const workspaceProfile = userRoot();
  if (store?.dbPath === path.resolve(profile, 'suira.db')) return store;
  if (!licenseStore) {
    licenseStore = require('./lib/sqlite-store').openLicenseSettingsStore(profile);
  }
  return licenseStore;
}

function broadcastLicenseUpdate(pendingKey = '', notice = {}, recipient = null) {
  const status = licenseService.getStatus(getLicenseStore());
  if (longCapture && longCapture.canAutoScroll !== status.activated) {
    longCapture.canAutoScroll = status.activated;
    if (!status.activated) longCapture.scroller?.stop('license');
    if (longCapture.controller && !longCapture.win.isDestroyed()) {
      longCapture.win.webContents.send('long-capture:state', longCaptureState());
    }
  }
  for (const win of [mainWindow, settingsWindow, quickWindow]) {
    if (win && !win.isDestroyed()) {
      const update = (win === mainWindow || win === settingsWindow) && pendingKey ? { ...status, pendingKey } : status;
      win.webContents.send('license:updated', win === recipient ? { ...update, ...notice } : update);
    }
  }
}

async function consumeProTrial(featureId, sender, options) {
  const result = await licenseService.consumeTrial(getLicenseStore(), featureId, options);
  const recipient = [quickWindow, settingsWindow, mainWindow].find(win => win && !win.isDestroyed() && win.webContents === sender);
  if (result.trial) {
    const trialMessage = result.remaining <= 1 ? result.message : '';
    broadcastLicenseUpdate('', { trialMessage }, recipient);
    if (!recipient && trialMessage) toastToUser(trialMessage);
  } else if (result.code === 'GRANT_REQUIRED') {
    toastToUser(result.message);
  } else if (result.exhausted) {
    let destination = recipient;
    if (!destination) {
      if (quickWindow?.isVisible()) hideQuickPanel();
      if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) showMain();
      destination = mainWindow;
    }
    const reveal = () => {
      if (!destination.isDestroyed()) broadcastLicenseUpdate('', { blockedReason: result.message }, destination);
    };
    if (destination.webContents.isLoadingMainFrame()) destination.webContents.once('did-finish-load', reveal);
    else reveal();
  }
  return result;
}

async function proTrialBlock(featureId, sender, options) {
  const result = await consumeProTrial(featureId, sender, options);
  return result.allowed ? null : { ok: false, proRequired: !!result.exhausted, error: result.message, ...result };
}

function revealProUnlockModal(reason, sender) {
  if (overlayWindow && !overlayWindow.isDestroyed() && sender === overlayWindow.webContents) {
    hideOverlayWindow();
  }
  let destination = [quickWindow, settingsWindow, mainWindow].find(win => win && !win.isDestroyed() && win.webContents === sender);
  if (!destination || (destination === quickWindow && !quickWindow.isVisible())) {
    if (quickWindow?.isVisible()) hideQuickPanel();
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) showMain();
    destination = mainWindow;
  }
  if (!destination || destination.isDestroyed()) return;
  const reveal = () => {
    if (!destination.isDestroyed()) broadcastLicenseUpdate('', { blockedReason: reason || '此功能属于随序 Pro 买断权益。' }, destination);
  };
  if (destination.webContents.isLoadingMainFrame()) destination.webContents.once('did-finish-load', reveal);
  else reveal();
}

function checkCaptureProExportGate(action, proFeatures) {
  if (hasProAccess() || !['copy', 'save', 'pin', 'shelf'].includes(action)) return null;
  const f = proFeatures && typeof proFeatures === 'object' ? proFeatures : null;
  if (!f) return null;
  const used = [];
  if (f.beautify) used.push('截图美化');
  if (f.watermark) used.push('自定义水印');
  if (f.autoRedact) used.push('一键智能脱敏');
  if (!used.length) return null;
  return {
    ok: false,
    proRequired: true,
    features: used,
    error: `「${used.join('、')}」导出属于随序 Pro 权益，¥9.90 一次买断即可不限次导出。`
  };
}

function revealPendingLicense() {
  if (!pendingLicenseKey || !licenseIpcReady) return;
  if (quickWindow?.isVisible()) hideQuickPanel();
  showMain();
  if (mainWindow.webContents.isLoadingMainFrame()) return;
  broadcastLicenseUpdate(pendingLicenseKey);
  pendingLicenseKey = '';
}

function registerLicenseProtocol() {
  // Registration is per Windows user, even when Chromium uses a separate profile.
  if (app.commandLine.hasSwitch('user-data-dir') || process.argv.includes('--diag') || IS_PREVIEW_MODE) return;
  try {
    if (app.isPackaged) app.setAsDefaultProtocolClient('suira');
    else if (process.defaultApp && process.argv[1] && require.main === module &&
      [__dirname, __filename].includes(path.resolve(process.argv[1]))) {
      app.setAsDefaultProtocolClient('suira', process.execPath, [path.resolve(process.argv[1])]);
    }
  } catch (error) {
    reportDiagnostic('warn', 'license-protocol', error);
  }
}

/**
 * 建数据子目录。失败不再让异常冒到顶层退出，而是返回原因，
 * 由调用方决定「继续用降级目录」还是「给出一句人话后退出」。
 */
async function ensureDirs() {
  try {
    await Promise.all([
      fsp.mkdir(capturesDir(), { recursive: true }),
      fsp.mkdir(clipboardImageDir(), { recursive: true })
    ]);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

function isSafeHttpUrl(value) {
  try {
    const parsed = new URL(String(value));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function classifyText(text) {
  const value = String(text || '').trim();
  if (/^https?:\/\//i.test(value)) return 'link';
  if (/^[A-Z]:\\|^\/(?:Users|home)\//i.test(value)) return 'files';
  return 'text';
}

/**
 * 缩略图统一入口：列表/卡片只显示两三百像素宽，没必要把 720px 的图
 * 以 data URL 形式常驻在 store 内存里。
 *
 * 按 320px 生成 PNG（不用 JPEG：截图里可能有透明背景，JPEG 会把透明区变黑）。
 * 单条体积约降到原来的 1/4–1/5；2000 条上限时这是几十 MB 的差别。
 */
const THUMBNAIL_WIDTH = 480;
function thumbnailDataUrl(image) {
  const size = image.getSize();
  // Bound both axes. A narrow scrolling capture must never be enlarged to 64px wide.
  const longest = Math.max(size.width,size.height);
  const axis = size.width >= size.height ? 'width' : 'height';
  const resized = longest <= THUMBNAIL_WIDTH ? image : image.resize({ [axis]: THUMBNAIL_WIDTH, quality: 'best' });
  return `data:image/png;base64,${resized.toPNG().toString('base64')}`;
}

// Keep the image codec and its native allocation pool out of the tray process.
function processCaptureImage(payload) {
  return require('./lib/job-process').runJob(path.join(__dirname,'lib','capture-image-worker.js'),payload);
}

async function thumbnailFor(filePath) {
  try {
    const image = await nativeImage.createThumbnailFromPath(filePath, { width: THUMBNAIL_WIDTH, height: THUMBNAIL_WIDTH });
    if (!image.isEmpty()) return thumbnailDataUrl(image);
  } catch { /* Windows shell thumbnail providers may reject a readable file. */ }
  try {
    const bytes = await processCaptureImage({ filePath, maxSize: THUMBNAIL_WIDTH });
    return 'data:image/png;base64,'+bytes.toString('base64');
  } catch { return ''; }
}

function thumbnailFromBuffer(buffer) {
  try {
    const image = nativeImage.createFromBuffer(buffer);
    return image.isEmpty() ? '' : thumbnailDataUrl(image);
  } catch {
    return '';
  }
}

async function addImageToStore(image, source = {}, title = '', existingFilePath = '', encoded = null) {
  if (!image || image.isEmpty()) return null;
  return withImageStorageWrite(async () => {
    const png = encoded || image.toPNG();
    const hash = hashBuffer(png);
    const duplicate = store.data.items.find(item => item.kind === 'image' && item.meta?.hash === hash);
    if (duplicate) {
      if (existingFilePath && existingFilePath !== duplicate.filePath) store.trackRemovedImage({ kind: 'image', filePath: existingFilePath, source });
      store.touchItem(duplicate.id);
      if (!duplicate.managedFileMethod && store.managedImages?.owned(duplicate) && ['screen-capture', 'long-capture', 'image-edit'].includes(duplicate.source.acquisitionMethod)) {
        duplicate.managedFileMethod = duplicate.source.acquisitionMethod;
      }
      if (source && Object.keys(source).length) duplicate.source = { ...duplicate.source, ...source };
      await store.save();
      broadcast('content:changed', { itemId: duplicate.id, deduped: true });
      return duplicate;
    }
    const id = makeId('img');
    const filePath = existingFilePath || path.join(source.type === 'screenshot' ? capturesDir() : clipboardImageDir(), id + '.png');
    await ensureDirs();
    if (!existingFilePath) await fsp.writeFile(filePath, png);
    const size = image.getSize();
    const thumbnail = thumbnailDataUrl(image);
    const rehome = await rehomeImageToCurrentDirectory(filePath);
    let item;
    try {
      item = store.addItem({ id, kind: 'image', title: title || (source.type === 'screenshot' ? '屏幕截图' : '剪贴板图片'),
        filePath: rehome.filePath, thumbnail, source,
        meta: { hash, width: size.width, height: size.height, ...(!existingFilePath || encoded ? { byteSize: png.length } : {}) }
      });
      await store.save();
    } catch (error) {
      if (item) store.removeItem(item.id);
      await finishImageRehome(rehome, false);
      if (!rehome.sourcePath && !existingFilePath) await fsp.unlink(rehome.filePath).catch(() => {});
      throw error;
    }
    await finishImageRehome(rehome, true);
    return item;
  });
}

async function addImageBufferToStore(buffer, ext, info, source = {}, title = '') {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  return withImageStorageWrite(async () => {
    const hash = hashBuffer(buffer);
    const duplicate = store.data.items.find(item => item.kind === 'image' && item.meta?.hash === hash);
    if (duplicate) {
      store.touchItem(duplicate.id);
      await store.save();
      broadcast('content:changed', { itemId: duplicate.id, deduped: true });
      return duplicate;
    }
    const id = makeId('img');
    const fileExt = ext === 'jpeg' ? 'jpg' : ext;
    const filePath = path.join(clipboardImageDir(), id + '.' + fileExt);
    await ensureDirs();
    await fsp.writeFile(filePath, buffer);
    const thumbnail = buffer.length <= 512 * 1024 ? thumbnailFromBuffer(buffer) : '';
    const rehome = await rehomeImageToCurrentDirectory(filePath);
    let item;
    try {
      item = store.addItem({ id, kind: 'image', title: title || '剪贴板图片', filePath: rehome.filePath, thumbnail, source,
        meta: { hash, width: info?.width || 0, height: info?.height || 0, byteSize: buffer.length }
      });
      await store.save();
    } catch (error) {
      if (item) store.removeItem(item.id);
      await finishImageRehome(rehome, false);
      if (!rehome.sourcePath) await fsp.unlink(rehome.filePath).catch(() => {});
      throw error;
    }
    await finishImageRehome(rehome, true);
    broadcast('content:changed', { itemId: item.id });
    return item;
  });
}

async function rememberClipboardText(text, source = {}) {
  const settings = store.getSettings();
  if (!settings.recordClipboard) return null;

  // 敏感来源与敏感内容排除（开发方案 P0 / 第 8 节）
  const guard = shouldExcludeCapture({
    text,
    processName: source.appName || '',
    windowTitle: source.windowTitle || '',
    excludeSensitive: settings.pauseSensitive
  });
  if (guard.excluded) {
    console.info('跳过敏感剪贴板内容:', guard.reason);
    return null;
  }

  const { text: safeText, truncated } = summarizeLargeText(String(text || '').replace(/\u0000/g, ''));
  const value = safeText.slice(0, 200000);
  if (!value.trim()) return null;

  const candidate = { kind: classifyText(value), text: value };
  const duplicate = clipboardCapture.findRecentDuplicate(store.data.items, candidate, { limit: 300 });
  if (duplicate) {
    store.touchItem(duplicate.id);
    if (source.appName || source.windowTitle) {
      duplicate.source = { ...duplicate.source, ...source };
    }
    await store.save();
    broadcast('content:changed', { itemId: duplicate.id, deduped: true });
    return duplicate;
  }

  const item = store.addItem({
    kind: candidate.kind,
    title: value.trim().slice(0, 42) || '文字',
    text: value,
    source,
    meta: truncated ? { truncated: true } : {}
  });
  await store.save();
  broadcast('content:changed', { itemId: item.id });
  return item;
}

/**
 * 记录剪贴板里的文件引用（资源管理器里复制的文件）。
 * Electron 45 把 CF_HDROP 暴露成 text/uri-list，纯解析在 lib/clipboard-capture.js。
 */
async function rememberClipboardFiles(paths, source = {}) {
  const settings = store.getSettings();
  if (!settings.recordClipboard) return null;
  const fields = clipboardCapture.filesItemFields(paths);
  if (!fields.filePath) return null;

  const guard = shouldExcludeCapture({
    processName: source.appName || '',
    windowTitle: source.windowTitle || '',
    excludeSensitive: settings.pauseSensitive
  });
  if (guard.excluded) {
    console.info('跳过敏感来源的剪贴板文件:', guard.reason);
    return null;
  }

  const candidate = { kind: 'files', text: fields.text };
  const duplicate = clipboardCapture.findRecentDuplicate(store.data.items, candidate, { limit: 300 });
  if (duplicate) {
    store.touchItem(duplicate.id);
    await store.save();
    broadcast('content:changed', { itemId: duplicate.id, deduped: true });
    return duplicate;
  }

  const item = store.addItem({
    kind: 'files',
    title: fields.title || '文件',
    text: fields.text,
    filePath: fields.filePath,
    source,
    meta: { paths: paths.slice(0, 64) }
  });
  await store.save();
  broadcast('content:changed', { itemId: item.id });
  return item;
}

/**
 * 记录这次剪贴板变化来自哪个应用。
 * 前台窗口在复制后短暂仍是被复制的应用，收到更新时尽早查询，
 * 置信度如实标成 inferred（不能假装确定）。
 *
 * 只在助手「已经在跑」时才查询：为了一条来源标注把 80MB 级别的 PowerShell
 * helper 拉起来并常驻，得不偿失（面板唤起时本来就会拉起它，那时才顺便记录来源）。
 */
async function clipboardSourceSnapshot(method = 'clipboard-update') {
  const base = { type: 'clipboard', acquisitionMethod: method, confidence: 'inferred' };
  if (!foregroundProbe.isReady()&&!quickCollect?.automatic()) return base;
  try {
    const snapshot = await queryForeground();
    if (!snapshot) return base;
    const own = Number(snapshot.pid) === process.pid;
    return {
      ...base,
      appId: own ? APP_ID : String(snapshot.processName || '').toLowerCase(),
      appName: own ? APP_NAME : String(snapshot.processName || ''),
      windowTitle: String(snapshot.title || '')
    };
  } catch {
    return base;
  }
}

const clipboardHistory = createClipboardHistory({
  clipboard, ClipboardItem, nativeImage, hashBuffer, clipboardLedger,
  isEnabled: () => Boolean(store?.getSettings().recordClipboard),
  sequenceNumber: () => inputInjector.clipboardSequence(),
  copyFileList: (...args) => require('./lib/clipboard-file-list').copyFileList(...args),
  createListenerWindow: () => windowIpc.create('clipboardListener', { show: false, skipTaskbar: true, focusable: false }),
  clipboardSourceSnapshot, rememberClipboardText, rememberClipboardFiles, addImageToStore,
  copyToken:()=>quickCollect?.automatic(),
  async onCopy(item,source,token,sequence){
    if(!source?.appName||source.appId===APP_ID||/^(?:\d{4,8}|.*(?:验证码|密码|one.time.code|password)\s*[:：=].*)$/i.test(item.text?.trim()))return;
    const settings=store.getSettings();
    const {DEFAULT_SELECTION_EXCLUSIONS,cleanExclusions}=require('./lib/selection');
    const excluded=cleanExclusions(settings.selectionExcludedApps??DEFAULT_SELECTION_EXCLUSIONS);
    if(excluded.includes(source.appName.toLowerCase().replace(/\.exe$/,''))||
      shouldExcludeCapture({text:item.text||'',processName:source.appName,windowTitle:source.windowTitle,excludeSensitive:true}).excluded)return;
    recentCopy={sequence,at:Date.now()};
    if(token&&token===quickCollect?.automatic()&&settings.recordClipboard){
      await quickCollect.collect([{itemId:item.id,source:{type:'clipboard'}}],{autoToken:token}).catch(collectionFailure);
    }
  },
  onDiagnostic: (area, error) => reportDiagnostic('warn', area, error)
});
const { pollClipboard, readClipboardText, writeClipboardText, writeClipboardImage, writeClipboardFileList } = clipboardHistory;

let panelSelection = null;
const selectionReader=require('./lib/selection').createSelectionReader({
  clipboard,ClipboardItem,ledger:clipboardLedger,sequence:()=>inputInjector.clipboardSequence(),sendCopy:target=>inputInjector.sendCopy(target),
  isCurrent:target=>{const current=panelNative.foreground();return Boolean(current&&String(current.hwnd)===String(target.hwnd)&&Number(current.pid)===Number(target.pid)&&Number(current.processStartedAt)===Number(target.processStartedAt));},
  pause: clipboardHistory.pause
});

async function migrateLegacyHistory() {
  if (store.data.items.length) return;
  try {
    const parsed = JSON.parse(await fsp.readFile(legacyHistoryPath(), 'utf8'));
    if (!Array.isArray(parsed) || !parsed.length) return;
    for (const record of parsed.reverse()) {
      if (!record?.id) continue;
      const kind = record.type === 'image' ? 'image' : classifyText(record.text || '');
      store.addItem({
        id: record.id,
        kind,
        title: record.title || record.text?.slice(0, 42) || '历史内容',
        text: record.text || '',
        filePath: record.filePath || '',
        thumbnail: record.thumbnail || '',
        source: { type: record.source || 'clipboard', acquisitionMethod: 'legacy-migration', confidence: 'inferred' },
        createdAt: record.createdAt,
        pinned: Boolean(record.pinned),
        meta: { hash: record.hash || '', width: record.width || 0, height: record.height || 0, recordId: record.id }
      });
    }
    await store.save();
  } catch (error) {
    if (error.code !== 'ENOENT') reportDiagnostic('warn', 'legacy-history-import', error);
  }
}

function positionQuickPanel(win, mode = store?.getSettings().panelPresentation || 'window', { skipClip = false } = {}) {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const fullscreen = mode === 'fullscreen';
  const nextMode = fullscreen ? 'fullscreen' : 'window';
  // Electron's thickFrame:false Windows path only changes bounds; its
  // isFullScreen() remains false. Track this borderless launchpad explicitly.
  win.__launchpadFullscreen = fullscreen;
  const previous = win.getBounds();
  let next;
  if (fullscreen) {
    next = display.bounds;
  } else if (quickCustomPosition) {
    next = clampQuickPosition(
      quickCustomPosition,
      { width: QUICK_WIDTH, height: QUICK_HEIGHT },
      screen.getAllDisplays(),
      display.workArea
    );
  } else {
    next = quickPanelBounds(display.workArea);
  }
  if (['x', 'y', 'width', 'height'].some(key => next[key] !== previous[key])) win.setBounds(next);
  if (win.__presentationMode !== nextMode) {
    win.__presentationMode = nextMode;
    win.webContents.send('quick:presentation-changed', { mode: nextMode });
  }
  clearTimeout(win.__presentationTimer);
  win.__presentationTimer = setTimeout(() => {
    if (win.isDestroyed()) return;
    if (win.isVisible() && !win.isFocused() && !altPeek.isPeekOpen && !panelBindingPickerOpen && !win.__panelDragging && !win.webContents.isDevToolsOpened()) {
      hideQuickPanel();
    }
  }, 350);
  if (!skipClip) clipFloatingSurface(win);
  // Reuse the bounds read above. On fractional DPI Windows may round a requested resize.
  if (previous.width === next.width && previous.height === next.height) return false;
  const actual=win.getBounds();
  return previous.width !== actual.width || previous.height !== actual.height;
}

function clipFloatingSurface(win) {
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return;
  const square = win.isMaximized() || win.isFullScreen() || win.__launchpadFullscreen;
  if(win.__systemGlass){
    updateWindowMaterial(win);
    win.__glassFrameReady=windowMaterial.prepareSystemGlass(win,{square});
    return;
  }
  if (!win.__desktopWindow && SYSTEM_GLASS && windowMaterial.applyNativeCorners(win, { square })) {
    try { win.setShape([]); } catch {}
    if (win.__allowNativeBlur) updateWindowMaterial(win);
    return;
  }
  const bounds=win.getBounds(),{width,height}=bounds;
  let shape=roundedWindowShape(width,height,square?0:(win.__surfaceRadius||12));
  if(win.__desktopWindow){
    const areas=screen.getAllDisplays().map(display=>{
      const a={...display.workArea},b=display.bounds;
      // Keep one DIP clear at reserved shell edges after physical-pixel rounding.
      if(a.x>b.x){a.x++;a.width--;}if(a.y>b.y){a.y++;a.height--;}
      if(a.x+a.width<b.x+b.width)a.width--;
      if(a.y+a.height<b.y+b.height)a.height--;
      return a;
    });
    shape=clipToWorkAreas(shape,bounds,areas);
  }
  try { win.setShape(shape); } catch (error) {
    if (!win.isDestroyed()) reportDiagnostic('warn', 'window-shape', error);
  }
  if (win.__allowNativeBlur) updateWindowMaterial(win);
}

function updateWindowMaterial(win) {
  // The panel's material preference does not apply to the document window.
  const material = win.__tool === 'markdown'
    ? (activeDocuments.has(win.webContents.id) ? 'solid' : 'soft')
    : store?.getSettings().panelMaterial;
  const enabled = shouldEnableBlur({ reducedTransparency:nativeTheme.prefersReducedTransparency,
    highContrast:nativeTheme.shouldUseHighContrastColors, fullscreen:win.__launchpadFullscreen,
    material, radius:win.__surfaceRadius || 12,systemGlass:win.__systemGlass });
  win.__nativeBlur = windowMaterial.apply(win, enabled);
}
nativeTheme.on('updated', () => {
  for (const win of BrowserWindow.getAllWindows()) if (win.__allowNativeBlur && !win.isDestroyed()) updateWindowMaterial(win);
});

function prepareFloatingSurface(win, radius = 12, blur = false) {
  if (process.platform !== 'win32') return;
  win.__systemGlass = blur&&SYSTEM_GLASS;
  if(win.__systemGlass){win.contentView.setBackgroundColor('#00000000');for(const view of win.contentView.children){if(view.webContents===win.webContents)view.setBackgroundColor('#00000000');}}
  win.__surfaceRadius = win.__systemGlass?8:radius;
  win.__allowNativeBlur = blur;
  // Native glass uses the DWM frame and corners without setShape. Other
  // transparent tools retain their alpha mask and never receive accent blur.
  win.__surfaceMaterial = win.__systemGlass?'native-glass':'transparent';
  clipFloatingSurface(win);
  if (!win.__surfaceClippingBound) {
    win.__surfaceClippingBound = true;
    if(win.__systemGlass){
      // Windows may retain the old backdrop across Hide/Show. Refresh once
      // before the native reveal, never on focus or in a delayed visible pass.
      for(const method of ['show','showInactive']){
        const reveal=win[method].bind(win);
        win[method]=(...args)=>{windowMaterial.invalidate(win);clipFloatingSurface(win);return reveal(...args);};
      }
    }
    // The HWND does not change on focus/show. Reapplying the accent after show
    // makes DWM briefly composite a different rectangle over the first frame.
    const refresh=()=>clipFloatingSurface(win);
    win.webContents.on('did-finish-load',refresh);
    win.on('always-on-top-changed',refresh);
    for (const event of ['resize', 'restore', 'maximize', 'unmaximize']) {
      win.on(event, () => clipFloatingSurface(win));
    }
  }
}

// Keep document/workbench windows out of translucent taskbars. Wait until a
// native drag ends so moving between monitors is not trapped at the first edge.
function prepareDesktopWindow(win) {
  win.__desktopWindow=true;
  if(process.platform==='win32')installFramelessMaximize(win,screen);
  win.__baseMinimumSize=win.getMinimumSize();let nativeMoving=false,nativeResizing=false,adjusting=false,timer;
  const state=()=>{if(!win.isDestroyed())win.webContents.send('window:state',{focused:win.isFocused(),maximized:win.isMaximized()});};
  const fit=async()=>{
    if(win.isDestroyed()||adjusting||nativeMoving||nativeResizing||win.__edgeResizing||win.isMinimized()||win.isFullScreen())return;
    clipFloatingSurface(win);
    const bounds=win.getBounds(),area=screen.getDisplayMatching(bounds).workArea;
    if(win.isMaximized())return;
    // Two DIP absorb Windows' outward rounding at fractional scale factors.
    const next=fitWorkArea(bounds,area,2);
    adjusting=true;
    try {
      const minimum=Array.isArray(win.__baseMinimumSize)?win.__baseMinimumSize:win.getMinimumSize();
      const nextMinimum=[Math.min(minimum[0],area.width),Math.min(minimum[1],area.height)],currentMinimum=win.getMinimumSize();
      if(nextMinimum.some((value,index)=>value!==currentMinimum[index]))win.setMinimumSize(...nextMinimum);
      if(win.__restorePhysicalSize||bounds.width-next.width>1||bounds.height-next.height>1||Math.abs(next.x-bounds.x)>1||Math.abs(next.y-bounds.y)>1){
        // Electron 45 setBounds/setPosition both drift at fractional DPI. A
        // position-only Win32 move keeps the existing physical size untouched.
        if(process.platform==='win32'){
          if(!foregroundProbe.nativeHostReady&&!foregroundProbe.isReady()){schedule();return;}
          if(!foregroundProbe.isReady()&&!await foregroundProbe.start())return;
          if(win.isDestroyed()||nativeMoving||nativeResizing||win.__edgeResizing||win.isMaximized())return;
          const latest=win.getBounds(),target=fitWorkArea(latest,screen.getDisplayMatching(latest).workArea,2);
          const physical=screen.dipToScreenRect(win,target);let resize=latest.width-target.width>1||latest.height-target.height>1;
          const savedSize=win.__restorePhysicalSize;
          if(savedSize){
            const display=screen.getDisplayMatching(latest),scale=display.scaleFactor||1,limit=screen.dipToScreenRect(win,display.workArea);
            physical.width=Math.max(1,Math.min(Math.round(savedSize.width*scale/savedSize.scale),limit.width-Math.ceil(4*scale)));
            physical.height=Math.max(1,Math.min(Math.round(savedSize.height*scale/savedSize.scale),limit.height-Math.ceil(4*scale)));
            resize=true;
          }
          await foregroundProbe.placeOwnWindow(win.getNativeWindowHandle().readBigUInt64LE().toString(),physical,resize);
          if(savedSize)win.__restorePhysicalSize=null;
        }else win.setBounds(next);
      }
    } finally {adjusting=false;}
  };
  const schedule=()=>{clearTimeout(timer);timer=setTimeout(()=>fit().catch(error=>console.warn('窗口位置调整失败:',error.message)),60);};
  win.on('will-move',event=>{if(event.defaultPrevented)return;nativeMoving=true;clearTimeout(timer);});
  win.on('moved',()=>{nativeMoving=false;schedule();});
  win.on('will-resize',event=>{if(event.defaultPrevented)return;nativeResizing=true;win.__restorePhysicalSize=null;clearTimeout(timer);});
  win.on('resized',()=>{nativeResizing=false;schedule();});
  for(const event of ['move','resize','restore','unmaximize'])win.on(event,schedule);
  win.on('move',()=>clipFloatingSurface(win));
  win.on('show',()=>{schedule();state();});win.on('focus',state);win.on('blur',state);
  win.on('maximize',state);win.on('unmaximize',state);win.webContents.on('did-finish-load',state);
  screen.on('display-metrics-changed',schedule);screen.on('display-removed',schedule);
  win.once('closed',()=>{clearTimeout(timer);screen.removeListener('display-metrics-changed',schedule);screen.removeListener('display-removed',schedule);});
  schedule();
}

let cachedAsciiIconPath = '';
function ensureAsciiIconPath(sourceIco) {
  if (process.platform !== 'win32' || !sourceIco || !/\.ico$/i.test(sourceIco)) return sourceIco;
  if (/^[\x00-\x7F]*$/.test(sourceIco)) return sourceIco;
  if (cachedAsciiIconPath && fs.existsSync(cachedAsciiIconPath)) return cachedAsciiIconPath;
  try {
    const baseDir = process.env.LOCALAPPDATA && /^[\x00-\x7F]*$/.test(process.env.LOCALAPPDATA)
      ? path.join(process.env.LOCALAPPDATA, 'suira-desktop')
      : os.tmpdir();
    if (!/^[\x00-\x7F]*$/.test(baseDir)) return sourceIco;
    fs.mkdirSync(baseDir, { recursive: true });
    const target = path.join(baseDir, 'suira-app.ico');
    const srcBuf = fs.readFileSync(sourceIco);
    let needWrite = true;
    try {
      const dstBuf = fs.readFileSync(target);
      if (dstBuf.length === srcBuf.length && dstBuf.equals(srcBuf)) needWrite = false;
    } catch {}
    if (needWrite) fs.writeFileSync(target, srcBuf);
    cachedAsciiIconPath = target;
    return target;
  } catch {
    return sourceIco;
  }
}

function appWindowIcon() {
  const ico = assetPath('icon.ico');
  if (process.platform === 'win32' && fs.existsSync(ico)) return ensureAsciiIconPath(ico);
  return assetPath('suira-icon-runtime.png');
}

function appWindowDetails() {
  const ico = appWindowIcon();
  const appPath = typeof app.getAppPath === 'function' ? app.getAppPath() : __dirname;
  let execForRelaunch = process.execPath;
  if (!app.isPackaged && process.platform === 'win32' && /electron\.exe$/i.test(execForRelaunch)) {
    const branded = path.join(path.dirname(execForRelaunch), 'suira-dev.exe');
    if (fs.existsSync(branded)) execForRelaunch = branded;
  }
  const relaunchCommand = app.isPackaged ? `"${execForRelaunch}"` : `"${execForRelaunch}" "${appPath}"`;
  return {
    appId: APP_ID,
    ...(ico && /\.ico$/i.test(ico) ? { appIconPath: ico, appIconIndex: 0 } : {}),
    relaunchCommand,
    relaunchDisplayName: APP_NAME
  };
}

let pendingPanelIcons = null;
function boundPanelIcons() {
  const paths = [...new Set(Object.values(store.getPanelBindings())
    .filter(binding => binding.type === 'app' && /^[a-z]:[\\/]/i.test(binding.target))
    .map(binding => binding.target))];
  if (!paths.length) return null;
  const id = JSON.stringify(paths);
  if (pendingPanelIcons?.id === id) return pendingPanelIcons;
  const job = {id, icons:{}, previews:{}};
  pendingPanelIcons = job;
  const full = getAppIconLoader().getMany(paths).then(icons => {
    job.icons = icons;
  }).catch(() => {}).finally(() => {
    if (pendingPanelIcons === job) pendingPanelIcons = null;
  });
  // A cold resource helper can take longer than window creation. Start a
  // shell preview only for a cold batch and use each icon as soon as it arrives.
  const preview = new Promise(resolve => setTimeout(resolve, 30)).then(async () => {
    if (pendingPanelIcons !== job) return;
    await Promise.all(paths.map(async target => {
      try {
        const file = /\.lnk$/i.test(target) ? shell.readShortcutLink(target).target : target;
        if (!/^[a-z]:[\\/].*\.exe$/i.test(file)) return;
        const icon = await app.getFileIcon(file, {size:'large'});
        if (!icon.isEmpty()) job.previews[target] = icon.toDataURL();
      } catch {}
    }));
  });
  job.ready = Promise.race([full, preview]);
  return job;
}

function createQuickWindow() {
  const icons = boundPanelIcons();
  quickWindow = windowIpc.create('panel', {
    width: QUICK_WIDTH,
    height: QUICK_HEIGHT,
    show: false,
    frame: false,
    thickFrame: SYSTEM_GLASS,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: SYSTEM_GLASS,
    resizable: SYSTEM_GLASS,
    movable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    title: APP_NAME,
    icon: appWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 面板不需要拼写检查：关掉可以省下一个常驻的拼写服务进程
      spellcheck: false,
      // Hidden preparation must produce a fresh compositor frame before show.
      backgroundThrottling: false
    }
  });
  quickWindow.setAlwaysOnTop(true, 'floating');
  prepareFloatingSurface(quickWindow, 12, true);
  quickWindow.__instantTransitions=panelNative.disableTransitions(quickWindow);
  quickWindow.on('will-resize',event=>event.preventDefault());
  quickWindow.__firstIcons = icons;
  positionQuickPanel(quickWindow);
  quickWindow.__loaded=quickWindow.loadFile(path.join(__dirname, 'src', 'quickpanel.html'));
  quickWindow.__loaded.catch(error=>console.warn('面板加载失败:',error.message));
  quickWindow.setMenuBarVisibility(false);
  quickWindow.webContents.once('did-finish-load', () => {
    primeQuickFrame(quickWindow, quickWindow.__directApps);
  });
  quickWindow.on('blur', () => {
    if (!quickWindow || quickWindow.isDestroyed() || quickWindow.getChildWindows().length || quickWindow.__showingSync || altPeek.isPeekOpen || panelBindingPickerOpen || quickWindow.__panelDragging || isCaptureSurfaceActive() || quickWindow.webContents.isDevToolsOpened()) return;
    const win=quickWindow;
    setImmediate(()=>{if(quickWindow===win&&!win.isDestroyed()&&!win.__showingSync&&!win.isFocused()&&!altPeek.isPeekOpen&&!panelBindingPickerOpen&&!win.__panelDragging&&!isCaptureSurfaceActive())hideQuickPanel();});
  });
  quickWindow.on('show', () => {
    cancelIdleTeardown(quickWindow);
  });
  quickWindow.on('closed', () => { quickWindow?.__prepareShow?.cancel(); quickDragState = null; quickWindow = null; });
}

/**
 * 在唤起面板前记录目标窗口。
 * 对应开发方案第 7 节：唤起前记录 HWND、PID、进程启动时间。
 * 必须在面板获得焦点之前调用，否则读到的会是自己。
 */
async function rememberReturnTarget(selectionMethod = 'unknown',knownSnapshot) {
  try {
    const snapshot = knownSnapshot !== undefined ? knownSnapshot : await queryForeground();
    // 从动作面板进入剪贴板时，延续面板打开前的输入框。
    if (snapshot && Number(snapshot.pid) !== process.pid) returnTarget = captureTarget(snapshot, { selectionMethod });
    else if (!snapshot) returnTarget = null;
  } catch {
    returnTarget = null;
  }
  return returnTarget;
}

/* ---------- 浮层生命周期：用完一段时间就还内存 ---------- */

/*
 * 隐藏窗口闲置后回收；动作面板和剪贴板保留 8 秒，其他浮层默认保留 15 秒。
 * 截图隐藏时立即释放图像和画布，兼顾再次唤起速度与大图内存占用。
 */
const HOT_WINDOW_IDLE_MS = 15 * 1000;
const HOT_LAUNCHER_IDLE_MS = 8 * 1000;
const MAIN_WINDOW_IDLE_MS = 10 * 1000;

/** 窗口隐藏后开始计时；期间被再次唤起会取消。 */
function scheduleIdleTeardown(win, label, delay = HOT_WINDOW_IDLE_MS) {
  if (!win || win.isDestroyed()) return;
  cancelIdleTeardown(win);
  win.__teardownTimer = setTimeout(async () => {
    win.__teardownTimer = null;
    if (win.isDestroyed() || win.isVisible()) return;
    if (win === clipboardBarWindow && win.__hasDraft) return;
    if (win === mainWindow) {
      try {
        await flushRendererDrafts(win);
      } catch (error) {
        reportDiagnostic('warn', 'idle-renderer-flush', error);
        return;
      }
      if (win.isDestroyed() || win.isVisible() || win.__teardownTimer) return;
    }
    console.log(`[窗口] ${label} 闲置超时，释放渲染进程`);
    // closed listeners can null out the window references synchronously.
    const lastMain = mainWindow;
    const releaseImages = win === clipboardBarWindow || win === mainWindow || win === overlayWindow;
    win.destroy();
    if (releaseImages) {
      if (![mainWindow,clipboardBarWindow].some(w=>w && !w.isDestroyed() && w.isVisible())) store?.previews?.release();
      trimClipboardImageCaches();
      if (win === lastMain) require('./lib/desktop-lifecycle').releaseStartupPages(
        () => !isQuitting && !captureBusy && !longCapture && !localTasks.busy() && !BrowserWindow.getAllWindows().length,
        reportDiagnostic
      );
    }
  }, delay);
  if (win.__teardownTimer.unref) win.__teardownTimer.unref();
}

function cancelIdleTeardown(win) {
  if (!win || !win.__teardownTimer) return;
  clearTimeout(win.__teardownTimer);
  win.__teardownTimer = null;
}

let quickFrameRevision=0;
function primeQuickFrame(win, launchpad = false){
  if(!win||win.isDestroyed())return Promise.resolve();
  const token=++quickFrameRevision;
  const mode = launchpad || store?.getSettings().panelPresentation === 'fullscreen' ? 'fullscreen' : 'window';
  win.__prepareShow?.cancel();
  win.__frameReady=new Promise(resolve=>{
    const timer=setTimeout(()=>{if(win.__prepareShow?.token===token)win.__prepareShow=null;resolve();},2000);
    const finish=()=>{clearTimeout(timer);if(win.__prepareShow?.token===token)win.__prepareShow=null;resolve();};
    win.__prepareShow={token,finish,cancel:finish};
    win.webContents.send('quick:prepare',{token,mode,view:launchpad?'apps':undefined});
  });
  return win.__frameReady;
}
function toggleLaunchpad() {
  altPeek.resetAll();
  if (captureBusy || longCapture || longCaptureStarting || shortcutCaptureActive) return;
  if (quickWindow?.__directApps && (quickWindow.__showRequested || quickWindow.isVisible())) hideQuickPanel();
  else return showQuickPanel({ launchpad: true });
}

async function showQuickPanel({ focus = true, launchpad = false } = {}) {
  appIndex.deferWarmup();
  if (!quickWindow || quickWindow.isDestroyed()) createQuickWindow();
  const win=quickWindow,revision=++quickShowRevision;win.__showRequested=true;
  win.__directApps = launchpad;
  try {
    cancelIdleTeardown(win);
    // Capture the exact pre-focus process identity without waiting on helper IO.
    win.__workbenchId = mainWindow?.isFocused() ? mainWindow.id : null;
    let snapshot=panelNative.foreground({ withFocus: true });
    const desktopForeground = Boolean(snapshot ? snapshot.isDesktop : panelNative.isDesktopForeground());
    if(!snapshot && !desktopForeground)snapshot=await Promise.race([queryForeground(),new Promise(resolve=>setTimeout(()=>resolve(null),100))]);
    await rememberReturnTarget('panel',snapshot);quickInvocationTarget=clipboardTarget(snapshot,process.pid);if(quickInvocationTarget&&snapshot?.focusHwnd)quickInvocationTarget.focusHwnd=snapshot.focusHwnd;returnTarget=quickInvocationTarget;panelSelection=null;
    if(!launchpad&&focus&&!desktopForeground&&store?.getSettings().selectionEnabled&&snapshot&&Number(snapshot.pid)!==process.pid&&foregroundProbe.isReady()){
      const identified=await foregroundProbe.query(snapshot.hwnd);
      const isExplorerDesktop=identified?.processName?.toLowerCase()==='explorer'&&(!identified.title||identified.title==='Program Manager');
      if(identified&&!isExplorerDesktop&&revision===quickShowRevision){
        if(store.getSettings().recordClipboard)await pollClipboard();
        panelSelection=await selectionReader.read(identified,store.getSettings());
        if(panelSelection)panelSelection.returnTarget=quickInvocationTarget;
      }
    }
    if(revision!==quickShowRevision||win.isDestroyed())return;
    await win.__loaded;
    if (revision!==quickShowRevision || win.isDestroyed()) return;
    if (launchpad || !win.isVisible()) {
      const resized = positionQuickPanel(win, launchpad ? 'fullscreen' : undefined, { skipClip: true });
      if (launchpad || resized) primeQuickFrame(win, launchpad);
    }
    await win.__frameReady;
    // Coalesce a hide/toggle queued in the same input turn without a timed fade.
    await new Promise(resolve=>setImmediate(resolve));
    if(revision!==quickShowRevision||win.isDestroyed())return;
    const wasVisible=win.isVisible();
    win.__showingSync = Boolean(focus);
    try {
      if(!wasVisible){
        if (!win.isAlwaysOnTop()) win.setAlwaysOnTop(true, 'floating');
        if(focus)win.show();
        else win.showInactive();
      }
      if(focus){
        win.moveTop();
        win.focus();
        if(!win.isFocused()||desktopForeground){
          panelNative.forceForeground(win);
          win.focus();
        }
        if (win.isFocused() && !win.webContents.isFocused()) win.webContents.focus();
      }
    } finally {
      win.__showingSync = false;
    }
    if(!wasVisible){
      appIndex.deferWarmup(220);
      win.webContents.send('quick:shown');
      scheduleUpdateCheck();
    }
    win.webContents.send('quick:selection',panelSelection?{...panelSelection,returnTarget:undefined}:null);
  } catch (error) {
    if (!win.isDestroyed() && revision === quickShowRevision) {
      console.warn('面板显示失败:',error.message);
      // A rejected load cannot succeed on the next toggle. Discard that hidden renderer.
      if (!win.isVisible()) win.destroy();
    }
  }
  finally{if(!win.isDestroyed()&&revision===quickShowRevision)win.__showRequested=false;}
}

function hideQuickPanel() {
  quickShowRevision++;
  altPeek.resetPeek();
  if (quickWindow && !quickWindow.isDestroyed()) {
    if (!quickWindow.__showRequested && !quickWindow.isVisible()) return;
    quickWindow.__panelDragging = false;
    quickDragState = null;
    quickWindow.__directApps = false;
    quickWindow.__showRequested=false;quickWindow.__prepareShow?.cancel();
    quickWindow.hide();
    // Keep the panel warm briefly for repeated hotkey use.
    primeQuickFrame(quickWindow);
    scheduleIdleTeardown(quickWindow, '动作面板', HOT_LAUNCHER_IDLE_MS);
  }
}

function toggleQuickPanel() {
  if (quickWindow && (quickWindow.__showRequested || (quickWindow.isVisible() && quickWindow.isFocused()))) hideQuickPanel();
  else showQuickPanel();
}

/* ---------- 浮引岛（文件中转） ---------- */

/**
 * 浮引岛的完整状态。渲染层只拿引用与元数据，文件本体不进入渲染进程。
 * @returns {{ok:boolean, items:object[], policy:'copy'|'move', expanded:boolean, mode:string, maxItems:number, visible:boolean}}
 */
function islandState() {
  const snapshot = store ? store.getIsland() : { items: [], policy: 'copy' };
  return {
    ok: true,
    items: snapshot.items,
    policy: snapshot.policy,
    expanded: islandMode === 'sheet',
    mode: islandMode,
    pinned: islandPinned,
    uiRevision: ISLAND_UI_REVISION,
    windowVisible: Boolean(islandWindow && !islandWindow.isDestroyed() && islandWindow.isVisible()),
    maxItems: ISLAND_MAX_ITEMS,
    wake: { ready:islandPointerProbe?.status === 'watching', error:islandWakeError },
    canUndo: islandUndoStack.length > 0,
    // 「可见」的语义变了：休眠态窗口虽然存在，但用户看不到，所以按形态判断
    visible: islandMode !== 'sleep' && Boolean(islandWindow && !islandWindow.isDestroyed() && islandWindow.isVisible())
  };
}

function broadcastIsland() {
  syncIslandFrame();
  broadcast('island:state', islandState());
}

/**
 * 岛窗口边界：当前显示器工作区顶边，顶部平齐，底部原生裁圆角。
 */
function islandBounds(mode = islandMode) {
  const display = screen.getAllDisplays().find(entry => entry.id === islandDisplayId) || screen.getPrimaryDisplay();
  const area = display.workArea;
  if (mode === 'sleep') return receiverBounds(area);
  const size = store?.getIsland().items.length ? ISLAND_SHEET : ISLAND_DROP;
  const width = Math.min(size.width, area.width);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    // 保留到屏幕顶边的拖放接收走廊，展开不能把指针甩到窗口外。
    y: Math.round(area.y),
    width,
    height: Math.min(size.height, area.height)
  };
}

function detectIslandWindowDragging() {
  if (islandWindowDragActive) return true;
  if (process.platform !== 'win32') return false;
  if (panelNative.isWindowMoveSizeActive()) {
    islandWindowDragActive = true;
    return true;
  }
  const cur = panelNative.foregroundRect();
  if (!cur) return false;
  if (!islandDragFgStart || islandDragFgStart.hwnd !== cur.hwnd) {
    islandDragFgStart = cur;
    return false;
  }
  if (Math.abs(cur.x - islandDragFgStart.x) >= 4 || Math.abs(cur.y - islandDragFgStart.y) >= 4) {
    islandWindowDragActive = true;
    return true;
  }
  return false;
}

function currentIslandReceiver(point) {
  if (!point?.down) return null;
  const windowDragging = detectIslandWindowDragging();
  const allowTopEdgeOrigin = process.platform === 'win32' ? panelNative.isDesktopForeground() : false;
  return shouldArmReceiver({
    displays: screen.getAllDisplays(),
    point,
    dragOrigin: islandDragOrigin,
    windowDragging,
    allowTopEdgeOrigin
  });
}

function syncIslandFrame() {
  const win = islandWindow;
  if (!win || win.isDestroyed()) return;
  const bounds = islandBounds(islandMode);
  win.setBounds(bounds);
  if (process.platform === 'win32') {
    try {
      // The native material stays off. The sheet paints the rounded surface.
      win.setShape(islandMode === 'sleep' ? [] : edgeWindowShape(bounds.width, bounds.height));
      panelNative.disableWindowBorder(win);
    } catch (error) { console.warn('[文件暂存] 使用半透明贴边外观:', error.message); }
  }
}

function revealIslandWindowAfterPaint(win) {
  if (!win || win.isDestroyed() || !win.__islandPaintReady) return false;
  if (islandMode === 'sleep') {
    const receiver = currentIslandReceiver(islandLastPointerPoint);
    if (!receiver) return false;
    islandDisplayId = receiver.id;
    win.setBounds(islandBounds('sleep'));
  }
  if (process.platform === 'win32') panelNative.disableWindowBorder(win);
  win.setIgnoreMouseEvents(false);
  if (!win.isVisible()) win.showInactive();
  return true;
}

function createIslandWindow() {
  if (islandWindow && !islandWindow.isDestroyed()) return islandWindow;
  islandWindow = windowIpc.create('island', {
    ...islandBounds(islandMode),
    show: false,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    // 自动出现不抢焦点；休眠时 hide + 鼠标穿透，拖动靠近后才启用接收。
    focusable: true,
    title: '随序 · 浮引岛',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 首帧需要在隐藏态完成透明合成；ready-to-show 后立即恢复节流。
      backgroundThrottling: false
    }
  });
  const islandWindowRef = islandWindow;
  islandWindowRef.__islandPaintReady = false;
  islandWindowRef.once('ready-to-show', () => {
    if (islandWindow !== islandWindowRef || islandWindowRef.isDestroyed()) return;
    islandWindowRef.__islandPaintReady = true;
    islandWindowRef.webContents.setBackgroundThrottling(true);
    revealIslandWindowAfterPaint(islandWindowRef);
  });
  islandWindowRef.setAlwaysOnTop(true, 'floating');
  islandWindowRef.setIgnoreMouseEvents(true);
  if (process.platform === 'win32') {
    try {
      islandWindow.setBackgroundMaterial('none');
      panelNative.disableWindowBorder(islandWindow);
    } catch (error) {
      reportDiagnostic('warn', 'island-background-material', error);
    }
  }
  islandWindow.loadFile(path.join(__dirname, 'src', 'island.html'));
  islandWindow.setMenuBarVisibility(false);
  islandWindow.webContents.once('did-finish-load', () => {
    pushIslandMode();
    islandWindow.webContents.send('island:state', islandState());
  });
  // 只处理实际操作后的失焦，忽略材质/形状初始化带来的系统激活变化。
  let islandHadFocus = false;
  islandWindow.on('focus', () => { islandHadFocus = true; });
  islandWindow.on('blur', () => {
    const wasFocused = islandHadFocus;
    islandHadFocus = false;
    if (wasFocused && !islandPinned && !islandPickingFiles && islandWindow?.isVisible() && islandMode !== 'sleep' && !isCaptureSurfaceActive()) setIslandMode('sleep');
  });
  islandWindow.on('closed', () => { islandWindow = null; islandMode = 'sleep'; });
  return islandWindow;
}

function pushIslandMode() {
  const win = islandWindow;
  if (!win || win.isDestroyed()) return;
  win.webContents.send('island:mode', islandMode);
  win.webContents.send('island:expanded', islandMode === 'sheet');
}

/** 唤醒岛：休眠 → 胶囊 → 卡片。任何一次交互都会把「回休眠」的计时清零。 */
function setIslandMode(mode) {
  // 彻底取消常驻胶囊。旧版 rail 请求也按隐藏处理。
  const next = mode === 'sheet' ? 'sheet' : 'sleep';
  if (next === 'sleep') islandPinned = false;
  clearIslandRest();
  const win = islandWindow;
  islandMode = next;
  if (win && !win.isDestroyed()) {
    if (next === 'sleep') { win.hide(); scheduleIdleTeardown(win, '文件中转', HOT_WINDOW_IDLE_MS); }
    else cancelIdleTeardown(win);
    syncIslandFrame();
    win.setIgnoreMouseEvents(next === 'sleep' || !win.__islandPaintReady);
    pushIslandMode();
    if (next !== 'sleep' && win.__islandPaintReady && !win.isVisible()) win.showInactive();
  }
  if (next !== 'sleep') scheduleIslandRest();
  return { ok: true, mode: next, expanded: next === 'sheet' };
}

/** 安排一次「没有交互就回休眠」：拖入文件后要让用户看清结果，不能立刻消失。 */
function scheduleIslandRest(delay = ISLAND_REST_MS) {
  clearIslandRest();
  if (islandPinned || islandPickingFiles) return;
  islandRestTimer = setTimeout(() => {
    islandRestTimer = null;
    if (islandMode === 'sleep' || islandPinned || islandPickingFiles) return;
    // showInactive 不产生 blur；截图期间或指针仍在卡片内时延迟休眠，避免截随序界面时卡片自动收起。
    if (isCaptureSurfaceActive() || (islandWindow && !islandWindow.isDestroyed() && contains(islandWindow.getBounds(), screen.getCursorScreenPoint()))) {
      scheduleIslandRest(delay);
      return;
    }
    setIslandMode('sleep');
  }, Math.max(600, delay));
  if (islandRestTimer.unref) islandRestTimer.unref();
}

function clearIslandRest() {
  if (!islandRestTimer) return;
  clearTimeout(islandRestTimer);
  islandRestTimer = null;
}

/** 托盘 / 工具箱入口：醒着就睡下，睡着就展开成卡片。 */
function toggleIsland() {
  if (islandMode === 'sleep') return showIsland();
  return hideIsland();
}

function showIsland() {
  const win = createIslandWindow();
  if (!win || win.isDestroyed()) return { ok: false, error: '浮引岛窗口创建失败' };
  islandDisplayId = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id;
  setIslandMode('sheet');
  win.webContents.send('island:state', islandState());
  return { ok: true, visible: true, mode: 'sheet' };
}

function hideIsland() {
  setIslandMode('sleep');
  return { ok: true, visible: false, mode: 'sleep' };
}

/** 兼容旧通道：expanded 只有「展开成卡片 / 收成胶囊」两种含义。 */
function setIslandExpanded(expanded) {
  return setIslandMode(expanded ? 'sheet' : 'sleep');
}

let quickPointerDown=false;
function handleIslandPointer(point) {
  // The pointer helper can be DPI-virtualized. Electron supplies the cursor
  // in the same DIP space as BrowserWindow bounds, including mixed-DPI screens.
  const dip = screen.getCursorScreenPoint();
  const dipPoint = { x: dip.x, y: dip.y, down: Boolean(point.down) };
  islandLastPointerPoint = dipPoint;
  const pressed = dipPoint.down && !quickPointerDown;
  const released = !dipPoint.down && quickPointerDown;
  quickPointerDown = dipPoint.down;
  if (pressed) {
    islandDragOrigin = { x: dipPoint.x, y: dipPoint.y };
    islandDragFgStart = process.platform === 'win32' ? panelNative.foregroundRect() : null;
    islandWindowDragActive = process.platform === 'win32' ? panelNative.isWindowMoveSizeActive() : false;
  } else if (released || !dipPoint.down) {
    islandDragOrigin = null;
    islandDragFgStart = null;
    islandWindowDragActive = false;
  }
  if (pressed && quickWindow?.isVisible() && !quickWindow.getChildWindows().length && !panelBindingPickerOpen && !quickWindow.__panelDragging && !isCaptureSurfaceActive() && !quickWindow.webContents.isDevToolsOpened()) {
    if (!contains(quickWindow.getBounds(), dip)) hideQuickPanel();
  }
  if (pressed && clipboardBarWindow && !clipboardBarWindow.isDestroyed() && clipboardBarWindow.isVisible()
    && !clipboardBarWindow.__shelfPinned && !clipboardBarWindow.__savingImage && !clipboardBarWindow.__pastingHistory
    && !isCaptureSurfaceActive() && !clipboardBarWindow.webContents.isDevToolsOpened()) {
    const inBar = contains(clipboardBarWindow.getBounds(), dip);
    const inPreview = Boolean(clipboardPreviewWindow && !clipboardPreviewWindow.isDestroyed()
      && clipboardPreviewWindow.isVisible() && contains(clipboardPreviewWindow.getBounds(), dip));
    if (!inBar && !inPreview && !clipboardBarWindow.getChildWindows().length && !clipboardPreviewWindow?.getChildWindows().length) hideClipboardBar();
  }
  const receiver = currentIslandReceiver(dipPoint);
  if ((!islandWindow || islandWindow.isDestroyed()) && !receiver) return;
  const win = createIslandWindow();
  if (islandMode !== 'sleep') {
    if (dipPoint.down && !islandPinned && !islandPickingFiles && !isCaptureSurfaceActive() && !contains(win.getBounds(), dipPoint)) setIslandMode('sleep');
    return;
  }
  if (!receiver) {
    win.setIgnoreMouseEvents(true);
    if (win.isVisible()) win.hide();
    if (!win.__teardownTimer) scheduleIdleTeardown(win, '文件中转', HOT_WINDOW_IDLE_MS);
    return;
  }
  cancelIdleTeardown(win);
  islandDisplayId = receiver.id;
  win.setBounds(islandBounds('sleep'));
  // The first paint is gated in revealIslandWindowAfterPaint; do not expose
  // Chromium's uncomposited white startup surface over the dragged window.
  if (win.__islandPaintReady) revealIslandWindowAfterPaint(win);
}

async function setupIslandPointer() {
  if (process.platform !== 'win32' || isQuitting) return;
  const useNative = nativeInputBridgeAvailable();
  const executable = useNative ? undefined : await nativeHost('island-pointer-host');
  if (isQuitting) return;
  if (!useNative && !executable) { islandWakeError = '拖动侦测未能启动，可从工具箱或托盘打开文件中转'; return; }
  islandPointerProbe = new IslandPointerProbe({ executable, useNative, onPointer:handleIslandPointer, onError:(message) => {
    islandWakeError = message;
    if (islandMode === 'sleep') hideIsland();
    console.warn('[文件中转] 拖动侦测不可用:', message);
  } });
  await islandPointerProbe.start();
}


/** 把路径加入暂存。去重、容量上限由 lib/island-model.js 决定。 */
async function addIslandPaths(paths) {
  if (!store) return { ...islandState(), ok: false, error: '数据层尚未就绪' };
  const incoming = (Array.isArray(paths) ? paths : [paths])
    .filter((value) => typeof value === 'string')
    .filter((value) => islandModel.isShelfablePath(value)).slice(0, 96);
  if (!incoming.length) return { ...islandState(), ok: false, error: '没有可暂存的文件路径' };
  const checked = await Promise.all(incoming.map(async (filePath) => {
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile() && !stat.isDirectory()) return null;
      return { path:filePath, kind:stat.isDirectory() ? 'folder' : islandModel.classifyPath(filePath) };
    } catch { return null; }
  }));
  const readable = checked.filter(Boolean);
  const skipped = incoming.length - readable.length;
  if (!readable.length) return { ...islandState(), ok:false, error:'拖入的文件已不存在或无法读取', skipped };
  const current = store.getIsland();
  // island-model 的入参是条目对象：这里把路径包装成只带 path 的条目，
  // 名称、类型、时间戳都由模型补齐（保持纯函数、便于测试）
  const result = islandModel.addShelfItems(current.items, readable, {
    cap: ISLAND_MAX_ITEMS
  });
  if (!result.added) return { ...islandState(), ok: true, added: 0, dropped: result.dropped };
  await store.updateIsland({ items: result.items });
  broadcastIsland();
  const win = islandWindow;
  if (win && !win.isDestroyed()) {
    setIslandMode('sheet');
    // 让用户看清"接住了什么"，几秒没动作再回休眠，不在屏幕上赖着
    scheduleIslandRest();
  }
  return { ...islandState(), ok: true, added: result.added, dropped: result.dropped, skipped };
}

/** 找到暂存条目并确认文件还在。 */
function findIslandItem(id) {
  if (!store) return null;
  const item = store.getIsland().items.find((entry) => entry.id === String(id || ''));
  if (!item) return null;
  return { item, exists: fs.existsSync(item.path) };
}

/**
 * 拖出：Electron 只能由主进程发起原生拖放。
 * 图标用应用图标缩小一档，资源管理器会据此显示拖动预览。
 */
async function startIslandDrag(id) {
  const found = findIslandItem(id);
  if (!found) return false;
  if (!found.exists) {
    toastToUser('文件已被移动或删除，无法拖出', 'error');
    return false;
  }
  const win = islandWindow;
  if (!win || win.isDestroyed()) return false;
  try {
    let icon = nativeImage.createFromPath(assetPath('suira-icon-runtime.png'));
    if (icon && !icon.isEmpty()) icon = icon.resize({ width: 32, height: 32 });
    else icon = undefined;
    win.webContents.startDrag({ file: found.item.path, icon });
    return true;
  } catch (error) {
    console.warn('拖出浮引岛失败:', error && error.message ? error.message : error);
    return false;
  }
}

async function openIslandItem(id) {
  const found = findIslandItem(id);
  if (!found) return { ok: false, error: '暂存条目不存在' };
  if (!found.exists) return { ok: false, error: '文件已被移动或删除' };
  try {
    const error = await shell.openPath(found.item.path);
    if (error) return { ok: false, error };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message || '打开失败' };
  }
}

function revealIslandItem(id) {
  const found = findIslandItem(id);
  if (!found) return { ok: false, error: '暂存条目不存在' };
  if (!found.exists) return { ok:false, error:'文件已被移动或删除' };
  shell.showItemInFolder(found.item.path);
  return { ok: true };
}

/* ---------- 剪贴板历史条（屏幕底部浮层） ---------- */

function clipboardBarBounds() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  return clipboardShelfBounds(display.workArea);
}

function createClipboardBarWindow() {
  if (clipboardBarWindow && !clipboardBarWindow.isDestroyed()) return clipboardBarWindow;
  clipboardBarWindow = windowIpc.create('clipboard', {
    ...clipboardBarBounds(),
    show: false,
    frame: false,
    thickFrame: SYSTEM_GLASS,
    roundedCorners: true,
    hasShadow: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    focusable: true,
    title: '随序 · 剪贴板',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  // 仅悬浮板保留原生透明磨砂，剪贴板历史条使用清晰纯色表面避免 Windows 透明发灰
  prepareFloatingSurface(clipboardBarWindow, 12, false);
  clipboardBarWindow.__instantTransitions = panelNative.disableTransitions(clipboardBarWindow);
  clipboardBarWindow.setAlwaysOnTop(true, 'floating');
  clipboardBarWindow.on('will-resize',event=>event.preventDefault());
  clipboardBarWindow.__loaded = clipboardBarWindow.loadFile(path.join(__dirname, 'src', 'clipboardbar.html'));
  clipboardBarWindow.__loaded.catch(error => console.warn('剪贴板条加载失败:', error.message));
  clipboardBarWindow.setMenuBarVisibility(false);
  const win = clipboardBarWindow;
  win.__shelfPinned = false;
  if (process.platform === 'win32') {
    // WM_ACTIVATE carries the previous HWND even when Windows has already changed focus.
    win.hookWindowMessage(0x0006, (wParam, lParam) => {
      if (!win.__shelfPinned || !win.isVisible() || wParam.readUInt16LE() !== 2) return;
      const previous = lParam.length === 8 ? lParam.readBigUInt64LE() : BigInt(lParam.readUInt32LE());
      // A pinned bar may be clicked from a different window on every paste.
      const handle = mainWindow?.getNativeWindowHandle();
      const workbenchHwnd = handle && (handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE()));
      win.__workbenchId = previous && previous === workbenchHwnd ? mainWindow.id : null;
      clipboardClickTarget = previous
        ? foregroundProbe.query(String(previous)).then(snapshot => clipboardTarget(snapshot, process.pid), () => null)
        : Promise.resolve(null);
    });
  }
  win.on('blur', () => {
    if (!win.getChildWindows().length && !win.__shelfPinned && !win.__savingImage && !win.__pastingHistory && !win.__previewOpen && !isCaptureSurfaceActive()) hideClipboardBar();
  });
  win.on('closed', () => {
    clipboardBarWindow = null;
    clipboardSessionTarget = null;
    clipboardClickTarget = null;
  });
  return clipboardBarWindow;
}

/** 每次唤出历史条，都记录这一次正在使用的窗口。 */
async function showClipboardBar({ fromPanel = false } = {}) {
  appIndex.deferWarmup();
  const revision = ++clipboardShowRevision;
  clipboardShowPending = true;
  const win = createClipboardBarWindow();
  if (!win || win.isDestroyed()) return { ok: false, error: '剪贴板历史条创建失败' };
  cancelIdleTeardown(win);
  // Keep internal destinations separate from native paste targets.
  const workbenchId = mainWindow?.isFocused() ? mainWindow.id
    : fromPanel && quickWindow?.isFocused() ? quickWindow.__workbenchId : null;
  // 优先走进程内同步 Win32 句柄快照（<1ms），避免每次等待外部助手管道往返。
  let current = panelNative.foreground({ withFocus: true });
  const loadedPromise = win.__loaded;
  if (!current) {
    current = await Promise.race([queryForeground(), new Promise(resolve => setTimeout(() => resolve(null), 100))]);
  }
  try {
    await loadedPromise;
  } catch (error) {
    if (revision === clipboardShowRevision) {
      clipboardShowPending = false;
      if (!win.isDestroyed()) win.destroy();
    }
    return { ok: false, error: '剪贴板加载失败，请重新打开' };
  }
  if (revision !== clipboardShowRevision || win.isDestroyed()) return { ok: true, visible: false };
  const fallbackTarget = fromPanel && quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible()
    ? quickInvocationTarget : null;
  clipboardSessionTarget = clipboardTarget(current, process.pid, fallbackTarget);
  win.__workbenchId = clipboardSessionTarget ? null : workbenchId;
  if (clipboardSessionTarget && current?.focusHwnd && !clipboardSessionTarget.focusHwnd) {
    clipboardSessionTarget.focusHwnd = current.focusHwnd;
  }
  clipboardClickTarget = null;
  clipboardShowPending = false;
  hideQuickPanel();
  const nextBounds = clipboardBarBounds();
  const previousBounds = win.getBounds();
  if (['x', 'y', 'width', 'height'].some(key => nextBounds[key] !== previousBounds[key])) {
    win.setBounds(nextBounds);
  }
  win.show();
  win.focus();
  appIndex.deferWarmup(220);
  win.webContents.send('clipboard-bar:shown', { pro:hasProAccess(), pinned: win.__shelfPinned, revision: contentRevision });
  return { ok: true, visible: true };
}

function hideClipboardBar() {
  clipboardShowRevision++;
  clipboardShowPending = false;
  clipboardSessionTarget = null;
  clipboardClickTarget = null;
  closeClipboardPreview(false);
  if (clipboardBarWindow && !clipboardBarWindow.isDestroyed()) {
    clipboardBarWindow.__workbenchId = null;
    clipboardBarWindow.__shelfPinned = false;
    clipboardBarWindow.__previewOpen = false;
    clipboardBarWindow.hide();
    scheduleIdleTeardown(clipboardBarWindow, '剪贴板', HOT_LAUNCHER_IDLE_MS);
  }
  return { ok: true, visible: false };
}

function resolveClipboardPreviewState(state, step = 0) {
  const origIds = Array.isArray(state?.itemIds) ? state.itemIds : [];
  const origIndex = Math.max(0, Math.min(origIds.length - 1, Number(state?.index) || 0));
  const liveIds = origIds.filter(id => Boolean(store.getItem(id)));
  if (!liveIds.length) return { itemIds: [], index: 0 };

  const currentId = origIds[origIndex];
  const livePos = currentId ? liveIds.indexOf(currentId) : -1;
  if (livePos >= 0) {
    const delta = step === 0 ? 0 : (step < 0 ? -1 : 1);
    return { itemIds: liveIds, index: Math.max(0, Math.min(liveIds.length - 1, livePos + delta)) };
  }
  // 当前项已被删除：按原列表顺序寻找最近的存活邻项，不跳过紧邻记录
  let chosenId = '';
  if (step < 0) {
    for (let i = origIndex - 1; i >= 0; i--) {
      if (store.getItem(origIds[i])) { chosenId = origIds[i]; break; }
    }
    if (!chosenId) {
      for (let i = origIndex + 1; i < origIds.length; i++) {
        if (store.getItem(origIds[i])) { chosenId = origIds[i]; break; }
      }
    }
  } else {
    for (let i = origIndex + 1; i < origIds.length; i++) {
      if (store.getItem(origIds[i])) { chosenId = origIds[i]; break; }
    }
    if (!chosenId) {
      for (let i = origIndex - 1; i >= 0; i--) {
        if (store.getItem(origIds[i])) { chosenId = origIds[i]; break; }
      }
    }
  }
  const index = chosenId ? Math.max(0, liveIds.indexOf(chosenId)) : 0;
  return { itemIds: liveIds, index };
}

const {
  readImagePreviewDataUrl,
  loadClipboardNativeImage, readStoredPng,
  stats: clipboardCacheStats, clear: clearClipboardCaches,
  trim: trimClipboardImageCaches
} = createClipboardImageLoader({ nativeImage });

async function buildClipboardPreviewPayload(expectedSeq = ++clipboardPreviewRequestSeq, step = 0) {
  const session = clipboardPreviewSession;
  let candidateBase = clipboardPreviewState;
  let currentStep = step;
  for (let pass = 0; pass < 3; pass++) {
    const resolved = resolveClipboardPreviewState(candidateBase, currentStep);
    if (!resolved.itemIds.length) {
      if (expectedSeq !== clipboardPreviewRequestSeq || session !== clipboardPreviewSession) {
        return { ok: false, stale: true, seq: expectedSeq };
      }
      clipboardPreviewState = { itemIds: [], index: 0 };
      return { ok: true, empty: true, item: null, index: 0, total: 0, seq: expectedSeq, session };
    }
    const id = resolved.itemIds[resolved.index];
    const item = store.getItem(id);
    if (!item) {
      candidateBase = resolved;
      currentStep = 0;
      continue;
    }
    let imageDataUrl = '';
    if (item.kind === 'image' && item.filePath) {
      try {
        imageDataUrl = await readImagePreviewDataUrl(item.filePath);
      } catch {
        imageDataUrl = item.thumbnail || '';
      }
    }
    if (expectedSeq !== clipboardPreviewRequestSeq || session !== clipboardPreviewSession) {
      return { ok: false, stale: true, seq: expectedSeq };
    }
    // 异步解码完成后复核条目与列表存活状态，仅在提交给渲染层时更新已显示状态，避免解码期间按键跳过相邻项
    const freshItem = store.getItem(id);
    if (!freshItem) {
      candidateBase = resolved;
      currentStep = 0;
      continue;
    }
    const freshLiveIds = resolved.itemIds.filter(itemId => Boolean(store.getItem(itemId)));
    const freshIndex = freshLiveIds.indexOf(id);
    if (freshIndex < 0) {
      candidateBase = resolved;
      currentStep = 0;
      continue;
    }
    clipboardPreviewState = { itemIds: freshLiveIds, index: freshIndex };
    clipboardPreviewCurrentItemId = freshItem.id;
    return {
      ok: true,
      item: freshItem,
      index: freshIndex,
      total: freshLiveIds.length,
      imageDataUrl,
      seq: expectedSeq,
      session
    };
  }
  if (expectedSeq !== clipboardPreviewRequestSeq || session !== clipboardPreviewSession) {
    return { ok: false, stale: true, seq: expectedSeq };
  }
  clipboardPreviewState = { itemIds: [], index: 0 };
  clipboardPreviewCurrentItemId = '';
  return { ok: true, empty: true, item: null, index: 0, total: 0, seq: expectedSeq, session };
}

function closeClipboardPreview(restoreBarFocus = true) {
  clipboardPreviewSession++;
  clipboardPreviewRequestSeq++;
  clipboardPreviewCurrentItemId = '';
  if (clipboardBarWindow && !clipboardBarWindow.isDestroyed()) {
    clipboardBarWindow.__previewOpen = false;
  }
  if (clipboardPreviewWindow && !clipboardPreviewWindow.isDestroyed()) {
    clipboardPreviewWindow.hide();
  }
  if (restoreBarFocus && clipboardBarWindow && !clipboardBarWindow.isDestroyed() && clipboardBarWindow.isVisible()) {
    clipboardBarWindow.focus();
  }
}

function previewBarBounds() {
  return clipboardBarWindow && !clipboardBarWindow.isDestroyed() && clipboardBarWindow.isVisible()
    ? clipboardBarWindow.getBounds()
    : null;
}

function syncClipboardPreviewBounds(item) {
  if (!clipboardPreviewWindow || clipboardPreviewWindow.isDestroyed() || !item) return;
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const bounds = computeClipboardPreviewBounds(item, area, previewBarBounds());
  clipboardPreviewExpectedSize = { width: bounds.width, height: bounds.height };
  try { clipboardPreviewWindow.setBounds(bounds); } catch {}
}

async function openClipboardPreview(payload = {}) {
  const rawId = String(payload?.itemId || '');
  const list = Array.isArray(payload?.itemIds)
    ? payload.itemIds.map(id => String(id || '')).filter(Boolean)
    : [];
  const itemIds = list.length ? list : (rawId ? [rawId] : []);
  const index = Math.max(0, itemIds.indexOf(rawId));
  const initialItem = itemIds.length ? store.getItem(itemIds[index]) : null;
  if (!initialItem) {
    return { ok: false, error: '找不到要预览的记录' };
  }
  const session = ++clipboardPreviewSession;
  const reqSeq = ++clipboardPreviewRequestSeq;
  clipboardPreviewState = { itemIds, index };
  clipboardPreviewCurrentItemId = initialItem.id;
  const payloadPromise = buildClipboardPreviewPayload(reqSeq, 0);
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const { x, y, width, height } = computeClipboardPreviewBounds(initialItem, area, previewBarBounds());
  clipboardPreviewExpectedSize = { width, height };
  if (!clipboardPreviewWindow || clipboardPreviewWindow.isDestroyed()) {
    const created = windowIpc.create('clipboardPreview', {
      x, y, width, height,
      show: false, frame: false, thickFrame: false, hasShadow: false, transparent: true,
      resizable: false, maximizable: false,
      backgroundColor: '#00000000', alwaysOnTop: true, skipTaskbar: true,
      title: '随序 · 剪贴板预览', icon: appWindowIcon(),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false
      }
    });
    clipboardPreviewWindow = created;
    created.setAlwaysOnTop(true, 'floating');
    // 共享加载 Promise 上挂唯一失败清理器：多次并发打开共用同一失败加载时统一清理窗口与当前会话，避免锁住 __previewOpen
    created.__loaded = created.loadFile(path.join(__dirname, 'src', 'clipboard-preview.html')).catch(error => {
      if (clipboardPreviewWindow === created) {
        clipboardPreviewWindow = null;
        clipboardPreviewSession++;
        clipboardPreviewRequestSeq++;
        if (clipboardBarWindow && !clipboardBarWindow.isDestroyed()) clipboardBarWindow.__previewOpen = false;
      }
      if (!created.isDestroyed()) created.destroy();
      throw error;
    });
    created.__loaded.catch(() => {});
    created.setMenuBarVisibility(false);
    created.on('blur', () => {
      if (clipboardPreviewWindow !== created || created.isDestroyed() || created.getChildWindows().length || !created.isVisible() || created.__savingImage || created.__contextMenuOpen) return;
      const blurSession = clipboardPreviewSession;
      setTimeout(() => {
        if (clipboardPreviewSession !== blurSession || clipboardPreviewWindow !== created || created.isDestroyed() || !created.isVisible() || created.isFocused() || created.__savingImage || created.__contextMenuOpen) return;
        const barFocused = Boolean(clipboardBarWindow && !clipboardBarWindow.isDestroyed() && clipboardBarWindow.isFocused());
        if (barFocused) closeClipboardPreview(false);
        else if (clipboardBarWindow && !clipboardBarWindow.isDestroyed() && !clipboardBarWindow.__shelfPinned && !isCaptureSurfaceActive()) hideClipboardBar();
        else closeClipboardPreview(false);
      }, 40);
    });
    created.on('closed', () => {
      if (clipboardPreviewWindow === created) {
        clipboardPreviewSession++;
        clipboardPreviewRequestSeq++;
        clipboardPreviewWindow = null;
        if (clipboardBarWindow && !clipboardBarWindow.isDestroyed()) clipboardBarWindow.__previewOpen = false;
      }
    });
  } else {
    clipboardPreviewWindow.setBounds({ x, y, width, height });
  }
  const win = clipboardPreviewWindow;
  if (clipboardBarWindow && !clipboardBarWindow.isDestroyed()) {
    clipboardBarWindow.__previewOpen = true;
  }
  try {
    await win.__loaded;
  } catch (error) {
    return { ok: false, error: error?.message || '预览窗口加载失败' };
  }
  const initialPayload = await payloadPromise.catch(() => null);
  if (
    session !== clipboardPreviewSession ||
    clipboardPreviewWindow !== win || win.isDestroyed() ||
    !clipboardBarWindow || clipboardBarWindow.isDestroyed() ||
    !clipboardBarWindow.isVisible() || !clipboardBarWindow.__previewOpen
  ) {
    return { ok: false, canceled: true };
  }
  if (initialPayload?.ok && !initialPayload.stale) {
    win.webContents.send('clipboard-preview:shown', initialPayload);
  } else {
    win.webContents.send('clipboard-preview:shown');
  }
  win.show();
  win.focus();
  return { ok: true };
}

function toggleClipboardBar() {
  if (clipboardShowPending || (clipboardBarWindow && !clipboardBarWindow.isDestroyed() && clipboardBarWindow.isVisible())) {
    return hideClipboardBar();
  }
  return showClipboardBar();
}

/* ---------- 面板布局轮换 / 钉图显隐 / 按住型唤起 ---------- */

function toastToUser(message, type = 'info') {
  broadcast('app:toast', { message, type });
}

/**
 * 面板布局轮换（原产品 onPanelCycleLayout）：动作 → 应用 → 工具箱 → 动作。
 * 面板没显示时先显示，并停在第一个布局，避免「按一下只换了个看不见的东西」。
 */
async function cyclePanelMode() {
  const visible = quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible();
  if (!visible) await showQuickPanel();
  // The renderer owns the current tab, including changes made by mouse or Ctrl+Tab.
  if (quickWindow && !quickWindow.isDestroyed()) quickWindow.webContents.send('quick:mode', visible ? 'next' : 'actions');
}

/**
 * 钉图显隐（原产品 onPinnedImageVisibilityShortcut）：
 * 有可见的钉图就全部隐藏，全部隐藏时再按一次全部恢复。
 */
/** 按住型唤起的下发给设置页的状态。 */
function momentaryStatus() {
  const accelerator = momentaryAccelerator();
  if (!accelerator) return { ok: true, accelerator: '', error: '', watching: false, cleared: true };
  if (shortcutCaptureActive) return { ok: true, accelerator, watching: false, recording: true, error: '' };
  if(!globalShortcutsEnabled() && accelerator) return {ok:true,accelerator,watching:false,localOnly:true,error:''};
  const watching = Boolean(momentaryProbe && momentaryProbe.status === 'watching');
  return {
    ok: watching,
    accelerator,
    // 失败原因要具体：设置页直接展示这一句，不能只说「未运行」
    error: watching ? '' : (momentaryError || '按住型侦测未运行'),
    watching
  };
}

function dismissAltPeek() {
  altPeek.dismissPeek();
}

let altPeekGen = 0;
let altPeekStopping = Promise.resolve();
async function setupAltPeekProbe() {
  const gen = ++altPeekGen;
  if (altPeekProbe) {
    const prev = altPeekProbe;
    altPeekProbe = null;
    altPeekStopping = altPeekStopping.catch(() => {}).then(() => prev.stop());
  }
  await altPeekStopping;
  if (gen !== altPeekGen) return { ok: true, watching: false };
  altPeek.resetAll();
  const enabled = globalShortcutsEnabled() && store?.getSettings().altHoldPeek !== false && !shortcutCaptureActive;
  if (!enabled || process.platform !== 'win32') return { ok: true, watching: false };
  const useNative = nativeInputBridgeAvailable();
  const keyWatchHost = useNative ? '' : await nativeHost('key-watch-host');
  if (gen !== altPeekGen) return { ok: true, watching: false };
  if (!globalShortcutsEnabled() || store?.getSettings().altHoldPeek === false || shortcutCaptureActive) {
    return { ok: true, watching: false };
  }
  const probe = new KeyWatchProbe({
    vkCodes: ALT_PEEK_VK_CODES,
    excludeVkCodes: ALT_PEEK_EXCLUDE_VK_CODES,
    pollMs: 25,
    autoRestart: true,
    scriptPath: assetPath('key-watch.ps1'),
    nativeHost: keyWatchHost || '',
    useNative,
    onDown: () => { if (altPeekProbe === probe) altPeek.onDown(); },
    onUp: (info) => { if (altPeekProbe === probe) altPeek.onUp(info); },
    onError: () => reportDiagnostic('warn', 'alt-peek-helper'),
    onDiagnostic: (event, error) => reportDiagnostic('warn', event, error)
  });
  altPeekProbe = probe;
  const started = await probe.start();
  if (gen !== altPeekGen) {
    await probe.stop();
    return { ok: true, watching: false };
  }
  return started;
}

// Optional side buttons share the native input pump and respect shortcut capture.
let launcherMouseWatch = null;
async function syncLauncherMouse() {
  const key = store?.getSettings().launchpadMouse;
  const vk = key === 'back' ? 5 : key === 'forward' ? 6 : 0;
  const enabled = vk && globalShortcutsEnabled() && !shortcutCaptureActive && !isQuitting;
  if (enabled && launcherMouseWatch?.vk === vk) return true;
  const old = launcherMouseWatch;
  launcherMouseWatch = null;
  if (old) await old.adapter.stop();
  if (!enabled) return true;
  if (!nativeInputBridgeAvailable()) return false;
  const adapter = require('./lib/native-input-bridge').createNativeKeyWatchAdapter({
    vkCodes: [vk],
    onDown: () => {
      if (launcherMouseWatch?.adapter === adapter && globalShortcutsEnabled()) toggleLaunchpad();
    },
    onError: () => reportDiagnostic('warn', 'launchpad-mouse')
  });
  launcherMouseWatch = { vk, adapter };
  const result = await adapter.start();
  if (!result.ok && launcherMouseWatch?.adapter === adapter) launcherMouseWatch = null;
  return result.ok;
}

// Clear all watchers while recording a shortcut, then restore the configured triggers.
async function setupMomentaryProbe() {
  await syncLauncherMouse();
  await setupAltPeekProbe().catch(error => reportDiagnostic('warn', 'alt-peek-setup', error));
  const accelerator = momentaryAccelerator();
  if (momentaryProbe) {
    await momentaryProbe.stop();
    momentaryProbe = null;
  }
  if (momentaryOpened) hideQuickPanel();
  momentaryOpened = false;
  if (!accelerator || !globalShortcutsEnabled() || shortcutCaptureActive) {
    if (!shortcutCaptureActive) momentaryError = '';
    publishShortcutStatus();
    return { ok: true, watching: false, localOnly: shortcutCaptureActive };
  }
  const validation=validateMomentaryAccelerator(accelerator);
  if(!validation.ok){momentaryError=validation.error;publishShortcutStatus();return {ok:false,error:momentaryError};}
  const useNative = nativeInputBridgeAvailable();
  const keyWatchHost = useNative ? '' : await nativeHost('key-watch-host');
  // 用户可能在准备助手期间离开录制框；不要迟到地重新接管组合键。
  if (shortcutCaptureActive || accelerator !== momentaryAccelerator()) return { ok: true, watching: false, localOnly: true };
  momentaryProbe = new KeyWatchProbe({
    accelerator,
    autoRestart: true,
    scriptPath: assetPath('key-watch.ps1'),
    nativeHost: keyWatchHost || '',
    useNative,
    onDown: () => {
      if (quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible()) return;
      momentaryOpened = true;
      return showQuickPanel();
    },
    onUp: () => {
      if (!momentaryOpened) return;
      momentaryOpened = false;
      hideQuickPanel();
    },
    onError: () => reportDiagnostic('warn', 'key-watch-helper'),
    onDiagnostic: (event, error) => reportDiagnostic('warn', event, error)
  });
  const result = await momentaryProbe.start();
  const ok = Boolean(result && result.ok);
  if (ok) {
    momentaryError = '';
  } else {
    momentaryError = (result && result.error) || '按键侦测助手没有启动';
    console.warn('按住型侦测启动失败:', momentaryError);
  }
  publishShortcutStatus();
  return {
    ok,
    watching: momentaryProbe && momentaryProbe.status === 'watching',
    error: ok ? '' : momentaryError
  };
}

/** 录制快捷键时临时释放全局热键，避免旧绑定先于输入框收到同一组合键。 */
async function beginShortcutCapture() {
  if (!shortcutManager) return { ok: false, error: '快捷键尚未初始化' };
  if (!shortcutCaptureActive) {
    shortcutCaptureActive = true;
    registerShortcuts();
    await setupMomentaryProbe();
  }
  clearTimeout(shortcutCaptureTimer);
  shortcutCaptureTimer = setTimeout(() => {
    queuePanelConfiguration(() => endShortcutCapture()).catch(error => console.warn('恢复快捷键失败:', error.message));
  }, 60000);
  if (shortcutCaptureTimer.unref) shortcutCaptureTimer.unref();
  return { ok: true };
}

/** 退出录制或安全超时后，按当前设置重新注册全局快捷键。 */
async function endShortcutCapture() {
  clearTimeout(shortcutCaptureTimer);
  shortcutCaptureTimer = null;
  if (!shortcutCaptureActive) return { ok: true };
  shortcutCaptureActive = false;
  registerShortcuts();
  const momentary = await setupMomentaryProbe();
  return { ok: true, momentary };
}

/**
 * 尝试把内容放回原处。
 *
 * 严格遵循第 7 节：提交前重新校验目标；校验不通过就只复制并提示用户。
 * 原生助手完成目标实例校验、焦点检查与粘贴；失败时保留已复制内容。
 */
async function tryReturnToTarget(item, intent = 'return-and-paste', options = {}) {
  const settings = store.getSettings();
  const bar = options.clipboardBar;
  const barIsCurrent = () => !bar || (!bar.isDestroyed() && bar.isVisible() && options.revision === clipboardShowRevision);
  const target = Object.prototype.hasOwnProperty.call(options, 'targetOverride')
    ? options.targetOverride
    : options.clipboardBar ? options.target : returnTarget;

  // 无论是否能粘贴，都先完成复制——这是「已复制，切回目标后粘贴」的前提
  const plainText = Boolean(options.plainText);
  const probeWarm = intent !== 'copy-only' ? foregroundProbe.start().catch(() => {}) : null;
  try {
    // 图片条目要复制位图本身（底部剪贴板条选历史图片时就是这条路）；
    // 之前固定 writeClipboardText，会把图片粘成文件路径文本。
    const beforeWrite = typeof options.beforeWrite === 'function' ? options.beforeWrite : null;
    if (plainText) {
      if (item?.kind === 'image') throw Error('图片不支持纯文本粘贴');
      if (item?.kind === 'files') {
        const paths = [...new Set(String(item.text || item.filePath || '').split(/\r?\n/).filter(Boolean))];
        if (!paths.length) throw Error('没有可粘贴的文件路径');
        await writeClipboardText(paths.join('\n'), { beforeWrite });
      } else {
        const { normalizePlainText } = require('./src/clipboard-color');
        const clean = normalizePlainText(item?.text || item?.filePath || '');
        if (!clean) throw Error('没有可粘贴的纯文本');
        await writeClipboardText(clean, { beforeWrite });
      }
    } else if (item?.kind === 'image') {
      // The fast HWND snapshot intentionally omits the process name. Look
      // up this exact target, never infer the destination from a chat title.
      const destination = bar && target && intent !== 'copy-only'
        ? await foregroundProbe.query(target.hwnd).catch(() => null) : null;
      const wechat = /^(?:WeChat|Weixin)(?:\.exe)?$/i.test(destination?.processName || '') &&
        decideCommit({ target, current: destination, intent, pasteAfterCopy: true }).canPaste;
      const canWrite = () => barIsCurrent() && (!beforeWrite || beforeWrite());
      if (wechat && path.isAbsolute(item.filePath || '') && /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(item.filePath)) {
        // WeChat accepts original image files through the same CF_HDROP
        // clipboard format used for multi-image paste.
        const file = await fsp.stat(item.filePath).catch(() => null);
        if (!file?.isFile() || !file.size) throw Error('原图片不存在或已被清理');
        if (!canWrite()) throw Error('操作会话已过期');
        writeClipboardFileList(bar, [item.filePath]);
      } else {
        const png = await readStoredPng(item, hashBuffer);
        const image = png ? null : await loadClipboardNativeImage(item.filePath);
        await writeClipboardImage(image, { beforeWrite: canWrite, png });
      }
    } else if ((bar || options.fileClipboardWindow) && item?.kind === 'files') {
      const files = [...new Set(String(item.text || item.filePath || '').split(/\r?\n/).filter(Boolean))];
      if (!files.length || files.some(file => !islandModel.isShelfablePath(file))) throw Error('文件路径无效');
      if (beforeWrite && !beforeWrite()) throw new Error('操作会话已过期');
      writeClipboardFileList(bar || options.fileClipboardWindow, files);
    } else {
      await writeClipboardText(item?.text || item?.filePath || '', { beforeWrite });
    }
  } catch (error) {
    // 复制本身失败时必须是失败结果：渲染层据此显示红色错误，
    // 不能返回 ok:true 把「复制失败」当成功提示出去。
    return { copied: false, copyFailed: true, canPaste: false, message: `复制失败：${error.message}` };
  }

  if ((bar || options.fileClipboardWindow) && intent === 'copy-only') return { copied: true, canPaste: false, message: '已复制' };
  if (!barIsCurrent()) return { copied: true, canPaste: false, message: '已复制，请按 Ctrl+V 粘贴' };
  if (probeWarm) await probeWarm;
  const fastForeground = panelNative.foreground();
  let current = null;
  if (fastForeground && Number(fastForeground.pid) === process.pid && target) {
    // 提交时前台是随序自己的浮层：省去一次多余的 foreground 查询，直接校验原目标窗口。
    current = await foregroundProbe.query(target.hwnd);
  } else {
    current = await queryForeground();
    if (current && Number(current.pid) === process.pid && target) current = await foregroundProbe.query(target.hwnd);
  }
  const decision = decideCommit({ target, current, intent,
    pasteAfterCopy: options.clipboardBar || options.explicitPaste || Boolean(settings.pasteAfterCopy) });

  if (!decision.canPaste) {
    // 校验未通过（目标已关闭 / 用户切换了窗口 / 权限不匹配），或用户只要复制
    return { ...decision, canPaste: false, copied: true, message: options.clipboardBar&&intent!=='copy-only'?'已复制，请在当前输入框按 Ctrl+V 粘贴':decision.message };
  }

  const hideCaptureAfterPaste = () => {
    if (options.captureOverlay) { mainWasVisible = false; hideOverlayWindow({ restoreMain: false }); }
  };
  // 原生助手先验证前台仍是随序，再切回目标注入；提前隐藏会让底下的
  // 其他窗口变成前台，被正确的焦点保护拒绝。成功后才收起截图层。
  // 只有当前前台进程能把置前权限交给助手，权限限定到这一助手 PID。
  await foregroundProbe.start();
  if (!barIsCurrent()) return { copied: true, canPaste: false, message: '已复制，请按 Ctrl+V 粘贴' };
  panelNative.allowForeground(foregroundProbe.child?.pid);
  if (options.isCurrent && !options.isCurrent()) return { copied: true, canPaste: false, message: '已复制，窗口已切换，请手动粘贴' };
  const nativePaste = await foregroundProbe.pasteTo(target);
  if (!nativePaste.unsupported) {
    if (nativePaste.ok) hideCaptureAfterPaste();
    return { ...decision, canPaste: nativePaste.ok, pasted: nativePaste.ok,
      message: nativePaste.ok ? (options.clipboardBar?'已粘贴到当前窗口':'已粘贴到原窗口') : '已复制，请按 Ctrl+V 粘贴' };
  }

  if (bar) return { ...decision, canPaste: false, pasted: false, message: '已复制，请按 Ctrl+V 粘贴' };
  const focused = await focusWindowForReturn(target);
  if (!focused) {
    return { ...decision, canPaste: false, pasteUnsupported: true, message: '已复制，切回目标后粘贴' };
  }

  // 留出焦点切换时间，否则按键可能落到随序自己身上
  await new Promise((resolve) => setTimeout(resolve, RETURN_FOCUS_DELAY));
  const injected = await inputInjector.paste();
  if (!injected.ok) {
    return {
      ...decision,
      canPaste: false,
      pasteUnsupported: true,
      message: `已复制，请手动粘贴（${injected.error || '注入失败'}）`
    };
  }
  hideCaptureAfterPaste();
  return { ...decision, canPaste: true, pasted: true, message: options.clipboardBar?'已粘贴到当前窗口':'已粘贴到原窗口' };
}

/**
 * 把之前记录的目标窗口切到前台。
 *
 * 调用前已由 validateTarget 确认 HWND 仍属于同一进程实例，
 * 这里只负责置前。失败返回 false，由调用方降级为「仅复制」。
 */
async function focusWindowForReturn(target) {
  const hwnd = normalizeHwnd(target?.hwnd);
  if (!hwnd) return false;
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SuiraFocus {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    public static bool Focus(long handle) {
        IntPtr h = new IntPtr(handle);
        if (!IsWindow(h)) return false;
        ShowWindow(h, 9);
        return SetForegroundWindow(h);
    }
}
'@
$ok = [SuiraFocus]::Focus([long]${hwnd})
[Console]::Out.Write((ConvertTo-Json @{ ok = $ok } -Compress))
`;
  try {
    const output = await new Promise((resolve, reject) => execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script
    ], { encoding: 'utf8', windowsHide: true, timeout: 4000 }, (error, stdout) => error ? reject(error) : resolve(stdout)));
    return JSON.parse(String(output).trim()).ok === true;
  } catch {
    return false;
  }
}

let markdownFiles;
const pendingMarkdownFiles=markdownPaths(process.argv.slice(app.isPackaged?1:2));
let markdownOpenChain=Promise.resolve();
function queueMarkdownFiles(files) {
  pendingMarkdownFiles.push(...files.slice(0,32));
  if(!markdownFiles)return;
  markdownOpenChain=markdownOpenChain.then(async()=>{
    while(pendingMarkdownFiles.length){
      const file=pendingMarkdownFiles.shift();
      try {
        const result=await markdownFiles.open(file);
        const win=showWorkspaceWindow('markdown');win.__openedDoc=result.item.id;
        if (!win.webContents.isLoadingMainFrame()) {
          win.__openedDoc = '';
          win.webContents.send('workspace:file-opened', { id: result.item.id, recovered: result.recovered });
        }
        broadcast('content:changed');
      } catch(error){dialog.showErrorBox('无法打开 Markdown',error.message);}
    }
  });
}
app.on('open-file',(event,file)=>{event.preventDefault();queueMarkdownFiles([file]);});
const workspaceWindows=new Map();
const relayRequests=new Map(),activeDocuments=new Map(),calendarDrafts=new Map();
app.on('browser-window-focus',(_event,win)=>{const active=activeDocuments.get(win.webContents.id);if(active)active.at=Date.now();});
app.on('browser-window-created',(_event,win)=>{const id=win.webContents.id;win.once('closed',()=>{activeDocuments.delete(id);calendarDrafts.delete(id);});});
function requestRelay(win,payload){
  return new Promise((resolve,reject)=>{
    const token=makeId('relay'),timer=setTimeout(()=>{relayRequests.delete(token);reject(Error('目标窗口未响应，请稍后重试'));},8000);
    relayRequests.set(token,{sender:win.webContents.id,resolve,reject,timer});
    win.webContents.send('relay:request',{...payload,token});
  });
}
async function appendRelayMarkdown(text){
  const workspace=require('./lib/workspace').createWorkspace(store);
  const current=[...activeDocuments.values()].filter(entry=>!entry.win.isDestroyed()&&store.getItem(entry.id)?.meta?.workspace==='markdown').sort((a,b)=>b.at-a.at)[0];
  if(current){await requestRelay(current.win,{kind:'markdown.append',id:current.id,text});return {type:'markdown',id:current.id};}
  const day=require('./lib/date-parse').dateKey(new Date()),title='今天 · '+day;
  const previous=workspace.list('markdown').find(item=>item.title===title);
  const item=workspace.save('markdown',{id:previous?.id,title,text:[previous?.text||'',text].filter(Boolean).join('\n\n')});
  await store.save();broadcast('content:changed');broadcast('workspace:changed',{type:'markdown',id:item.id});return {type:'markdown',id:item.id};
}
function openRelayCalendar(draft){
  const existing=workspaceWindows.get('calendar');
  if(isQuitting||existing?.__closeRequested)throw Error('日历正在关闭，请稍后重试');
  const win=existing&&!existing.isDestroyed()?existing:showWorkspaceWindow('calendar');
  const id=win.webContents.id,pending=calendarDrafts.get(id)||[];
  pending.push(draft);calendarDrafts.set(id,pending);
  win.webContents.send('workspace:calendar-draft');
}
let workspaceQuitRequested=false;
let workspaceRestartRequested=false;
function requestWorkspaceClose(win){
  if(win.__closeRequested)return;
  win.__closeRequested=true;
  win.webContents.send('workspace:closing');
}
function cancelWorkspaceClose(win){
  if(win)win.__closeRequested=false;
  workspaceQuitRequested=false;
  workspaceRestartRequested=false;
}
function showWorkspaceWindow(type) {
  let win=workspaceWindows.get(type);
  if(win&&!win.isDestroyed()){if(win.isMinimized())win.restore();win.show();win.focus();return win;}
  const area=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const bounds = type === 'markdown'
    ? require('./lib/display-geometry').centeredToolBounds(area, 1300, 860, 800, 600)
    : require('./lib/calendar-ipc').computeCalendarModeBounds('desk', area, null);
  win=windowIpc.create(type,{...bounds,show:false,frame:false,thickFrame:SYSTEM_GLASS,
    title:type==='markdown'?'Markdown · 随序':'日历 · 随序',transparent:true,backgroundColor:'#00000000',hasShadow:SYSTEM_GLASS,roundedCorners:true,icon:appWindowIcon(),
    webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,spellcheck:false}});
  win.__tool=type;
  prepareFloatingSurface(win, 12, type === 'markdown' && SYSTEM_GLASS);
  prepareDesktopWindow(win);
  workspaceWindows.set(type,win);
  if (type === 'calendar') win.__calendarMode = 'desk';


  win.loadFile(path.join(__dirname,'src/index.html'),{query:{tool:type}});
  win.once('ready-to-show',()=>{win.show();win.focus();});
  win.on('close',event=>{if(!isQuitting&&!win.__allowClose){event.preventDefault();requestWorkspaceClose(win);}});
  win.on('closed',()=>{workspaceWindows.delete(type);if(workspaceQuitRequested&&workspaceWindows.size===0)app.quit();});
  return win;
}

function createMainWindow() {
  const displays = screen.getAllDisplays();
  const display = screen.getPrimaryDisplay();
  const fallback = {
    width: Math.min(MAIN_WIDTH, display.workAreaSize.width - 48),
    height: Math.min(MAIN_HEIGHT, display.workAreaSize.height - 48)
  };
  // 位置/尺寸记忆：显示器被拔掉或分辨率变化时，sanitizeWindowBounds 会回落到默认居中位置，
  // 不会把窗口恢复到已经不存在的屏幕上（否则窗口会「消失」）。
  const saved = store ? store.getWindowState() : null;
  const restored = saved ? sanitizeWindowBounds(saved, displays, fallback) : null;
  mainWindow = windowIpc.create('main', {
    ...(restored
      ? { x: restored.x, y: restored.y, width: restored.width, height: restored.height }
      : { width: fallback.width, height: fallback.height }),
    minWidth: 940,
    minHeight: 680,
    show: false,
    frame: false,
    thickFrame: SYSTEM_GLASS,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: SYSTEM_GLASS,
    title: APP_NAME,
    icon: appWindowIcon(),
    roundedCorners: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 主窗口不需要拼写检查：关掉省一个常驻的拼写服务进程
      spellcheck: false
    }
  });
  prepareFloatingSurface(mainWindow, 12, false);
  if(saved?.physicalWidth&&saved?.physicalHeight)mainWindow.__restorePhysicalSize={width:saved.physicalWidth,height:saved.physicalHeight,scale:saved.scaleFactor};
  prepareDesktopWindow(mainWindow);
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.on('blur', () => {
    if (mainWindow) mainWindow.__pasteTarget = null;
    if (shortcutCaptureActive) queuePanelConfiguration(() => endShortcutCapture()).catch(error => console.warn('恢复快捷键失败:', error.message));
  });
  // ready-to-show 是首选：等首帧画完再显示，避免白屏闪一下。
  // 但它在「桌面已锁定 / 合成器异常 / GPU 未就绪」时可能永远不触发，
  // 那种情况下进程在跑、托盘在，却一个窗口都没有——所以加一个兜底显示。
  let revealed = false;
  mainWindow.__wasMaximized = Boolean(saved?.maximized);
  mainWindow.__revealed = false;
  mainWindow.__requestedShow = false;
  const revealMainWindow = () => {
    if (revealed || !mainWindow || mainWindow.isDestroyed()) return;
    revealed = true;
    mainWindow.__revealed = true;
    // 用户已经进入高频工具时，迟到的启动首帧不能抢走焦点；但显式快捷键唤起主窗口除外。
    if(!mainWindow.__requestedShow && (longCapture||longPickerPayload||[quickWindow,clipboardBarWindow,overlayWindow].some(win=>win&&!win.isDestroyed()&&win.isVisible())))return;
    mainWindow.__requestedShow = false;
    // 上次关闭时是最大化状态：直接最大化显示（避免先 show 小窗口再跳全屏的闪烁）
    if (mainWindow.__wasMaximized) {
      try { mainWindow.maximize(); } catch (error) {
        if (!mainWindow.isDestroyed()) reportDiagnostic('warn', 'window-restore-maximized', error);
      }
      if (!mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show();
    } else {
      mainWindow.show();
    }
    if (!mainWindow.isDestroyed()) mainWindow.focus();
  };
  mainWindow.once('ready-to-show', revealMainWindow);
  const revealTimer = setTimeout(() => {
    if (!revealed) console.warn('[窗口] ready-to-show 未在 2.5s 内触发，兜底显示主窗口');
    revealMainWindow();
  }, 2500);
  if (revealTimer.unref) revealTimer.unref();
  mainWindow.on('hide', () => agentRadarService?.setWatching(false));
  let saveTimer = null;
  const workbench = mainWindow;
  workbench.once('closed', () => {
    clearTimeout(revealTimer);
    clearTimeout(saveTimer);
    if (mainWindow !== workbench) return;
    mainWindow = null;
    agentRadarService?.setWatching(false);
  });
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      mainWindow.__wasMaximized = mainWindow.isMaximized();
      void rememberMainWindowState();
      event.preventDefault();
      mainWindow.hide();
      scheduleIdleTeardown(mainWindow, '主窗口', MAIN_WINDOW_IDLE_MS);
    }
  });

  // 渲染进程崩溃（GPU 异常 / OOM 等）后窗口会留下一块再也画不出来的白屏。
  // 必须自动重载把页面救回来，否则用户看到的就是桌面上挂着一块白砖。
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    console.warn(`[窗口] 主窗口渲染进程退出（${details.reason}），自动重载恢复`);
    try { mainWindow.webContents.reload(); } catch { /* 窗口正在销毁 */ }
  });

  // 移动/缩放结束后记忆窗口状态（500ms 防抖，避免拖动过程中频繁写盘）
  const flushWindowState = mainWindow.__flushWindowState = () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    return rememberMainWindowState();
  };
  const bumpSaveGen = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.__stateSaveGen = (mainWindow.__stateSaveGen || 0) + 1;
    }
  };
  const scheduleSave = () => {
    bumpSaveGen();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushWindowState, 500);
    if (saveTimer.unref) saveTimer.unref();
  };
  mainWindow.on('resize', scheduleSave);
  mainWindow.on('move', scheduleSave);
  mainWindow.on('maximize', () => { mainWindow.__wasMaximized = true; scheduleSave(); });
  mainWindow.on('unmaximize', () => { mainWindow.__wasMaximized = false; scheduleSave(); });
}

/** 把主窗口当前位置/尺寸/最大化状态写进 store。 */
async function rememberMainWindowState() {
  if (!store || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const win=mainWindow,maximized=win.isMaximized();if(win.__restorePhysicalSize)return;
    const saveGen = (win.__stateSaveGen = (win.__stateSaveGen || 0) + 1);
    const bounds=maximized?win.getNormalBounds():win.getBounds();
    let size=win.__stableNormalSize;
    let physical=win.__stableNormalPhysical;
    if(!win.__customMaximized&&foregroundProbe.isReady()){
      const own=await foregroundProbe.query(win.getNativeWindowHandle().readBigUInt64LE().toString());
      if(win!==mainWindow||win.isDestroyed()||win.__stateSaveGen!==saveGen||win.isMaximized()!==maximized)return;
      if(own?.pid===process.pid&&own.bounds){
        const scale=screen.getDisplayMatching(bounds).scaleFactor||1;
        const nativeSize=maximized&&own.normalSize?.width>0?own.normalSize:own.bounds;
        physical={physicalWidth:nativeSize.width,physicalHeight:nativeSize.height,scaleFactor:scale};
        size=[Math.floor(nativeSize.width/scale+1e-6),Math.floor(nativeSize.height/scale+1e-6)];
        win.__stableNormalSize=size;
        win.__stableNormalPhysical=physical;
      }
    }
    if(win!==mainWindow||win.isDestroyed()||win.__stateSaveGen!==saveGen||win.isMaximized()!==maximized)return;
    store.setWindowState({ ...bounds,...(size?{width:size[0],height:size[1]}:{}),...physical,maximized });
    await store.save().catch(logSaveFailure);
  } catch {
    // 窗口正在销毁时取 bounds 可能抛错，忽略即可
  }
}

const textToolWindows=new Map();
let textToolRequest=0;
let textCaptureWindow = null;
let documentCapture = null;
async function openTextTools(mode='convert',input,operation='compact',target='',sender){
  if(!['translate','convert'].includes(mode))return {ok:false,error:'未知文字工具'};
  const safeTarget=['zh','en','ja','ko','fr','de','es','ru'].includes(String(target||'').trim())?String(target).trim():'';
  const request=++textToolRequest;
  const selection=store?.getSettings().selectionEnabled&&typeof input!=='string'&&quickWindow?.isVisible()&&panelSelection&&Date.now()-panelSelection.createdAt<60000?panelSelection:null;
  if(selection)returnTarget=selection.returnTarget;else await rememberReturnTarget('text-tools');
  const text=typeof input==='string'?input.slice(0,200000):selection?.text||(await readClipboardText()).slice(0,200000);
  if(request!==textToolRequest)return {ok:true};
  let win=textToolWindows.get('text'),fresh=!win||win.isDestroyed();
  if(fresh){
    win=windowIpc.create('text',{width:960,height:680,minWidth:640,minHeight:440,show:false,frame:false,thickFrame:SYSTEM_GLASS,transparent:true,backgroundColor:'#00000000',title:mode==='translate'?'随序 · 翻译':'随序 · 文本转换',icon:appWindowIcon(),webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,spellcheck:false}});
    textToolWindows.set('text',win);win.__textTool={mode,text,operation,target:safeTarget,selectionPaste:Boolean(selection)};
    prepareFloatingSurface(win,12,false);prepareDesktopWindow(win);panelNative.disableTransitions(win);
    win.__loaded=win.loadFile(path.join(__dirname,'src','text-tools.html'),{query:{mode}});win.on('closed',()=>{if(textToolWindows.get('text')===win)textToolWindows.delete('text');});win.setMenuBarVisibility(false);
    await win.__loaded;
  }else{await win.__loaded;if(win.isDestroyed()||request!==textToolRequest)return {ok:true};win.__textTool={mode,text,operation,target:safeTarget,selectionPaste:Boolean(selection)};win.webContents.send('text-tools:input',{...win.__textTool,switchOnly:typeof input!=='string'&&!selection});}
  if(!win.isDestroyed()&&request===textToolRequest){win.show();win.focus();}return {ok:true};
}

function normalizeSettingsTab(raw = 'general') {
  const value = String(raw || 'general').trim().toLowerCase();
  if (['ai', 'translation', 'voice'].includes(value)) return value === 'voice' ? 'voice' : (value === 'translation' ? 'translation' : 'ai');
  if (['shortcuts', 'keys'].includes(value)) return 'shortcuts';
  if (['data', 'storage', 'about'].includes(value)) return 'data';
  if (value === 'tools') return 'tools';
  return 'general';
}

function showSettingsWindow(tab = 'general') {
  const targetTab = normalizeSettingsTab(tab);
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    const win = settingsWindow;
    if (win.isMinimized()) win.restore();
    const reveal = () => { if (!win.isDestroyed() && win.__settingsReady) { win.show(); win.focus(); } };
    const nav = () => { if (!win.isDestroyed()) win.webContents.send('app:navigate', 'settings:' + targetTab); };
    if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', nav); else nav();
    if (win.__settingsReady) reveal();
    return win;
  }
  const cursor = screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(cursor).workArea;
  const win = windowIpc.create('settings', {
    ...require('./lib/display-geometry').centeredToolBounds(area,886,734,480,500),
    show: false,
    frame: false,
    thickFrame: SYSTEM_GLASS,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: SYSTEM_GLASS,
    roundedCorners: true,
    title: '设置 · 随序',
    icon: appWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  settingsWindow = win;
  win.__tool = 'settings';
  win.__settingsReady = false;
  panelNative.disableTransitions(win);
  prepareFloatingSurface(win, 14, true);
  prepareDesktopWindow(win);
  let revealed = false;
  const reveal = () => { if (revealed || win.isDestroyed()) return; revealed = true; win.__settingsReady = true; win.show(); win.focus(); };
  let ready = false, painted = false, fallback;
  win.__settingsPainted = () => {
    painted = true;
    if (ready) { clearTimeout(fallback); reveal(); }
  };
  win.once('ready-to-show', () => {
    ready = true;
    if (painted) reveal();
    else fallback = setTimeout(reveal, 1100);
  });
  win.once('closed', () => clearTimeout(fallback));
  win.on('blur', () => { if (shortcutCaptureActive) queuePanelConfiguration(() => endShortcutCapture()).catch(error => console.warn('恢复快捷键失败:', error.message)); });
  win.on('closed', () => {
    if (shortcutCaptureActive) queuePanelConfiguration(() => endShortcutCapture()).catch(error => console.warn('恢复快捷键失败:', error.message));
    if (settingsWindow === win) settingsWindow = null;
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'), { query: { tool: 'settings', tab: targetTab } })
    .catch(error => {
      reportDiagnostic('warn', 'settings-window-load', error);
      if (!win.isDestroyed()) win.destroy();
    });
  return win;
}

function showMain(page = 'shelf', handoff = undefined) {
  if(['calendar','markdown'].includes(page))return showWorkspaceWindow(page);
  if (typeof page === 'string' && (page === 'settings' || page.startsWith('settings:'))) {
    return showSettingsWindow(page.includes(':') ? page.split(':')[1] : 'general');
  }
  const alreadyFocused = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused());
  const createdFresh = !mainWindow || mainWindow.isDestroyed();
  if (createdFresh) createMainWindow();
  cancelIdleTeardown(mainWindow);
  // Snapshot before focus changes. Never use a previous invocation's target
  // if the source was closed, or infer one from the item's originating app.
  if (handoff !== undefined) {
    mainWindow.__pasteTarget = handoff;
  } else if (!alreadyFocused) {
    const snapshot = panelNative.foreground({ withFocus: true });
    const target = snapshot?.isDesktop ? null : clipboardTarget(snapshot, process.pid);
    if (target && snapshot.focusHwnd) target.focusHwnd = snapshot.focusHwnd;
    mainWindow.__pasteTarget = target;
  }
  if (createdFresh || !mainWindow.__revealed) {
    // 新建窗口等待首帧 ready-to-show 后按上次小窗/最大化状态一步到位展示，避免先闪小窗再切全屏
    mainWindow.__requestedShow = true;
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (mainWindow.__wasMaximized && !mainWindow.isMaximized()) {
      try { mainWindow.maximize(); } catch {}
    }
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  }
  const destination=mainWindow;
  const navigate=()=>{if(!destination.isDestroyed())destination.webContents.send('app:navigate',page);};
  if(destination.webContents.isLoadingMainFrame())destination.webContents.once('did-finish-load',navigate);else navigate();
}

/* ---------- 截图覆盖层：按需创建，短时间内复用 ---------- */
let overlayReady = false;
let overlayDidLoad = null;

function currentVirtualBounds() {
  return unionBounds(screen.getAllDisplays()) || { ...screen.getPrimaryDisplay().bounds };
}

function sameBounds(a, b) {
  return Boolean(a && b) && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function createOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) return overlayWindow;
  const bounds = currentVirtualBounds();
  overlayReady = false;
  overlayWindow = windowIpc.create('overlay', {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    thickFrame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    fullscreen: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 覆盖层只画一张截图，不需要拼写服务；BACKGROUND 阶段也不要满速跑
      spellcheck: false,
      backgroundThrottling: true
    }
  });
  overlayWindow.setAlwaysOnTop(true, 'screen-saver', 1);
  overlayWindow.loadFile(path.join(__dirname, 'src', 'overlay.html'));
  overlayDidLoad = new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      overlayReady = value;
      resolve(value);
    };
    overlayWindow.webContents.once('did-finish-load', () => done(true));
    overlayWindow.webContents.once('did-fail-load', () => done(false));
    const timer = setTimeout(() => done(false), 8000);
    if (timer.unref) timer.unref();
  });
  overlayWindow.on('closed', () => {
    overlayWindow = null;
    overlayReady = false;
    captureReedit = null;
  });
  return overlayWindow;
}

/**
 * 显示覆盖层：按当前显示器重设边界，再通知渲染层拉取这一帧画面。
 * 渲染层收到 'capture:shown' 后自行 reset 并 loadCapture()。
 */
function applyOverlayBounds(win, bounds) {
  if (!win || win.isDestroyed() || !bounds) return;
  try {
    win.setResizable(true);
    win.setBounds(bounds);
    win.setResizable(false);
  } catch {
    try { win.setBounds(bounds); } catch {}
  }
}

class DisplayCaptureError extends Error {}

async function showOverlayWindow(payload, revision = regionCaptureRevision) {
  // Freeze the destination shown for this gesture, even if the session expires while selecting.
  if (payload.intent === 'shelf') payload.collectionTarget = quickCollect.gesture();
  capturePayload = payload;
  const win = createOverlayWindow();
  cancelIdleTeardown(win);
  const bounds = currentVirtualBounds();
  if (!sameBounds(win.getBounds(), bounds)) applyOverlayBounds(win, bounds);
  if (!overlayReady) {
    await Promise.race([
      overlayDidLoad || Promise.resolve(false),
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 4000);
        if (timer.unref) timer.unref();
      })
    ]);
  }
  if (revision !== regionCaptureRevision) return false;
  if (!overlayWindow || overlayWindow.isDestroyed()) throw new Error('截图覆盖层创建失败');
  // A display can be reconfigured while capture or the renderer is loading.
  // Never stretch an old desktop over the new layout, or discard an open edit.
  if (!payload.reedit && payload.captureBackend && !sameCaptureLayout(payload.displays, screen.getAllDisplays())) {
    throw new DisplayCaptureError('显示器布局已变化，请重新截图。');
  }
  // 先通知渲染层 reset + 取新画面，再显示窗口：
  // 反过来做会有一帧左右先露出上一轮的旧截图（预热窗口的副作用）。
  overlayWindow.webContents.send('capture:shown', { reedit: Boolean(payload.reedit) });
  // Windows 11 下复用的非全屏顶层窗在 hide/show 后可能落到任务栏下方：
  // 显示前后重申 screen-saver 置顶层级 + 完整物理桌面 bounds + moveTop，确保连同任务栏可完整框选。
  overlayWindow.setAlwaysOnTop(true, 'screen-saver', 1);
  overlayWindow.show();
  if (!sameBounds(overlayWindow.getBounds(), bounds)) applyOverlayBounds(overlayWindow, bounds);
  overlayWindow.setAlwaysOnTop(true, 'screen-saver', 1);
  try { overlayWindow.moveTop(); } catch {}
  overlayWindow.focus();
  return true;
}

/**
 * 收起覆盖层：隐藏而不是立刻销毁，下次唤起才能秒开。
 *
 * 但隐藏不等于不占内存：一张 4K 屏幕画面（RGBA 约 33MB）+ 两层同尺寸 canvas
 * 会一直挂在渲染进程里。所以这里做两级回收：
 *   1. 立刻通知渲染层丢掉画面/画布后备缓冲（毫秒级，保留窗口热启动）；
 *   2. 等待短时间，闲置后释放空页面。
 */
function hideOverlayWindow(options = {}) {
  ++regionCaptureRevision;
  if(documentCapture){const pending=documentCapture;documentCapture=null;pending.resolve(options.documentResult||{ok:false,canceled:true});if(!pending.win.isDestroyed()){pending.win.show();pending.win.focus();}}
  capturePayload = null;
  captureBusy = false;
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    if (options.release !== false) {
      const contents = overlayWindow.webContents;
      try { contents.send('capture:release'); } catch (error) {
        if (!contents.isDestroyed()) reportDiagnostic('warn', 'capture-release', error);
      }
    }
    overlayWindow.hide();
    if (options.release !== false) scheduleIdleTeardown(overlayWindow, '截图', HOT_WINDOW_IDLE_MS);
  }
  if(options.restoreMain!==false)restoreMainAfterCapture();
  const textWindow = textCaptureWindow;
  textCaptureWindow = null;
  if (textWindow && !textWindow.isDestroyed()) {
    if (typeof options.textToolInput === 'string') {
      textWindow.__textTool = { ...textWindow.__textTool, text: options.textToolInput };
      textWindow.webContents.send('text-tools:input', textWindow.__textTool);
    }
    textWindow.show();
    textWindow.focus();
  }
}

async function beginScreenCapture(source = 'panel', options = {}) {
  if (longCapture||longCaptureStarting) return {ok:false,error:'请先完成或取消当前长截图'};
  if (captureBusy) return { ok: true };
  captureReedit = null;
  desktopToast.hide({ immediate: true });
  // 入口意图：从 38 键面板按 O 进来，框完直接进识别；按 P 进来直接钉图。
  // 意图随 payload 交给覆盖层，覆盖层据此预选工具或自动完成。
  const intent = ['ocr', 'translate', 'ocr-return', 'document-image', 'document-text', 'pin', 'copy', 'save', 'shelf','long'].includes(options?.intent) ? options.intent : 'copy';
  if(intent==='long')return beginLongPicker(source);
  const revision = ++regionCaptureRevision;
  const cancelled = { ok: false, canceled: true };
  captureBusy = true;
  try {
    if (source !== 'text-tools') await rememberReturnTarget('capture');
    if (revision !== regionCaptureRevision) return cancelled;
    // 页面加载与屏幕采集并行，缩短首次显示等待。
    createOverlayWindow();
    // 仅在由悬浮板自身触发截图时收起悬浮板；保留主窗口、速记、Markdown、日历、剪贴板等随序窗口，支持直接截取本产品界面。
    const hideLauncher = source === 'panel' || source === 'quick';
    const hidingSurface = hideLauncher && Boolean(quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible());
    if (hideLauncher) hideQuickPanel();
    mainWasVisible = false;
    // 仅在需要等待悬浮板从桌面消失时让出合成帧。
    if (hidingSurface) await new Promise((resolve) => setTimeout(resolve, 40));

    // 跨屏支持：覆盖所有显示器组成的虚拟桌面。
    // 各显示器 DPI 可能不同，因此按「物理像素」合成，再用统一的虚拟桌面逻辑尺寸映射回选区。
    const displays = screen.getAllDisplays();
    const virtualBounds = unionBounds(displays) || { ...screen.getPrimaryDisplay().bounds };

    // 合成用缩放：以最大 scaleFactor 为准，保证最清晰屏幕不被降采样
    const maxScale = maxScaleFactor(displays);
    let tiles=null, captureBackend='native', snapRects=[];
    if(process.platform==='win32') {
      try {
        if (displays.length === 1 && nativeCaptureV2.isAvailable()) {
          try {
            const frame = await nativeCaptureV2.captureSingleDisplay(displays[0]);
            if (frame) {
              try { snapRects = normalizeSnapRects(nativeCaptureV2.enumerateWindowsFast(0),virtualBounds,pt=>screen.screenToDipPoint(pt)); } catch {}
              captureBackend = frame.backend;
              tiles = {...frame, tiles:[]};
            }
          } catch (error) { console.warn('单屏原始画面回退:',error.message); }
        }
        const executable=tiles ? null : await readyCaptureHost();
        if(executable){
          // overlayWindow 此时尚未显示，传 0 让智能窗口吸附同样可命中随序自身窗口。
          const fastWindows = () => {
            if (!nativeCaptureV2.isAvailable()) return null;
            try { return nativeCaptureV2.enumerateWindowsFast(0); } catch { return null; }
          };
          const [frames,rawWindows]=await Promise.all([captureNative(executable), Promise.resolve(fastWindows() || captureWindowsNative(executable,0))]);
          tiles=nativeDesktopTiles(displays,frames,virtualBounds,maxScale);
          snapRects=normalizeSnapRects(rawWindows,virtualBounds,pt=>screen.screenToDipPoint(pt));
        }
      }catch(error){console.warn('原始像素采集回退:',error.message);}
    }
    if(!tiles) {
    captureBackend='electron';
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.round(virtualBounds.width * maxScale),
        height: Math.round(virtualBounds.height * maxScale)
      },
      fetchWindowIcons: false
    });

    tiles = collectDesktopTiles(displays, sources, virtualBounds, maxScale);
    }
    if (revision !== regionCaptureRevision) return cancelled;
    if (!tiles) throw new DisplayCaptureError('未能读取完整画面，请检查显示器连接后重新截图。');

    const primaryDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    capturePayload = {
      // Single-screen DXGI uses one raw buffer. Keep PNG tiles for mixed DPI and fallback.
      bgra: tiles.bgra,
      dataUrl: tiles.tiles.length === 1 ? tiles.tiles[0].dataUrl : '',
      tiles: tiles.tiles.length > 1 ? tiles.tiles : null,
      tileSize: { width: tiles.width, height: tiles.height },
      // 原始像素元数据通过索引引用已有 PNG，不在 IPC 中重复传输整张图片。
      rawTiles: tiles.rawTiles?.map((tile,tileIndex)=>({...tile,dataUrl:undefined,tileIndex})) || null,
      captureBackend,
      displayId: primaryDisplay.id,
      bounds: virtualBounds,
      size: virtualBounds,
      scaleFactor: maxScale,
      displays: displays.map((d) => ({
        id: d.id,
        bounds: d.bounds,
        rotation: d.rotation || 0,
        scaleFactor: d.scaleFactor || 1
      })),
      snapRects,
      // 入口意图：覆盖层据此处决定框选完成后直接做哪一步
      intent,
      source
    };
    // 复用预热窗口：不再新建 BrowserWindow / loadFile
    capturePayload.previousRegion=captureRegions.get(capturePayload);
    return await showOverlayWindow(capturePayload, revision) ? { ok: true } : cancelled;
  } catch (error) {
    if (revision !== regionCaptureRevision) return cancelled;
    capturePayload = null;
    captureBusy = false;
    scheduleIdleTeardown(overlayWindow, '截图', HOT_WINDOW_IDLE_MS);
    restoreMainAfterCapture();
    const hasMain = mainWindow && !mainWindow.isDestroyed();
    if (error instanceof DisplayCaptureError && !(hasMain && mainWindow.isVisible())) {
      desktopToast.show({title:'截图未完成',subtitle:error.message,type:'error'})
        .catch(err=>reportDiagnostic('warn','capture-display-toast',err));
    } else if (hasMain) {
      mainWindow.webContents.send('app:toast', { message: error.message || '截图失败', type: 'error' });
    }
    return { ok: false, error: error.message };
  }
}

/**
 * 收集各显示器的画面分块，交给 overlay 用 canvas 合成。
 *
 * 为什么在渲染进程合成：Electron 的 nativeImage 没有像素级合成 API，
 * 而 overlay 页面本来就有 canvas，直接在那里拼最省事也最准确。
 *
 * @returns {{tiles:Array<{dataUrl:string,x:number,y:number}>, width:number, height:number}|null}
 */
function collectDesktopTiles(displays, sources, virtualBounds, targetScale) {
  const byDisplayId = new Map();
  for (const source of sources) {
    if (source.display_id != null && source.display_id !== '') byDisplayId.set(String(source.display_id), source);
  }

  const width = Math.max(1, Math.round(virtualBounds.width * targetScale));
  const height = Math.max(1, Math.round(virtualBounds.height * targetScale));
  const tiles = [];

  for (const tile of tileLayout(displays, virtualBounds, targetScale)) {
    const source = byDisplayId.get(String(tile.id));
    // Never stretch one remaining screen over a multi-monitor desktop.
    if (!source?.thumbnail || source.thumbnail.isEmpty()) return null;
    const scaled = source.thumbnail.resize({ width: tile.width, height: tile.height, quality: 'best' });
    tiles.push({
      dataUrl: scaled.toDataURL(),
      x: tile.x,
      y: tile.y,
      width: tile.width,
      height: tile.height
    });
  }

  if (!tiles.length) return null;
  return { tiles, width, height };
}

function restoreMainAfterCapture() {
  if (!mainWasVisible) return;
  mainWasVisible = false;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
}

async function saveDataUrlImage(dataUrl) {
  const image = nativeImage.createFromDataURL(dataUrl);
  if (image.isEmpty()) throw new Error('截图数据无效');
  await ensureDirs();
  const png = image.toPNG();
  for (let stamp = Date.now(); ; stamp += 1) {
    const filePath = path.join(capturesDir(), `capture-${new Date(stamp).toISOString().replace(/[:.]/g, '-')}.png`);
    try {
      await fsp.writeFile(filePath, png, { flag: 'wx' });
      return { image, filePath, png };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

async function saveCaptureFile(filePath, originalPath = filePath, owner = mainWindow) {
  // A topmost capture surface must own its native modal, even when the workbench is visible.
  const parent = owner && !owner.isDestroyed() && owner.isVisible() ? owner : null;
  const result = await dialog.showSaveDialog(parent, {
    title: '保存截图',
    defaultPath: path.join(app.getPath('pictures'), `随序截图-${Date.now()}.png`),
    filters: [{ name: 'PNG 图片', extensions: ['png'] }]
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  if (path.extname(result.filePath).toLowerCase() !== '.png') return { ok: false, error: '请选择 PNG 格式保存截图' };
  if (await imageEditor.isOriginalDestination(originalPath, result.filePath)) return { ok: false, error: '请选择其他保存位置，原截图会保留' };
  await fsp.copyFile(filePath, result.filePath);
  return { ok: true, savedFilePath: result.filePath };
}

function showCapturePreview(image, itemId, { isLong = false, frames = 0, reedit = null } = {}) {
  const { width, height } = image.getSize();
  const longShot = Boolean(isLong || (width >= 180 && height >= 500 && height / width >= 1.85));
  let thumbnail = image;
  if (longShot && width > 0 && height > 0) {
    // Crop the top readable slice of the tall long screenshot so the preview card stays crisp and legible.
    const cropH = Math.min(height, Math.max(1, Math.round(width * 0.85)));
    const cropped = cropH < height ? image.crop({ x: 0, y: 0, width, height: cropH }) : image;
    const targetW = Math.min(width, 520);
    const scale = targetW / width;
    thumbnail = scale < 1
      ? cropped.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(cropH * scale)), quality: 'good' })
      : cropped;
  } else {
    const scale = Math.min(1, 560 / Math.max(1, width), 380 / Math.max(1, height));
    thumbnail = scale === 1 ? image : image.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: 'good'
    });
  }
  const context = { itemId, displayId: reedit?.displayId };
  captureReedit = reedit ? { ...reedit, context } : null;
  if (reedit && overlayWindow) cancelIdleTeardown(overlayWindow);
  desktopToast.show({
    preview: { src: thumbnail.toDataURL(), width, height, isLong: longShot, frames: Number(frames) || 0 },
    actions: [{ id: 'pin' }, { id: 'save' }, { id: 'edit' }],
    durationMs: 5500,
    context
  }).catch(() => {});
}

async function reopenCapture(context) {
  const reedit = captureReedit;
  captureReedit = null;
  if (isCaptureSurfaceActive()) return { ok: false, error: '请先完成当前截图' };
  const displays = screen.getAllDisplays();
  if (!reedit || reedit.context !== context || !sameBounds(reedit.bounds, currentVirtualBounds()) ||
      reedit.displays.length !== displays.length || !reedit.displays.every(saved => displays.some(display =>
        display.id === saved.id && display.scaleFactor === saved.scaleFactor && sameBounds(display.bounds, saved.bounds)))) {
    return openImageEditor({ itemId: context.itemId });
  }
  const revision = ++regionCaptureRevision;
  captureBusy = true;
  try {
    return await showOverlayWindow({ ...reedit, intent: 'copy', reedit: true }, revision)
      ? { ok: true } : { ok: false, canceled: true };
  } catch (error) {
    if (revision === regionCaptureRevision) hideOverlayWindow();
    throw error;
  }
}

async function completeCapture(dataUrl, action, session, draft, region) {
  const target = action === 'shelf' && (session.collectionTarget || quickCollect.gesture());
  if(target?.ask){
    if(session!==capturePayload)return {ok:false,canceled:true};
    // Temporarily hide the screen-saver level window without releasing its canvas or undo history.
    const win = overlayWindow;
    win.hide();
    try{
      const taskId=await quickCollect.resolveGesture(target,'框选收集');
      if(!taskId || session!==capturePayload)return {ok:false,canceled:true};
      const image=nativeImage.createFromDataURL(dataUrl);
      if(image.isEmpty())throw Error('截图无法读取，请重新框选');
      const saved=await quickCollect.collect([{image,title:'屏幕截图',
        source:{type:'screenshot',acquisitionMethod:'screen-capture',confidence:'certain'}}],{taskId});
      if (saved.ok && session === capturePayload) hideOverlayWindow();
      if(saved.ok && !session.reedit&&saved.ids.length)captureWorkflow?.enqueue(saved.ids[0],{attached:true});
      return saved;
    }catch(error){return collectionFailure(error);}
    finally {
      if (session === capturePayload && win === overlayWindow && !win.isDestroyed() && !isQuitting) {
        win.setAlwaysOnTop(true, 'screen-saver', 1);
        win.show();
        win.focus();
      }
    }
  }
  const { image, filePath: writtenPath, png } = await saveDataUrlImage(dataUrl);
  let savedFilePath = '';
  if (action === 'save') {
    try {
      if (session !== capturePayload || !overlayWindow || overlayWindow.isDestroyed() || !overlayWindow.isVisible()) {
        return { ok: false, canceled: true };
      }
      const result = await saveCaptureFile(writtenPath, session.filePath || writtenPath, overlayWindow);
      if (!result.ok) return result;
      savedFilePath = result.savedFilePath;
    } finally {
      if (!savedFilePath) await fsp.unlink(writtenPath);
    }
  }
  if (session !== capturePayload && !savedFilePath) {
    await fsp.unlink(writtenPath);
    return { ok: false, canceled: true };
  }
  const item = await addImageToStore(image, { type: 'screenshot', acquisitionMethod: 'screen-capture', confidence: 'certain' }, '屏幕截图', writtenPath, png);
  const filePath = item.filePath;
  if ((action === 'copy' || (action === 'save' && session.reedit)) && session === capturePayload) {
    await writeClipboardImage(image, { png, beforeWrite: () => session === capturePayload });
  }
  if (!session.reedit && ['copy','save','pin'].includes(action)) captureWorkflow?.enqueue(item.id);
  if (action === 'shelf') {
    await quickCollect.collect([{itemId:item.id}],{taskId:target.id});
    if(!session.reedit)captureWorkflow?.enqueue(item.id,{attached:true});
  } else if (action === 'ocr') {
    if (!item) throw new Error('截图保存失败');
    const result = await actions.execute(item.id, 'ocr.local');
    if (!result.ok) throw new Error(result.error);
    broadcast('content:changed', { itemId: item.id, outputId: result.output?.id || '' });
    return { ok: true, filePath, item, output: result.output, ocr: true,qr:result.qr };
  }
  // 收起（而不是销毁）预热覆盖层，下次唤起才快
  if (session === capturePayload && documentCapture && session.intent === 'document-image') {
    item.pinned=true;item.meta={...item.meta,documentAttachment:true};await store.save();
    if (session === capturePayload) {
      hideOverlayWindow({ documentResult: { ok: true, itemId: item.id, url: 'suira-image://' + item.id, text: '' } });
    }
    broadcast('content:changed');
    return { ok: true, item };
  }
  const current = session === capturePayload;
  if (current) hideOverlayWindow();
  // Restoring the pre-capture window stack can demote a pin created under the overlay.
  if (current && action === 'pin') {
    const anchor = session.reedit ? null : {region, bounds:session.bounds};
    createPinWindow(pathToFileURL(filePath).href, image.getSize(), item, {anchor});
  }
  broadcast('content:changed', { itemId: item?.id || '' });
  if (!current && action === 'pin') return { ok:false, canceled:true };
  if (current && (action === 'copy' || action === 'save')) {
    const reedit = draft?.dataUrl && draft.selection ? {
      dataUrl: draft.dataUrl, selection: draft.selection, annotations: draft.annotations,
      undoStack: draft.undoStack, redoStack: draft.redoStack, steps: draft.steps, nextAnnotationId: draft.nextAnnotationId,
      beautify: draft.beautify, watermark: draft.watermark, translation: draft.translation, itemId: item.id, filePath, lastAction: action,
      bounds: session.bounds, size: session.size, displays: session.displays, displayId: session.displayId
    } : null;
    if (reedit) {
      const { x, y, w, h } = reedit.selection;
      reedit.displayId = screen.getDisplayNearestPoint({ x: Math.round(reedit.bounds.x + x + w / 2), y: Math.round(reedit.bounds.y + y + h / 2) }).id;
    }
    showCapturePreview(image, item.id, { reedit });
  } else if (action !== 'shelf' && mainWindow && !mainWindow.isDestroyed()) {
    const messages = { pin: '截图已钉在桌面' };
    mainWindow.webContents.send('app:toast', { message: messages[action] || '截图已处理', type: 'success' });
  }
  return { ok: true, filePath, savedFilePath, item };
}

function createLongPickerWindow() {
  if(longPickerWindow&&!longPickerWindow.isDestroyed())return longPickerWindow;
  const win=longPickerWindow=windowIpc.create('picker',{...currentVirtualBounds(),title:'随序 · 长截图框选',frame:false,thickFrame:false,transparent:true,backgroundColor:'#00000000',show:false,focusable:false,alwaysOnTop:true,skipTaskbar:true,resizable:false,movable:false,hasShadow:false,
    webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,spellcheck:false,backgroundThrottling:false}});
  win.setAlwaysOnTop(true,'screen-saver');
  win.__loaded=win.loadFile(path.join(__dirname,'src','long-picker.html'));
  win.__loaded.catch(error=>console.warn('长截图框选层加载失败:',error.message));
  win.on('closed',()=>{if(longPickerWindow===win){longPickerWindow=null;cancelLongPicker();}});
  return win;
}
function releaseLongPickerEscape(){if(longPickerEscape){globalShortcut.unregister('Escape');longPickerEscape=false;}}
function cancelLongPicker() {
  const pending=longCapture&&!longCapture.controller?longCapture:null;
  longPickerRevision++;longPickerPayload=null;
  longPickerWorker?.stop();longPickerWorker=null;
  const ack=longPickerWindow?.__pickerAck;if(ack){longPickerWindow.__pickerAck=null;ack.done();}
  if(longPickerWindow&&!longPickerWindow.isDestroyed()){longPickerWindow.hide();scheduleIdleTeardown(longPickerWindow,'长截图框选',HOT_WINDOW_IDLE_MS);}
  releaseLongPickerEscape();
  // 首帧还没准备好的取消：把正在准备的会话一起收掉，否则采集回来又会把
  // 框选层重新弹出来（用户已经按过取消）。
  if(pending){pending.canceled=true;teardownLongCapture(pending).catch(()=>{});return {ok:true};}
  captureBusy=false;restoreMainAfterCapture();return {ok:true};
}
async function beginLongPicker(source) {
  const revision=++longPickerRevision;captureBusy=true;
  try {
    // 在用户拖动选区时并行准备，松手后不再等待新渲染进程和组件编译。
    createLongCaptureWindow();createLongPreviewWindow();createLongOutlineWindow();
    readyCaptureHost(true).catch(()=>{});foregroundProbe.start().catch(()=>{});
    const win=createLongPickerWindow();cancelIdleTeardown(win);await win.__loaded;
    if(revision!==longPickerRevision||win.isDestroyed())return {ok:true,visible:false};
    const bounds=currentVirtualBounds();if(!sameBounds(win.getBounds(),bounds))win.setBounds(bounds);
    const ready=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{if(win.__pickerAck?.revision===revision)win.__pickerAck=null;reject(Error('框选层未就绪，请重试'));},1200);win.__pickerAck={revision,done:()=>{clearTimeout(timer);resolve();}};});
    longPickerPayload={bounds,size:bounds,intent:'long',source,revision,longPicker:true};
    win.webContents.send('long-picker:shown',{bounds,revision});await ready;
    if(revision!==longPickerRevision||win.isDestroyed())return {ok:true,visible:false};
    mainWasVisible=false;
    // 框选层先显示；仅从悬浮板进入时收起悬浮板，保留其余随序窗口供长截图选取。
    win.showInactive();if(source==='panel'||source==='quick')hideQuickPanel();
    longPickerEscape=globalShortcut.register('Escape',()=>cancelLongPicker());
    return {ok:true};
  }catch(error){if(revision===longPickerRevision)cancelLongPicker();return {ok:false,error:error.message||'长截图框选失败'};}
}

function prepareCaptureHost() {
  captureHostError='';
  return nativeHost('capture-host', error => { captureHostError = error; });
}
async function readyCaptureHost(retry=false) {
  if(!captureHost)captureHost=prepareCaptureHost();
  let executable=await captureHost;
  // 捕获组件首次准备失败时，长截图仍可请求重试。
  if(!executable&&retry){captureHost=prepareCaptureHost();executable=await captureHost;}
  return executable;
}

const LONG_HUD_WIDTH=648,LONG_HUD_HEIGHT=104,LONG_PREVIEW_WIDTH=236,LONG_PREVIEW_HEIGHT=302;
let longCaptureWindow=null;
let longPreviewWindow=null;
let longCaptureEscape=false;
let longCaptureEnter=false;
let longCaptureSpace=false;
let longOutlineWindow=null;

function createLongOutlineWindow() {
  if(longOutlineWindow&&!longOutlineWindow.isDestroyed())return longOutlineWindow;
  const win=longOutlineWindow=windowIpc.create('longOutline',{width:200,height:200,show:false,frame:false,thickFrame:false,transparent:true,backgroundColor:'#00000000',
    alwaysOnTop:true,focusable:false,skipTaskbar:true,hasShadow:false,resizable:false,
    title:'随序 · 采集区域',webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
  win.setAlwaysOnTop(true,'screen-saver');win.setIgnoreMouseEvents(true);win.setContentProtection(true);
  win.__loaded=win.loadFile(path.join(__dirname,'src/long-outline.html'));
  win.__loaded.catch(()=>{});
  win.on('closed',()=>{if(longOutlineWindow===win)longOutlineWindow=null;});
  return win;
}

/**
 * 工具条落点：优先放在选区外面，实在放不下才压在选区内部。
 *
 * 悬停/隐藏都不需要：工具条启用了内容保护（WDA_EXCLUDEFROMCAPTURE），
 * GDI 采集与 DWM 采集都拍不到它，所以「压住选区」也不会污染长图。
 */
function longHudBounds(rect) {
  const area=screen.getDisplayMatching(rect).workArea,width=Math.min(LONG_HUD_WIDTH,area.width),height=LONG_HUD_HEIGHT;
  const clampX=x=>Math.max(area.x+8,Math.min(x,area.x+area.width-width-8));
  const clampY=y=>Math.max(area.y+8,Math.min(y,area.y+area.height-height-8));
  const choices=[{x:clampX(rect.x+(rect.width-width)/2),y:rect.y+rect.height+14},{x:clampX(rect.x+(rect.width-width)/2),y:rect.y-height-14},
    {x:rect.x+rect.width+14,y:clampY(rect.y+(rect.height-height)/2)},{x:rect.x-width-14,y:clampY(rect.y+(rect.height-height)/2)}];
  const point=choices.find(p=>p.x>=area.x&&p.y>=area.y&&p.x+width<=area.x+area.width&&p.y+height<=area.y+area.height);
  if(point)return {...point,width,height};
  // 选区几乎占满屏幕：贴到选区底部中央，视觉上仍属于这次操作。
  return {x:clampX(rect.x+(rect.width-width)/2),y:clampY(rect.y+rect.height-height-18),width,height};
}

/** 预览缩略图固定在选区所在屏幕的右下角，只做展示，不吃鼠标。 */
function longPreviewBounds(rect,avoid=null) {
  const area=screen.getDisplayMatching(rect).workArea;
  const width=Math.min(LONG_PREVIEW_WIDTH,area.width),height=Math.min(LONG_PREVIEW_HEIGHT,area.height);
  const overlap=box=>Boolean(avoid)&&!(box.x+box.width<=avoid.x||avoid.x+avoid.width<=box.x||box.y+box.height<=avoid.y||avoid.y+avoid.height<=box.y);
  const corner={x:area.x+area.width-width-18,y:area.y+area.height-height-18};
  if(!overlap({...corner,width,height}))return {...corner,width,height};
  // 工具条也在右下角时，预览挪到它上面，别把按钮挡住（预览不吃鼠标，但视觉上会盖住）。
  const above={x:corner.x,y:Math.max(area.y+8,avoid.y-height-12)};
  return {...(overlap({...above,width,height})?corner:above),width,height};
}

function releaseLongActionKeys() {
  if(longCaptureSpace){try{globalShortcut.unregister('Space');}catch{}longCaptureSpace=false;}
  if(longCaptureEnter){try{globalShortcut.unregister('Return');}catch{}longCaptureEnter=false;}
}

function releaseLongCaptureEscape() {
  releaseLongActionKeys();
  if(!longCaptureEscape)return;
  try{if(globalShortcut.isRegistered('Escape'))globalShortcut.unregister('Escape');}catch{}
  longCaptureEscape=false;
}

/**
 * 等首帧绘制完成再显示窗口。
 *
 * `did-finish-load` 只代表 DOM 就绪，此时 showInactive 偶尔会先露出一个空白窗口，
 * 这正是「先闪一下」的来源之一。`ready-to-show` 才是可以安全显示的时机，超时兜底。
 */
function whenPainted(win) {
  return new Promise(resolve=>{
    let done=false;
    const finish=()=>{if(done)return;done=true;clearTimeout(timer);resolve();};
    const timer=setTimeout(finish,900);
    if(timer.unref)timer.unref();
    win.once('ready-to-show',finish);
  });
}

function createLongCaptureWindow() {
  if(longCaptureWindow&&!longCaptureWindow.isDestroyed())return longCaptureWindow;
  const win=longCaptureWindow=windowIpc.create('longCapture',{
    width:LONG_HUD_WIDTH,height:LONG_HUD_HEIGHT,show:false,frame:false,thickFrame:false,transparent:true,backgroundColor:'#00000000',
    hasShadow:false,resizable:false,movable:false,minimizable:false,maximizable:false,skipTaskbar:true,
    alwaysOnTop:true,focusable:true,acceptFirstMouse:true,title:'随序 · 长截图',
    webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,spellcheck:false,backgroundThrottling:false}
  });
  prepareFloatingSurface(win, 16);
  // 看得见、拍不到：这样就不必每帧 hide/show，用户不会再看到闪烁，
  // 按钮也不会因为窗口被临时隐藏而点不动。
  try{win.setContentProtection(true);}catch(error){console.warn('长截图工具条内容保护不可用:',error.message);}
  win.setAlwaysOnTop(true,'screen-saver');
  win.__painted=whenPainted(win);
  win.__loaded=win.loadFile(path.join(__dirname,'src','long-capture.html'));
  win.__loaded.catch(error=>console.warn('长截图工具条加载失败:',error.message));
  win.on('closed',()=>{if(longCaptureWindow===win)longCaptureWindow=null;});
  return win;
}

function createLongPreviewWindow() {
  if(longPreviewWindow&&!longPreviewWindow.isDestroyed())return longPreviewWindow;
  const win=longPreviewWindow=windowIpc.create('longPreview',{
    width:LONG_PREVIEW_WIDTH,height:LONG_PREVIEW_HEIGHT,show:false,frame:false,thickFrame:false,transparent:true,backgroundColor:'#00000000',
    hasShadow:false,resizable:false,movable:false,minimizable:false,maximizable:false,skipTaskbar:true,
    alwaysOnTop:true,focusable:false,title:'随序 · 长图预览',
    webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,spellcheck:false,backgroundThrottling:false}
  });
  prepareFloatingSurface(win, 14);
  try{win.setContentProtection(true);}catch{}
  win.setAlwaysOnTop(true,'screen-saver');
  // 预览只负责看：鼠标事件穿透，滚轮直接落到下面的页面。
  win.setIgnoreMouseEvents(true);
  win.__painted=whenPainted(win);
  win.__loaded=win.loadFile(path.join(__dirname,'src','long-preview.html'));
  win.__loaded.catch(error=>console.warn('长图预览加载失败:',error.message));
  win.on('closed',()=>{if(longPreviewWindow===win)longPreviewWindow=null;});
  return win;
}

/** 把当前长图的缩略图推给右下角预览窗；高频轮询下做节流，避免 IPC 与编码占满主线程。 */
function sendLongPreview(session,force=false) {
  const win=session?.preview,controller=session?.controller;
  if(!win||win.isDestroyed()||!controller)return;
  const now=Date.now();
  if(!force&&now-session.previewAt<260)return;
  session.previewAt=now;
  try {
    const model=controller.model,thumb=model.thumbnail(196,520);
    const image=nativeImage.createFromBitmap(thumb.data,{width:thumb.width,height:thumb.height,scaleFactor:1});
    if(image.isEmpty())return;
    win.webContents.send('long-capture:preview',{dataUrl:image.toDataURL(),width:model.width,height:model.height,frames:model.frames});
  }catch(error){console.warn('长图预览生成失败:',error.message);}
}

function canAutoScrollLongCapture() { return hasProAccess(); }

function hasProAccess() {
  // A license read failure must never prevent a manual capture.
  try { return licenseService.getStatus(getLicenseStore()).activated === true; }
  catch { return false; }
}

function longCaptureState() {
  const session=longCapture;
  // 采集器还没建好之前不对外报状态：渲染层用页面自带的「正在准备」占位，
  // 调用方（自动化检查、外部脚本）也不会把准备阶段误当成已开始采集。
  if(!session?.controller)return null;
  return {...session.controller.state(),canAutoScroll:session.canAutoScroll};
}

/** 结束会话：先摘掉全局状态，再拆窗口，避免 closed 回调递归。 */
async function teardownLongCapture(session) {
  if(!session)return {ok:true};
  session.canceled=true;
  if(longCapture===session)longCapture=null;
  releaseLongCaptureEscape();
  try{session.scroller?.dispose();}catch{}
  try{session.controller&&await session.controller.stop();}catch{}
  try{session.worker&&session.worker.stop();}catch{}
  if(longPickerWorker===session.worker)longPickerWorker=null;
  for(const win of [session.outline,session.preview,session.win])if(win&&!win.isDestroyed())win.destroy();
  session.preview=null;session.win=null;
  if(longPickerPayload){
    longPickerPayload=null;
    if(longPickerWindow&&!longPickerWindow.isDestroyed()){longPickerWindow.hide();scheduleIdleTeardown(longPickerWindow,'长截图框选',HOT_WINDOW_IDLE_MS);}
  }
  captureBusy=false;
  restoreMainAfterCapture();
  return {ok:true};
}

async function startLongCapture(selection,fromPicker=false) {
  if(longCapture||longCaptureStarting)return {ok:false,error:'已有长截图正在进行'};
  const source=fromPicker?longPickerPayload:capturePayload;
  const originWindow=fromPicker?longPickerWindow:overlayWindow;
  if(!source||!originWindow||originWindow.isDestroyed()||(fromPicker&&selection?.revision!==source.revision))return {ok:false,error:'请先框选长截图区域'};
  const values=['x','y','width','height'];
  if(!selection||!values.every(key=>Number.isFinite(selection[key])))return {ok:false,error:'长截图区域无效'};
  const rect={x:Math.round(source.bounds.x+selection.x),y:Math.round(source.bounds.y+selection.y),width:Math.round(selection.width),height:Math.round(selection.height)};
  if(rect.width<120||rect.height<160)return {ok:false,error:'选区太小，请至少框选 120 × 160 的滚动内容'};
  const display=screen.getDisplayMatching(rect),d=display.bounds;
  if(rect.x<d.x||rect.y<d.y||rect.x+rect.width>d.x+d.width||rect.y+rect.height>d.y+d.height)return {ok:false,error:'长截图请框选同一块屏幕内的内容'};
  let worker=null,win=null,session=null,stage='准备采集组件';
  longCaptureStarting=true;
  try {
    if(process.platform!=='win32')throw Error('长截图目前支持 Windows');
    const executable=await readyCaptureHost(true);if(!executable)throw Error('原生采集组件未就绪'+(captureHostError?'：'+captureHostError:'，请重启后重试'));
    const physical=screen.dipToScreenRect(null,rect);
    worker=new RegionCapture(executable);
    if(fromPicker)longPickerWorker=worker;
    // 先把工具条准备好再收起框选层：中间不留「桌面闪一下」的空档。
    stage='显示长截图工具条';
    const hud=longHudBounds(rect);
    win=createLongCaptureWindow();
    win.setBounds(hud);
    session={win,preview:null,outline:null,worker,rect,physical,target:null,model:null,finishing:false,canceled:false,controller:null,scroller:null,previewAt:0};
    session.canAutoScroll=canAutoScrollLongCapture();
    longCapture=session;
    win.on('closed',()=>{if(longCapture===session)cancelLongCapture();});await win.__loaded;
    await win.__painted;
    if(session.canceled)return {ok:true,canceled:true};
    win.showInactive();
    const outline=session.outline=createLongOutlineWindow();
    outline.setBounds({x:rect.x-3,y:rect.y-3,width:rect.width+6,height:rect.height+6});
    await outline.__loaded;
    if(session.canceled)return {ok:true,canceled:true};
    outline.showInactive();
    if(fromPicker)originWindow.hide();else hideOverlayWindow({restoreMain:false,release:false});
    await new Promise(resolve=>setTimeout(resolve,60));
    stage='识别选区窗口';
    // 工具条可能压在选区里，命中点要避开它；仅排除截图自身浮层句柄，允许长截图随序业务窗口。
    const nativeHwnd=w=>{if(!w||w.isDestroyed())return '';try{const b=w.getNativeWindowHandle();return b.length>=8?b.readBigUInt64LE(0).toString():String(b.readUInt32LE(0));}catch{return '';}};
    const hudPhysical=screen.dipToScreenRect(null,hud);
    const excludeHwnds=[originWindow,overlayWindow,longPickerWindow,win,outline,session.preview].map(nativeHwnd).filter(Boolean);
    const target=await longCaptureTarget({point:sourceProbePoint(physical,[hudPhysical]),probe:foregroundProbe,ownerPid:process.pid,excludeHwnds});
    if(session.canceled)return {ok:true,canceled:true};
    session.target=target;
    const captureFrame=async()=>{
      if(fromPicker&&source.revision!==longPickerRevision)throw Error('长截图已取消');
      if(session.canceled)throw Error('长截图已取消');
      if(worker.stopped){worker=new RegionCapture(executable);session.worker=worker;}
      const raw=await worker.capture(physical),image=nativeImage.createFromDataURL(raw.dataUrl);
      if(image.isEmpty())throw Error('区域画面无法读取');
      const size=image.getSize();if(size.width!==physical.width||size.height!==physical.height)throw Error('采集区域尺寸发生变化');
      return {width:size.width,height:size.height,data:image.toBitmap()};
    };
    stage='等待首帧';
    const first=await settledFirstFrame(captureFrame);
    if(session.canceled)return {ok:true,canceled:true};
    const actual=await foregroundProbe.query(target.hwnd);
    if(!sameLongCaptureSource(target,actual))throw Error('选中的窗口已关闭、移动或切换页面，请重新框选');
    if(fromPicker&&(source.revision!==longPickerRevision||longPickerPayload!==source))throw Error('长截图已取消');
    // 右下角预览：看得见、拍不到、不吃鼠标。
    const previewBox=longPreviewBounds(rect,hud);
    const preview=createLongPreviewWindow();
    session.preview=preview;
    preview.setBounds(previewBox);
    // 预览是锦上添花：加载失败只少一张缩略图，不能因此中断整个长截图。
    Promise.all([preview.__loaded,preview.__painted]).then(()=>{
      if(longCapture===session&&!session.canceled&&!session.finishing&&!preview.isDestroyed()){
        preview.showInactive();sendLongPreview(session,true);
      }
    }).catch(()=>{});
    // 命中点要避开自己的两个悬浮窗，否则会把「当前窗口」认成随序自己。
    const probePoint=sourceProbePoint(physical,[hud,previewBox].map(box=>screen.dipToScreenRect(null,box)));
    session.controller=new LongCaptureSession({first,target,current:()=>foregroundProbe.queryAt(probePoint),capture:captureFrame,
      onAutoScrollStop:()=>{session.scroller?.stop('session');},
      onState:state=>{if(!win.isDestroyed())win.webContents.send('long-capture:state',{...state,canAutoScroll:session.canAutoScroll});},
      onPreview:()=>sendLongPreview(session)});
    session.scroller=new AutoWheelScroller({
      point:probePoint,targetHwnd:target.hwnd,targetPid:target.pid,captureRect:physical,
      intervalMs:280,wheelDelta:-240,maxStallPulses:4,maxFrames:60,
      canSendPulse:async()=>{
        if(longCapture!==session||session.canceled||session.finishing||win.isDestroyed()||session.controller.paused||session.controller.stopped)return false;
        return session.canAutoScroll && sameLongCaptureSource(target,await foregroundProbe.queryAt(probePoint));
      },
      onStateChange:(active,reason)=>{
        if(!session.controller||session.canceled||session.finishing)return;
        if(active)session.controller.setAutoScrolling(true);
        else if(reason==='source-changed')session.controller.pause('选区窗口已切换，已停止自动滚动。回到原窗口后点击继续。','blocked');
        else if(reason==='inject-failed')session.controller.setAutoScrolling(false,'目标窗口未响应自动滚轮，可直接手动滚轮继续拼接');
        else if(!['bottom','limit','disposed','session','session-stopped'].includes(reason))session.controller.setAutoScrolling(false);
      },
      onPulse:async()=>{
        if(session.canceled||session.finishing||!session.controller||session.controller.paused||session.controller.stopped)return {advanced:false,stopped:true,frames:session.controller?.model?.frames||0};
        const beforeHeight=session.controller.model.height;
        await new Promise(resolve=>setTimeout(resolve,120));
        if(session.canceled||session.finishing||session.controller.paused||session.controller.stopped)return {advanced:false,stopped:true,frames:session.controller.model.frames};
        await session.controller.poll();
        return {
          advanced:session.controller.model.height>beforeHeight,
          frames:session.controller.model.frames,
          stopped:session.canceled||session.finishing||session.controller.paused||session.controller.stopped,
          limitReached:session.controller.stage==='limit'
        };
      },
      onDone:({reason})=>{
        if(longCapture!==session||session.canceled||session.finishing)return;
        if(reason==='bottom'||reason==='limit'){
          finishLongCapture().catch(error=>console.warn('自动滚动完成长图失败:',error.message));
        }
      }
    });
    session.controller.start();
    sendLongPreview(session,true);
    releaseLongPickerEscape();
    try{longCaptureEscape=globalShortcut.register('Escape',()=>cancelLongCapture());}catch(error){console.warn('长截图 Esc 注册失败:',error.message);}
    // Windows global accelerators consume key events before the focused HTML button can act.
    const bindActionKeys = () => {
      if (longCapture !== session || session.canceled || win.isDestroyed() || win.isFocused()) return;
      const ready = () => longCapture === session && !session.finishing && !session.canceled &&
        !win.isDestroyed() && !win.isFocused() && session.controller?.model?.frames > 0;
      if (!longCaptureEnter) try {
        longCaptureEnter = globalShortcut.register('Return', () => {
          if (ready()) finishLongCapture().catch(error => console.warn(error.message));
        });
      } catch (error) { console.warn('长截图回车注册失败:', error.message); }
      if (!longCaptureSpace) try {
        longCaptureSpace = globalShortcut.register('Space', () => {
          if (!ready()) return;
          if (session.scroller?.running) {
            session.scroller.stop('manual');
            session.controller.pause('已按空格停在当前位置，可点击继续或按回车完成');
          } else if (session.controller.paused) session.controller.resume();
          else session.controller.pause('已暂停采集，可按空格继续或按回车完成');
        });
      } catch (error) { console.warn('长截图空格注册失败:', error.message); }
    };
    const onFocus = () => { if (longCapture === session) releaseLongActionKeys(); };
    win.on('focus', onFocus);
    win.on('blur', bindActionKeys);
    bindActionKeys();
    if(fromPicker){longPickerPayload=null;captureBusy=false;}
    else if(overlayWindow&&!overlayWindow.isDestroyed())overlayWindow.webContents.send('capture:release');
    return {ok:true};
  }catch(error){
    if(session?.canceled)return {ok:true,canceled:true};
    // 先摘掉会话再拆窗口：否则 destroyed 触发的 closed 会走取消流程，
    // 把框选层和 payload 一起清掉，用户点「重试」就没法继续了。
    if(longCapture===session)longCapture=null;
    try{session?.scroller?.dispose();}catch{}
    try{session?.controller&&await session.controller.stop();}catch{}
    try{worker?.stop();}catch{}
    for(const target of [session?.outline,session?.preview,win])if(target&&!target.isDestroyed())target.destroy();
    if(longPickerWorker===worker)longPickerWorker=null;
    releaseLongCaptureEscape();
    // 恢复原选区，不重新发送 capture:shown，避免把具体失败盖成循环框选提示。
    if(!fromPicker||source.revision===longPickerRevision) {
      if(!fromPicker)capturePayload=source;captureBusy=true;
      if(!originWindow.isDestroyed()){if(fromPicker)originWindow.showInactive();else{originWindow.show();originWindow.focus();}}
      else restoreMainAfterCapture();
    }
    const message=`长截图${stage}失败：${error.message||'未知错误'}`;
    console.warn(message);
    return {ok:false,error:message};
  }finally{if(longPickerWorker===worker)longPickerWorker=null;longCaptureStarting=false;}
}

async function cancelLongCapture() {
  const session=longCapture;if(!session)return {ok:true};
  return teardownLongCapture(session);
}

async function finishLongCapture() {
  const session=longCapture;
  if(!session||session.finishing)return {ok:false,error:'正在准备长图'};
  if(!session.controller)return {ok:false,error:'正在准备采集，请稍候再完成'};
  session.finishing=true;
  try{session.scroller?.dispose();}catch{}
  session.controller.pause('正在生成完整长图…','finishing');
  try {
    await session.controller.stop();session.worker?.stop();
    if(session.preview&&!session.preview.isDestroyed())session.preview.hide();
    const model=session.controller.model;
    let image=nativeImage.createFromBitmap(model.bitmap(),{width:model.width,height:model.height,scaleFactor:1});
    let png=image.toPNG();
    const prefs=store.getSettings().captureMark;
    if (prefs?.auto && prefs.text?.trim() && hasProAccess()) {
      png=await processCaptureImage({png,width:model.width,height:model.height,prefs});
      image=nativeImage.createFromBuffer(png);
      if (image.isEmpty()) throw Error('长图水印生成失败，请重试');
    }
    if(png.length>imageEditor.MAX_BYTES)throw Error('长图超过 64 MB，请减小选区后重试');
    await writeClipboardImage(image,{png});
    const item=await withImageStorageWrite(async()=>{
      await ensureDirs();
      const filePath=path.join(capturesDir(),makeId('long')+'.png');
      await fsp.writeFile(filePath,png);
      let savedItem;
      try {
        savedItem=store.addItem({kind:'image',title:'滚动长截图',filePath,thumbnail:thumbnailDataUrl(image),source:{type:'screenshot',acquisitionMethod:'long-capture'},meta:{width:model.width,height:model.height,hash:hashBuffer(png),byteSize:png.length,captureKind:'long',frames:model.frames}});
        await store.save();
      } catch(error) {
        if(savedItem)store.removeItem(savedItem.id);
        await fsp.unlink(filePath).catch(()=>{});
        throw error;
      }
      return savedItem;
    });
    broadcast('content:changed',{itemId:item.id});
    longCapture=null;
    for(const target of [session.outline,session.preview,session.win])if(target&&!target.isDestroyed())target.destroy();
    releaseLongCaptureEscape();mainWasVisible=false;
    captureWorkflow?.enqueue(item.id);
    showCapturePreview(image, item.id, { isLong: true, frames: model.frames });
    return {ok:true,item,copied:true};
  }catch(error){
    session.finishing=false;session.controller.stage='paused';
    session.controller.message=error.message||'长图生成失败';
    if(session.win&&!session.win.isDestroyed())session.win.webContents.send('long-capture:state',longCaptureState());
    return {ok:false,error:error.message||'长图生成失败'};
  }
}

/* 图片编辑复用截图标注画布，但拥有独立窗口、输入与输出，不读取桌面。 */
async function openImageEditor(options = {}) {
  try {
    let filePath = options.filePath || '', sourceItem = null;
    if (options.itemId) {
      sourceItem = store.getItem(String(options.itemId));
      if (!sourceItem || sourceItem.kind !== 'image' || !sourceItem.filePath) return { ok:false, error:'原图片不存在或已被清理' };
      filePath = sourceItem.filePath;
    }
    // 打开入口先呈现工作台，用户可以点打开、拖入或粘贴图片。
    const payload = filePath ? await imageEditor.loadImage(filePath, nativeImage) : options.dataUrl
      ? {dataUrl:options.dataUrl,size:imageEditor.validateImage(imageEditor.decodeOutput(options.dataUrl,nativeImage)),name:'粘贴图片.png'} : null;
    if (payload && options.tool === 'select') payload.tool = 'select';
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    // WebP/BMP 在渲染层解码。历史尺寸仅用于初始窗口布局，编辑比例以实际位图为准。
    const size = payload?.size || sourceItem?.meta;
    const compact = Boolean(sourceItem && Number.isFinite(size?.width) && size.width > 0 &&
      Number.isFinite(size.height) && size.height > 0);
    const width = Math.min(1120, area.width, compact ? Math.max(660, size.width + 24) : 1120);
    const previewHeight = compact ? Math.min(size.height, (width - 24) * size.height / size.width) : 0;
    const height = Math.min(820, area.height, compact ? Math.max(210, Math.ceil(previewHeight) + 116) : 800);
    const win = windowIpc.create('editor', {
      width, height, minWidth:Math.min(640, area.width), minHeight:Math.min(compact ? 210 : 480, area.height),
      show:false,frame:false,thickFrame:false,hasShadow:false,transparent:compact,
      backgroundColor:compact?'#00000000':(nativeTheme.shouldUseDarkColors?'#18191b':'#f0f0f3'),
      title:'随序 · 改图',icon:appWindowIcon(),
      webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,spellcheck:false}
    });
    if (!compact) prepareFloatingSurface(win);
    const session = {win,payload,filePath,sourceId:sourceItem?.id||'',busy:false};
    const editorId=win.webContents.id;
    editorWindows.set(editorId,session);


    win.once('closed',()=>editorWindows.delete(editorId));
    await win.loadFile(path.join(__dirname,'src','overlay.html'),{query:{mode:'image-editor', ...(compact ? {compact:'1'} : {})}}).catch(error=>{win.destroy();throw error;});
    win.show();win.focus();
    if(quickWindow&&!quickWindow.isDestroyed())hideQuickPanel();
    if(clipboardBarWindow&&!clipboardBarWindow.isDestroyed())hideClipboardBar();
    return {ok:true};
  } catch(error) { return {ok:false,error:error.message||'无法打开图片编辑器'}; }
}

async function finishImageEdit(session, payload) {
  if(session.busy)return {ok:false,error:'正在处理图片，请稍候'};
  session.busy=true;
  try {
    if(!session.payload)return {ok:false,error:'请先打开图片'};
    const action=String(payload?.action||'copy');
    if(!['copy','save','pin','ocr'].includes(action))return {ok:false,error:'不支持的图片操作'};
    const image=imageEditor.decodeOutput(payload?.dataUrl,nativeImage);
    let destination='';
    if(action==='save') {
      const name=path.parse(session.payload.name).name;
      const selected=await dialog.showSaveDialog(session.win,{title:'另存编辑后的图片',defaultPath:path.join(app.getPath('pictures'),name+'-已编辑.png'),filters:[{name:'PNG 图片',extensions:['png']}]});
      if(selected.canceled||!selected.filePath)return {ok:false,canceled:true};
      destination=selected.filePath;
      if(path.extname(destination).toLowerCase()!=='.png')destination+='.png';
      if(await imageEditor.isOriginalDestination(session.filePath,destination))return {ok:false,error:'请使用新的文件名，原图片会保留'};
    }
    const png=image.toPNG(),size=image.getSize();
    const saved=await withImageStorageWrite(async()=>{
      await ensureDirs();
      const filePath=path.join(capturesDir(),makeId('edited')+'.png');
      await fsp.writeFile(filePath,png);
      try { if(destination)await fsp.writeFile(destination,png); }
      catch(error){await fsp.rm(filePath,{force:true}).catch(()=>{});throw error;}
      let item;
      try {
        item=store.addItem({kind:'image',title:path.parse(session.payload.name).name+'· 已编辑',filePath,thumbnail:thumbnailDataUrl(image),
          source:{type:'derived',acquisitionMethod:'image-edit'},parentIds:session.sourceId?[session.sourceId]:[],
          meta:{hash:hashBuffer(png),width:size.width,height:size.height,byteSize:png.length,derivedBy:'image.edit',originItemId:session.sourceId}});
        await store.save();
      } catch(error) {
        if(item)store.removeItem(item.id);
        await fsp.unlink(filePath).catch(()=>{});
        throw error;
      }
      return {item,filePath};
    });
    const item=saved.item,filePath=saved.filePath;broadcast('content:changed',{itemId:item.id});
    if(action==='copy')await writeClipboardImage(image);
    if(action==='pin')createPinWindow(pathToFileURL(filePath).href,size);
    if(action==='ocr') {
      const result=await actions.execute(item.id,'ocr.local');
      return {...result,item};
    }
    return {ok:true,item,message:action==='save'?'已另存为，并保存到素材库':action==='pin'?'已钉在桌面':'已复制，并保存到素材库'};
  } catch(error) {return {ok:false,error:error.message||'图片处理失败'};}
  finally{session.busy=false;}
}

const runSystemCommand = require('node:util').promisify(execFile);

async function switchToDesktop() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  hideQuickPanel();
  // 与 Win+D 等价：最小化所有顶层窗口，不需要管理员权限
  try {
    await runSystemCommand('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '(New-Object -ComObject Shell.Application).ToggleDesktop()'
    ], { windowsHide: true, timeout: 3000 });
    return { ok: true, message: '已回到桌面', closePanel: true };
  } catch (error) {
    return { ok: false, error: `切换桌面失败：${error.message}`, closePanel: false };
  }
}

async function lockWorkstation() {
  try {
    await runSystemCommand('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true, timeout: 3000 });
    return { ok: true, message: '正在锁屏', closePanel: true };
  } catch (error) {
    return { ok: false, error: `锁屏失败：${error.message}`, closePanel: false };
  }
}

/**
 * 应用索引里的应用对用户是否真的可启动。
 * 索引为空时（首次扫描中）不阻塞键位展示，避免面板整片空白。
 */
function appIndexReady() {
  return true;
}

/**
 * 面板动作执行层：真实逻辑在 lib/panel-actions.js（可注入依赖、可被测试覆盖），
 * 这里只负责把主进程的能力接进去。
 *
 * 惰性创建：store / actions 要到 initialize() 才赋值，模块加载时还是 null。
 * 之前在这里直接创建会把 null 永久捕获进去，第一次按键就 TypeError。
 */
let panelActions = null;
const desktopIcons = require('./lib/desktop-icons').createDesktopIcons({ changed: refreshTrayMenu });
app.once('will-quit', () => desktopIcons.restore());
let recorderControllerRef = null;
let openLanShareRef = null;
let lanShareWindow = null;
let stepShotControllerRef = null;
function getPanelActions() {
  if (!panelActions) {
    panelActions = createPanelActions({
      store,
      actions,
      capture: (intent, source = 'panel', sender) => beginScreenCapture(source, { intent, sender }),
      pin: (filePath, size) => createPinWindow(pathToFileURL(filePath).href, size),
      collect: () => collectFromDesktop(true),
      toggleCollectionSession,
      switchToDesktop,
      toggleDesktopIcons: desktopIcons.toggle,
      lockWorkstation,
      toggleIsland,
      // 速记：接着最近一条写，没有才新建
      openNote: noteDomain.openLatest,
      openVoiceInput,
      openRecorder: sender => recorderControllerRef ? recorderControllerRef.open(sender) : { ok: false, error: '录屏模块尚未就绪' },
      openLanShare: (options) => openLanShareRef ? openLanShareRef(options, options?.sender) : { ok: false, error: '扫码互传尚未就绪' },
      openStepShot: sender => stepShotControllerRef ? stepShotControllerRef.open(sender) : { ok: false, error: '步骤捕手模块尚未就绪' },
      openTextTools,
      openImageEditor: () => openImageEditor()
    });
  }
  return panelActions;
}

/**
 * 执行面板动作。这是 38 个按键唯一的执行入口：
 * 鼠标点击和键盘直达走同一条通道，保证「按键与鼠标调用同一动作」。
 */
async function runPanelAction(actionId, options) {
  return options ? getPanelActions().run(actionId, options) : getPanelActions().run(actionId);
}

/**
 * 执行某个键位当前的有效绑定（自定义优先，回落出厂默认）。
 * 自定义绑定支持：内置动作 / 应用 / 文件夹 / 网页 / 任意文件。
 */
async function runBindingKey(key, options) {
  if (!store) return { ok: false, error: '数据层尚未就绪' };
  const binding = effectiveBinding(store.getPanelBindings(), key);
  if (!binding || binding.type === 'none') return { ok: false, error: '这个键还没有绑定内容' };
  if (binding.type === 'action') return runPanelAction(binding.id, options);
  if(binding.type==='recipe'){
    const recipe=getRecipe(binding.id,store.data.recipes||[]);if(!recipe)return {ok:false,error:'组合动作已被删除，请重新绑定'};
    let item;
    if(panelSelection&&store.getSettings().selectionEnabled&&quickWindow?.isVisible()&&Date.now()-panelSelection.createdAt<60000&&recipe.accepts.includes('text')){item=store.addItem({kind:'text',text:panelSelection.text,source:{type:'selection'},title:actions.safeTitle(panelSelection.text)});await store.save();}
    else item=store.listItems({limit:100}).find(entry=>!entry.meta?.workspace&&recipe.accepts.includes(entry.kind));
    if(!item)return {ok:false,error:'没有适合的内容，请先复制文字或截图'};
    const result=await runRecipe({execute:(id,action)=>actions.execute(id,action),recipes:store.data.recipes||[]},item.id,binding.id,{commit:true});
    return {...result,message:result.ok?'组合动作已完成'+(result.steps.some(step=>!step.ok)?'（已跳过失败步骤，请检查轨迹）':''):result.error};
  }
  if (binding.type === 'url') {
    let targetUrl = binding.target;
    const variables = quicklinkVariables(targetUrl);
    if (variables.size) {
      if (variables.has('query') && !options?.query?.trim()) {
        return { ok: true, quicklinkQuery: { key, name: binding.name, target: binding.target } };
      }
      if (options?.quicklinkTarget && options.quicklinkTarget !== binding.target) {
        return { ok: false, error: '链接已变更，请重新打开' };
      }
      let selection = '';
      if (variables.has('selection') && store.getSettings().selectionEnabled) {
        if (quickWindow?.isVisible() && panelSelection && Date.now() - panelSelection.createdAt < 60000) {
          selection = panelSelection.text;
        } else if (options?.source === 'shortcut' && !quickWindow?.isVisible() && foregroundProbe.isReady()) {
          const fg = await queryForeground();
          if (fg && !fg.isDesktop && Number(fg.pid) !== process.pid) {
            const identified = await foregroundProbe.query(fg.hwnd);
            if (identified) selection = (await selectionReader.read(identified, store.getSettings()))?.text || '';
          }
        }
      }
      const clipText = variables.has('clipboard') ? await readClipboardText().catch(() => '') : '';
      const resolved = resolveQuicklinkUrl(targetUrl, {
        selection,
        clipboard: clipText,
        query: options?.query || ''
      });
      if (!resolved.ok) return { ok: false, error: resolved.error || '动态参数网页解析失败' };
      targetUrl = resolved.url;
    }
    if (!isSafeHttpUrl(targetUrl)) return { ok: false, error: '不是可打开的网址' };
    await shell.openExternal(targetUrl);
    return { ok: true, closePanel: true, message: `已打开网页：${binding.name || targetUrl}` };
  }
  // app / folder / file：应用优先唤起已有窗口（避免微信等软件重复弹出登录窗），其余交系统默认打开
  if (!binding.target || !fs.existsSync(binding.target)) {
    return { ok: false, error: `「${binding.name || binding.target}」不存在或已被移动` };
  }
  if (binding.type === 'folder') {
    let stat;
    try { stat = fs.statSync(binding.target); } catch { stat = null; }
    if (!stat || !stat.isDirectory()) {
      return { ok: false, error: `「${binding.name || binding.target}」已不是文件夹，请重新绑定` };
    }
  }
  if (binding.type === 'app' || (binding.type === 'file' && /\.(exe|lnk)$/i.test(binding.target))) {
    const launched = await appLauncher.launch(binding.target, { displayName: binding.name || '' });
    if (!launched.ok) return { ok: false, error: launched.error || '启动失败' };
    return {
      ok: true,
      closePanel: true,
      activated: Boolean(launched.activated),
      message: `${launched.activated ? '已切换到' : '已打开'}：${binding.name || binding.target}`
    };
  }
  const error = await shell.openPath(binding.target);
  if (error) return { ok: false, error };
  return { ok: true, closePanel: true, message: `已打开：${binding.name || binding.target}` };
}

const globalPanelRunning=new Set();
async function dispatchGlobalPanelAction(action) {
  const key=actionKey(store.getPanelBindings(),action);
  if(key)return runGlobalPanelKey(key);
  return runPanelAction(action,{source:'shortcut'});
}
async function runGlobalPanelKey(key) {
  dismissAltPeek();
  // 截图/编辑时，键盘仍只服务当前工具；避免长按重复创建多个窗口。
  if(globalPanelRunning.has(key))return;
  if(captureBusy||longCapture||longCaptureStarting) {
    // Recover the existing tool rather than silently dropping every global action.
    const active = longPickerPayload ? longPickerWindow : longCapture?.win || (capturePayload ? overlayWindow : null);
    if (active && !active.isDestroyed() && active.isVisible()) active.showInactive();
    return;
  }
  globalPanelRunning.add(key);
  try {
    const panelWasVisible = Boolean(quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible());
    const result=await runBindingKey(key,{source:'shortcut'});
    if (result?.canceled || result?.notified) return;
    if(result?.openClipboardBar){await showClipboardBar({ fromPanel: panelWasVisible });return;}
    if(result?.openPage){hideQuickPanel();showMain(result.openPage);return;}
    if(result?.translate||result?.ocr||result?.output||result?.quicklinkQuery||!result?.ok) {
      if (!panelWasVisible) await showQuickPanel();
      await quickWindow?.__loaded;
      quickWindow?.webContents.send('panel:result',result);
      return;
    }
    if(result?.closePanel)hideQuickPanel();
  }catch(error){await showQuickPanel();quickWindow?.webContents.send('panel:result',{ok:false,error:error.message||'动作执行失败'});}
  finally{globalPanelRunning.delete(key);}
}

/**
 * 取出开始菜单快捷方式的图标并转成 data URL。
 * 结果按路径缓存：图标是静态资源，不需要每次打开面板都重新提取。
 */
function getAppIconLoader() {
  const dataUrl=image=>{
    if(!image||image.isEmpty())return '';
    const size=image.getSize();
    const ratio=Math.min(1,256/Math.max(size.width,size.height));
    return ratio<1?image.resize({width:Math.max(1,Math.round(size.width*ratio)),height:Math.max(1,Math.round(size.height*ratio)),quality:'best'}).toDataURL():image.toDataURL();
  };
  if(!appIconLoader)appIconLoader=createAppIconLoader({
    diskCache:createIconDiskCache(path.join(userRoot(),'cache','app-icons-v3.json')),
    readShortcutLink:filePath=>shell.readShortcutLink(filePath),
    getFileIcon:async filePath=>dataUrl(await app.getFileIcon(filePath,{size:'large'})),
    loadImage:filePath=>dataUrl(nativeImage.createFromPath(filePath)),
    extractResources:async sources=>{
      if(!sources.length)return [];
      if (!appIconHost) appIconHost = nativeHost('app-icon-host');
      return extractResourceBatch(await appIconHost,sources);
    }
  });
  return appIconLoader;
}

function logSaveFailure(error) {
  console.warn('保存本地数据失败:', error.code || error.name);
  reportDiagnostic('error', 'data-save', error);
}

async function flushNotes() {
  noteDomain.flushBounds();
  await mainWindow?.__flushWindowState?.();
  if (store) await store.save();
}

const noteDomain = createNoteWindows({
  windowIpc, BrowserWindow, screen, dialog, shell,
  getStore: () => store,
  isQuitting: () => isQuitting,
  prepareFloatingSurface, broadcast, assetPath,
  onSaveError: logSaveFailure
});

const voice = createVoiceWindow({
  windowIpc, BrowserWindow, screen, session,
  getSettings: () => store?.getSettings(),
  voiceReady: () => modelPacks.ready('voice'),
  prepareVoice: localTasks.prepareVoice, primeVoice: localTasks.primeVoice, cancelRecording: localTasks.cancelRecording,
  getMainWindow: () => mainWindow,
  requireTrial: (sender, options) => proTrialBlock('voice', sender, options),
  getPanelWindow: () => quickWindow,
  getForeground: () => quickWindow?.isFocused() ? quickInvocationTarget : panelNative.foreground({ withFocus: true }),
  captureTarget, hideQuickPanel,
  showSettings: () => showMain('settings:voice'),
  writeClipboardText,
  readClipboardText,
  captureSelectionText: async (fg, opts = {}) => {
    if (opts?.signal?.aborted) return '';
    if (!fg || Number(fg.pid) === process.pid || !store?.getSettings().selectionEnabled) return '';
    if (!foregroundProbe.isReady()) return '';
    const identified = await foregroundProbe.query(fg.hwnd);
    if (opts?.signal?.aborted || !identified) return '';
    const sel = await selectionReader.read(identified, store.getSettings());
    if (opts?.signal?.aborted) return '';
    return String(sel?.text || '').trim();
  },
  runVoiceAi: localTasks.ai,
  runVoiceTranslate: (text, target, opts = {}) => runTranslation(text, { ...(target ? { target } : {}), ...(opts.signal ? { signal: opts.signal } : {}) }),
  pasteTo: (target, options) => foregroundProbe.pasteTo(target, options),
  transcribe: localTasks.transcribe
});
const openVoiceInput = voice.open;

const pins = createPinWindows({
  windowIpc, BrowserWindow, screen, nativeImage, dialog, app, panelNative,
  findImage: filePath => store?.data.items.find(item => item.kind === 'image' && item.filePath === filePath),
  onClosed: () => { if (!isQuitting && store?.hasPendingImageCleanup()) store.save().catch(logSaveFailure); },
  prepareFloatingSurface, toastToUser, writeClipboardText, writeClipboardImage,
  recognizePinImage: async (buffer) => {
    if (!ocr) throw new Error('OCR 引擎尚未就绪');
    return ocr.recognizeBuffer(buffer, store?.getSettings()?.ocrLangs || 'chi_sim+eng');
  },
  translatePinText: (text, target) => runTranslation(text, target ? { target } : {}),
  readClipboardImage: async () => {
    const MAX_DIFF_SIDE = 8192;
    const MAX_DIFF_PIXELS = 16_000_000;
    const MAX_DIFF_DATA_URL_LEN = 24 * 1024 * 1024;
    const img = clipboard.readImage();
    if (img && !img.isEmpty()) {
      const dim = img.getSize();
      if (!dim.width || !dim.height || dim.width > MAX_DIFF_SIDE || dim.height > MAX_DIFF_SIDE || dim.width * dim.height > MAX_DIFF_PIXELS) {
        return { ok: false, error: '剪贴板图片分辨率过大，无法用于叠图找茬' };
      }
      const dataUrl = img.toDataURL();
      if (!dataUrl || dataUrl.length > MAX_DIFF_DATA_URL_LEN) {
        return { ok: false, error: '剪贴板图片体积过大，无法用于叠图找茬' };
      }
      return { ok: true, dataUrl, width: dim.width, height: dim.height, source: 'clipboard' };
    }
    const latest = store?.data?.items?.find((item) => item.kind === 'image' && item.filePath);
    if (latest) {
      const metaW = Number(latest.meta?.width) || 0;
      const metaH = Number(latest.meta?.height) || 0;
      if (metaW > MAX_DIFF_SIDE || metaH > MAX_DIFF_SIDE || (metaW > 0 && metaH > 0 && metaW * metaH > MAX_DIFF_PIXELS)) {
        return { ok: false, error: '最近图片分辨率过大，无法用于叠图找茬' };
      }
      const histImg = await loadClipboardNativeImage(latest.filePath);
      if (histImg) {
        const dim = histImg.getSize();
        if (!dim.width || !dim.height || dim.width > MAX_DIFF_SIDE || dim.height > MAX_DIFF_SIDE || dim.width * dim.height > MAX_DIFF_PIXELS) {
          return { ok: false, error: '最近图片分辨率过大，无法用于叠图找茬' };
        }
        const dataUrl = await readImagePreviewDataUrl(latest.filePath);
        if (dataUrl && dataUrl.length <= MAX_DIFF_DATA_URL_LEN) {
          return { ok: true, dataUrl, width: dim.width, height: dim.height, source: 'history' };
        }
        return { ok: false, error: '最近图片体积过大，无法用于叠图找茬' };
      }
    }
    return { ok: false, error: '剪贴板里没有对比图片，请先复制一张图或直接拖入 PNG/JPG' };
  }
});
const createPinWindow = pins.create;
const togglePinnedVisibility = pins.toggleVisibility;
const desktopToast = createToastWindowController({
  windowIpc,
  screen,
  onDismiss: (context, reason) => {
    if (!captureReedit || captureReedit.context !== context || reason === 'edit') return;
    captureReedit = null;
    if (overlayWindow && !overlayWindow.isDestroyed() && !overlayWindow.isVisible()) {
      scheduleIdleTeardown(overlayWindow, '截图', HOT_WINDOW_IDLE_MS);
    }
  },
  startDrag: (sender, context) => {
    const item = store?.getItem(context?.itemId);
    if (item?.kind !== 'image' || !item.filePath) return;
    try {
      if (!fs.statSync(item.filePath).isFile()) return;
      const image = nativeImage.createFromPath(item.filePath);
      if (image.isEmpty()) return;
      const { width, height } = image.getSize();
      const scale = Math.min(1, 64 / Math.max(width, height));
      const icon = scale === 1 ? image : image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
      if (!icon.isEmpty()) sender.startDrag({ file: item.filePath, icon });
    } catch (error) {
      reportDiagnostic('warn', 'capture-preview-drag', error);
    }
  },
  onAction: async (actionId, ctx) => {
    if(ctx?.kind==='confirm-clipboard'){
      if(ctx.sequence==null||ctx.sequence!==inputInjector.clipboardSequence())return collectionFailure(Error('剪贴板已变化，请重新收集'));
      return collectFromDesktop(false,ctx);
    }
    if(ctx?.kind==='review'){
      if(quickCollect.current()||quickCollect.status(true).summary?.started!==ctx.batch)return {ok:false,error:'本批已更新'};
      collectionBar.show('review');
      return {ok:true};
    }
    if (ctx?.kind === 'collection') {
      if (actionId === 'open-task') {
        const task = store.getTask(ctx.taskId);
        if (!task || task.archived) return {ok:false,error:'任务已移除'};
        showMain('task:' + task.id);
        return {ok:true};
      }
      return quickCollect.act(actionId,ctx);
    }
    if (ctx?.kind === 'onboarding-ready') {
      if (actionId === 'try-capture') return beginScreenCapture('shortcut');
      if (actionId === 'open-main') { showMain('shelf'); return { ok: true }; }
      return { ok: false, error: '不支持的快捷动作' };
    }
    const itemId = String(ctx?.itemId || '');
    if (!itemId) return { ok: false, error: '内容已不存在' };
    if (actionId === 'pin') return actions.execute(itemId, 'image.pin');
    if (actionId === 'edit') return reopenCapture(ctx);
    if (actionId === 'save') {
      const item = store?.getItem(itemId);
      if (item?.kind !== 'image' || !item.filePath) return { ok: false, error: '原截图不存在或已被清理' };
      return saveCaptureFile(item.filePath);
    }
    return { ok: false, error: '不支持的快捷动作' };
  }
});

const onboardingWindow = createOnboardingWindowController({
  windowIpc,
  screen,
  report: reportDiagnostic
});

function showOnboardingReadyToast() {
  const captureEntry = currentShortcutReport().find(item => item.name === 'capture');
  const captureChord = captureEntry && !['conflict', 'protected', 'duplicate'].includes(captureEntry.state) && captureEntry.accelerator
    ? captureEntry.accelerator.replaceAll('+', ' + ')
    : 'Alt + C';
  const subtitle = globalShortcutsEnabled()
    ? `现在按 ${captureChord} 试截第一张图，或轻点 Alt 唤起面板`
    : '双击右下角托盘图标，即可随时打开随序';
  desktopToast.show({
    title: '随序已准备就绪',
    subtitle,
    type: 'info',
    durationMs: 6500,
    actions: [
      { id: 'try-capture', label: '立即试截', primary: true },
      { id: 'open-main', label: '打开工作台' }
    ],
    context: { kind: 'onboarding-ready' }
  }).catch(() => {});
}

async function handleOnboardingClosed({ completed = false, skipped = false, openMain = false } = {}) {
  const hasMain = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  if (openMain || (skipped && !hasMain)) {
    showMain('shelf');
  }
  if (completed) {
    showOnboardingReadyToast();
  }
}

// Collect only in response to an explicit action. Normal copy never routes into a task.
let readingCollection = false;
const { createQuickCollect, webUrl } = require('./lib/quick-collect');
function collectionNotice(options) {
  const task = options.context?.kind === 'collection' && store.getTask(options.context.taskId);
  if (task) {
    const { folderDefaults, taskArt } = require('./src/folder-catalog');
    const art=taskArt(task,folderDefaults(store.data.tasks));
    options.destination = { preview:options.preview, art, tone:art.tone, title:task.title };
  }
  return desktopToast.show({...options,collection:true}).catch(error=>reportDiagnostic('warn','collection-toast',error));
}
function collectionFailure(error) {
  const message=error?.message || '收集失败，请重试';
  collectionNotice({type:'error',title:message,durationMs:3200});
  return {ok:false,error:message,notified:true};
}
function collectionImage(bytes) {
  if (!bytes?.byteLength || bytes.byteLength>32*1024*1024) throw Error('图片需小于 32 MB');
  const image=nativeImage.createFromBuffer(Buffer.from(bytes));
  if(image.isEmpty())throw Error('图片无法读取，请尝试框选收集');
  return image;
}
async function collectionSnapshot() {
  const snap=await clipboardHistory.readClipboardSnapshot({withSource:true});
  snap.url=webUrl(snap.url);
  return snap;
}
async function collectFromDesktop(trySelection=false,confirmed=null) {
  if(readingCollection)return {ok:false,canceled:true};
  readingCollection=true;
  try {
    const destination=confirmed?.destination||quickCollect.gesture();
    const before=inputInjector.clipboardSequence();
    let selected,fg;
    const settings=store.getSettings();
    const fromPanel = trySelection && quickWindow?.isVisible();
    const target = fromPanel ? quickInvocationTarget : null;
    if (fromPanel) hideQuickPanel();
    else if (trySelection) dismissAltPeek();
    if(trySelection && settings.collectSelection!==false) {
      if (fromPanel && target) await new Promise(resolve => setTimeout(resolve, RETURN_FOCUS_DELAY));
      const start=panelNative.foreground();
      const original = !fromPanel || (target && normalizeHwnd(start?.hwnd) === target.hwnd
        && Number(start?.pid) === target.pid
        && (!target.processStartedAt || Number(start?.processStartedAt) === target.processStartedAt));
      if(original&&start&&!start.isDesktop&&Number(start.pid)!==process.pid) {
        fg=await foregroundProbe.query(start.hwnd).catch(()=>null);
        scheduleForegroundStop();
        if(fg&&Number(fg.pid)===Number(start.pid)) {
          if(shouldExcludeCapture({text:'',processName:fg.processName,windowTitle:fg.title,excludeSensitive:settings.pauseSensitive}).excluded)
            throw Error('已跳过敏感窗口');
          selected=await selectionReader.read(fg,{...settings,selectionEnabled:true},collectionSnapshot);
        }
      }
    }
    const sequence=inputInjector.clipboardSequence();
    if(!selected&&trySelection&&settings.collectSelection!==false&&sequence!=null&&
      !(recentCopy?.sequence===before&&Date.now()-recentCopy.at<30000)){
      await collectionNotice({title:'没有读到选区',subtitle:destination.ask?'要选择任务收集剪贴板内容吗？':'改收剪贴板内容到「'+destination.title+'」？',
        actions:[{id:'use-clipboard',label:'收集剪贴板'}],context:{kind:'confirm-clipboard',destination,sequence}});
      return {ok:false,canceled:true};
    }
    const snap=selected||await collectionSnapshot();
    if(!selected&&sequence!=null&&inputInjector.clipboardSequence()!==sequence)throw Error('剪贴板已变化，请重新收集');
    const source=selected?{type:'selection',appName:fg.processName}:{type:'clipboard'};
    const input={source,url:snap.url};
    if(snap.files.length===1 && /^[a-z]:[\\/].+\.(?:png|jpe?g|webp|gif|bmp)$/i.test(snap.files[0])) {
      const file=snap.files[0];
      try {
        if((await fsp.stat(file)).size<=32*1024*1024){
          input.image=collectionImage(await fsp.readFile(file));
          input.title=path.basename(file);
        }
      } catch { /* Retain the file reference if no preview can be decoded. */ }
      if(!input.image)input.files=snap.files;
    } else if(snap.files.length)input.files=snap.files;
    else if(snap.imageBuffer)input.image=collectionImage(snap.imageBuffer);
    else input.text=snap.text||snap.url;
    if(!input.image&&!input.files&&!input.text?.trim())throw Error('请先选中文字或复制内容');
    const taskId=await quickCollect.resolveGesture(destination,'随手收集');
    if(!taskId)return {ok:false,canceled:true};
    return await quickCollect.collect([input],{taskId});
  } catch(error){return collectionFailure(error);}
  finally {readingCollection=false;}
}
async function toggleCollectionSession() {
  hideQuickPanel();
  return collectionSession(quickCollect.current() ? '' : 'pick', 10);
}
async function startCollectCapture() {
  dismissAltPeek();
  try {
    const result=await beginScreenCapture(quickWindow?.isVisible() ? 'panel' : 'shortcut',{intent:'shelf'});
    if(!result.ok&&!result.canceled)throw Error(result.error||'无法开始截图');
    return result;
  } catch(error){return collectionFailure(error);}
}
async function collectionSession(id,minutes) {
  try {
    let auto=false;
    if(id==='pick'){
      const result=await chooseTask({collect:true,minutes,optional:!!minutes,currentId:quickCollect.destination().id});
      auto=result?.auto===true&&store.getSettings().recordClipboard;
      id=result?.id||result;
      if(!id)return {ok:false,canceled:true};
      await store.save();
      broadcast('tasks:changed');
    }
    if(typeof id!=='string')throw Error('请选择任务');
    const status=quickCollect.start(id,minutes,auto);
    if(!id)return {ok:true,...status};
    const title=status.active?'连续收进「'+status.active.title+'」':'已结束连续收集';
    collectionNotice({title,context:id?{kind:'collection',taskId:id}:null,subtitle:id?(minutes?minutes+' 分钟':'直到手动结束')+(auto?' · 正在收集外部复制内容':' · 仅收集主动提交的内容'):'',durationMs:3000});
    return {ok:true,...status};
  } catch(error){return collectionFailure(error);}
}
async function collectDrop(payload) {
  try {
    let taskId=payload?.taskId;
    if(taskId==='pick'){
      taskId=await chooseTask({collect:true});
      if(!taskId)return {ok:false,canceled:true};
    }
    const {files,image,text,url}=payload;
    const input={url,source:{acquisitionMethod:'island-drop'}};
    if(Array.isArray(files)&&files.length){
      if(files.length>64||!files.every(f=>typeof f==='string'&&path.isAbsolute(f)))throw Error('请拖入不超过 64 个本地文件');
      input.files=files;
    } else if(image)input.image=collectionImage(image);
    else input.text=text||webUrl(url);
    return await quickCollect.collect([input],{taskId});
  } catch(error){return collectionFailure(error);}
}
function registerCollection() {
  collectionBar=require('./lib/collection-bar').createCollectionBar({windowIpc,screen,root:__dirname,reviewSize:()=>quickCollect.reviewSize(),stop:()=>quickCollect.start('',0)});
  quickCollect=createQuickCollect({
    store,chooseTask,image:addImageToStore,notify:collectionNotice,
    changed:kind=>{
      // tasks:changed already runs syncSession, which publishes the final count and target.
      if(kind==='items'){broadcast('content:changed');broadcast('tasks:changed');return;}
      collectionBar.sync(quickCollect.current());
      broadcast('collect:changed');
      if (kind === 'session' && quickWindow?.isVisible()) quickWindow.webContents.send('panel:changed');
      refreshTrayMenu();
    }
  });
  const {createBrowserCollector,pairingStorage,browserActions}=require('./lib/collect-browser');
  browserCollect=createBrowserCollector({
    directory:path.join(userRoot(),'browser-extension'),open:dir=>shell.openPath(dir),
    storage:pairingStorage(path.join(userRoot(),'browser-pair.bin'),safeStorage),
    actions:browserActions(store,quickCollect,()=>broadcast('tasks:changed')),
    collect:async (inputs,taskId)=>{
      if(typeof taskId!=='string'||!taskId)throw Error('请先选择任务');
      return quickCollect.collect(inputs.map(input=>({...input,decode:collectionImage,image:input.photo&&collectionImage(input.photo)})),{taskId});
    }
  });
  browserCollect.command('restore').then(result=>{
    if(!result.ok)reportDiagnostic('warn','browser-restore',result.error);
  });
  windowIpc.handle('collect:status',event=>{
    const review=windowIpc.roleOf(event.sender)==='collectionBar';
    const state=quickCollect.status(review&&collectionBar.mode()==='review');
    if(review){
      state.mode=collectionBar.mode();
      const {folderDefaults,taskArt}=require('./src/folder-catalog');
      const defaults=folderDefaults(store.data.tasks);
      if(state.active)state.art=taskArt(quickCollect.current(),defaults);
      if(state.summary){
        const tasks=new Map(store.data.tasks.map(t=>[t.id,t]));
        state.summary.art={};
        for(const {taskId} of state.summary.entries){
          if(tasks.has(taskId)&&!state.summary.art[taskId])state.summary.art[taskId]=taskArt(tasks.get(taskId),defaults);
        }
      }
    }
    return state;
  });
  windowIpc.handle('collect:control',async(event,{action,data}={})=>{
    try{
      if(windowIpc.roleOf(event.sender)==='main'){
        if(action==='target'&&typeof data==='string'){
          if(!data&&quickCollect.current()){
            const task=store.data.tasks.find(t=>!t.archived&&t.progress!=='done'&&t.title==='临时收集')||store.createTask('临时收集');
            await store.save();data=task.id;broadcast('tasks:changed');
          }
          quickCollect.select(data);
          if(!quickCollect.current())browserCollect.rememberTarget(data);
        }else if(action==='note'&&store.getTask(data?.taskId)?.itemIds.includes(data?.id)){
          return await quickCollect.act('note',{taskId:data.taskId,original:data.id,ids:[]});
        }else if(action==='review'&&!quickCollect.current()&&quickCollect.status().hasSummary)collectionBar.show('review');
        else throw Error('没有可查看的收集记录');
      }else if(quickCollect.current()){
        if(action==='switch'){
          const id=await chooseTask({collect:true,currentId:quickCollect.destination().id});
          if(id&&quickCollect.current()){await store.save();quickCollect.select(id);broadcast('tasks:changed');}
        }else if(action==='size')collectionBar.show(collectionBar.mode()==='small'?'bar':'small');
        else quickCollect.adjust(action);
      }else if(collectionBar.mode()==='review'){
        if(action==='thumbnail')return quickCollect.thumbnail(data?.batch,data?.id);
        if(action==='close')collectionBar.close();
        if(action==='remove')await quickCollect.removeBatch(data.batch,data.entries);
        if(action==='view'&&store.getTask(data)){
          showMain('task:'+data);
          collectionBar.close();
        }
      }
      return {ok:true};
    }catch(error){return collectionFailure(error);}
  });
  windowIpc.handle('collect:clipboard',()=>collectFromDesktop());
  windowIpc.handle('collect:session',(_,p)=>collectionSession(p?.id,p?.minutes));
  windowIpc.handle('collect:drop',(_,p)=>collectDrop(p));
  windowIpc.handle('collect:browser',async(_,command)=>{
    if(command==='chrome'||command==='edge'){
      await writeClipboardText(command+'://extensions/');
      return {ok:true};
    }
    return ['status','folder','pair','stop'].includes(command)?browserCollect.command(command):{ok:false,error:'未知操作'};
  });
}

function registerIpc() {
  registerAgentRadarIpc({
    handle: (channel, handler) => windowIpc.handle(channel, handler),
    service: agentRadarService,
    openPath: target => shell.openPath(target),
    showItemInFolder: target => shell.showItemInFolder(target),
    copyText: text => writeClipboardText(text),
    addToShelf: session => addAgentSessionToShelf(session)
  });
  const changeLicense = operation => {
    const update = licenseMutation.catch(() => {}).then(async () => {
      const result = await operation(getLicenseStore());
      if (result.ok) dailyGrants?.changed();
      broadcastLicenseUpdate();
      return result;
    });
    licenseMutation = update;
    return update;
  };
  windowIpc.handle('license:status', (event, options = {}) => {
    const pending = windowIpc.roleOf(event.sender) === 'main' ? pendingLicenseKey : '';
    const store = getLicenseStore();
    if (pending) pendingLicenseKey = '';
    return options?.verify === true ? licenseService.verify(store) : licenseService.getStatus(store, pending);
  });
  windowIpc.handle('license:activate', (_event, key) => changeLicense(store => licenseService.activate(store, key)));
  windowIpc.handle('license:deactivate', () => changeLicense(licenseService.deactivate));
  windowIpc.handle('license:consume-trial', async (_event, featureId) => {
    if (featureId !== 'keymap-pro') return { allowed: false, error: '不支持的额度请求' };
    // Compatibility with older panels. Keymap actions are now free.
    return { allowed: true, featureId };
  });
  windowIpc.handle('license:open-buy', async (_event, hintKey) => {
    const url = await licenseService.reachableBuyUrl(hintKey);
    await shell.openExternal(url);
    return { ok: true, url };
  });
  windowIpc.handle('license:prompt-pro', (event, reason) => {
    revealProUnlockModal(String(reason || '').trim().slice(0, 240), event.sender);
    return { ok: true };
  });
  licenseIpcReady = true;
  voice.registerIpc();
  pins.registerIpc();
  desktopToast.registerIpc();
  registerCollection();
  noteDomain.registerIpc();
  registerTranslationIpc({ handle: windowIpc.handle, translateStatus, runTranslation });
  windowIpc.handle('models:status', () => modelPacks.status());
  windowIpc.handle('models:install-missing', async () => {
    const result = await modelPacks.installMissing();
    broadcast('translate:status', translateStatus());
    return result;
  });
  windowIpc.handle('models:cancel-batch', () => modelPacks.cancelBatch());
  windowIpc.handle('models:install', async (_event, id) => {
    const result = await modelPacks.install(id);
    broadcast('translate:status', translateStatus());
    return result;
  });
  windowIpc.handle('models:import', async () => {
    const selected = await dialog.showOpenDialog({
      title: '选择解压后的 offline-models 目录', properties: ['openDirectory']
    });
    if (selected.canceled || !selected.filePaths[0]) return { cancelled: true };
    const result = await modelPacks.importFolder(selected.filePaths[0]);
    broadcast('translate:status', translateStatus());
    return result;
  });
  windowIpc.handle('models:cancel', (_event, id) => modelPacks.cancel(id));
  const removalUndo = createRemovalUndo({
    store,
    onChange: () => broadcast('content:changed'),
    onSaveError: logSaveFailure
  });
  registerContentIpc({
    handle: windowIpc.handle, store, removalUndo, broadcast,
    shelfAccess:event=>clipboardBarWindow && event.sender===clipboardBarWindow.webContents ? hasProAccess() : null,
    classifyText, thumbnailFor, nativeImage, shell, dialog, senderWindow: event=>BrowserWindow.fromWebContents(event.sender)
  });
  const senderWindow = event => BrowserWindow.fromWebContents(event.sender);
  const resizingWindows = new WeakMap();
  const clearEdgeResize = (win) => {
    if (!win) return;
    resizingWindows.delete(win);
    if (!win.isDestroyed()) win.__edgeResizing = false;
  };
  const bindEdgeResizeCleanup = (win) => {
    if (!win || win.__edgeResizeCleanupBound) return;
    win.__edgeResizeCleanupBound = true;
    const reset = () => clearEdgeResize(win);
    win.on('blur', reset);
    win.on('closed', reset);
    win.webContents.on('render-process-gone', reset);
    win.webContents.on('did-start-navigation', reset);
  };
  windowIpc.on('window:resize-start', (event, edge) => {
    const win = senderWindow(event);
    if (!win || (!win.__surfaceRadius && !noteDomain.activeWindows().includes(win)) || !win.isResizable() || !WINDOW_EDGES.has(edge)) return;
    bindEdgeResizeCleanup(win);
    const startBounds = win.getBounds();
    win.__edgeResizing = true;
    resizingWindows.set(win, { edge, bounds: startBounds, cursor: screen.getCursorScreenPoint(), wasMaximized: win.isMaximized(), moved: false });
  });
  windowIpc.on('window:resize-step', event => {
    const win = senderWindow(event), drag = win && resizingWindows.get(win);
    if (!drag || win.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const dx = cursor.x - drag.cursor.x, dy = cursor.y - drag.cursor.y;
    if (!drag.moved) {
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      drag.moved = true;
      win.__restorePhysicalSize = null;
      if (drag.wasMaximized && win.isMaximized()) {
        if (typeof win.exitMaximizeInPlace === 'function') win.exitMaximizeInPlace(drag.bounds);
        else { win.unmaximize(); win.setBounds(drag.bounds); }
      }
    }
    const minimum = win.getMinimumSize();
    let bounds=resizeBounds(drag.bounds, drag.edge, dx, dy, minimum[0] || 240, minimum[1] || 200);
    if(win===mainWindow||[...workspaceWindows.values()].includes(win))bounds=fitWorkArea(bounds,screen.getDisplayMatching(bounds).workArea,0);
    win.setBounds(bounds);
  });
  windowIpc.on('window:resize-end', event => {
    const win = senderWindow(event);
    if (!win) return;
    const drag = resizingWindows.get(win);
    clearEdgeResize(win);
    if (drag?.moved && !win.isDestroyed()) {
      win.__stableNormalSize = null;
      win.__stableNormalPhysical = null;
      clipFloatingSurface(win);
    }
  });

  windowIpc.handle('window:minimize', event => senderWindow(event)?.minimize());
  windowIpc.handle('window:maximize', event => {
    const win=senderWindow(event);if(!win)return false;
    if(win.isMaximized())win.unmaximize();else win.maximize();return win.isMaximized();
  });
  windowIpc.handle('window:close', event => senderWindow(event)?.close());
  windowIpc.handle('window:pin', event => {const win=senderWindow(event);if(!win)return false;win.setAlwaysOnTop(!win.isAlwaysOnTop());return win.isAlwaysOnTop();});
  windowIpc.handle('window:is-maximized', event => Boolean(senderWindow(event)?.isMaximized()));
  windowIpc.handle('window:reset',event=>{
    const win=senderWindow(event);if(!win?.__desktopWindow)return {ok:false};
    const area=screen.getDisplayMatching(win.getBounds()).workArea;
    const width=Math.min(win.__tool==='settings'?540:(win.__tool==='markdown'?1300:1180),area.width-48),height=Math.min(win.__tool==='settings'?680:(win.__tool?860:820),area.height-48);
    if(win.isMaximized())win.unmaximize();
    win.setBounds({x:Math.round(area.x+(area.width-width)/2),y:Math.round(area.y+(area.height-height)/2),width,height});
    return {ok:true};
  });
  windowIpc.handle('window:state',event=>{const win=senderWindow(event);return {focused:Boolean(win?.isFocused()),maximized:Boolean(win?.isMaximized())};});
  windowIpc.handle('window:hide', event => senderWindow(event)?.hide());
  function openMarkdownById(id) {
    const item = store.getItem(id);
    if (item?.meta?.workspace !== 'markdown') return false;
    const current = [...activeDocuments.values()].find(entry => entry.id === id && !entry.win.isDestroyed());
    if (current) { current.win.show(); current.win.focus(); return true; }
    const win = showWorkspaceWindow('markdown');
    win.__openedDoc = item.id;
    if (!win.webContents.isLoadingMainFrame()) {
      win.__openedDoc = '';
      win.webContents.send('workspace:file-opened', { id: item.id, recovered: false });
    }
    return true;
  }
  windowIpc.handle('search:open-result', async (_event,id) => {
    if (typeof id !== 'string') return false;
    if (id.startsWith('note:')) { await noteDomain.open(id.slice(5)); return true; }
    if (id.startsWith('task:')) {
      const task = store.getTask(id.slice(5));
      if (!task || task.archived) return false;
      showMain('task:' + task.id);
      return true;
    }
    if (id.startsWith('content:')) {
      if (!store.getItem(id.slice(8))) return false;
      showMain('library:'+id.slice(8));
      return true;
    }
    const item = store.getItem(id.slice(9));
    if (!id.startsWith('document:') || !['calendar','markdown'].includes(item?.meta?.workspace)) return false;
    if (item.meta.workspace === 'markdown') return openMarkdownById(item.id);
    const win = showWorkspaceWindow(item.meta.workspace);
    if (win.webContents.isLoadingMainFrame()) win.__openedDoc = item.id;
    else win.webContents.send('workspace:file-opened',{id:item.id});
    return true;
  });
  windowIpc.handle('workspace:related', (event, id, open) => {
    if (typeof id !== 'string' || !id) return { ok: false };
    const markdown = windowIpc.roleOf(event.sender) === 'markdown';
    if (markdown && activeDocuments.get(event.sender.id)?.id !== id) return { ok: false };
    const source = markdown ? store.getItem(id) : store.getNote(id);
    if (!source) return { ok: false };
    const links = markdown
      ? (source.meta?.sourceNoteIds || []).map(noteId => store.getNote(noteId)).filter(Boolean)
      : store.data.items.filter(item => item.meta?.workspace === 'markdown' && item.meta.sourceNoteIds?.includes(id));
    if (!open) return { ok: true, count: links.length };
    if (!links.length) return { ok: false, error: '关联内容已被移除' };
    const visit = target => markdown ? noteDomain.open(target.id) : openMarkdownById(target.id);
    if (links.length === 1) visit(links[0]);
    else Menu.buildFromTemplate(links.map(item => ({
      label: item.title.replaceAll('&', '&&'), click: () => visit(item)
    }))).popup({ window: senderWindow(event) });
    return { ok: true };
  });
  windowIpc.handle('workspace:open', (_event, type, id) => {
    if (!['calendar', 'markdown'].includes(type)) return { ok: false };
    if (id !== undefined) {
      if (type !== 'markdown' || typeof id !== 'string' || store.getItem(id)?.meta?.workspace !== type) {
        return { ok: false, error: '文档已不存在' };
      }
      return { ok: openMarkdownById(id) };
    }
    showWorkspaceWindow(type);
    return { ok: true };
  });
  windowIpc.handle('workspace:close-ready', event => {const win=senderWindow(event);if([...workspaceWindows.values()].includes(win)){win.__allowClose=true;win.close();}return {ok:true};});
  windowIpc.handle('workspace:cancel-close', event => {const win=senderWindow(event);if([...workspaceWindows.values()].includes(win))cancelWorkspaceClose(win);});

  windowIpc.handle('quick:hide', () => hideQuickPanel());
  windowIpc.handle('quick:presentation',()=>({mode:quickWindow?.isVisible()?(quickWindow.__launchpadFullscreen?'fullscreen':'window'):(store.getSettings().panelPresentation||'window')}));
  windowIpc.handle('material:preferences',event=>{
    const win=BrowserWindow.fromWebContents(event.sender);
    if(!win||!win.__surfaceRadius)return {};
    return {
      nativeGlass: Boolean(win.__systemGlass),
      nativeBlur: Boolean(win.__nativeBlur),
      frameReady: Boolean(win.__glassFrameReady),
      reducedTransparency: Boolean(nativeTheme.prefersReducedTransparency),
      highContrast: Boolean(nativeTheme.shouldUseHighContrastColors)
    };
  });
  windowIpc.handle('quick:background', async () => {
    const { readWallpaperSample, panelTone } = require('./lib/launchpad-background');
    return { source: 'native', tone: panelTone(await readWallpaperSample(nativeImage)) };
  });
  windowIpc.on('quick:prepared',(event,token)=>{
    const pending=quickWindow?.__prepareShow;
    if(event.sender===quickWindow?.webContents&&pending?.token===token)pending.finish();
  });
  const applyQuickDragMove = (win) => {
    if (!quickDragState) return;
    if (quickDragState.useNative) {
      const cursor = panelNative.cursorPos();
      if (cursor) {
        const nextX = Math.round(quickDragState.startRect.x + (cursor.x - quickDragState.startCursor.x));
        const nextY = Math.round(quickDragState.startRect.y + (cursor.y - quickDragState.startCursor.y));
        if (panelNative.moveWindow(win, nextX, nextY)) return;
      }
      quickDragState.useNative = false;
    }
    const dipCursor = screen.getCursorScreenPoint();
    if (!dipCursor || !quickDragState.startDipCursor || !quickDragState.startDipRect) return;
    const dipX = Math.round(quickDragState.startDipRect.x + (dipCursor.x - quickDragState.startDipCursor.x));
    const dipY = Math.round(quickDragState.startDipRect.y + (dipCursor.y - quickDragState.startDipCursor.y));
    win.setPosition(dipX, dipY);
  };
  windowIpc.on('quick:drag-start', (event) => {
    const win = quickWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !win.isVisible() || win.__launchpadFullscreen) return;
    win.__panelDragging = true;
    const nativeCursor = panelNative.cursorPos();
    const nativeRect = panelNative.windowRect(win);
    quickDragState = {
      useNative: Boolean(nativeCursor && nativeRect),
      startCursor: nativeCursor,
      startRect: nativeRect,
      startDipCursor: screen.getCursorScreenPoint(),
      startDipRect: win.getBounds()
    };
  });
  windowIpc.on('quick:drag-move', (event) => {
    const win = quickWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !win.__panelDragging || !quickDragState) return;
    applyQuickDragMove(win);
  });
  windowIpc.on('quick:drag-end', (event) => {
    const win = quickWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    const wasDragging = Boolean(win.__panelDragging);
    if (wasDragging && quickDragState && !win.__launchpadFullscreen && win.isVisible()) {
      applyQuickDragMove(win);
    }
    win.__panelDragging = false;
    quickDragState = null;
    if (!wasDragging || win.__launchpadFullscreen || !win.isVisible()) return;
    const current = win.getBounds();
    const clamped = clampQuickPosition(
      { x: current.x, y: current.y },
      { width: current.width, height: current.height },
      screen.getAllDisplays(),
      screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    );
    if (clamped) {
      if (['x', 'y', 'width', 'height'].some((key) => clamped[key] !== current[key])) {
        win.setBounds(clamped);
      }
      quickCustomPosition = { x: clamped.x, y: clamped.y };
    }
    if (win.isVisible() && !win.isFocused() && !altPeek.isPeekOpen && !panelBindingPickerOpen && !win.webContents.isDevToolsOpened()) {
      hideQuickPanel();
    }
  });
  windowIpc.on('quick:reset-position', (event) => {
    const win = quickWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents || win.__launchpadFullscreen) return;
    quickCustomPosition = null;
    positionQuickPanel(win, 'window');
  });
  windowIpc.handle('quick:presentation:set',async(event,mode,options)=>{
    if(event.sender!==quickWindow?.webContents||!['window','fullscreen'].includes(mode))return {ok:false,error:'无效的显示模式'};
    if(options?.remember!==false)await store.updateSettings({panelPresentation:mode});
    positionQuickPanel(quickWindow,mode);
    return {ok:true,mode};
  });
  windowIpc.handle('quick:show', () => { showQuickPanel(); return { ok: true }; });
  windowIpc.handle('quick:toggle', () => { toggleQuickPanel(); return { ok: true }; });
  windowIpc.handle('quick:open-main', (_event, page) => { hideQuickPanel(); showMain(page || 'shelf'); return { ok: true }; });
  windowIpc.handle('quick:capture', () => beginScreenCapture('quick'));
  windowIpc.handle('quick:show-main', async (event, page) => {
    let handoff;
    const bar = clipboardBarWindow;
    if (bar && !bar.isDestroyed() && event.sender === bar.webContents) {
      const revision = clipboardShowRevision;
      handoff = clipboardClickTarget ? await clipboardClickTarget : clipboardSessionTarget;
      if (revision !== clipboardShowRevision || bar.isDestroyed() || !bar.isVisible()) {
        return { ok: false, error: '剪贴板已关闭，请重新打开' };
      }
      handoff ??= null;
    } else if (quickWindow && !quickWindow.isDestroyed() && event.sender === quickWindow.webContents) {
      handoff = quickWindow.isVisible() ? quickInvocationTarget : null;
    }
    hideQuickPanel();
    showMain(page, handoff);
    return { ok: true };
  });

  /* ---- 浮引岛（文件中转） ---- */
  windowIpc.handle('island:get-state', () => islandState());  windowIpc.handle('island:toggle', () => toggleIsland());
  windowIpc.handle('island:add-paths', async (_event, paths) => addIslandPaths(paths));
  windowIpc.handle('island:remove-item', async (_event, id) => {
    const current = store.getIsland();
    const next = islandModel.removeShelfItem(current.items, String(id || ''));
    if (next.length === current.items.length) return { ...islandState(), ok: false, error: '暂存条目不存在' };
    await store.updateIsland({ items: next });
    islandUndoStack.push(current.items);
    if (islandUndoStack.length > 10) islandUndoStack.shift();
    scheduleIslandRest();
    broadcastIsland();
    return islandState();
  });
  function islandBatch(ids) {
    const items=store.getIsland().items || [];
    if(ids==null)return items;
    if(!Array.isArray(ids))return [];
    const byId=new Map(items.map(item=>[item.id,item]));
    const rows=[...new Set(ids)].map(id=>byId.get(id));
    return rows.every(Boolean)?rows:[];
  }
  windowIpc.handle('island:pack-zip', async (_event,ids) => {
    const items = islandBatch(ids);
    if (!items.length) return { ok: false, error: '浮引岛为空' };
    const { packFilesToZip } = require('./lib/island-bundle');
    const outPath = path.join(app.getPath('downloads'), `Suira-Bundle-${Date.now()}.zip`);
    const res = await packFilesToZip(items.map(i => i.path), outPath);
    if (!res.ok) return res;
    await addIslandPaths([outPath]);
    shell.showItemInFolder(outPath);
    return res;
  });
  windowIpc.handle('island:stitch-images', async (_event,ids) => {
    const items = islandBatch(ids).filter(i => i.kind === 'image' && /\.png$/i.test(i.path || ''));
    if (items.length < 2) return { ok: false, error: '需要至少 2 张 PNG 图片才能拼接长图' };
    const { stitchPngsVertically } = require('./lib/island-bundle');
    const outPath = path.join(app.getPath('downloads'), `Suira-Stitch-${Date.now()}.png`);
    const res = await stitchPngsVertically(items.map(i => i.path), outPath);
    if (!res.ok) return res;
    await addIslandPaths([outPath]);
    shell.showItemInFolder(outPath);
    return res;
  });
  windowIpc.handle('island:to-note', async (_event,ids) => {
    const items = islandBatch(ids);
    if (!items.length) return { ok: false, error: '浮引岛为空' };
    const { summarizeBundleToNote } = require('./lib/island-bundle');
    const text = summarizeBundleToNote(items);
    const created = store.createNote({ text });
    if (!created) return { ok: false, error: '创建速记失败' };
    await store.save();
    broadcast('notes:changed', store.listNotes());
    await noteDomain.open(created.id);
    return { ok: true, id: created.id };
  });
  const recorderController = registerRecorderIpc({
    desktopIcons,
    isPro:hasProAccess, transcribe:localTasks.transcribe, voiceReady:()=>modelPacks.ready('voice'),
    windowIpc, store,
    desktopCapturer,
    dialog,
    shell,
    app,
    screen,
    panelNative,
    getMainWindow: () => mainWindow,
    addIslandPaths,
    resolveHudHost: () => nativeHost('input-hud-host'),
    srcDir: path.join(__dirname, 'src')
  });
  recorderControllerRef = recorderController;
  app.once('will-quit', () => recorderController.cleanup());
  const stepShotController = registerStepShotIpc({
    isPro:hasProAccess,
    windowIpc,
    desktopCapturer,
    dialog,
    shell,
    app,
    screen,
    nativeImage,
    writeClipboardImage,
    foregroundProbe,
    readyCaptureHost,
    resolveHudHost: () => nativeHost('input-hud-host'),
    toastToUser,
    openMarkdownSop: async ({ filePath }) => {
      const { item, recovered } = await markdownFiles.open(filePath);
      const win = showWorkspaceWindow('markdown');
      win.__openedDoc = item.id;
      if (!win.webContents.isLoadingMainFrame()) {
        win.__openedDoc = '';
        win.webContents.send('workspace:file-opened', { id: item.id, recovered });
      }
      broadcast('content:changed');
      return { ok: true, id: item.id };
    },
    srcDir: path.join(__dirname, 'src')
  });
  stepShotControllerRef = stepShotController;
  app.once('will-quit', () => stepShotController.cleanup());
  const ocrWindowController = registerOcrWindowIpc({
    prepareWindow(win) {
      prepareFloatingSurface(win, 12, false);
      prepareDesktopWindow(win);
      panelNative.disableTransitions(win);
    },
    windowIpc,
    screen,
    nativeImage,
    writeClipboardText,
    writeClipboardImage,
    addTextToShelf: async ({ text, title, source }) => {
      if(quickCollect.current()){
        const result=await quickCollect.collect([{text,title,source:{type:'derived',acquisitionMethod:source||'ocr'}}]);
        return {ok:true,id:result.ids[0],message:'已收进「'+result.title+'」'};
      }
      const taskId = await chooseTask();
      if (!taskId) return { ok:false, canceled:true };
      const target = store.getTask(taskId);
      if (!target || target.archived) return { ok:false, error:'目标任务已不存在' };
      const item = store.addItem({
        kind: 'text',
        text,
        title,
        source: { type: 'derived', acquisitionMethod: source || 'ocr' }
      });
      const shelfResult = await actions.execute(item.id, 'output.shelf', { taskId });
      broadcast('content:changed');
      if (!shelfResult?.ok) {
        return { ok: false, id: item.id, error: shelfResult?.error || '加入任务失败' };
      }
      return { ok: true, id: item.id, message: shelfResult.message || '已加入任务', shelf: shelfResult };
    },
    closeCaptureOverlay: () => {
      if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
        hideOverlayWindow({ restoreMain: false });
      }
    },
    srcDir: path.join(__dirname, 'src')
  });
  app.once('will-quit', () => ocrWindowController.cleanup());
  windowIpc.handle('island:clear', async () => {
    const previous = store.getIsland().items;
    await store.updateIsland({ items: [] });
    if (previous.length) {
      islandUndoStack.push(previous);
      if (islandUndoStack.length > 10) islandUndoStack.shift();
    }
    scheduleIslandRest();
    broadcastIsland();
    return islandState();
  });
  windowIpc.handle('island:undo', async () => {
    const previous = islandUndoStack.pop();
    if (!previous) return { ...islandState(), ok:false, error:'没有可找回的暂存记录' };
    const restored = islandModel.addShelfItems(store.getIsland().items, previous, { cap:ISLAND_MAX_ITEMS });
    try { await store.updateIsland({items:restored.items}); }
    catch (error) { islandUndoStack.push(previous); throw error; }
    broadcastIsland();
    scheduleIslandRest();
    return { ...islandState(), restored:restored.added, dropped:restored.dropped };
  });
  windowIpc.handle('island:set-policy', async (_event, policy) => {
    await store.updateIsland({ policy: policy === 'move' ? 'move' : 'copy' });
    broadcastIsland();
    return islandState();
  });
  windowIpc.handle('island:set-expanded', (_event, expanded) => setIslandExpanded(Boolean(expanded)));
  // 三态由渲染层按交互请求：悬停要胶囊、点击/拖入要卡片、离开要休眠
  windowIpc.handle('island:set-mode', (_event, mode) => setIslandMode(String(mode || 'sleep')));
  // 渲染层心跳：只要还有交互，就把"回休眠"的计时往后推
  windowIpc.on('island:ping', () => { if (islandMode !== 'sleep') scheduleIslandRest(); });
  windowIpc.handle('island:open-item', async (_event, id) => openIslandItem(id));
  windowIpc.handle('island:reveal-item', (_event, id) => revealIslandItem(id));
  windowIpc.handle('island:start-drag', (_event, id) => startIslandDrag(id));
  windowIpc.handle('island:start-drag-all', (_event,ids) => {
    const win = islandWindow;
    if (!win || win.isDestroyed() || !store) return false;
    const files = islandBatch(ids).map(it => it.path).filter(p => p && fs.existsSync(p));
    if (!files.length) return false;
    try {
      let icon = nativeImage.createFromPath(assetPath('suira-icon-runtime.png'));
      if (icon && !icon.isEmpty()) icon = icon.resize({ width: 32, height: 32 });
      else icon = undefined;
      win.webContents.startDrag({ files, icon });
      return true;
    } catch { return false; }
  });
  windowIpc.handle('island:pick-files', async () => {
    islandPickingFiles = true;
    clearIslandRest();
    try {
      const owner = islandWindow && !islandWindow.isDestroyed() ? islandWindow : getMainWindow();
      const picked = await dialog.showOpenDialog(owner, {
        title: '添加文件到浮引岛暂存',
        properties: ['openFile', 'multiSelections']
      });
      if (picked.canceled || !picked.filePaths?.length) return { ...islandState(), ok: true, canceled: true };
      return await addIslandPaths(picked.filePaths);
    } finally {
      islandPickingFiles = false;
      if (!islandPinned && islandMode !== 'sleep') scheduleIslandRest();
    }
  });
  windowIpc.handle('island:set-pinned', (_event, pinned) => {
    islandPinned = Boolean(pinned);
    if (islandPinned) clearIslandRest();
    else if (islandMode !== 'sleep') scheduleIslandRest();
    broadcastIsland();
    return islandState();
  });

  /* ---- 剪贴板历史条（底部浮层） ---- */
  windowIpc.handle('clipboard-bar:show', (event) => showClipboardBar({
    fromPanel: Boolean(quickWindow && !quickWindow.isDestroyed() && event.sender === quickWindow.webContents)
  }));
  windowIpc.handle('clipboard-bar:hide', () => hideClipboardBar());
  windowIpc.handle('clipboard-bar:draft-state', (event, dirty) => {
    const win = clipboardBarWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents || typeof dirty !== 'boolean') return false;
    win.__hasDraft = dirty;
    if (dirty) cancelIdleTeardown(win);
    else if (!win.isVisible()) scheduleIdleTeardown(win, '剪贴板', HOT_LAUNCHER_IDLE_MS);
    return true;
  });
  windowIpc.handle('clipboard-bar:toggle', () => toggleClipboardBar());
  windowIpc.handle('clipboard-bar:set-pinned', (event, pinned) => {
    const win = clipboardBarWindow;
    if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents || typeof pinned !== 'boolean') {
      return { ok: false, error: '请从剪贴板历史操作' };
    }
    win.__shelfPinned = pinned;
    return { ok: true, pinned };
  });
  require('./lib/clipboard-batch').registerBatch({
    handle:windowIpc.handle,isPro:hasProAccess,store,dialog,shell,ocr,
    windowFor:event=>clipboardBarWindow && event.sender===clipboardBarWindow.webContents ? clipboardBarWindow : null
  });
  windowIpc.handle('clipboard-bar:copy-images', async (event, ids) => {
    const win = clipboardBarWindow;
    if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents) {
      return { ok: false, error: '请从剪贴板历史操作' };
    }
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 120 || ids.some(id => typeof id !== 'string' || id.length > 200)) {
      return { ok: false, error: '请选择有效的图片记录' };
    }
    const items = [...new Set(ids)].map(id => store.getItem(id));
    if (items.some(item => item?.kind !== 'image' || !item.filePath || !path.isAbsolute(item.filePath))) {
      return { ok: false, error: '部分图片已不在历史记录中，请重新勾选' };
    }
    const paths = [...new Set(items.map(item => item.filePath))];
    const originals = await Promise.all(paths.map(file => fsp.stat(file).catch(() => null)));
    if (originals.some(file => !file?.isFile())) return { ok: false, error: '部分原图已被移动或删除' };
    if (win.isDestroyed() || !win.isVisible()) return { ok: false, error: '剪贴板面板已关闭' };
    try {
      writeClipboardFileList(win, paths);
      return { ok: true, count: paths.length };
    } catch (error) {
      return { ok: false, error: error.message || '无法复制图片文件' };
    }
  });
  windowIpc.handle('clipboard-bar:send-images', async (event, ids) => {
    const win = clipboardBarWindow;
    if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents) {
      return { ok: false, error: '请从剪贴板历史操作' };
    }
    if (win.__pastingHistory) return { ok: false, error: '剪贴板当前正在发送，请稍候' };
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 120 || ids.some(id => typeof id !== 'string' || id.length > 200)) {
      return { ok: false, error: '请选择有效的图片记录' };
    }
    const revision = clipboardShowRevision;
    win.__pastingHistory = true;
    try {
      const sessionTarget = clipboardSessionTarget;
      const clickTarget = clipboardClickTarget;
      const items = [...new Set(ids)].map(id => store.getItem(id));
      if (items.some(item => item?.kind !== 'image' || !item.filePath || !path.isAbsolute(item.filePath))) {
        return { ok: false, error: '部分图片已不在历史记录中，请重新勾选' };
      }
      const paths = [...new Set(items.map(item => item.filePath))];
      const originals = await Promise.all(paths.map(file => fsp.stat(file).catch(() => null)));
      if (originals.some(file => !file?.isFile())) return { ok: false, error: '部分原图已被移动或删除' };
      if (win.isDestroyed() || !win.isVisible()) return { ok: false, error: '剪贴板面板已关闭' };
      const current = await queryForeground();
      const fallback = current?.pid === process.pid && clickTarget ? await clickTarget : sessionTarget;
      if (win.isDestroyed() || !win.isVisible() || revision !== clipboardShowRevision) {
        return { ok: false, error: '剪贴板已关闭' };
      }
      const target = currentPasteTarget(current, process.pid, fallback, true);
      const batchItem = paths.length === 1
        ? items[0]
        : { kind: 'files', text: paths.join('\n'), filePath: paths[0] };
      const decision = await tryReturnToTarget(batchItem, 'return-and-paste', {
        clipboardBar: win,
        target,
        revision,
        plainText: false
      });
      if (decision.pasted && !win.isDestroyed() && revision === clipboardShowRevision) {
        decision.keptOpen = Boolean(win.__shelfPinned);
        if (!decision.keptOpen) hideClipboardBar();
      }
      return { ok: !decision.copyFailed, error: decision.copyFailed ? decision.message : undefined, count: paths.length, ...decision };
    } catch {
      return { ok: false, error: '无法粘贴到原窗口，请重新选择输入框后重试' };
    } finally {
      win.__pastingHistory = false;
    }
  });
  windowIpc.handle('clipboard-bar:copy-text', async (event, payload) => {
    const win = clipboardBarWindow;
    if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents) {
      return { ok: false, error: '请从剪贴板历史操作' };
    }
    const text = typeof payload?.text === 'string' ? payload.text.slice(0, 200000) : '';
    if (!text) return { ok: false, error: '没有可复制的文字' };
    try {
      await writeClipboardText(text);
      return { ok: true, copied: true };
    } catch (error) {
      return { ok: false, error: error.message || '复制失败' };
    }
  });
  windowIpc.handle('clipboard-bar:open-preview', async (event, payload) => {
    const win = clipboardBarWindow;
    if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents) {
      return { ok: false, error: '请从剪贴板历史操作' };
    }
    return openClipboardPreview(payload);
  });
  registerClipboardPreviewIpc({
    windowIpc,
    screen,
    Menu,
    panelNative,
    getWindow: () => clipboardPreviewWindow,
    getActiveState: () => ({
      session: clipboardPreviewSession,
      seq: clipboardPreviewRequestSeq,
      itemId: clipboardPreviewCurrentItemId
    }),
    nextRequestSeq: () => ++clipboardPreviewRequestSeq,
    buildPayload: (seq, step) => buildClipboardPreviewPayload(seq, step),
    syncBounds: (item) => syncClipboardPreviewBounds(item),
    closePreview: (restore) => closeClipboardPreview(restore),
    getExpectedSize: () => clipboardPreviewExpectedSize,
    setExpectedSize: (size) => { clipboardPreviewExpectedSize = size; }
  });
  windowIpc.handle('clipboard-bar:save-image', async (event, id) => {
    const fromPreview = clipboardPreviewWindow && !clipboardPreviewWindow.isDestroyed() && event.sender === clipboardPreviewWindow.webContents;
    const win = fromPreview ? clipboardPreviewWindow : clipboardBarWindow;
    if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents || win.__savingImage) {
      return { ok: false, error: '请从剪贴板历史操作' };
    }
    const item = store.getItem(String(id || ''));
    const extension = path.extname(item?.filePath || '').toLowerCase();
    if (item?.kind !== 'image' || !imageEditor.EXTENSIONS.includes(extension.slice(1))) {
      return { ok: false, error: '原图片不存在或格式不支持' };
    }
    win.__savingImage = true;
    try {
      const source = await fsp.stat(item.filePath).catch(() => null);
      if (!source?.isFile()) return { ok: false, error: '原图片不存在或已被移动' };
      const name = (item.title || '随序图片').replace(/[\\/:*?"<>|]/g, '_');
      const result = await dialog.showSaveDialog(win, {
        title: '另存剪贴板图片',
        defaultPath: path.join(app.getPath('pictures'), name + extension),
        filters: [{ name: `${extension.slice(1).toUpperCase()} 图片`, extensions: [extension.slice(1)] }]
      });
      if (result.canceled || !result.filePath) return { ok: false, canceled: true };
      if (path.extname(result.filePath).toLowerCase() !== extension) {
        return { ok: false, error: `请选择 ${extension} 扩展名以保留原图格式` };
      }
      if (await imageEditor.isOriginalDestination(item.filePath, result.filePath)) {
        return { ok: false, error: '请选择其他位置，原图会保留' };
      }
      await fsp.copyFile(item.filePath, result.filePath);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.code === 'ENOENT' ? '原图片或保存位置已不可用' : '无法保存图片，请检查目标位置' };
    } finally {
      win.__savingImage = false;
    }
  });

  windowIpc.handle('app:info', event => ({
    name: APP_NAME,
    version: app.getVersion(),
    userData: userRoot(),
    dataPath: store.dbPath,
    showFirstRun: store.newLibrary === true && !store.getSettings().panelGuideSeen && !pendingLicenseKey && !onboardingWindow.isOpen(),
    dataRootNotice,
    shortcuts: shortcutBindings(),
    nativeBlur: Boolean(senderWindow(event)?.__nativeBlur),
    runtime: 'Electron prototype'
  }));
  windowIpc.handle('app:open-data-dir', () => shell.openPath(userRoot()));
  windowIpc.handle('app:font-license', () => shell.openPath(assetPath('fonts', 'MiSans-LICENSE.pdf')));
  windowIpc.handle('app:restart', () => { restartApplication(); return {ok:true}; });
  windowIpc.handle('updates:state',()=>updates().snapshot());
  windowIpc.handle('updates:check',()=>updates().check());
  windowIpc.handle('updates:download',()=>updates().download());
  windowIpc.handle('updates:install',event=>event.sender===quickWindow?.webContents?updates().install():{...updates().snapshot(),phase:'error',message:'请从更新面板安装'});
  windowIpc.handle('app:quit',event=>{if(event.sender!==quickWindow?.webContents)return {ok:false};isQuitting=true;app.quit();return {ok:true};});
  windowIpc.handle('app:feedback', async () => {
    await shell.openExternal('https://suira.me/feedback.html');
    return { ok: true };
  });
  windowIpc.handle('app:releases',async()=>{await shell.openExternal('https://github.com/huihui200739/suira-updates/releases');return {ok:true};});

  windowIpc.handle('capture:start', (event, options) => beginScreenCapture('main', { ...options, sender: event.sender }));
  windowIpc.handle('capture:start-long',(event,selection)=>event.sender===longPickerWindow?.webContents?startLongCapture(selection,true):event.sender===overlayWindow?.webContents&&!longPickerPayload?startLongCapture(selection):{ok:false,error:'请从截图选区开始长截图'});
  windowIpc.handle('long-picker:ready',(event,revision)=>{const ack=longPickerWindow?.__pickerAck;if(event.sender===longPickerWindow?.webContents&&ack?.revision===revision){longPickerWindow.__pickerAck=null;ack.done();}return {ok:true};});
  windowIpc.handle('long-picker:cancel',event=>event.sender===longPickerWindow?.webContents?cancelLongPicker():{ok:false});
  windowIpc.handle('long-capture:state',event=>event.sender===longCapture?.win?.webContents?longCaptureState():null);
  windowIpc.handle('long-capture:command',(event,command)=>{
    const session=longCapture;
    if(!session||session.win?.isDestroyed?.()||event.sender!==session.win?.webContents)return {ok:false,error:'长截图已结束'};
    if(command==='cancel')return cancelLongCapture();
    if(command==='finish')return finishLongCapture();
    if(session.finishing)return {ok:false,error:'正在生成长图'};
    if(!session.controller)return {ok:false,error:'正在准备采集，请稍候'};
    if(command==='pause'){session.scroller?.stop('pause');session.controller.pause();return {ok:true};}
    if(command==='resume'){
      session.controller.resume();
      // 用户点「继续」是明确意图：把焦点还给被截的页面，滚轮和键盘都能直接滚。
      if(session.target?.hwnd&&typeof foregroundProbe.focusTo==='function')foregroundProbe.focusTo(session.target.hwnd).catch(()=>{});
      return {ok:true};
    }
    return {ok:false,error:'未知操作'};
  });
  windowIpc.handle('longCapture:toggleAutoScroll',async(event)=>{
    const session=longCapture;
    if(!session||session.win?.isDestroyed?.()||event.sender!==session.win?.webContents)return {ok:false,error:'长截图已结束'};
    if(session.finishing)return {ok:false,error:'正在生成长图'};
    if(!session.controller||!session.scroller)return {ok:false,error:'正在准备采集，请稍候'};
    return toggleAutoScroll(session,{
      current:()=>longCapture===session&&!session.win.isDestroyed(),
      isPro:()=>{
        session.canAutoScroll=canAutoScrollLongCapture();
        return session.canAutoScroll;
      },
      focus:hwnd=>foregroundProbe.focusTo?.(hwnd).catch(()=>{})
    });
  });
  windowIpc.handle('image-editor:open', async (event, options={}) => {
    try {
      const current=editorWindows.get(event.sender.id);
      if (current && options.paste === true) {
        const image = await clipboard.readImage();
        if (image.isEmpty()) return {ok:false,error:'剪贴板中没有图片'};
        imageEditor.validateImage(image);
        options = {dataUrl:image.toDataURL()};
      }
      let filePath=typeof options.filePath==='string'?options.filePath:'';
      if(options.pick) {
        const owner=current?.win||BrowserWindow.fromWebContents(event.sender);
        const selected=await dialog.showOpenDialog(owner,{title:'打开图片',properties:['openFile'],filters:[{name:'图片',extensions:imageEditor.EXTENSIONS}]});
        if(selected.canceled||!selected.filePaths.length)return {ok:false,canceled:true};
        filePath=selected.filePaths[0];
      }
      // 空工作台原位载入；已有图时另开窗口，保留尚未导出的标注。
      if(current&&!current.payload&&(filePath||options.dataUrl)) {
        const next=filePath?await imageEditor.loadImage(filePath,nativeImage)
          : {dataUrl:options.dataUrl,size:imageEditor.validateImage(imageEditor.decodeOutput(options.dataUrl,nativeImage)),name:'粘贴图片.png'};
        if(!current.win.isDestroyed()&&!current.payload) {
          current.payload=next;current.filePath=filePath;
          current.win.webContents.send('image-editor:changed');return {ok:true};
        }
      }
      return openImageEditor({filePath,itemId:options.itemId,dataUrl:options.dataUrl,tool:options.tool});
    } catch(error){return {ok:false,error:error.message||'打开图片失败'};}
  });
  function captureOptions(payload) {
    if (!payload) return null;
    const capturePro = hasProAccess();
    return { ...payload, capturePro, markPrefs: capturePro ? store.getSettings().captureMark : null };
  }
  windowIpc.handle('capture:watermark', async (_event, mark) => {
    if (!hasProAccess()) return { ok: false, proRequired: true, error: '保存自动水印偏好需要 Pro，本张仍可预览效果' };
    await store.updateSettings({captureMark:mark});
    return {ok:true};
  });
  windowIpc.handle('image-editor:data',event=>captureOptions(editorWindows.get(event.sender.id)?.payload));
  windowIpc.handle('image-editor:finish',(event,payload)=>{
    const editor=editorWindows.get(event.sender.id);
    if (!editor) return {ok:false,error:'图片编辑窗口不可用'};
    const blocked = checkCaptureProExportGate(String(payload?.action || 'copy'), payload?.proFeatures);
    if (blocked) return blocked;
    return finishImageEdit(editor,payload);
  });
  windowIpc.handle('image-editor:window',(event,command)=>{
    const win=editorWindows.get(event.sender.id)?.win;
    if(!win||win.isDestroyed())return {ok:false};
    if(command==='close')win.close();
    else if(command==='minimize')win.minimize();
    else if(command==='maximize')win.isMaximized()?win.unmaximize():win.maximize();
    return {ok:true};
  });
  windowIpc.handle('capture:get-data', () => captureOptions(capturePayload));
  const scannedQr = new WeakMap();
  windowIpc.handle('capture:scan-qr', async (event, dataUrl) => {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 100_000_000) return null;
    const scan = {};
    scannedQr.set(event.sender, scan);
    const result = await require('./lib/qr').scanImage(nativeImage.createFromDataURL(dataUrl));
    if (scannedQr.get(event.sender) !== scan) return null;
    scan.result = result;
    return result;
  });
  windowIpc.handle('capture:qr-action', async (event, payload) => {
    const result = scannedQr.get(event.sender)?.result;
    if (!result || result.text !== payload?.text) return { ok: false, error: '请重新识别二维码' };
    if (payload.action === 'copy') await writeClipboardText(result.text);
    else if (payload.action === 'open' && isSafeHttpUrl(result.url)) await shell.openExternal(result.url);
    else return { ok: false, error: '二维码没有可打开的链接' };
    return { ok: true };
  });
  windowIpc.handle('capture:reselect', async () => {
    if (!capturePayload?.reedit) return { ok: false };
    hideOverlayWindow({ restoreMain: false });
    const revision = regionCaptureRevision;
    await new Promise(resolve => setTimeout(resolve, 40));
    if (revision !== regionCaptureRevision) return { ok: false, canceled: true };
    return beginScreenCapture('reedit');
  });
  windowIpc.handle('capture:cancel', () => {
    if(longPickerPayload)return cancelLongPicker();
    const session = capturePayload;
    hideOverlayWindow();
    if (session?.reedit) {
      const item = store.getItem(session.context.itemId);
      const image = item?.filePath ? nativeImage.createFromPath(item.filePath) : null;
      if (image && !image.isEmpty()) showCapturePreview(image, item.id, { reedit: session });
    }
    return { ok: true };
  });
  windowIpc.handle('capture:finish', async (_event, payload) => {
    const session = capturePayload;
    if (!session) return { ok: false, canceled: true };
    if (finishingCapture === session) return { ok: false, error: '正在处理截图，请稍候。' };
    const blocked = checkCaptureProExportGate(String(payload?.action || 'copy'), payload?.proFeatures);
    if (blocked) return blocked;
    finishingCapture = session;
    try {
      const result = await completeCapture(payload?.dataUrl, payload?.action || 'copy', session, payload?.draft, payload?.region);
      if(result.ok) captureRegions.remember(session,payload?.region);
      if(result.ok&&documentCapture&&session===capturePayload){
        const item=session.intent==='document-text'?result.output:result.item;
        if(item){hideOverlayWindow({documentResult:{ok:true,text:item.text||'',itemId:item.id,url:'suira-image://'+item.id}});return result;}
      }
      if (result.ok && payload?.action === 'ocr' && session === capturePayload && session?.intent === 'ocr-return') {
        hideOverlayWindow({ textToolInput: require('./src/text-spacing').compactCapture(result.output?.text || '') });
      }
      return result;
    } catch (error) {
      return { ok: false, error: error.message || '截图处理失败' };
    } finally {
      if (finishingCapture === session) finishingCapture = null;
    }
  });

  windowIpc.handle('dates:parse',(_event,text)=>require('./lib/date-parse').parseDate(String(text||'').slice(0,200000)));
  windowIpc.handle('relay:reply',(event,payload)=>{const pending=relayRequests.get(payload?.token);if(!pending||pending.sender!==event.sender.id)return {ok:false};relayRequests.delete(payload.token);clearTimeout(pending.timer);payload.ok?pending.resolve(payload):pending.reject(Error(payload.error||'接力失败'));return {ok:true};});
  windowIpc.on('workspace:active-document', (event, id) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const wasEditing = activeDocuments.has(event.sender.id);
    if (id && store.getItem(String(id))?.meta?.workspace === 'markdown') {
      activeDocuments.set(event.sender.id, { id:String(id), win, at:Date.now() });
    } else {
      activeDocuments.delete(event.sender.id);
    }
    if (win?.__tool === 'markdown' && win.__systemGlass && wasEditing !== activeDocuments.has(event.sender.id)) {
      updateWindowMaterial(win);
    }
  });
  windowIpc.handle('workspace:calendar-draft',event=>{const drafts=calendarDrafts.get(event.sender.id)||[];calendarDrafts.delete(event.sender.id);return drafts;});
  windowIpc.handle('actions:list', (_event, itemId) => {
    const item = typeof itemId==='object'&&itemId?{kind:itemId.kind,text:String(itemId.text||''),qrUrl:String(itemId.qrUrl||'')}:store.getItem(String(itemId || ''));
    return actions.listForItem(item).map((id) => {
      const action = actions.actions.get(id) || {};
      return { id, label: action.label || id, hint: action.hint || '' };
    });
  });
  windowIpc.handle('actions:run', async (event, payload) => {
    let id=String(payload?.itemId||'');
    let taskId;
    if(payload?.item&&!id){const value=payload.item,text=String(value.text||'');if(!['text','link'].includes(value.kind)||!text.trim()||text.length>200000)return {ok:false,error:'没有可接力的文字，或正文超过 20 万字符'};
      if(!actions.listForItem(value).includes(payload.actionId))return {ok:false,error:'不支持这个动作'};
      if (payload.actionId === 'output.shelf') {
        taskId = await chooseTask();
        if (!taskId) return { ok:false, canceled:true };
      }
      const item=store.addItem({kind:value.kind,text,title:actions.safeTitle(text),meta:{qrUrl:String(value.qrUrl||'').slice(0,8192)},source:{type:'derived',acquisitionMethod:'action-strip'},parentIds:(Array.isArray(value.parentIds)?value.parentIds:[]).filter(parent=>store.getItem(parent)).slice(0,10)});id=item.id;await store.save();}
    if(['text.to-calendar','text.pin','image.pin'].includes(payload?.actionId)&&overlayWindow&&!overlayWindow.isDestroyed()&&event.sender.id===overlayWindow.webContents.id)hideOverlayWindow({restoreMain:false});
    return actions.execute(id,String(payload?.actionId||''),{taskId});
  });

  windowIpc.handle('colors:list',()=>store.data.colorHistory||[]);
  windowIpc.handle('colors:pick', async (_event, value) => {
    const hex = String(value || '').toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(hex)) return { ok: false, error: '颜色格式无效' };
    await writeClipboardText(hex);
    const previous = store.data.items.find(item => item.meta?.pickedColor === hex);
    if (previous) store.touchItem(previous.id);
    else store.addItem({
      kind: 'text', text: hex, title: '颜色 ' + hex,
      source: { type: 'clipboard', acquisitionMethod: 'color-picker' }, meta: { pickedColor: hex }
    });
    broadcast('content:changed');
    const history = (store.data.colorHistory || []).filter(color => color.hex !== hex);
    store.data.colorHistory = [{ hex, at: Date.now() }, ...history].slice(0, 24);
    await store.save();
    broadcast('colors:changed');
    return { ok: true, hex };
  });
  windowIpc.handle('recipes:catalog',()=>require('./lib/recipes').RECIPE_STEP_LABELS);
  windowIpc.handle('recipes:save', (_event, payload) => queuePanelConfiguration(async () => {
    const recipe = require('./lib/recipes').cleanRecipe(payload);
    if (!recipe) return { ok: false, error: '组合动作无效：需要名称与 1–12 个有效步骤' };
    const freeLimit = licenseService.FREE_AUTOMATION_LIMITS.recipes;
    const saved = await store.mutateRecipes((values, bindings) => {
      const previous = values.find(value => value.id === recipe.id);
      if (!previous && !hasProAccess() && values.filter(v => String(v?.id || '').startsWith('user.')).length >= freeLimit) {
        return { ok: false, proRequired: true, limit: freeLimit, error: `免费版最多创建 ${freeLimit} 条自定义组合动作，解锁随序 Pro 可无限创建。` };
      }
      if (values.length >= 50 && !previous) return { ok: false, error: '最多保存 50 个组合动作' };
      recipe.version = (previous?.version || 0) + 1;
      store.data.recipes = [...values.filter(value => value.id !== recipe.id), recipe];
      for (const binding of Object.values(bindings)) {
        if (binding.type === 'recipe' && binding.id === recipe.id) binding.name = recipe.title;
      }
      return { ok: true, recipe };
    });
    if (!saved?.ok) return saved;
    broadcast('recipes:changed');
    broadcast('panel:changed');
    return saved;
  }));
  windowIpc.handle('recipes:remove', (_event, id) => queuePanelConfiguration(async () => {
    await store.mutateRecipes((values) => {
      store.data.recipes = values.filter(recipe => recipe.id !== id);
      return { ok: true };
    });
    broadcast('recipes:changed');
    return { ok: true };
  }));
  windowIpc.handle('recipes:preview', async (_event, payload) => {
    const rawText = String(payload?.text || '');
    const steps = Array.isArray(payload?.steps) ? payload.steps.slice(0, 12) : [];
    if (!rawText.trim()) return { ok: false, error: '请输入试跑样例文字' };
    let current = rawText;
    const trace = [];
    const { transformText } = require('./lib/text-tools');
    for (const step of steps) {
      const action = String(step?.action || '');
      try {
        if (action === 'text.merge-lines') current = mergeLines(current);
        else if (action === 'text.clean') current = cleanText(current);
        else if (action.startsWith('text.convert.')) current = transformText(current, action.slice('text.convert.'.length));
        else if (action === 'ocr.local') {
          trace.push({ action, ok: true, skipped: true, preview: current.slice(0, 180) });
          continue;
        } else if (action === 'text.translate') {
          trace.push({ action, ok: true, skipped: true, note: '沙盒模式不外发翻译请求', preview: current.slice(0, 180) });
          continue;
        } else {
          throw new Error('不支持的试跑步骤');
        }
        trace.push({ action, ok: true, preview: current.slice(0, 180) });
      } catch (error) {
        const continued = step?.onError === 'continue';
        trace.push({ action, ok: false, error: error.message, continued, stopped: !continued });
        if (!continued) {
          return { ok: false, error: error.message, output: current, trace };
        }
      }
    }
    return { ok: true, output: current, trace };
  });
  windowIpc.handle('recipes:list', (_event, kind) => listRecipes(kind ? String(kind) : undefined,store.data.recipes||[]));
  windowIpc.handle('recipes:run', async (_event, payload) => {
    let itemId = String(payload?.itemId || '');
    const recipeId = String(payload?.recipeId || '');
    const recipe = getRecipe(recipeId,store.data.recipes||[]);
    if (!recipe) return { ok: false, error: '配方不存在', steps: [] };
    let item=store.getItem(itemId);
    if(!item&&payload?.item){const value=payload.item,text=String(value.text||'');if(!['text','link'].includes(value.kind)||!text.trim()||text.length>200000||!recipe.accepts.includes(value.kind))return {ok:false,error:'组合动作的输入无效',steps:[]};item=store.addItem({kind:value.kind,text,title:actions.safeTitle(text),source:{type:'selection'}});itemId=item.id;await store.save();}
    if (!item) return { ok: false, error: '内容不存在或已被清理', steps: [] };
    if (!recipe.accepts.includes(item.kind)) {
      return { ok: false, error: `「${recipe.title}」不接受${item.kind}类型的内容`, steps: [] };
    }
    const result = await runRecipe(
      { execute: (id, actionId) => actions.execute(id, actionId),recipes:store.data.recipes||[] },
      itemId,
      recipeId,
      { commit: Boolean(payload?.commit) }
    );
    broadcast('content:changed');
    broadcast('executions:changed');
    return result;
  });

  const currencyService=require('./lib/search').createCurrencyService({fetchImpl:electron.net.fetch});
  windowIpc.handle('search:execute',async(_event,query)=>{const command=require('./lib/search').searchCommand(query,{exchangeEnabled:store.getSettings().currencyEnabled===true});if(!command)return {ok:false,error:'没有可执行的搜索命令'};
    if(command.type==='translate'){const result=await openTextTools('translate',command.text);if(result.ok)hideQuickPanel();return result;}
    if(command.type==='currency'){const result=await currencyService.convert(command,store.getSettings().currencyEnabled===true);if(!result.ok)return result;if(!store.getSettings().currencyEnabled)return {ok:false,error:'已关闭汇率换算，结果已丢弃'};await writeClipboardText(result.text);return {...result,copied:true,message:result.text+' 已复制 · '+result.date+' Frankfurter 日参考汇率'};}
    if(command.type!=='copy')return {ok:false,error:command.title};await writeClipboardText(command.value);return {ok:true,copied:true,text:command.value,message:command.value+' 已复制'};
  });
  const librarySearches = new WeakMap();
  windowIpc.handle('search:query', async (_event, query, options) => {
    const value = String(query || '').trim();
    if(options?.scope==='library') {
      const sender = _event.sender;
      let batch = librarySearches.get(sender);
      if (!batch || batch.revision !== contentRevision) {
        batch?.controller.abort();
        const controller = new AbortController();
        batch = {revision:contentRevision, controller, cancel:() => controller.abort(), pending:0};
        librarySearches.set(sender, batch);
        sender.once('destroyed', batch.cancel);
      }
      batch.pending++;
      const {signal} = batch.controller;
      try {
        return await libraryPinyinMatches(value, store.data.items, signal, batch);
      } catch (error) {
        if (signal.aborted) return [];
        throw error;
      } finally {
        batch.pending--;
        if (batch.pending === 0) {
          sender.off('destroyed', batch.cancel);
          if (librarySearches.get(sender) === batch) librarySearches.delete(sender);
        }
      }
    }
    if(options?.scope==='apps'){const apps=searchAppCandidates(value,await appIndex.candidates(),{limit:40,fuzzy:true}),command=require('./lib/search').commandCandidate(value,{exchangeEnabled:store.getSettings().currencyEnabled===true});return command?[command,...apps].slice(0,40):apps;}
    const candidates = [];
    for (const command of COMMANDS) candidates.push(command);
    // 应用搜索：开始菜单快捷方式（开发方案 5.1，不做全盘索引）
    try {
      for (const app of await appIndex.candidates()) candidates.push(app);
    } catch {
      // 索引不可用时不影响命令与内容搜索
    }
    require('./lib/search').appendLibraryCandidates(candidates,store,value);
    for (const task of store.data.tasks) {
      if (task.archived) continue;
      const hasSnap = Boolean(task.snapshot?.capturedAt);
      const snapLabel = hasSnap ? (task.snapshot.suspended ? '已挂起' : '有现场') : '';
      candidates.push({
        id: task.id,
        kind: 'task',
        title: task.title,
        subtitle: hasSnap ? `${snapLabel} · ${task.snapshot.summary || '工作现场'}` : `${task.itemIds.length} 项内容`,
        taskId: task.id,
        hasSnapshot: hasSnap
      });
      if (hasSnap) {
        candidates.push({
          id: `task-restore:${task.id}`,
          kind: 'command',
          title: `${task.snapshot.suspended ? '继续现场' : '恢复现场'}：${task.title}`,
          subtitle: `${task.snapshot.summary || '恢复钉图与文档'} · Enter 立即还原`,
          keywords: `huifu xianchang jixu gongzuo restore scene ${task.title}`,
          action: `task-restore:${task.id}`
        });
      }
    }
    for(const recipe of store.data.recipes||[])candidates.push({id:'recipe:'+recipe.id,kind:'command',title:recipe.title,subtitle:recipe.description,action:'recipe:'+recipe.id});
    const results=searchCandidates(value, candidates, { limit: 40 }),command=require('./lib/search').commandCandidate(value,{exchangeEnabled:store.getSettings().currencyEnabled===true});
    return command?[command,...results].slice(0,40):results;
  });

  windowIpc.handle('quick:open-app', async (_event, filePath) => {
    try {
      const target = await appIndex.launchPath(filePath);
      if (!target) return { ok: false, error: '只能打开随序在开始菜单中找到的应用快捷方式' };
      const launched = await appLauncher.launch(target);
      if (!launched.ok) return { ok: false, error: launched.error || '启动失败' };
      store.recordAppLaunch(filePath);
      store.save().catch(() => {});
      return { ok: true, activated: Boolean(launched.activated) };
    } catch (error) {
      return { ok: false, error: error.message || '启动失败' };
    }
  });

  /* ---- 38 键动作面板 ---- */
  let lanTransfer = null;
  const broadcastLanStatus = () => {
    const payload = {
      ok: true,
      ...(lanTransfer ? lanTransfer.status() : { running: false, url: '', qrDataUrl: '', receivedCount: 0, sharedCount: 0, sharedItems: [] })
    };
    broadcast('lan:status', payload);
    return payload;
  };
  const ensureLanServer = () => {
    if (!lanTransfer) {
      const { LanTransferServer } = require('./lib/lan-transfer');
      lanTransfer = new LanTransferServer({
        uploadDir: path.join(app.getPath('downloads'), 'Suira-Transfer'),
        onReceiveText: async (text) => {
          await writeClipboardText(text);
          store.addItem({ kind: 'text', text, title: actions.safeTitle(text), source: { type: 'lan', appName: '手机随手传' } });
          await store.save();
          broadcast('content:changed');
          broadcastLanStatus();
          toastToUser('已收到手机发来的文字并写入剪贴板');
        },
        onReceiveFile: async ({ filePath, name }) => {
          const outcome = await addIslandPaths([filePath]);
          broadcastLanStatus();
          toastToUser(`已收到手机文件「${name}」并放入浮引岛`);
          return outcome;
        }
      });
    }
    return lanTransfer;
  };
  // One shared server start consumes one allowance, even with overlapping callers.
  let lanStarting = null;
  const startLanTransfer = () => {
    if (lanStarting) return lanStarting;
    if (lanTransfer?.server) return { server: lanTransfer };
    lanStarting = (async () => {
      const server = ensureLanServer();
      try {
        await server.start();
        return { server };
      } catch (error) {
        await server.stop().catch(() => {});
        throw error;
      }
    })().finally(() => { lanStarting = null; });
    return lanStarting;
  };
  const openLanShare = async (options = {}, sender) => {
    try {
      const { server } = await startLanTransfer();
      const LAN_BATCH_LIMIT = 30;
      let uniqueRequestedIds = [];
      if (Array.isArray(options?.itemIds)) {
        uniqueRequestedIds = [...new Set(options.itemIds
          .filter((rawId) => typeof rawId === 'string' && rawId.trim())
          .map((rawId) => rawId.trim()))];
      } else if (options?.itemId) {
        uniqueRequestedIds = [String(options.itemId)];
      }
      const cappedIds = uniqueRequestedIds.slice(0, LAN_BATCH_LIMIT);
      const truncatedCount = Math.max(0, uniqueRequestedIds.length - cappedIds.length);
      let addedCount = 0;
      if (cappedIds.length && store) {
        for (const reqId of cappedIds) {
          const picked = store.getItem(reqId);
          if (picked?.kind === 'image' && picked.filePath && fs.existsSync(picked.filePath)) {
            server.shareImage({ id: `item-${picked.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)}`, name: `${picked.title || '剪贴板图片'}.png`, filePath: picked.filePath });
            addedCount += 1;
          } else if (picked?.kind === 'file' && picked.filePath && fs.existsSync(picked.filePath)) {
            server.shareFile({ id: `item-${picked.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)}`, name: picked.title || path.basename(picked.filePath), filePath: picked.filePath });
            addedCount += 1;
          } else if (picked?.text) {
            server.shareText({ id: `item-${picked.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)}`, name: picked.title || '剪贴板文字', text: picked.text });
            addedCount += 1;
          }
        }
      }
      if (!lanShareWindow || lanShareWindow.isDestroyed()) {
        const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
        const w = Math.min(460, Math.max(380, area.width - 40));
        const h = Math.min(600, Math.max(480, area.height - 40));
        lanShareWindow = windowIpc.create('lanShare', {
          width: w, height: h, useContentSize: true,
          x: Math.round(area.x + (area.width - w) / 2),
          y: Math.round(area.y + (area.height - h) / 2),
          show: false, frame: false, resizable: false, minimizable: false, maximizable: false,
          title: '随序 · 局域网扫码互传',
          webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
        });
        lanShareWindow.setMenuBarVisibility(false);
        lanShareWindow.on('closed', () => { lanShareWindow = null; });
        await lanShareWindow.loadFile(path.join(__dirname, 'src', 'lan-share.html'));
      }
      lanShareWindow.show();
      lanShareWindow.focus();
      const status = broadcastLanStatus();
      return {
        ...status,
        ...(uniqueRequestedIds.length ? { requestedCount: uniqueRequestedIds.length, addedCount, truncatedCount, batchLimit: LAN_BATCH_LIMIT } : {})
      };
    } catch (error) {
      return { ok: false, error: error.message || '打开局域网扫码互传失败' };
    }
  };
  openLanShareRef = openLanShare;
  stopLanTransfer = () => {
    lanTransfer?.stop().catch(() => {});
    if (lanShareWindow && !lanShareWindow.isDestroyed()) lanShareWindow.destroy();
  };
  windowIpc.handle('lan:status', () => {
    return { ok: true, ...(lanTransfer ? lanTransfer.status() : { running: false, url: '', qrDataUrl: '', receivedCount: 0, sharedCount: 0, sharedItems: [] }) };
  });
  windowIpc.handle('lan:start', async (event) => {
    try {
      await startLanTransfer();
      return broadcastLanStatus();
    } catch (error) { return { ok: false, error: error.message || '启动局域网互传失败' }; }
  });
  windowIpc.handle('lan:stop', async () => {
    if (lanStarting) await lanStarting.catch(() => {});
    if (lanTransfer) await lanTransfer.stop();
    return broadcastLanStatus();
  });
  windowIpc.handle('lan:open', (event, options) => openLanShare(options || {}, event.sender));
  windowIpc.handle('lan:share-text', async (event,text) => {
    if(typeof text!=='string'||!text.trim()||text.length>100000)return {ok:false,error:'请输入 1 至 100000 字'};
    try {
      const { server } = await startLanTransfer();
      server.shareText({text,name:'电脑文字 · '+new Date().toLocaleTimeString()});
      return broadcastLanStatus();
    } catch {return {ok:false,error:'发送失败，请检查局域网连接'};}
  });
  windowIpc.handle('lan:share-clipboard-image', async (event) => {
    try {
      const img = clipboard.readImage();
      if (!img || img.isEmpty()) return { ok: false, error: '当前剪贴板里没有图片' };
      const png = img.toPNG();
      if (!png.length) return { ok: false, error: '无法读取剪贴板图片' };
      const { server } = await startLanTransfer();
      server.shareImage({ id: `clip-${Date.now().toString(36)}`, name: `剪贴板原图-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.png`, buffer: png, mime: 'image/png' });
      return broadcastLanStatus();
    } catch (error) {
      return { ok: false, error: error.message || '推送剪贴板原图失败' };
    }
  });
  windowIpc.handle('lan:pick-files', async (event) => {
    const owner = senderWindow(event) || lanShareWindow || mainWindow;
    const picked = await dialog.showOpenDialog(owner, {
      title: '选择要推送给手机的原图或文件',
      properties: ['openFile', 'multiSelections']
    });
    if (picked.canceled || !picked.filePaths?.length) return { ok: false, canceled: true };
    try {
      const { server } = await startLanTransfer();
      let added = 0;
      for (const fp of picked.filePaths) {
        server.shareFile({ filePath: fp, name: path.basename(fp) });
        added += 1;
      }
      return { ...broadcastLanStatus(), added };
    } catch (error) {
      return { ok: false, error: error.message || '共享文件失败' };
    }
  });
  windowIpc.handle('lan:remove-shared', (_event, id) => {
    if (lanTransfer) lanTransfer.removeSharedItem(String(id || ''));
    return broadcastLanStatus();
  });
  const snippetExpander = new SnippetExpanderService({
    getSnippets: () => store?.data?.snippets || [],
    isEnabled: () => Boolean(store?.getSettings()?.snippetExpanderEnabled),
    getForeground: () => panelNative.foreground({ withFocus: false }),
    resolveForeground: async (fg) => {
      if (!fg?.hwnd) return null;
      const info = await foregroundProbe.query(fg.hwnd).catch(() => null);
      return info || fg;
    },
    isBlockedForeground: (fg) => {
      if (!fg) return true;
      if (Number(fg.pid) === process.pid) return true;
      const excludeSensitive = store?.getSettings()?.pauseSensitive !== false;
      const processName = String(fg.processName || fg.appName || '').trim();
      const windowTitle = String(fg.title || fg.windowTitle || '').trim();
      if (excludeSensitive && !processName && !windowTitle) return true;
      const res = shouldExcludeCapture({ processName, windowTitle, excludeSensitive });
      return Boolean(res?.excluded);
    },
    readClipboard: () => readClipboardText().catch(() => ''),
    writeClipboard: (text) => writeClipboardText(text),
    userDataDir: app.getPath('userData'),
    resolveHost: () => nativeHost('input-hud-host'),
    onExpanded: (hit) => toastToUser(`已展开短语 ${hit.trigger}`)
  });
  stopSnippetExpander = () => snippetExpander.stop();
  snippetExpander.sync().catch(() => {});

  require('./lib/snippet-ipc').registerSnippetIpc({
    windowIpc,store,snippetExpander,readClipboardText,writeClipboardText,isPro:hasProAccess
  });
  const approvedScriptPaths = new Set();
  const normalizeApprovedScript = (rawPath) => {
    try {
      const resolved = fs.realpathSync(path.resolve(String(rawPath || '')));
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    } catch {
      return '';
    }
  };
  // Security: ONLY allow scripts explicitly picked via OS file dialog (`scripts:pick`),
  // never reuse ordinary `file` keybindings which renderer can set without OS picker confirmation.
  const isApprovedScript = (rawPath) => {
    const key = normalizeApprovedScript(rawPath);
    return Boolean(key && approvedScriptPaths.has(key));
  };
  windowIpc.handle('scripts:pick', async (event) => {
    if (!hasProAccess()) {
      return { ok: false, proRequired: true, error: '运行自定义本地脚本属于随序 Pro 权益，¥9.90 一次买断即可无限使用。' };
    }
    const owner = senderWindow(event) || mainWindow;
    const picked = await dialog.showOpenDialog(owner, {
      title: '选择脚本文件',
      properties: ['openFile'],
      filters: [{ name: '脚本 (.ps1/.py/.bat/.cmd/.js)', extensions: ['ps1', 'py', 'bat', 'cmd', 'js'] }]
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    const chosen = picked.filePaths[0];
    const key = normalizeApprovedScript(chosen);
    if (!key) return { ok: false, error: '所选脚本文件无效或不可访问' };
    approvedScriptPaths.add(key);
    return { ok: true, filePath: chosen, name: path.basename(chosen) };
  });
  windowIpc.handle('scripts:run', async (_event, payload) => {
    if (!hasProAccess()) {
      return { ok: false, proRequired: true, error: '运行自定义本地脚本属于随序 Pro 权益，¥9.90 一次买断即可无限使用。' };
    }
    const scriptPath = String(payload?.scriptPath || '');
    if (!scriptPath || !isApprovedScript(scriptPath)) {
      return { ok: false, error: '只能运行用户通过系统窗口明确选择的本机脚本' };
    }
    const realPath = fs.realpathSync(path.resolve(scriptPath));
    const clip = await readClipboardText().catch(() => '');
    const res = await runScriptCommand(realPath, { clipboardText: clip });
    if (res.ok && res.stdout) {
      await writeClipboardText(res.stdout);
      store.addItem({ kind: 'text', text: res.stdout, title: path.basename(realPath), source: { type: 'script', appName: '脚本命令' } });
      await store.save();
      broadcast('content:changed');
    }
    return res;
  });
  windowIpc.handle('window:snap', async (_event, payload) => {
    const mode = String(payload?.mode || '');
    hideQuickPanel();
    await new Promise(r => setTimeout(r, 90));
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    return snapForegroundWindow(mode, display.workArea);
  });
  windowIpc.handle('window:layout', async (_event, payload) => {
    const layoutId = String(payload?.layoutId || 'ide-browser-60-40');
    hideQuickPanel();
    await new Promise(r => setTimeout(r, 90));
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    return applyWorkspaceLayout(layoutId, display.workArea, { excludePid: process.pid });
  });
  windowIpc.handle('window:focus-mode', async (event) => {
    const keepHwnd = returnTarget?.hwnd || quickInvocationTarget?.hwnd || '';
    hideQuickPanel();
    await new Promise(r => setTimeout(r, 90));
    return toggleFocusMode({ excludePid: process.pid, keepHwnd });
  });
  windowIpc.handle('panel:state', async event => {
    const win = quickWindow;
    const icons = win?.webContents === event.sender && win.__firstIcons;
    if (!icons) return panelState();
    // Do not hold up the panel for an inaccessible shortcut. The regular
    // apps:icons queue shares the same in-flight request and handles misses.
    await Promise.race([icons.ready, new Promise(resolve => setTimeout(resolve, 24))]);
    const {icons:ready, previews:preview} = icons;
    win.__firstIcons = null;
    const snapshot = panelState();
    for (const key of snapshot.keys) {
      if (key.appPath && ready[key.appPath]) key.icon = ready[key.appPath];
      else if (key.appPath && preview[key.appPath]) key.previewIcon = preview[key.appPath];
    }
    return snapshot;
  });
  windowIpc.handle('panel:conflicts', async () => {
    const stateSnapshot = panelState();
    const snap = shortcutManager?.snapshot?.() || { bindings: shortcutBindings(), status: {} };
    return diagnoseShortcutConflicts({
      panelKeys: stateSnapshot.keys,
      shortcutBindings: snap.bindings,
      shortcutStatus: shortcutStatus(snap.status),
      globalEnabled: stateSnapshot.globalEnabled
    });
  });
  require('./lib/onboarding-ipc').registerOnboardingIpc({
    windowIpc,store,queuePanelConfiguration,globalShortcutsEnabled,currentShortcutReport,
    commitPanelConfiguration,registerShortcuts,setupMomentaryProbe,broadcast,publicSettings,panelState,
    openOnboardingWindow: options => onboardingWindow.open(options),
    closeOnboardingWindow: () => onboardingWindow.close(),
    onOnboardingClosed: handleOnboardingClosed
  });
  windowIpc.handle('panel:run', async (_event, actionId, options) => {
    const id = String(actionId || '');
    const safeOptions = {
      target: typeof options?.target === 'string' ? options.target.trim().slice(0, 12) : undefined,
      query: typeof options?.query === 'string' ? options.query.trim().slice(0, 2000) : undefined,
      quicklinkTarget: typeof options?.quicklinkTarget === 'string' ? options.quicklinkTarget.slice(0, 4096) : undefined,
      sender: _event.sender
    };
    // 自定义绑定（应用/文件夹/网页/文件）走 binding:<键位> 通道
    if (id.startsWith('binding:')) {
      let result;
      try { result = await runBindingKey(normalizeKey(id.slice('binding:'.length)), safeOptions); }
      catch (error) { result = { ok: false, error: error.message || '动作执行失败' }; }
      if (result?.closePanel) hideQuickPanel();
      return result;
    }
    if (!PANEL_ACTIONS[id]) return { ok: false, error: '未知动作' };
    if (!PANEL_ACTIONS[id].implemented) return { ok: false, error: `「${PANEL_ACTIONS[id].label}」尚未实现` };
    try {
      const result = await runPanelAction(id, safeOptions);
      if (result?.openPage) { hideQuickPanel(); showMain(result.openPage); }
      if (result?.closePanel) hideQuickPanel();
      return result;
    } catch (error) {
      return { ok: false, error: error.message || '动作执行失败' };
    }
  });

  /* ---- 键位自定义绑定：设置 / 清除 / 选择本机目标 ---- */
  windowIpc.handle('panel:binding:set', (_event, payload) => queuePanelConfiguration(async () => {
    const key = normalizeKey(payload?.key);
    let binding = payload?.binding || null;
    if (binding && binding.type === 'folder') {
      const checked = await resolveExistingDirectory(binding.target, { allowUnc: true });
      if (!checked.ok) return { ok: false, error: checked.error };
      binding = { ...binding, target: checked.path, name: binding.name || checked.name };
    }
    const outcome = assignPanelBinding(store.getPanelBindings(), key, binding);
    if (!outcome.ok) return { ok: false, error: outcome.error };
    if (outcome.changed) {
      const saved = await commitPanelConfiguration(outcome.bindings);
      if (!saved.ok || saved.message) return saved;
    }
    return { ok: true, message: outcome.message };
  }));
  windowIpc.handle('panel:binding:move', (_event, payload) => queuePanelConfiguration(async () => {
    const outcome = movePanelBinding(store.getPanelBindings(), payload?.fromKey, payload?.toKey);
    if (!outcome.ok) return { ok: false, error: outcome.error };
    if (outcome.changed) {
      const saved = await commitPanelConfiguration(outcome.bindings);
      if (!saved.ok || saved.message) return saved;
    }
    return { ok: true, message: outcome.message };
  }));
  windowIpc.handle('panel:binding:inspect-drop', async (_event, payload) => {
    const rawPath = typeof payload?.filePath === 'string' ? payload.filePath.trim().slice(0, 4096) : '';
    const rawText = typeof payload?.text === 'string' ? payload.text.trim().slice(0, 4096) : '';
    let resolvedTarget = '';
    let shortcutUrl = '';
    let isDirectory = false;
    if (rawPath) {
      const ext = path.extname(rawPath).toLowerCase();
      if (ext === '.lnk' && process.platform === 'win32') {
        try {
          const link = shell.readShortcutLink(rawPath);
          if (link?.target) resolvedTarget = String(link.target).trim();
        } catch { /* fallback to .lnk path */ }
      } else if (ext === '.url') {
        try {
          const text = await fsp.readFile(rawPath, 'utf8');
          shortcutUrl = parseInternetShortcutUrl(text.slice(0, 4096));
        } catch { /* ignore unreadable .url */ }
      }
      if (!shortcutUrl) {
        const probePath = resolvedTarget || rawPath;
        try {
          const st = await fsp.stat(probePath);
          isDirectory = st.isDirectory();
        } catch {
          if (resolvedTarget) {
            try { isDirectory = (await fsp.stat(rawPath)).isDirectory(); } catch { return { ok: false, error: '找不到拖入的文件或目录' }; }
            resolvedTarget = '';
          } else {
            return { ok: false, error: '找不到拖入的文件或目录' };
          }
        }
      }
    }
    const binding = classifyDroppedTarget({ filePath: rawPath, text: rawText, isDirectory, resolvedTarget, shortcutUrl });
    if (!binding) return { ok: false, error: '暂不支持绑定拖入的内容（支持应用、文件、文件夹或 http/https 网址）' };
    return { ok: true, binding };
  });
  windowIpc.handle('panel:keymap:export', async (event) => {
    if (panelBindingPickerOpen) return { ok: false, error: '请先完成当前的文件选择' };
    const owner = BrowserWindow.fromWebContents(event.sender) || quickWindow || mainWindow;
    panelBindingPickerOpen = true;
    try {
      const scope = await dialog.showMessageBox(owner, {
        type:'question', message:'选择要分享的内容',
        detail:'自动移除本机应用和文件路径。网址可能包含个人参数，建议仅在需要时分享。',
        buttons:['键位与组合动作','另含网址','仅组合动作','取消'], defaultId:0, cancelId:3
      });
      if (scope.response === 3) return {ok:false,canceled:true};
      const pkg = exportKeymapPackage({
        bindings:store.getPanelBindings(), recipes:store.data.recipes || [],
        themePreset:store.getSettings().themePreset || 'mist',
        includeUrls:scope.response === 1, recipesOnly:scope.response === 2
      });
      if (!pkg.stats.overrideCount && !pkg.stats.recipeCount) return {ok:false,error:'所选范围内没有可导出的自定义内容'};
      const picked = await dialog.showSaveDialog(owner, {
        title: '导出 38 键预设包',
        defaultPath: path.join(app.getPath('documents'), 'my-keymap.suira-keymap.json'),
        filters: [{ name: '随序键位预设包', extensions: ['json'] }]
      });
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
      const outPath = picked.filePath.endsWith('.json') ? picked.filePath : `${picked.filePath}.suira-keymap.json`;
      await fsp.writeFile(outPath, JSON.stringify(pkg, null, 2), 'utf8');
      shell.showItemInFolder(outPath);
      return { ok: true, filePath: outPath, stats: pkg.stats };
    } finally {
      panelBindingPickerOpen = false;
      if (owner && !owner.isDestroyed() && owner.isVisible()) owner.focus();
    }
  });
  windowIpc.handle('panel:keymap:import', (event) => queuePanelConfiguration(async () => {
    if (panelBindingPickerOpen) return { ok: false, error: '请先完成当前的文件选择' };
    const owner = BrowserWindow.fromWebContents(event.sender) || quickWindow || mainWindow;
    panelBindingPickerOpen = true;
    try {
    const picked = await dialog.showOpenDialog(owner, {
      title: '导入 38 键预设包 (.suira-keymap.json)',
      properties: ['openFile'],
      filters: [{ name: '随序键位预设包', extensions: ['json'] }]
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    const parsed = await readKeymapPackage(picked.filePaths[0]);
    if (!parsed.ok) return parsed;
    if (!parsed.stats.importedBindings && !parsed.stats.importedRecipes) {
      return { ok: false, error: '文件里没有可导入的键位或组合动作' };
    }
    const currentBindings = store.getPanelBindings();
    const currentRecipes = store.data.recipes || [];
    const single = singleVoiceKey(shortcutManager.snapshot().bindings.voice);
    const skippedVoice = Object.keys(parsed.bindings).filter(key => single && parsed.bindings[key].type === 'action' && parsed.bindings[key].id === 'voice');
    for (const key of skippedVoice) delete parsed.bindings[key];
    parsed.stats.importedBindings -= skippedVoice.length;
    const preserved = mergeImportedKeymap({ currentBindings, currentRecipes, imported:parsed, mode:'preserve' });
    const replaced = Object.keys(parsed.bindings).filter(key => effectiveBinding(currentBindings,key).type !== 'none');
    const replacedRecipes = parsed.recipes.filter(recipe => currentRecipes.some(current => current.id === recipe.id)).length;
    const confirm = await dialog.showMessageBox(owner, {
      type: 'question', buttons: ['取消', '仅补空位', '允许覆盖'], defaultId: 0, cancelId: 0,
      message: `导入「${parsed.name}」`,
      detail: [
        `将导入 ${parsed.stats.importedBindings} 个键位和 ${parsed.stats.importedRecipes} 个组合动作。`,
        replaced.length ? `允许覆盖时将替换键位：${replaced.join('、')}。` : '',
        replacedRecipes ? `替换 ${replacedRecipes} 个已有组合动作。` : '',
        skippedVoice.length ? '单键听写保持独立，跳过语音键位。' : '',
        parsed.skippedKeys.length ? '已跳过 ' + parsed.skippedKeys.length + ' 个无效或不安全的键位。' : '',
        preserved.ok ? '仅补空位可新增 ' + preserved.stats.importedBindings + ' 个键位和 ' + preserved.stats.importedRecipes + ' 个组合动作，保留现有绑定。' : preserved.error
      ].filter(Boolean).join('\n')
    });
    if (![1,2].includes(confirm.response)) return { ok: false, canceled: true };
    const merged = confirm.response === 1 ? preserved : mergeImportedKeymap({currentBindings,currentRecipes,imported:parsed});
    if (!merged.ok) return merged;
    if (!merged.stats.importedBindings && !merged.stats.importedRecipes) return {ok:false,error:'没有可新增的键位或组合动作'};
    const saved = await commitPanelConfiguration(merged.bindings, {}, { recipes: merged.recipes });
    if (!saved.ok) return saved;
    broadcast('panel:changed');
    return { ok: true, name: parsed.name, stats: merged.stats };
    } finally {
      panelBindingPickerOpen = false;
      if (owner && !owner.isDestroyed() && owner.isVisible()) owner.focus();
    }
  }));
  windowIpc.handle('panel:poster:copy', async (_event, payload) => {
    const dataUrl = typeof payload?.dataUrl === 'string' ? payload.dataUrl : '';
    if (!dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 24 * 1024 * 1024) {
      return { ok: false, error: '海报图片数据无效' };
    }
    const img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) return { ok: false, error: '海报解码失败' };
    await writeClipboardImage(img);
    return { ok: true };
  });
  windowIpc.handle('panel:poster:save', async (event, payload) => {
    if (panelBindingPickerOpen) return { ok: false, error: '请先完成当前的文件选择' };
    const dataUrl = typeof payload?.dataUrl === 'string' ? payload.dataUrl : '';
    if (!dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 24 * 1024 * 1024) {
      return { ok: false, error: '海报图片数据无效' };
    }
    const img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) return { ok: false, error: '海报解码失败' };
    const owner = BrowserWindow.fromWebContents(event.sender) || quickWindow || mainWindow;
    panelBindingPickerOpen = true;
    try {
      const picked = await dialog.showSaveDialog(owner, {
        title: '保存 38 键随序桌搭海报',
        defaultPath: path.join(app.getPath('pictures'), `Suira-Keymap-Poster-${Date.now()}.png`),
        filters: [{ name: 'PNG 图片', extensions: ['png'] }]
      });
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
      await fsp.writeFile(picked.filePath, img.toPNG());
      shell.showItemInFolder(picked.filePath);
      return { ok: true, filePath: picked.filePath };
    } finally {
      panelBindingPickerOpen = false;
      if (owner && !owner.isDestroyed() && owner.isVisible()) owner.focus();
    }
  });
  function panelQuickFolderRoots() {
    const entries = [
      ['desktop', '桌面', 'desktop'],
      ['documents', '文档', 'documents'],
      ['downloads', '下载', 'downloads'],
      ['home', '用户目录', 'home']
    ];
    return entries.map(([id, label, key]) => {
      try { return { id, label, path: app.getPath(key) }; } catch { return null; }
    }).filter(Boolean);
  }
  windowIpc.handle('panel:folders:list', async (_event, options) => {
    try {
      return await listBindableFolders({
        dirPath: typeof options?.dirPath === 'string' ? options.dirPath : '',
        query: typeof options?.query === 'string' ? options.query.slice(0, 260) : '',
        quickRoots: panelQuickFolderRoots()
      });
    } catch (error) {
      return { ok: false, error: error.message || '无法读取文件夹列表', roots: [] };
    }
  });
  windowIpc.handle('panel:folders:resolve', async (_event, target) => {
    try {
      return await resolveExistingDirectory(typeof target === 'string' ? target.slice(0, 4096) : '');
    } catch (error) {
      return { ok: false, error: error.message || '无法识别这个文件夹路径' };
    }
  });
  windowIpc.handle('panel:binding:pick', async (_event, options) => {
    if (panelBindingPickerOpen) return { ok: false, error: '请先完成当前的文件选择' };
    const rawType = options && typeof options === 'object' ? options.type : undefined;
    if (rawType !== undefined && typeof rawType !== 'string') {
      return { ok: false, error: '无效的选择类型' };
    }
    const type = rawType && ['folder', 'app', 'file'].includes(rawType) ? rawType : 'file';
    const requested = options && typeof options === 'object' && typeof options.defaultPath === 'string'
      ? options.defaultPath
      : '';
    let owner = null;
    panelBindingPickerOpen = true;
    try {
      owner = BrowserWindow.fromWebContents(_event.sender);
      let defaultPath = '';
      if (type === 'folder') {
        if (requested) {
          const checked = await resolveExistingDirectory(requested);
          if (checked.ok) defaultPath = checked.path;
        }
        if (!defaultPath) {
          try { defaultPath = app.getPath('desktop'); } catch { defaultPath = ''; }
        }
      }
      const dialogOptions = buildBindingDialogOptions(type, { defaultPath });
      const result = await dialog.showOpenDialog(owner, dialogOptions);
      if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
      const selected = result.filePaths[0];
      if (type === 'folder') {
        const checked = await resolveExistingDirectory(selected, { allowUnc: true });
        if (!checked.ok) return { ok: false, error: checked.error };
        return { ok: true, path: checked.path };
      }
      return { ok: true, path: selected };
    } catch (error) {
      return { ok: false, error: error.message || '无法打开选择窗口' };
    } finally {
      panelBindingPickerOpen = false;
      if (owner && !owner.isDestroyed() && owner.isVisible()) owner.focus();
    }
  });

  /* ---- 应用面板：开始菜单应用目录 ---- */
  windowIpc.handle('apps:search',async(_event,query,refresh)=>{
    if(refresh===true)appIndex.invalidate();
    return searchAppCandidates(String(query||'').trim().slice(0,200),await appIndex.candidates(),{limit:200})
      .map(entry=>({name:entry.title,filePath:entry.appPath}));
  });
  windowIpc.handle('apps:layout', () => store.getLauncherLayout());
  windowIpc.handle('apps:save-layout', async (_event, input) => {
    const layout = validateLauncherLayout(input, await appIndex.ensure());
    if (!layout) return { ok: false, error: '应用列表有变化，请重新打开启动台后整理' };
    await store.setLauncherLayout(layout);
    return { ok: true };
  });
  windowIpc.handle('apps:list', async () => {
    let shortcuts = [];
    try {
      shortcuts = await appIndex.ensure();
    } catch {
      shortcuts = [];
    }
    // Only seed the first grid from usage. The saved layout owns all subsequent positions.
    const usage = store.getAppUsage();
    const initial = store.getLauncherLayout()?.length ? shortcuts : sortAppsByUsage(shortcuts, usage);
    const migrate = store.needsLauncherSort();
    return initial.map(({ name, filePath }) => {
      const auxiliary = !usage[filePath.toLowerCase()]?.count && isLowPrioritySystemApp({ name, filePath });
      return { name, filePath, auxiliary, demoteOnce: migrate && auxiliary };
    });
  });
  windowIpc.handle('apps:icons', async (_event, filePaths) => {
    const list = Array.isArray(filePaths) ? filePaths.slice(0, 64) : [];
    return getAppIconLoader().getMany(list);
  });
  const sourceIconResolver=require('./lib/app-icons').createSourceIconResolver({listApps:()=>appIndex.ensure({background:true}),loadIcons:paths=>getAppIconLoader().getMany(paths)});
  windowIpc.handle('clipboardbar:source-icons',(_event,names)=>sourceIconResolver.getMany(names));

  /* ---- 快捷键：全局键位 + 按住型侦测 ---- */
  windowIpc.handle('shortcuts:get', () => {
    const snapshot = shortcutManager ? shortcutManager.snapshot() : { bindings: {}, status: {} };
    const momentary = momentaryStatus();
    const slots = store.getPanelBindings();
    return {
      bindings: { ...snapshot.bindings, momentary: momentary.accelerator },
      globalEnabled: globalShortcutsEnabled(),
      shortcutPriority: store.getSettings().shortcutPriority === true,
      startupCheck:shortcutStartupReport,
      voicePanelKey: actionKey(slots, 'voice'),
      freePanelKeys: KEY_ROWS.flat().filter(key => effectiveBinding(slots, key).type === 'none'),
      altHoldPeek: store.getSettings().altHoldPeek !== false,
      status: { ...shortcutStatus(snapshot.status), momentary }
    };
  });

  windowIpc.handle('shortcuts:capture', (event, active) => {
    // Standalone settings can stay open after the hidden workbench is destroyed.
    const owner = senderWindow(event);
    return queuePanelConfiguration(() => {
      if (!owner || owner.isDestroyed() || (owner !== mainWindow && owner !== settingsWindow)) {
        return { ok: false, error: '请重新打开快捷键设置后再录入' };
      }
      return active ? beginShortcutCapture() : endShortcutCapture();
    });
  });

  windowIpc.handle('shortcuts:check', () => ({ok:true,entries:currentShortcutReport(),note:'被占用的组合键将自动重试。可在设置中开启面板键位优先响应。'}));
  windowIpc.handle('shortcuts:retry',()=>queuePanelConfiguration(async()=>{
    if(!globalShortcutsEnabled())return {ok:false,error:'请先开启全局快捷键'};
    registerShortcuts();await setupMomentaryProbe();broadcast('panel:changed');return {ok:true};
  }));

  windowIpc.handle('shortcuts:set', async (_event, payload) => {
    if (!shortcutManager) return { ok: false, error: '快捷键尚未初始化' };
    const name = String(payload?.name || '');
    const accelerator = String(payload?.accelerator || '').trim();

    // Settings only needs permission to move the voice action into an empty slot.
    // Recheck availability inside the same queue as all other key changes.
    if (name === 'voice' && payload.panelKey !== undefined) return queuePanelConfiguration(async () => {
      if (singleVoiceKey(shortcutManager.snapshot().bindings.voice)) return { ok:false, error:'单键听写不占用面板位置，请先更换为组合键' };
      const key = normalizeKey(payload.panelKey);
      const bindings = store.getPanelBindings();
      if (!KEY_ROWS.flat().includes(key) || effectiveBinding(bindings, key).type !== 'none') {
        return { ok:false, error:'此位置不可用，请重新选择' };
      }
      const moved = assignPanelBinding(bindings, key, {type:'action',id:'voice'});
      return moved.ok ? commitPanelConfiguration(moved.bindings) : moved;
    });

    // 按住型由后台轮询侦测，不注册同一全局组合键；其他随序动作仍参与重复校验。
    if (name === 'momentary') return queuePanelConfiguration(async () => {
      const validation = validateMomentaryAccelerator(accelerator);
      if (!validation.ok) return { ok: false, error: validation.error };
      const conflict = momentaryConflict(accelerator, shortcutManager.snapshot().bindings);
      if (conflict) return { ok: false, error: conflict };
      const previous = store.getSettings().shortcutMomentary;
      await store.updateSettings({ shortcutMomentary: accelerator });
      const started = shortcutCaptureActive
        ? (await endShortcutCapture()).momentary
        : await setupMomentaryProbe();
      if (!started.ok) {
        // 新键位起不来就回滚，不能让设置页显示成功但实际不工作
        await store.updateSettings({
          shortcutMomentary: previous === undefined ? DEFAULT_MOMENTARY_BINDINGS.momentary : previous
        });
        await setupMomentaryProbe();
        return { ok: false, error: `按住型侦测启动失败：${started.error || '未知原因'}` };
      }
      return { ok: true, status: momentaryStatus() };
    });

    if (!SHORTCUT_SETTING_KEYS[name]) return { ok: false, error: '未知的快捷键名称' };
    // 与按住型唤起撞组合会互相抢键：两边都是全局监听，必须提前拒绝
    const momentaryCurrent = momentaryAccelerator();
    if (momentaryCurrent && normalizeAccelerator(momentaryCurrent) === normalizeAccelerator(accelerator)) {
      return { ok: false, error: '与「按住型唤起」的快捷键重复' };
    }
    return queuePanelConfiguration(async () => {
      let bindings = store.getPanelBindings();
      const key = acceleratorKey(accelerator);
      if (name === 'voice' && key && !actionKey(bindings,'voice') && effectiveBinding(bindings,key).type !== 'none') {
        return { ok:false, error:key + ' 键已绑定其他内容，请选择空位或先移动原绑定' };
      }
      if (PANEL_SHORTCUT_ACTIONS[name] && key) {
        const moved = assignPanelBinding(bindings, key, { type: 'action', id: PANEL_SHORTCUT_ACTIONS[name] });
        if (!moved.ok) return moved;
        bindings = moved.bindings;
      }
      // ShortcutManager was deliberately rebuilt with registration disabled while
      // the recorder is focused. Re-enable it before the transactional rebind so
      // the new accelerator can be registered and persisted instead of failing
      // against the capture-only adapter.
      const resumeCaptureOnFailure = shortcutCaptureActive;
      if (resumeCaptureOnFailure) await endShortcutCapture();
      const result = await commitPanelConfiguration(bindings, { [name]: accelerator });
      if (!result.ok && resumeCaptureOnFailure) await beginShortcutCapture();
      return result;
    });
  });

  // 恢复出厂默认（对应原产品 KeyboardShortcutRecorderController.restoreDefault）
  windowIpc.handle('shortcuts:restore-default', async (_event, payload) => {
    if (!shortcutManager) return { ok: false, error: '快捷键尚未初始化' };
    const name = payload?.name ? String(payload.name) : '';
    if (name && name !== 'momentary' && !SHORTCUT_SETTING_KEYS[name]) {
      return { ok: false, error: '未知的快捷键名称' };
    }
    if (name === 'momentary') return queuePanelConfiguration(async () => {
      await store.updateSettings({ shortcutMomentary: DEFAULT_MOMENTARY_BINDINGS.momentary });
      const started = await setupMomentaryProbe();
      if (!started.ok) return { ok: false, error: started.error || '按住型侦测启动失败' };
      return { ok: true, restored: ['momentary'], status: momentaryStatus() };
    });
    return queuePanelConfiguration(async () => {
      const patch = name ? { [name]: DEFAULT_BINDINGS[name] } : { ...DEFAULT_BINDINGS };
      const desired = { ...shortcutManager.snapshot().bindings, ...patch };
      const aligned = alignPanelShortcuts(store.getPanelBindings(), desired);
      if (!aligned.ok) return aligned;
      const result = await commitPanelConfiguration(aligned.bindings, patch, name ? {} : { momentary: DEFAULT_MOMENTARY_BINDINGS.momentary });
      if (!result.ok) return result;
      if (!name) await setupMomentaryProbe();
      return { ...result, status: { ...result.status, momentary: momentaryStatus() }, restored: [...Object.keys(patch), ...(!name ? ['momentary'] : [])] };
    });
  });

  // 清除绑定（对应原产品 clearShortcut）：解绑后不再响应，但保留条目
  windowIpc.handle('shortcuts:clear', async (_event, payload) => {
    if (!shortcutManager) return { ok: false, error: '快捷键尚未初始化' };
    const name = String(payload?.name || '');
    if (name === 'momentary') return queuePanelConfiguration(async () => {
      await store.updateSettings({ shortcutMomentary: '' });
      await setupMomentaryProbe();
      return { ok: true, status: momentaryStatus() };
    });
    if (!SHORTCUT_SETTING_KEYS[name]) return { ok: false, error: '未知的快捷键名称' };
    return queuePanelConfiguration(async () => {
      const cleared = clearShortcutPanelAction(store.getPanelBindings(), name);
      if (!cleared.ok) return cleared;
      return commitPanelConfiguration(cleared.bindings, { [name]: '' });
    });
  });

  windowIpc.handle('return:target', () => returnTarget);

  windowIpc.handle('return:commit', async (event, payload) => {
    const item = store.getItem(String(payload?.itemId || ''));
    if (!item) return { ok: false, error: '内容不存在或已被清理' };
    const intent = payload?.intent === 'copy-only' ? 'copy-only' : 'return-and-paste';
    // tryReturnToTarget 内部已负责复制；这里不再重复调用 output.copy，
    // 否则会写两次剪贴板并污染回环账本。
    const bar = clipboardBarWindow && !clipboardBarWindow.isDestroyed() && event.sender === clipboardBarWindow.webContents
      ? clipboardBarWindow : null;
    const fromPreview = Boolean(clipboardPreviewWindow && !clipboardPreviewWindow.isDestroyed() && event.sender === clipboardPreviewWindow.webContents);
    const revision = clipboardShowRevision;
    const fromOverlay = overlayWindow && event.sender === overlayWindow.webContents;
    const fromTextTool = [...textToolWindows.values()].some(win => !win.isDestroyed() && event.sender === win.webContents);
    const plainText = Boolean(payload?.plainText);
    let decision;
    if (bar) {
      if (!bar.isVisible() || bar.__pastingHistory) return { ok: false, error: '剪贴板当前无法粘贴' };
      bar.__pastingHistory = true;
      try {
        const sessionTarget = clipboardSessionTarget;
        const clickTarget = clipboardClickTarget;
        const workbench = intent !== 'copy-only' && item.kind === 'image' && !plainText &&
          bar.__workbenchId && bar.__workbenchId === mainWindow?.id && bar.isFocused() ? mainWindow : null;
        const current = intent === 'copy-only' || workbench ? null : await queryForeground();
        const fallback = current?.pid === process.pid && clickTarget ? await clickTarget : sessionTarget;
        if (bar.isDestroyed() || !bar.isVisible() || revision !== clipboardShowRevision) return { ok: false, error: '剪贴板已关闭' };
        const target = currentPasteTarget(current, process.pid, fallback, true);
        decision = await tryReturnToTarget(item, workbench ? 'copy-only' : intent, { clipboardBar: bar, target, revision, plainText });
        if (workbench && decision.copied) {
          const thumbnail = /^data:image\/(png|jpeg|webp|gif);base64,/i.test(item.thumbnail)
            ? item.thumbnail : await thumbnailFor(item.filePath);
          if (thumbnail && !bar.isDestroyed() && bar.isFocused() && revision === clipboardShowRevision &&
              workbench === mainWindow && workbench.isVisible() && bar.__workbenchId === workbench.id) {
            const reply = await requestRelay(workbench, { kind: 'station.image', itemId: item.id, thumbnail }).catch(() => null);
            decision.pasted = reply?.pasted === true;
            decision.canPaste = decision.pasted;
          }
          decision.message = decision.pasted ? '已添加到任务输入框' : '已复制，请在当前输入框按 Ctrl+V 粘贴';
        }
        if (!decision.copyFailed && intent !== 'copy-only' && !bar.isDestroyed() && revision === clipboardShowRevision) {
          decision.keptOpen = Boolean(bar.__shelfPinned || payload?.keepOpen || (item.kind === 'image' && !decision.pasted));
          if (!decision.keptOpen) {
            hideClipboardBar();
            if (workbench && workbench === mainWindow && workbench.isVisible()) workbench.focus();
          }
        }
      } finally {
        bar.__pastingHistory = false;
      }
    } else if (fromPreview) {
      const previewWin = clipboardPreviewWindow;
      const reqSession = Number(payload?.previewSession);
      if (!previewWin || previewWin.isDestroyed() || !previewWin.isVisible()) {
        return { ok: false, error: '预览窗口已关闭' };
      }
      if (intent !== 'copy-only') {
        return { ok: false, error: '预览窗口仅支持复制操作' };
      }
      if (!Number.isSafeInteger(reqSession) || reqSession !== clipboardPreviewSession) {
        return { ok: false, error: '预览会话已过期，请重新操作' };
      }
      const sessionValid = () =>
        reqSession === clipboardPreviewSession &&
        clipboardPreviewWindow === previewWin &&
        !previewWin.isDestroyed() &&
        previewWin.isVisible() &&
        clipboardPreviewState.itemIds[clipboardPreviewState.index] === item.id;
      if (!sessionValid()) {
        return { ok: false, error: '预览记录已切换或失效' };
      }
      decision = await tryReturnToTarget(item, 'copy-only', {
        fileClipboardWindow: previewWin,
        beforeWrite: sessionValid,
        plainText
      });
    } else if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
      // Explicit Paste is independent of the preference for automatic paste after copy.
      const workbench = mainWindow;
      const target = workbench.isFocused() ? workbench.__pasteTarget : null;
      decision = await tryReturnToTarget(item, intent, {
        targetOverride: target || null, fileClipboardWindow: workbench, plainText,
        explicitPaste: payload?.intent === 'return-and-paste',
        isCurrent: () => !workbench.isDestroyed() && workbench.isFocused() && workbench.__pasteTarget === target
      });
    } else {
      decision = await tryReturnToTarget(item, intent, {
        captureOverlay: fromOverlay,
        explicitPaste: fromOverlay || fromTextTool,
        plainText
      });
    }
    if (decision.copyFailed) {
      // 复制失败是真正的失败：给渲染层 ok:false，才能显示错误而不是成功提示
      return { ok: false, error: decision.message || '复制失败', ...decision };
    }
    return { ok: true, copied: true, ...decision };
  });

  windowIpc.handle('ocr:redact-boxes', async (_event, payload) => {
    if (!ocr) return { ok: false, error: '本地文字识别尚未就绪' };
    const dataUrl = typeof payload?.dataUrl === 'string' ? payload.dataUrl : '';
    if (!dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 20 * 1024 * 1024) {
      return { ok: false, error: '脱敏区域图片无效' };
    }
    try {
      const buffer = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
      const langs = store?.getSettings()?.ocrLangs || 'chi_sim+eng';
      const result = await ocr.recognizeBuffer(buffer, langs);
      const { findSensitiveBoxes } = require('./lib/privacy-redact');
      const boxes = Array.isArray(result?.boxes) ? result.boxes : [];
      if (!boxes.length && String(result?.text || '').trim()) {
        return { ok: false, error: '当前文字识别引擎未返回定位坐标，无法自动定位打码' };
      }
      const matches = findSensitiveBoxes(boxes);
      return { ok: true, boxes, matches, total: matches.length };
    } catch (error) {
      return { ok: false, error: error.message || '智能脱敏识别失败' };
    }
  });
  windowIpc.handle('ocr:recognize-item', async (_event, itemId, layout) => {
    const result = await actions.execute(String(itemId || ''), 'ocr.local', {layout:layout===true});
    return result;
  });
  windowIpc.handle('ocr:extractTable', async (_event, payload = {}) => {
    try {
      let boxes = Array.isArray(payload?.boxes) ? payload.boxes : null;
      let rawText = '';
      if (!boxes) {
        if (!ocr) return { ok: false, error: '本地文字识别尚未就绪' };
        const langs = store?.getSettings()?.ocrLangs || 'chi_sim+eng';
        let ocrResult = null;
        if (typeof payload?.dataUrl === 'string' && payload.dataUrl.startsWith('data:image/png;base64,')) {
          if (payload.dataUrl.length > 24 * 1024 * 1024) return { ok: false, error: '图片体积超出上限' };
          const buf = Buffer.from(payload.dataUrl.slice('data:image/png;base64,'.length), 'base64');
          ocrResult = await ocr.recognizeBuffer(buf, langs);
        } else if (payload?.itemId) {
          const item = store.getItem(String(payload.itemId));
          const origin = item?.kind === 'image' ? item : store.getItem(String(item?.meta?.originItemId || ''));
          if (!origin || !origin.filePath) return { ok: false, error: '找不到对应的原图文件' };
          ocrResult = await ocr.recognizeFile(origin.filePath, langs);
        } else if (payload?.fromClipboard) {
          const img = clipboard.readImage();
          if (!img || img.isEmpty()) return { ok: false, error: '剪贴板里没有图片' };
          ocrResult = await ocr.recognizeBuffer(img.toPNG(), langs);
        } else {
          return { ok: false, error: '缺少待识别的图片或坐标数据' };
        }
        boxes = Array.isArray(ocrResult?.boxes) ? ocrResult.boxes : [];
        rawText = String(ocrResult?.text || '');
      }
      if (!boxes.length) {
        return { ok: false, error: '未识别到带坐标的文字块，无法还原表格结构', rawText };
      }
      const extracted = require('./lib/table-extract').extractVisualStructure(boxes);
      const copyFormat = String(payload?.copyFormat || '');
      let copiedFormat = '';
      let proPreviewOnly = false;
      let proMessage = '';
      if (extracted.isTable && ['excel', 'markdown'].includes(copyFormat) && !hasProAccess()) {
        proPreviewOnly = true;
        proMessage = '「提取表格」复制到 Excel / Markdown 属于随序 Pro 权益，¥9.90 一次买断即可不限次导出。';
      } else if (copyFormat === 'excel' && extracted.tsv) {
        await clipboardHistory.pause(async () => {
          clipboard.write({ text: extracted.tsv, html: extracted.html });
        });
        copiedFormat = 'excel';
      } else if (copyFormat === 'markdown' && extracted.markdown) {
        await writeClipboardText(extracted.markdown);
        copiedFormat = 'markdown';
      } else if ((copyFormat === 'code' || ((copyFormat === 'excel' || copyFormat === 'markdown') && !extracted.isTable)) && extracted.code) {
        await writeClipboardText(extracted.code);
        copiedFormat = 'code';
      }
      return { ok: true, ...extracted, copied: Boolean(copiedFormat), copiedFormat, proPreviewOnly, proMessage, rawText };
    } catch (error) {
      return { ok: false, error: error.message || '结构化表格提取失败' };
    }
  });

  const workspace = require('./lib/workspace').createWorkspace(store);
  markdownFiles=createMarkdownFiles(store,workspace);
  require('./lib/workspace-navigation-ipc').registerWorkspaceNavigation({
    windowIpc,store,workspace,markdownFiles,BrowserWindow,dialog,workspaceWindows,cancelWorkspaceClose,activeDocuments,shell,isSafeHttpUrl,readClipboardText
  });
  windowIpc.handle('workspace:capture',async(event,payload)=>{
    const win=BrowserWindow.fromWebContents(event.sender);
    if(!win||!activeDocuments.get(event.sender.id)||!['image','text'].includes(payload?.kind))return {ok:false,error:'请先打开 Markdown 文档'};
    if(documentCapture||captureBusy||longCapture||longCaptureStarting)return {ok:false,error:'请先完成当前截图'};
    let resolve;const result=new Promise(done=>{resolve=done;});documentCapture={win,resolve};win.hide();
    const closed=()=>{if(documentCapture?.win===win)hideOverlayWindow();};win.once('closed',closed);
    try{await new Promise(done=>setTimeout(done,40));const started=await beginScreenCapture('document',{intent:payload.kind==='text'?'document-text':'document-image'});if(!started.ok && documentCapture?.win === win)hideOverlayWindow({documentResult:started});return await result;}
    catch(error){hideOverlayWindow({documentResult:{ok:false,error:error.message}});return await result;}
    finally{win.removeListener('closed',closed);}
  });
  stopCalendarSubTimer = require('./lib/calendar-ipc').registerCalendarIpc({
    windowIpc,store,workspace,broadcast,dialog,senderWindow,getMainWindow:()=>mainWindow,
    getCalendarWindow:()=>workspaceWindows.get('calendar'),
    screen,
    captureBillingOcr: async (win) => {
      if (!win || win.isDestroyed()) return { ok: false, error: '请从日历窗口发起识账单' };
      if (documentCapture || captureBusy || longCapture || longCaptureStarting) return { ok: false, error: '请先完成当前截图' };
      let resolve;
      const result = new Promise((done) => { resolve = done; });
      documentCapture = { win, resolve };
      win.hide();
      const closed = () => { if (documentCapture?.win === win) hideOverlayWindow(); };
      win.once('closed', closed);
      try {
        await new Promise((done) => setTimeout(done, 40));
        const started = await beginScreenCapture('document', { intent: 'document-text' });
        if (!started.ok && documentCapture?.win === win) hideOverlayWindow({ documentResult: started });
        return await result;
      } catch (error) {
        hideOverlayWindow({ documentResult: { ok: false, error: error.message } });
        return await result;
      } finally {
        win.removeListener('closed', closed);
      }
    },
    report:error=>reportDiagnostic('warn','calendar-sync',error)
  });
  windowIpc.handle('text-tools:open',(event,payload)=>openTextTools(payload?.mode,payload?.text,require('./lib/text-tools').OPERATIONS.has(payload?.operation)?payload.operation:'compact',payload?.target,event.sender));
  windowIpc.handle('text-tools:capture', async (event, payload) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || ![...textToolWindows.values()].includes(win)) return { ok: false, error: '请从文字工具窗口截图' };
    if (captureBusy || longCapture || longCaptureStarting) return { ok: false, error: '请先完成当前截图' };
    await rememberReturnTarget('text-tools-capture');
    if(payload && ['translate','convert'].includes(payload.mode))win.__textTool={mode:payload.mode,text:String(payload.text||'').slice(0,200000),operation:require('./lib/text-tools').OPERATIONS.has(payload.operation)?payload.operation:'compact'};
    textCaptureWindow = win;
    win.hide();
    // 给桌面合成器一帧移除文字工具窗口，避免把工具本身截进去。
    await new Promise(resolve => setTimeout(resolve, 40));
    const result = await beginScreenCapture('text-tools', { intent: 'ocr-return' });
    if (!result.ok) {
      textCaptureWindow = null;
      if (!win.isDestroyed()) { win.show(); win.focus(); }
    }
    return result;
  });
  windowIpc.handle('text-tools:initial',event=>BrowserWindow.fromWebContents(event.sender)?.__textTool||{mode:'convert',text:''});
  windowIpc.handle('text-tools:transform',(_event,text,operation)=>{try{return {ok:true,text:require('./lib/text-tools').transformText(text,operation)};}catch(error){return {ok:false,error:error.message};}});
  windowIpc.handle('text-tools:configure',()=>{showSettingsWindow('translation');return {ok:true};});
  registerWorkspaceFileIpc({
    markdownRoot: path.join(app.getPath('documents'), '随序', 'Markdown'),
    handle: windowIpc.handle, store, workspace, markdownFiles, removalUndo,
    broadcast, senderWindow, dialog,
    clipboard, nativeImage, addImageToStore, addImageBufferToStore, activeDocuments,
    createExportWindow: () => windowIpc.create('export', { show: false }),
    exportPage: path.join(__dirname, 'src', 'export.html')
  });
  const taskSnapshotService = createTaskSnapshotService({
    isPro:hasProAccess,
    store,
    getPinSnapshots: () => pins.getSnapshots(),
    closePinWindows: ids => pins.closeSnapshots(ids),
    restorePinWindow: async (pin) => {
      let targetUrl = '';
      if (pin.kind === 'image') {
        if (pin.url.startsWith('data:image/png;base64,')) {
          validatePngBuffer(Buffer.from(pin.url.split(',')[1], 'base64'));
          targetUrl = pin.url;
        } else {
          const fileName = pin.filePath || (pin.url ? fileURLToPath(pin.url) : '');
          if (!path.isAbsolute(fileName) || /^[\\/]{2}/.test(fileName) || !/\.(?:png|jpe?g|webp|gif|bmp)$/i.test(fileName)) return null;
          if (!(await fsp.stat(fileName)).isFile()) return null;
          targetUrl = pathToFileURL(fileName).href;
        }
      }
      const content = pin.kind === 'text' ? { kind: 'text', text: pin.text, id: pin.itemId } : null;
      return pins.create(targetUrl, { width: pin.bounds.width, height: pin.bounds.height }, content, {
        bounds: pin.bounds,
        pinId: pin.pinId,
        alwaysOnTop: pin.alwaysOnTop,
        opacity: pin.opacity,
        passthrough: pin.passthrough
      });
    },
    getActiveMarkdownDoc: () => {
      const current = [...activeDocuments.values()]
        .filter((entry) => !entry.win.isDestroyed() && store.getItem(entry.id)?.meta?.workspace === 'markdown')
        .sort((a, b) => b.at - a.at)[0];
      if (!current) return null;
      const item = store.getItem(current.id);
      if (!item) return null;
      return { id: item.id, title: item.title, filePath: item.meta?.externalPath || '' };
    },
    closeMarkdownDoc: doc => {
      const current = [...activeDocuments.values()].find(entry => entry.id === doc.id && !entry.win.isDestroyed());
      if (!current) return false;
      // Leave the editor state intact; the existing draft flush still runs on ordinary close.
      current.win.hide();
      return true;
    },
    openMarkdownDoc: doc => openMarkdownById(doc.id),
    openExternalUrl: (url) => shell.openExternal(url),
    openFolderPath: (dir) => shell.openPath(dir),
    getDisplays: () => screen.getAllDisplays(),
    onChange: () => { broadcast('tasks:changed'); refreshTrayMenu(); }
  });
  taskSnapshotServiceRef = taskSnapshotService;
  registerTaskIpc({
    onCollect:(...args)=>quickCollect.track(...args),
    handle: windowIpc.handle, workspace, addImageToStore, addImageBufferToStore, nativeImage, broadcast,
    store,
    taskSnapshot: taskSnapshotService,
    isMainSender: (sender) => windowIpc.roleOf(sender) === 'main',
    onChange: () => { broadcast('tasks:changed'); refreshTrayMenu(); },
    copyText: writeClipboardText,
    documentsPath: () => app.getPath('documents'),
    chooseExportPath(options) {
      const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
      return dialog.showSaveDialog(parent, options);
    }
  });

  windowIpc.handle('executions:list', (_event, limit) => store.listExecutions(limit));

  /**
   * 处理轨迹里失败记录的重试：用同一条输入内容再执行一次原动作。
   * 只允许 failed 状态，且输入内容必须还在（被清理了就如实说，不假装重试）。
   */
  windowIpc.handle('executions:retry', async (_event, executionId) => {
    const id = String(executionId || '');
    const execution = store.data.executions.find((entry) => entry.id === id);
    if (!execution) return { ok: false, error: '记录不存在或已被清理' };
    if (execution.status !== 'failed') return { ok: false, error: '只有失败的记录可以重试' };
    const inputId = execution.inputIds[0];
    if (!inputId) return { ok: false, error: '这条记录没有可重试的输入内容' };
    if (!store.getItem(inputId)) return { ok: false, error: '输入内容已被清理，无法重试' };
    const result = await actions.execute(inputId, execution.actionId);
    broadcast('executions:changed');
    broadcast('content:changed');
    return result;
  });

  async function commitImageStorageDir(rawDir) {
    return switchImageDirectory(async () => {
        const isReset = rawDir === '';
        const targetCheck = isReset
          ? await verifyWritableDirectory(path.join(userRoot(), 'images'), { createIfMissing: true })
          : await verifyWritableDirectory(rawDir, { createIfMissing: false });
        if (!targetCheck.ok) return { ok: false, error: targetCheck.error };
        const previousSetting = store.getSettings().imageStorageDir || '';
        const previousManagers = [managedImagesForDirectory(previousSetting)];
        if (previousSetting) previousManagers.push(managedImagesForDirectory(''));
        const previousManager = {
          owned: item => previousManagers.some(manager => manager.owned(item)),
          roots: [...new Set(previousManagers.flatMap(manager => manager.roots))],
          isReferenced: file => previousManagers.some(manager => manager.isReferenced(file))
        };
        const nextImageDir = isReset ? '' : targetCheck.dir;
        try {
          const migration = await migrateManagedImages({
            store, targetDirectory: targetCheck.dir, settingValue: nextImageDir,
            owns: previousManager.owned, sourceRoots: previousManager.roots,
            isReferenced: previousManager.isReferenced,
            managedImages: managedImagesForDirectory(nextImageDir)
          });
          broadcast('content:changed', { imageStorageMigration: true });
          return { ok: true, path: targetCheck.dir, migration };
        } catch (error) {
          return { ok: false, error: error?.message || '图片迁移失败', migration: error?.migration || { moved: 0, skipped: 0, failed: 1 } };
        }
    });
  }

  captureWorkflow = require('./lib/capture-workflow').createCaptureWorkflow({
    store, actions, broadcast, report: error=>reportDiagnostic('warn','capture-workflow',error), isPro: hasProAccess
  });
  undoLastDeletion = require('./lib/library-backup').registerLibraryTools({
    windowIpc,store,recoveryCenter,report:reportDiagnostic,key:keyVault.key,dialog,broadcast,app,clipboardCacheStats,clearClipboardCaches,captureWorkflow,ocr
  });
  windowIpc.on('settings:painted', event => {
    if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.webContents === event.sender) {
      settingsWindow.__settingsPainted?.();
    }
  });
  windowIpc.handle('settings:get', event => publicSettings({ includeAutoLaunch: windowIpc.roleOf(event.sender) !== 'panel' }));
  windowIpc.handle('settings:update', async (_event, patch) => {
    const incoming = patch && typeof patch === 'object' ? { ...patch } : {};
    delete incoming.recordingDirectory;
    if (Object.hasOwn(incoming, 'license') || Object.hasOwn(incoming, 'proTrials')) return { ok: false, error: '请通过许可证窗口修改授权' };
    if (Object.hasOwn(incoming, 'captureWorkflow') && ['archive', 'translate'].includes(incoming.captureWorkflow) && !hasProAccess()) {
      return { ok: false, proRequired: true, error: '截图后后台自动整理与翻译归档属于随序 Pro 权益，¥9.90 一次买断即可开启。' };
    }
    if (Object.keys(incoming).some(key => /^(translate|voice)(Provider|ApiKey|ApiKeyEnc|BaseUrl|Model|Region)$/.test(key))) {
      return { ok: false, error: '此版本仅使用本地模型' };
    }
    if ([...Object.values(SHORTCUT_SETTING_KEYS), 'shortcutMomentary'].some(key => Object.hasOwn(incoming, key))) {
      return { ok: false, error: '请通过快捷键设置修改组合键，以便同步面板键位' };
    }
    const scopeKey = Object.hasOwn(incoming,'shortcutPriority') ? 'shortcutPriority' : 'globalShortcutsEnabled';
    if(Object.hasOwn(incoming,scopeKey)) {
      if(typeof incoming[scopeKey]!=='boolean'||Object.keys(incoming).length!==1)return {ok:false,error:'请单独设置快捷键响应范围'};
      return queuePanelConfiguration(async () => {
        await store.updateSettings(incoming);
        registerShortcuts();
        await setupMomentaryProbe();
        broadcast('panel:changed');
        const settings = publicSettings();
        broadcast('settings:changed', settings);
        return { ok: true, settings };
      });
    }
    delete incoming.launchAtLoginTx;
    const imageDirTouched = Object.hasOwn(incoming, 'imageStorageDir');
    const requestedImageDir = imageDirTouched ? incoming.imageStorageDir : undefined;
    let imageMigration = null;
    if (imageDirTouched) {
      delete incoming.imageStorageDir;
      const dirResult = await commitImageStorageDir(requestedImageDir);
      if (!dirResult.ok) return dirResult;
      imageMigration = dirResult.migration;
    }
    const autoLaunchTouched = Object.hasOwn(incoming, 'launchAtLogin') || Object.hasOwn(incoming, 'launchAtLoginSilent');
    const recordedClipboard = store.getSettings().recordClipboard;
    if (autoLaunchTouched) {
      const result = await autoLaunchCoordinator.update(incoming);
      if (!result.ok || Object.keys(incoming).every(key => key === 'launchAtLogin' || key === 'launchAtLoginSilent')) return result;
    } else if (Object.keys(incoming).length) {
      await store.updateSettings(incoming);
    }
    const settings = store.getSettings();
    if (settings.recordClipboard !== recordedClipboard) {
      if(!settings.recordClipboard&&quickCollect?.status().active?.auto)quickCollect.start('',0);
      try { await clipboardHistory.start(); }
      catch (error) {
        return { ok: false, error: `剪贴板监听未启动：${error.message}` };
      }
    }
    if(incoming.selectionEnabled===false){panelSelection=null;broadcast('quick:selection',null);}
    if (incoming.launchpadMouse !== undefined && !await syncLauncherMouse()) {
      await store.updateSettings({ launchpadMouse: 'off' });
      return { ok: false, error: '鼠标侧键监听不可用，请改用启动台快捷键' };
    }
    if (incoming.altHoldPeek !== undefined) {
      await setupAltPeekProbe();
      broadcast('panel:changed');
    }
    if (incoming.snippetExpanderEnabled !== undefined) {
      snippetExpander.sync().catch(() => {});
    }
    // 保留期/上限变小后要立刻生效，不能等下一次复制才清理
    if (incoming.retentionDays !== undefined || incoming.maxItems !== undefined) {
      store.prune();
      await store.save();
      broadcast('content:changed');
    }
    // 换肤只改一处：nativeTheme 一变，所有窗口的 prefers-color-scheme 同时跟着变
    if (incoming.theme !== undefined) applyTheme();
    if (['theme','themePreset','accentSource','panelMaterial'].some(key => incoming[key] !== undefined)) await themeController?.refresh();
    if (incoming.panelMaterial !== undefined) {
      for (const win of BrowserWindow.getAllWindows()) if (win.__allowNativeBlur && !win.isDestroyed()) updateWindowMaterial(win);
    }
    const safe = publicSettings();
    broadcast('settings:changed', safe);
    if (incoming.translateTarget || incoming.translateSource) broadcast('translate:status', translateStatus());
    return { ok: true, settings: safe, ...(imageMigration ? { migration: imageMigration } : {}) };
  });

  windowIpc.handle('settings:pick-image-dir', async (event) => {
    const parent = senderWindow(event) || (settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : null)
      || (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null);
    const currentDir = imageStorageDir();
    await fsp.mkdir(currentDir, { recursive: true }).catch(() => {});
    const picked = await dialog.showOpenDialog(parent || undefined, {
      title: '选择图片保存目录',
      defaultPath: currentDir,
      properties: ['openDirectory', 'createDirectory']
    });
    if (picked.canceled || !Array.isArray(picked.filePaths) || !picked.filePaths[0]) {
      return { ok: true, canceled: true };
    }
    const committed = await commitImageStorageDir(picked.filePaths[0]);
    if (!committed.ok) return committed;
    const safe = publicSettings();
    broadcast('settings:changed', safe);
    return { ok: true, path: committed.path, settings: safe, migration: committed.migration };
  });

  windowIpc.handle('settings:open-image-dir', async () => {
    const targetDir = imageStorageDir();
    try {
      await fsp.mkdir(targetDir, { recursive: true });
    } catch (error) {
      return { ok: false, error: error?.message || '无法准备图片保存目录' };
    }
    const openError = await shell.openPath(targetDir);
    if (openError) return { ok: false, error: openError };
    return { ok: true, path: targetDir };
  });
}

function buildTrayMenu() {
  const scenes = listRecentTaskScenes(5);
  const sceneEntries = [];
  if (scenes.length) {
    sceneEntries.push({
      label: `工作现场（${scenes.length}）`,
      submenu: [
        ...scenes.map((scene) => ({
          label: `${scene.suspended ? '继续' : '恢复'} · ${scene.title}（${scene.summary}）`,
          click: async () => {
            const res = await taskSnapshotServiceRef?.restoreContext?.(scene.id, { openReferences: false });
            if (res?.ok) toastToUser(`已恢复「${scene.title}」的工作现场`, 'success');
            else toastToUser(res?.error || '恢复现场失败', 'error');
          }
        })),
        { type: 'separator' },
        {
          label: `挂起清屏 · ${scenes[0].title}`,
          click: async () => {
            const res = await taskSnapshotServiceRef?.suspendContext?.(scenes[0].id);
            if (res?.ok) toastToUser(`已挂起「${scenes[0].title}」并清屏`, 'success');
            else toastToUser(res?.error || '挂起现场失败', 'error');
          }
        },
        { label: '管理全部任务…', click: () => showMain('shelf') }
      ]
    });
  }
  return Menu.buildFromTemplate([
    { label: '打开随序', click: () => showMain('shelf') },
    { label: '开始截图', click: () => beginScreenCapture('tray') },
    { label: '滚动长截图', click: () => beginScreenCapture('tray', { intent: 'long' }) },
    { label: '剪贴板历史', click: () => toggleClipboardBar() },
    { label: '随手面板', click: () => showQuickPanel() },
    { label: '应用启动台', click: toggleLaunchpad },
    { label: '设置', click: () => showMain('settings') },
    { type: 'separator' },
    { label:'收集剪贴板', click:()=>collectFromDesktop() },
    { label:'框选收集', click:startCollectCapture },
    { label:quickCollect?.current()?'连续收集 · '+quickCollect.current().title.replaceAll('&','&&'):'连续收集',
      submenu:[
        ...[10,30,0].map(m=>({label:'选择任务 · '+(m?m+' 分钟':'直到手动结束'),click:()=>collectionSession('pick',m)})),
        {label:'结束连续收集',enabled:!!quickCollect?.current(),click:()=>collectionSession('',0)}
      ] },
    { label: '录屏', click: () => recorderControllerRef?.open?.() },
    { label: desktopIcons.active ? '恢复桌面图标' : '隐藏桌面图标', click: async () => {
      const result = await desktopIcons.toggle();
      if (!result.ok) toastToUser(result.error, 'warn');
    } },
    { label: '速记', click: noteDomain.openLatest },
    { type: 'separator' },
    ...sceneEntries,
    require('./lib/pin-groups').pinGroupMenu({
      store,pins,toggle:togglePinnedVisibility,service:taskSnapshotServiceRef,notify:toastToUser,
      changed:()=>{broadcast('tasks:changed');refreshTrayMenu();}
    }),
    { label: '更多工具', submenu: [
      { label: '素材库', click: () => showMain('library') },
      { label: '浮引岛', click: () => toggleIsland() },
      { label: '扫码互传', click: () => openLanShareRef?.() },
      { label: '步骤捕手', click: () => stepShotControllerRef?.open?.() }
    ] },
    { label: '撤销删除', click: async () => {
      const result=await undoLastDeletion();
      toastToUser(result.ok?'已恢复最近删除的记录':result.error,result.ok?'success':'warn');
    } },
    { label: '重新体验新手引导', click: () => onboardingWindow.open({ replay: true }) },
    { type: 'separator' },
    { label: '重启随序', click: () => restartApplication() },
    {
      label: '开机启动',
      type: 'checkbox',
      checked: Boolean(store?.getSettings()?.launchAtLogin),
      enabled: getAutoLaunch().supported,
      click: async (menuItem) => {
        if (!store) return;
        const want = Boolean(menuItem.checked);
        const res = await autoLaunchCoordinator.update({ launchAtLogin: want });
        if (!res?.ok) {
          toastToUser(res?.error || '配置开机自启失败', 'error');
          return;
        }
        const notice = res.settings?.autoLaunchStatus?.notice || '';
        if (want && notice) {
          toastToUser(notice, 'warn');
        } else {
          toastToUser(want ? '已开启开机自动启动' : '已关闭开机自动启动', 'success');
        }
      }
    },
    { type: 'separator' },
    { label: '退出随序', click: () => { isQuitting = true; app.quit(); } }
  ]);
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed?.()) return;
  try { tray.setContextMenu(buildTrayMenu()); } catch {}
}

function createTray() {
  const trayImage = nativeImage.createFromPath(assetPath('suira-icon-runtime.png')).resize({ width: 32, height: 32 });
  tray = new Tray(trayImage);
  tray.setToolTip(IS_PREVIEW_MODE
    ? `${APP_NAME} [开发预览 · 自动热刷新]`
    : `${APP_NAME} · 顺手接住，让工作继续。`);
  refreshTrayMenu();
  tray.on('double-click', showQuickPanel);
}

let shortcutStartupReport=[];
function globalShortcutsEnabled() {
  if (IS_PREVIEW_MODE && !PREVIEW_WITH_HOTKEYS) return false;
  return store?.getSettings().globalShortcutsEnabled === true;
}
function currentShortcutReport() {
  const bindings = shortcutManager?.bindings || shortcutBindings();
  const entries = shortcutCaptureActive
    ? Object.entries(bindings).filter(([,accelerator])=>accelerator).map(([name,accelerator])=>({name,accelerator,state:'paused',reason:'正在录制组合键'}))
    : shortcutReport(globalShortcut, bindings, globalShortcutsEnabled() ? shortcutManager?.globalShortcut : globalShortcut, shortcutManager?.status);
  const accelerator = momentaryAccelerator();
  if (accelerator) {
    const entry = shortcutCaptureActive
      ? { name:'momentary', accelerator, state:'paused', reason:'正在录制组合键' }
      : !globalShortcutsEnabled()
        ? { name:'momentary', accelerator, state:'paused', reason:'未启用全局快捷键' }
        : momentaryProbe?.status === 'watching'
          ? { name:'momentary', accelerator, state:'watching', reason:'' }
          : { name:'momentary', accelerator, state:'conflict', reason:momentaryError || '按键侦测助手未运行' };
    entries.push(entry);
  }
  return entries;
}
function publishShortcutStatus() {
  shortcutStartupReport = currentShortcutReport();
  if (shortcutManager) broadcast('shortcuts:changed', shortcutStatus(shortcutManager.snapshot().status));
}
function shortcutStatus(status) {
  return Object.fromEntries(Object.entries(status).map(([name,entry])=>[name,shortcutCaptureActive&&entry.accelerator?{...entry,recording:true}:(!globalShortcutsEnabled() && entry.accelerator)?{...entry,localOnly:true}:entry]));
}
function registerShortcuts() {
  shortcutManager?.dispose();
  const enabled=globalShortcutsEnabled() && !shortcutCaptureActive;
  shortcutManager = new ShortcutManager({
    globalShortcut:shortcutAdapter(globalShortcut,enabled,(key,error)=>{
      if (shortcutManager?.bindings.voice !== key) return;
      shortcutManager.status.voice = {ok:false,accelerator:key,error};
      publishShortcutStatus();
      broadcast('panel:changed');
    }),
    autoRetry:enabled,
    priorityWatch:enabled && store.getSettings().shortcutPriority === true && nativeInputBridgeAvailable()
      ? require('./lib/native-input-bridge').createNativeKeyWatchAdapter : null,
    legacyBindings:false,
    handlers: {
      ...Object.fromEntries(KEY_ROWS.flat().map(key=>[panelShortcutName(key),()=>runGlobalPanelKey(key)])),
      quick: toggleQuickPanel,
      collect: () => collectFromDesktop(true),
      collectCapture: startCollectCapture,
      capture: () => beginScreenCapture('shortcut'),
      longCapture: () => dispatchGlobalPanelAction('long-capture'),
      launchpad: toggleLaunchpad,
      panelCycle: cyclePanelMode,
      pinnedToggle: togglePinnedVisibility,
      clipboardBar: toggleClipboardBar,
      voice: async () => {
        const key = shortcutManager?.bindings.voice?.split('+').pop()?.toUpperCase();
        const vk = /^F(?:[1-9]|1[01]|1[3-9]|2[0-4])$/.test(key) ? 111 + Number(key.slice(1))
          : /^[A-Z0-9]$/.test(key) ? key.charCodeAt(0) : 0;
        const result = await openVoiceInput({ toggle: true, held: vk ? () => panelNative.isVirtualKeyDown(vk) : null });
        if (!result.ok) {
          await showQuickPanel();
          await quickWindow?.__loaded;
          quickWindow?.webContents.send('panel:result', result);
        }
      },
      legacy: toggleQuickPanel
    },
    bindings: panelGlobalBindings(store.getPanelBindings(), shortcutBindings(), momentaryAccelerator()),
    onChange: () => {
      publishShortcutStatus();
      broadcast('panel:changed');
    }
  });
  const status = shortcutManager.registerAll();
  for (const [name, entry] of Object.entries(status)) {
    if (!entry.ok && !entry.optional) {
      console.warn(`快捷键 ${name} (${entry.accelerator}) 注册失败：${entry.error}`);
    }
  }
  // 清除过的绑定要能在重启后保持「未绑定」：设置里存的是空串，
  // 而空串不会被注册，这里把状态补回 cleared，设置页才不会显示成空白。
  const settings = store ? store.getSettings() : {};
  for (const [name, key] of Object.entries(SHORTCUT_SETTING_KEYS)) {
    if (settings[key] === '' && !shortcutManager.bindings[name]) {
      shortcutManager.status[name] = { ok: true, accelerator: '', error: '', cleared: true };
    }
  }
  shortcutStartupReport=currentShortcutReport();
  return shortcutManager.status;
}

async function initialize() {
  const root = resolveDataRoot();
  if (!root) {
    // 一个可写目录都找不到：给出可操作的说明，而不是抛一段 stack
    throw new Error([
      '找不到可写的数据目录。',
      `已尝试：%APPDATA%\\${APP_NAME}、系统临时目录、程序同级 data 目录。`,
      '常见原因是安全策略禁止当前会话写入这些位置——请在有写权限的桌面会话里启动，',
      '或以管理员身份放开该目录的写入权限后重试。'
    ].join('\n'));
  }
  dataRoot = root;
  if (dataRootNotice) {
    console.warn(`[数据目录] 默认位置不可写，已回落到${dataRootNotice}：${dataRoot}`);
  }
  // On Windows libuv commits a large stack per I/O thread when the pool is
  // initialized. This process schedules desktop I/O, not inference or encoding.
  // Scope the default to startup so jobs and launched apps keep their own pools.
  const ownPool = process.platform === 'win32' && process.env.UV_THREADPOOL_SIZE === undefined;
  if (ownPool) process.env.UV_THREADPOOL_SIZE = '2';
  let dirs;
  try { dirs = await ensureDirs(); }
  finally { if (ownPool) delete process.env.UV_THREADPOOL_SIZE; }
  if (!dirs.ok) {
    throw new Error(`数据目录无法写入：${dirs.error}\n目录：${dataRoot}`);
  }

  // 数据密钥：首次启动生成并用 DPAPI 保护后落盘（第 8 节）
  desktopSession=await require('./lib/recovery-center').beginSession(root,reportDiagnostic);
  keyVault = new KeyVault({ safeStorage });
  // A missing key alongside an existing encrypted library is not a fresh install.
  const keyResult = await keyVault.loadOrCreate(keyPath(), {
    allowCreate: () => !require('./lib/library-backup').needsOriginalKey(dataPath()) && fsp.readFile(dataPath(), 'utf8').then(text => {
      let encrypted = false;
      JSON.parse(text, (_key, value) => {
        if (value?.__enc === 1 && typeof value.data === 'string') encrypted = true;
        return value;
      });
      return !encrypted;
    }, error => { if (error.code === 'ENOENT') return true; throw error; })
  });
  if (!keyResult.ok) {
    throw new Error('无法打开受保护的数据。原有数据未更改，请检查是否使用原来的 Windows 帐户。', { cause: keyResult.error });
  }
  if (keyResult.migrationPending) console.warn('旧密钥仍可使用，暂未转换为 Windows 保护格式。');

  const buildManagedImages = managedImagesForDirectory;
  syncManagedImages = () => {
    if (store) store.managedImages = buildManagedImages(store.getSettings()?.imageStorageDir || '');
  };
  store = require('./lib/library-backup').openLibrary(dataPath(), {
    getEncryptionKey: () => keyVault.key,
    managedImages: buildManagedImages(),
    codec: keyVault.isReady() ? {
      isReady: () => keyVault.isReady(),
      decode: (item) => decryptItem(keyVault.key, item),
      decodeTask: task => require('./lib/crypto-store').decryptTask(keyVault.key, task)
    } : null
  });
  syncManagedImages();
  // 旧版本的 theme 只存了个 'system'，界面上又没有开关：等于把配色交给系统。
  // 结果就是"浅色主窗口 + 深色浮层"的割裂，升级后一次性钉成浅色，
  // 之后以用户在设置里的选择为准（themeChosen 一旦为 true 就不再迁移）。
  if (!store.getSettings().themeChosen) {
    await store.updateSettings({ theme: 'light', themeChosen: true });
  }
  if(store.getSettings().glassSystemVersion!==1)await store.updateSettings({panelMaterial:'liquid',glassSystemVersion:1});
  // 主题要在建任何窗口之前定下来，否则首帧会闪一下系统默认色
  applyTheme();
  themeController = require('./lib/theme-controller').createThemeController({
    getSettings: () => store.getSettings(), nativeTheme, systemPreferences,
    readWallpaper: () => require('./lib/launchpad-background').readWallpaperSample(nativeImage),
    publish: state => broadcast('theme:changed', state)
  });
  await themeController.refresh();
  // 旧版三键默认键位迁移到两键组合；改过键的用户不受影响
  await migrateShortcutDefaults();
  const shortcutSettings = store.getSettings();
  const voiceChord = shortcutSettings.shortcutVoice
    ?? (actionKey(store.getPanelBindings(), 'voice') === 'H' ? 'Alt+H' : '');
  const pinnedChord = shortcutSettings.shortcutPinnedToggle ?? DEFAULT_BINDINGS.pinnedToggle;
  if (voicePinConflict(voiceChord, pinnedChord) && !Object.values(shortcutBindings()).some(value =>
    normalizeAccelerator(value) === normalizeAccelerator(PINNED_TOGGLE_VOICE_ALTERNATE))
    && normalizeAccelerator(momentaryAccelerator()) !== normalizeAccelerator(PINNED_TOGGLE_VOICE_ALTERNATE)) {
    await store.updateSettings({ shortcutVoice: voiceChord, shortcutPinnedToggle: PINNED_TOGGLE_VOICE_ALTERNATE });
  }
  // 老版本覆盖表基于 Z/X/V。先还原旧有效绑定，再按实际保存的组合键对齐。
  const currentPanel = releaseVoiceSlot(migrateLegacyPanelBindings(store.getPanelBindings(), store.data.panelShortcutVersion), shortcutBindings().voice);
  const shortcuts = shortcutBindings();
  // 先还原旧布局，再填空位。独立配置的收集键不能在重启时覆盖已有应用。
  const alignedPanel = alignPanelShortcuts(currentPanel, { ...shortcuts, collect: '', collectCapture: '' });
  if (!alignedPanel.ok) console.warn(`面板键位无法自动对齐：${alignedPanel.error}`);
  const version = store.data.panelShortcutVersion;
  const upgraded = upgradeCollectionKeys(alignedPanel.ok ? alignedPanel.bindings : currentPanel, shortcuts, version, momentaryAccelerator());
  await store.setPanelConfiguration(upgraded.bindings, upgraded.settings, Math.max(version, 3));
  // Warm only locally bound applications, once. The loader deduplicates
  // pending work and survives idle disposal of the quick window.
  boundPanelIcons();
  await migrateLegacyHistory();  // 按保留策略启动清理一次：过期内容不该等到下一次复制才消失
  store.prune();
  await store.save();
  ocr = new OcrService({
    cachePath: tessdataCacheDir(),
    onDiagnostic: (area, error) => reportDiagnostic('warn', area, error),
    logger: (message) => {
      if (message?.status === 'recognizing text') broadcast('ocr:progress', { progress: message.progress, status: message.status });
    }
  });
  chooseTask = require('./lib/task-picker').registerTaskPicker({ windowIpc, BrowserWindow, screen, store, root: __dirname });
  actions = createActionRegistry({
    chooseTask,
    store,
    ocr,
    // 翻译用当前设置里的引擎；未配置时返回可读原因，不产出假译文
    translate: (text) => runTranslation(text),
    ai: createMeteredWriter(localTasks.ai, options => proTrialBlock('writing', null, options)),
    clipboard: {
      writeText: writeClipboardText,
      writeImage: writeClipboardImage
    },
    shell,
    nativeImage,
    openPath: (target) => shell.openPath(target),
    pinImage: (filePath, width, height) => createPinWindow(pathToFileURL(filePath).href, { width, height }),
    pinText: (text,item) => createPinWindow('',{width:420,height:300},{...item,kind:'text',text}),
    appendMarkdown:appendRelayMarkdown,
    openCalendarDraft:openRelayCalendar,
    async prepareNotes() {
      for (const win of noteDomain.activeWindows()) {
        if (!win.isDestroyed()) await requestRelay(win, { kind: 'notes.flush' });
      }
    },
    broadcast,
    assetPath,
    capturesDir,
    makeId
  });
  agentRadarService = createAgentRadarService({
    store,
    getHomeDir: () => os.homedir(),
    canWatch: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    onUpdated: snapshot => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
        mainWindow.webContents.send('agents:updated', snapshot);
      }
    },
    notifyWaitingFn: item => {
      if (!Notification?.isSupported?.()) return;
      const notification = new Notification({
        title: 'SUIRA · AI 看板', body: `${item.providerName} 正在等你：${item.title}`
      });
      notification.on('click', () => showMain('agents'));
      notification.show();
    }
  });
  recoveryCenter=require('./lib/recovery-center').createRecoveryCenter({
    store,key:keyVault.key,report:reportDiagnostic,version:app.getVersion(),interrupted:desktopSession.interrupted
  });
  const dailyKeyPath = path.join(process.resourcesPath, 'daily-public.pem');
  const dailyKey = app.isPackaged
    ? (fs.existsSync(dailyKeyPath) ? fs.readFileSync(dailyKeyPath, 'utf8') : '')
    : process.env.SUIRA_DAILY_PUBLIC_KEY;
  if (dailyKey) {
    dailyGrants = require('./lib/daily-grant').attachDailyGrant(getLicenseStore(), {
      publicKey: dailyKey, device: licenseService.getDeviceHash(), bases: licenseService.portalBases(),
      isPro: s => licenseService.isActivated(s.license, s),
      onUpdate: () => broadcastLicenseUpdate()
    });
    dailyGrants.start();
    require('electron').powerMonitor.on('resume', () => dailyGrants.refresh(true));
  }
  registerIpc();
  windowIpc.assertCoverage();
  const startHidden = getAutoLaunch().shouldStartHidden(process.argv);
  if(startHidden)require('./lib/desktop-lifecycle').releaseStartupPages(
    ()=>!isQuitting&&!captureBusy&&!longCapture&&!BrowserWindow.getAllWindows().length,reportDiagnostic
  );
  if (pendingLicenseKey) revealPendingLicense();
  else if (!startHidden) {
    if (IS_PREVIEW_MODE && process.argv.includes('--panel')) void showQuickPanel();
    else if (store.newLibrary === true && !store.getSettings().panelGuideSeen && !process.argv.includes('--diag')) {
      onboardingWindow.open({ replay: false });
    }
    else createMainWindow();
  }
  createTray();
  if (HOT_RELOAD_ENABLED) {
    const { startDevHotReload } = require('./lib/dev-hot-reload');
    devHotReloader = startDevHotReload({
      srcDir: path.join(__dirname, 'src'),
      getWindows: () => BrowserWindow.getAllWindows()
    });
  }
  if (!IS_PREVIEW_MODE && !process.argv.includes('--diag') && (store.getSettings().launchAtLogin === true || Boolean(store.getSettings().launchAtLoginTx))) {
    void autoLaunchCoordinator.sync();
  }
  stopCalendarReminderTimer = require('./lib/calendar-reminders').startReminders({
    list: () => require('./lib/workspace').createWorkspace(store).list('calendar'),
    listBilling: () => store.getCalendarBilling(),
    listQuotas: () => store.getCalendarQuotas(),
    Notification, powerMonitor: require('electron').powerMonitor,
    open: () => showMain('calendar'), report: error => reportDiagnostic('warn','calendar-reminder',error)
  });
  registerShortcuts();
  // 显示器插拔或缩放变化时同步收口已拖动的悬浮板位置，防止停留在失效屏幕。
  const reclampQuickCustomPosition = () => {
    if (!quickCustomPosition) return;
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const clamped = clampQuickPosition(
      quickCustomPosition,
      { width: QUICK_WIDTH, height: QUICK_HEIGHT },
      screen.getAllDisplays(),
      display.workArea
    );
    if (!clamped) { quickCustomPosition = null; return; }
    quickCustomPosition = { x: clamped.x, y: clamped.y };
    if (quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible() && !quickWindow.__launchpadFullscreen && !quickWindow.__panelDragging) {
      const current = quickWindow.getBounds();
      if (['x', 'y', 'width', 'height'].some((key) => clamped[key] !== current[key])) {
        quickWindow.setBounds(clamped);
      }
    }
  };
  // 应用索引延后加载，浮层等用户打开时再创建。
  if (!process.argv.includes('--diag')) {
    const warmApps = setTimeout(() => {
      if (!isQuitting) appIndex.ensure({background:true}).catch(() => {});
    }, 1500);
    if (warmApps.unref) warmApps.unref();
  }
  if (!nativeInputBridgeAvailable()) {
    foregroundProbe.nativeHostReady = nativeHost('foreground-host');
  }
  foregroundProbe.start().catch(error => console.warn('前台助手预热失败:', error.message));
  islandWakeReady = setupIslandPointer().catch(error => { islandWakeError = error.message; });
  const repositionIsland = () => {
    if (islandWindow && !islandWindow.isDestroyed()) {
      setIslandMode('sleep');
      islandWindow.setBounds(islandBounds('sleep'));
    }
  };
  stopEnvironment=require('./lib/desktop-lifecycle').watchEnvironment({
    screen,powerMonitor:require('electron').powerMonitor,positionPanel:reclampQuickCustomPosition,
    positionIsland:repositionIsland,positionPins:pins.recoverDisplays,
    save:flushNotes,resume:()=>recoveryCenter.tick(),report:reportDiagnostic
  });
  // 原生助手保持热启动；系统缺少编译器时使用 PowerShell 兼容路径。
  scheduleForegroundStop();
  // 按住型侦测失败不阻塞启动：设置页会显示原因，普通快捷键照常可用
  momentaryReady = setupMomentaryProbe().catch((error) => {
    momentaryError = error && error.message ? error.message : String(error);
    reportDiagnostic('warn', 'key-watch-initialize', error);
    return { ok: false, error: momentaryError };
  });
  // 剪贴板监听失败时不能只写日志：剪贴板历史会完全失效，用户必须知道
  clipboardWatcherReady = clipboardHistory.start().catch((error) => {
    reportDiagnostic('warn', 'clipboard-listener-start', error);
    const message = `剪贴板监听未启动：${error.message || '未知错误'}`;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:toast', { message, type: 'error' });
    }
    if (tray) tray.setToolTip(`${APP_NAME} · 剪贴板监听未启动`);
  });
}

/**
 * 等一个 Promise，但最多等 timeout 毫秒。
 * 自检要等三个异步子系统（剪贴板监听 / 按住型侦测 / 拖入唤醒）就绪，
 * 任何一个卡住都会让 `npm run diag` 永远不返回 —— 报告里如实写「等待超时」，
 * 比把命令挂死有用得多。
 */
function waitWithTimeout(promise, timeout = 8000) {
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), timeout))
  ]);
}

// Configure sessions when first used. Creating the default session during boot
// makes Electron start a spare renderer even when all windows are closed.
app.on('session-created', createdSession => {
  createdSession.setSpellCheckerEnabled(false);
  createdSession.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'lib', 'theme-preload.js') });
});

app.whenReady().then(async()=>{
  if(!gotLock)return;
  await initialize();
  await recoveryCenter.start().catch(error=>reportDiagnostic('warn','recovery-start',error));
  queueMarkdownFiles([]); await markdownOpenChain;
  // --diag：启动自检。把环境、窗口、快捷键、能力可用性写成一份报告，
  // 便于在没有开发者工具的情况下定位真机问题。见 docs/REAL-MACHINE-CHECKLIST.md
  if (process.argv.includes('--diag')) {
    // 剪贴板监听是异步启动的：不等它完成，报告会把「正在启动」误报成「未运行」。
    // 这类误报会直接误导排查，必须等；但每个最多等 8 秒，卡住也要出报告。
    await waitWithTimeout(clipboardWatcherReady);
    try { await waitWithTimeout(momentaryReady); } catch { /* 错误已记录在 momentaryError */ }
    try { await waitWithTimeout(islandWakeReady); } catch { /* 错误已记录在 islandWakeError */ }
    let exitCode = 0;
    try {
      const report = await collectDiagnostics();
      const target = path.join(app.getPath('userData'), 'diag-report.txt');
      fs.writeFileSync(target, report, 'utf8');
      console.log(report);
      console.log('\n报告已写入: ' + target);
    } catch (error) {
      console.error('自检失败:', error && error.stack ? error.stack : error);
      exitCode = 1;
    }
    // 自检是一次性命令：报告写完就该退出。否则 `npm run diag` 会一直挂着，
    // 用户只能靠 Ctrl+C 结束，还以为应用卡死了。
    // 先走 app.quit() 让 will-quit 正常释放子进程；再留一个兜底定时器，
    // 万一有窗口拦着不退出，也不会把命令挂死。
    process.exitCode = exitCode;
    isQuitting = true;
    app.quit();
    const bail = setTimeout(() => app.exit(exitCode), 1500);
    if (bail.unref) bail.unref();
  } else {
    startBackgroundUpdateChecks();
  }
}).catch((error) => {
  reportDiagnostic('fatal','startup-failed',error);
  // 启动失败的原因要给人看：自检是命令行用法，弹一个模态错误框会把它挂死
  // （没人能点确定），所以这种情况只打印并带非零退出码返回。
  if (process.argv.includes('--diag')) {
    process.exitCode = 1;
    app.exit(1);
    return;
  }
  dialog.showErrorBox('随序启动失败', error.stack || error.message || String(error));
  app.quit();
});

/**
 * 收集真机诊断信息。
 * 只读：不改设置、不动用户数据，只报告当前状态。
 */
async function collectDiagnostics() {
  const lines = [];
  const add = (label, value) => lines.push(String(label).padEnd(28) + String(value));
  const section = (title) => { lines.push(''); lines.push('== ' + title + ' =='); };

  section('环境');
  add('应用版本', app.getVersion());
  add('Electron', process.versions.electron || '-');
  add('Chrome', process.versions.chrome || '-');
  add('Node', process.versions.node || '-');
  add('平台', `${process.platform} ${process.arch}`);
  add('系统版本', `${os.release()}`);
  add('数据目录', userRoot());
  add('数据目录回落', dataRootNotice ? `是 — ${dataRootNotice}` : '否（默认位置）');
  add('数据目录可写', (() => {
    try {
      const probe = path.join(app.getPath('userData'), '.write-probe');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return '是';
    } catch (error) { return '否 — ' + error.message; }
  })());
  add('启动方式', process.argv.includes('--diag') ? '含 --diag' : '普通');

  section('窗口');
  const island = islandWindow && !islandWindow.isDestroyed() ? islandWindow : null;
  const clipboardBar = clipboardBarWindow && !clipboardBarWindow.isDestroyed() ? clipboardBarWindow : null;
  for (const [name, win] of [['主窗口', mainWindow], ['面板', quickWindow], ['浮引岛', island], ['剪贴板历史条', clipboardBar]]) {
    if (!win || win.isDestroyed()) { add(name, '未创建'); continue; }
    const [w, h] = win.getSize();
    add(`${name} 尺寸`, `${w}×${h}`);
    add(`${name} 可见`, win.isVisible() ? '是' : '否');
  }

  section('快捷键');
  add('响应范围',globalShortcutsEnabled()?(store.getSettings().shortcutPriority ? '全局（面板冲突键优先响应）':'全局（仅成功注册的组合键）'):'面板内（全局快捷键未启用）');
  const snap = shortcutManager ? shortcutManager.snapshot() : { bindings: {}, status: {} };
  for (const [name, accelerator] of Object.entries(snap.bindings)) {
    const entry = snap.status[name] || {};
    const state = !accelerator ? '未绑定' : (!globalShortcutsEnabled()?'仅保留配置，未注册':entry.priority ? '随序优先' : entry.ok ? '已注册' : '注册失败：' + (entry.error || '未知'));
    add(name, `${accelerator || '—'} ${state}`);
  }
  if (!shortcutManager) add('管理器', '未初始化');
  const momentaryInfo = momentaryStatus();
  add('按住型唤起', !momentaryInfo.accelerator
    ? '未绑定'
    : `${momentaryInfo.accelerator} ${momentaryInfo.watching ? '侦测中' : '未运行'}`);

  section('浮引岛');
  const islandInfo = islandState();
  add('形态', { sleep: '休眠（透明热区）', rail: '胶囊', sheet: '暂存卡片' }[islandMode] || islandMode);
  add('可见', islandInfo.visible ? '是' : '否');
  add('暂存条目', `${islandInfo.items.length} / ${islandInfo.maxItems}`);
  add('拖动唤醒', islandInfo.wake.ready ? '已就绪（仅按住拖动到顶部时启用接收）' : islandWakeError || '正在启动');
  add('拖入策略', islandInfo.policy === 'move' ? '移动' : '复制');

  section('速记');
  const noteSummary = summarizeNotes(store ? store.listNotes() : []);
  add('速记条数', `${noteSummary.count} / ${noteSummary.limit}`);
  add('钉在桌面', String(noteSummary.pinned));
  add('已开窗口', String(noteDomain.activeWindows().length));

  section('能力');
  add('屏幕数量', String(screen.getAllDisplays().length));
  screen.getAllDisplays().forEach((d, i) => {
    add(`  显示器 ${i + 1}`, `${d.size.width}×${d.size.height} @${d.scaleFactor}x`);
  });
  add('OCR 引擎', ocr ? '已创建' : '未创建');
  const translateInfo = translateStatus();
  // 翻译走主进程的 fetch：这条能区分「没配密钥」和「运行时不支持网络请求」
  add('网络请求能力', typeof fetch === 'function' ? '可用' : '不可用');
  add('翻译引擎', translateInfo.configured
    ? `${translateInfo.providerLabel}（${translateInfo.sourceLabel} → ${translateInfo.targetLabel}）`
    : translateInfo.provider === 'none'
      ? '未配置（设置 → 翻译里选择引擎）'
      : `${translateInfo.providerLabel} 缺少密钥（设置 → 翻译）`);
  const clipboardStatus = clipboardHistory.status();
  const clipboardModes = { native: '运行中（Windows 通知）', polling: '运行中（低频轮询）', off: '已停用', failed: '启动失败' };
  add('剪贴板监听', clipboardModes[clipboardStatus.mode] + (clipboardStatus.error ? `：${clipboardStatus.error}` : ''));
  add('剪贴板采集范围', '文本 / 文件引用 / 图片');
  add('托盘', tray ? '已创建' : '未创建');
  const mainWindowState = store ? store.getWindowState() : null;
  add('窗口状态记忆', mainWindowState
    ? `${mainWindowState.width}×${mainWindowState.height}${mainWindowState.maximized ? ' · 最大化' : ''}`
    : '未记录');
  // 剪贴板读取能力单独测一次：监听没起来时，要能区分是「定时器没设」
  // 还是「根本读不到剪贴板」，否则无法定位
  try {
    const raw = await clipboard.readText();
    const text = String(raw || '');
    add('剪贴板可读', `是（当前文本长度 ${text.length}）`);
  } catch (error) {
    add('剪贴板可读', '否 — ' + error.message);
  }

  section('最近内容');
  try {
    const items = store ? store.listItems({ limit: 3 }) : [];
    add('内容条数（前 3 条）', String(items.length));
    items.forEach((item, i) => {
      add(`  #${i + 1}`, `${item.kind} / ${String(item.title || '').slice(0, 24)}`);
    });
  } catch (error) {
    add('读取失败', error.message);
  }

  section('设置');
  try {
    const { launchAtLoginTx, license, ...settings } = store ? store.getSettings() : {};
    for (const key of Object.keys(settings).sort()) {
      add(key, JSON.stringify(settings[key]));
    }
  } catch (error) {
    add('读取失败', error.message);
  }

  return lines.join('\n');
}

function restartApplication() {
  workspaceRestartRequested=true;
  setTimeout(() => app.quit(), 150);
}

let stopSnippetExpander = null;
let stopCalendarSubTimer = null;
let stopLanTransfer = null;
let stopCalendarReminderTimer = null;

// A window can still veto beforeunload after the draft flush. Keep services alive until then.
app.on('will-quit', () => { quickCollect?.dispose(); browserCollect?.stop(); });
app.on('will-quit', () => agentRadarService?.setWatching(false));
app.on('before-quit', createQuitCoordinator({
  pendingWindows: () => [...workspaceWindows.values()].filter(win => !win.isDestroyed() && !win.__allowClose),
  requestWindowClose(windows) {
    workspaceQuitRequested = true;
    isQuitting = false;
    for (const win of windows) requestWorkspaceClose(win);
  },
  needsFlush: () => Boolean(store && !updateInstallPrepared && !storeShutdownComplete),
  async flush() {
    await licenseMutation.catch(() => {});
    const windows = [mainWindow, ...noteDomain.activeWindows()].filter(win => win && !win.isDestroyed() && !win.webContents.isLoading());
    const results = await Promise.allSettled(windows.map(win => flushRendererDrafts(win)));
    for (const result of results) {
      if (result.status === 'rejected') reportDiagnostic('warn', 'quit-renderer-flush', result.reason);
    }
    await flushNotes();
  },
  quit: () => app.quit(),
  onError(error) {
    isQuitting = false;
    logSaveFailure(error);
    dialog.showErrorBox('数据保存失败', '随序未能保存最后的更改，请检查磁盘空间和文件权限后重试。');
  },
  onReady() {
    if (longCapture) {
      try { longCapture.scroller?.dispose(); } catch {}
      try { longCapture.worker?.stop(); } catch (error) { reportDiagnostic('warn', 'capture-worker-stop', error); }
      void Promise.resolve().then(() => longCapture?.controller?.stop()).catch(error => reportDiagnostic('warn', 'capture-controller-stop', error));
    }
    isQuitting = true;
  }
}));
let storeShutdown = null;
let storeShutdownComplete = false;
app.on('will-quit', event => {
  agentRadarService?.dispose();
  clipboardHistory.stop();
  captureWorkflow?.stop();
  if (store && !storeShutdownComplete) {
    // Window close handlers can enqueue saves after before-quit finished.
    event.preventDefault();
    storeShutdown ??= Promise.resolve(recoveryCenter?.stop()).then(()=>store.dispose()).then(async () => {
      await desktopSession?.finish().catch(error=>reportDiagnostic('warn','session-close',error));
      storeShutdownComplete = true;
      // Electron must finish dispatching the canceled will-quit before the next quit.
      setImmediate(() => app.quit());
    }).catch(error => {
      logSaveFailure(error);
      storeShutdown = null;
      updateController?.rollback();
      recoveryCenter?.restart();
      updateInstallPrepared = false;
      isQuitting = false;
      dialog.showErrorBox('数据保存失败', '随序未能保存最后的更改，请检查磁盘空间和文件权限后重试。');
      void clipboardHistory.start().catch(error => reportDiagnostic('warn', 'clipboard-listener-start', error));
    });
    return;
  }
  stopEnvironment?.();
  if (workspaceRestartRequested) {
    workspaceRestartRequested = false;
    const args = process.argv.slice(1).filter(arg => !/^--(?:remote-debugging-|inspect)/.test(arg));
    app.relaunch({ args });
  }
  dailyGrants?.stop();
  licenseStore?.close();
  licenseStore = null;
  longPickerWorker?.stop();
  try { stopSnippetExpander?.(); } catch {}
  try { stopCalendarSubTimer?.(); } catch {}
  try { stopLanTransfer?.(); } catch {}
  try { stopCalendarReminderTimer?.(); } catch {}
  try { desktopToast?.dispose(); } catch {}
  try { onboardingWindow?.dispose(); } catch {}
  try { devHotReloader?.close(); devHotReloader = null; } catch {}
  themeController?.dispose();
  clearIslandRest();
  islandPointerProbe?.stop();
  if (foregroundIdleTimer) { clearTimeout(foregroundIdleTimer); foregroundIdleTimer = null; }
  shortcutManager?.dispose();
  // 第二个实例会在 ready 前退出，此时 Electron 不允许访问全局快捷键。
  if (app.isReady()) globalShortcut.unregisterAll();
  require('./lib/job-process').stopJobs().catch(error => reportDiagnostic('warn','worker-stop',error));
  ocr?.terminate().catch(error => reportDiagnostic('warn', 'ocr-shutdown', error));
  foregroundProbe.dispose();
  launcherMouseWatch?.adapter.stop().catch(error => reportDiagnostic('warn', 'launchpad-mouse-stop', error));
  momentaryProbe?.stop().catch(error => reportDiagnostic('warn', 'key-watch-shutdown', error));
  altPeekProbe?.stop().catch(error => reportDiagnostic('warn', 'alt-peek-shutdown', error));
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin' && isQuitting) app.quit(); });

const gotLock = app.requestSingleInstanceLock();
if (gotLock) require('./lib/desktop-lifecycle').observeFailures({app,process,report:reportDiagnostic});
app.on('web-contents-created', (_event, contents) => blockNavigation(contents));
if (!gotLock) app.quit();
else {
  app.whenReady().then(registerLicenseProtocol);
  app.on('open-url', (event, url) => {
    const key = licenseService.extractProtocolKey(url);
    if (!key) return;
    event.preventDefault();
    pendingLicenseKey = key;
    revealPendingLicense();
  });
  app.on('second-instance', (_event,args,cwd) => {
    const key = licenseService.extractProtocolKey(args);
    if (key) {
      pendingLicenseKey = key;
      revealPendingLicense();
      return;
    }
    const files=markdownPaths(args.slice(app.isPackaged?1:2),cwd);
    if(files.length){queueMarkdownFiles(files);return;}
    if (!app.isReady()) return;
    if (getAutoLaunch().shouldStartHidden(args)) return;
    if (IS_PREVIEW_MODE && args.includes('--panel')) { void showQuickPanel(); return; }
    showMain();
  });
}
