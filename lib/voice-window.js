'use strict';

const path = require('node:path');
const { detectVoiceCommand, runVoiceAction } = require('./voice-action');

const appRoot = path.resolve(__dirname, '..');
const PARTITION = 'suira-voice';
function createVoiceWindow({
  windowIpc, BrowserWindow, screen, session, getSettings, voiceReady = () => typeof transcribe === 'function',
  getMainWindow, getPanelWindow, getForeground, captureTarget, hideQuickPanel,
  showSettings, writeClipboardText, readClipboardText, captureSelectionText, getRecentContextText,
  runVoiceAi, runVoiceTranslate, requireTrial, prepareVoice, primeVoice, cancelRecording,
  pasteTo, transcribe
}) {
  let voiceWindow = null;
  let voiceSessionTarget = null;
  let voiceSessionForeground = null;
  let voiceSessionPreview = false;
  let voiceRequestController = null;
  let voicePermissionSession = null;

  function isVoiceSender(event) {
    return Boolean(voiceWindow && BrowserWindow.fromWebContents(event.sender) === voiceWindow);
  }

  function voiceStatus() {
    return { ok: true, provider: 'local', model: 'Whisper Base', configured: voiceReady(), soft:getSettings()?.voiceMic==='soft' };
  }

  function installVoicePermissionHandlers() {
    const voiceSession = session.fromPartition(PARTITION);
    if (voicePermissionSession === voiceSession) return;
    const isVoiceFrame = (contents, permission, details) => contents === voiceWindow?.webContents
      && permission === 'media' && details.isMainFrame === true;
    voiceSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(isVoiceFrame(contents, permission, details) && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio');
    });
    voiceSession.setPermissionCheckHandler((contents, permission, _origin, details) => {
      return isVoiceFrame(contents, permission, details) && details.mediaType === 'audio';
    });
    voicePermissionSession = voiceSession;
  }

  /** Keep dictation beside the active input without activating its overlay. */
  let waitingForRelease = false;
  let opening = false;
  let stopPending = false;
  async function openVoiceInput({ preview = false, sender, toggle = false, held } = {}) {
    if (toggle && waitingForRelease) return { ok: true };
    if (held?.()) {
      waitingForRelease = true;
      const timer = setInterval(() => {
        if (held()) return;
        clearInterval(timer);
        waitingForRelease = false;
      }, 24);
      timer.unref();
    }
    if (opening) {
      if (toggle) stopPending = true;
      return { ok: true };
    }
    if (!getSettings()) return { ok: false, error: '数据未就绪' };
    if (voiceWindow && !voiceWindow.isDestroyed()) {
      if (!voiceWindow.__stopping && (toggle || Date.now() - voiceWindow.__openedAt > 450)) {
        voiceWindow.__stopping = true;
        if (voiceWindow.__loaded) voiceWindow.webContents.send('voice:stop');
        else stopPending = true;
      }
      return { ok: true };
    }
    // Snapshot before any asynchronous allowance refresh or panel transition.
    const foreground = preview ? null : getForeground();
    stopPending = false;
    opening = true;
    try {
      const blocked = await requireTrial?.(sender, { checkOnly: true });
      if (blocked) return blocked;
    } finally { opening = false; }
    voiceSessionTarget = preview ? null : captureTarget(foreground, { selectionMethod: 'voice' });
    voiceSessionTarget = voiceSessionTarget && { ...voiceSessionTarget, focusHwnd: foreground?.focusHwnd };
    voiceSessionForeground = foreground;
    voiceSessionPreview = Boolean(preview);
    if (getPanelWindow()?.isVisible()) hideQuickPanel();
    installVoicePermissionHandlers();
    const initial = voiceStatus();
    const win = voiceWindow = windowIpc.create('voice', {
      width: 246, height: 56, show: false, frame: false, thickFrame: false, transparent: true,
      focusable: false, alwaysOnTop: true, skipTaskbar: true,
      resizable: false, movable: false, hasShadow: false,
      backgroundColor: '#00000000', title: '随序 · 语音输入',
      webPreferences: {
        preload: path.join(appRoot, 'voice-preload.js'),
        additionalArguments: ['--suira-voice='+Number(initial.configured)+Number(initial.soft)+Number(toggle)],
        contextIsolation: true, nodeIntegration: false, sandbox: true,
        autoplayPolicy: 'no-user-gesture-required', spellcheck: false, partition: PARTITION
      }
    });
    win.__toggle = toggle;
    win.__openedAt = Date.now();
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    win.setPosition(Math.round(area.x + (area.width - 246) / 2), area.y + area.height - 84);
    win.setMenuBarVisibility(false);

    win.on('closed', () => {
      clearTimeout(win.__openingTimer);
      if (voiceWindow === win) {
        cancelRecording?.();
        voiceRequestController?.abort();
        voiceRequestController = null;
        voiceSessionTarget = null;
        voiceSessionForeground = null;
        voiceSessionPreview = false;
        voiceWindow = null;
      }
    });
    try {
      // Overlap model verification and startup with loading the recording UI.
      if (initial.configured) prepareVoice?.(getSettings()?.voiceLanguage || 'zh');
      await win.loadFile(path.join(appRoot, 'src', 'voice-input.html'));
      if (!win.isDestroyed()) {
        win.__loaded = true;
        if (stopPending) win.webContents.send('voice:stop');
        else if (win.__micReady) win.showInactive();
        else {
          // A slow device still needs a visible cancel control.
          win.__openingTimer=setTimeout(()=>{
            if (!win.isDestroyed() && !win.__micReady && !win.__stopping) win.showInactive();
          },350);
        }
      }
      return { ok: true };
    } catch (error) {
      if (win.isDestroyed()) return { ok: true };
      console.warn('语音窗口加载失败:', error.message);
      win.close();
      return { ok: false, error: '语音窗口加载失败，请重试' };
    }
  }

  function registerIpc() {
    windowIpc.handle('voice:open', event => {
      const caller = BrowserWindow.fromWebContents(event.sender);
      if (!caller || (caller !== getPanelWindow() && caller !== getMainWindow())) return { ok: false, error: '语音输入入口无效' };
      return openVoiceInput({ preview: caller === getMainWindow(), sender: event.sender });
    });
    windowIpc.handle('voice:ready',event=>{
      if (!isVoiceSender(event)) return;
      const win=voiceWindow;
      clearTimeout(win.__openingTimer);
      if (win.__loaded && !win.__stopping && !win.__micReady) win.showInactive();
      win.__micReady=true;
    });
    windowIpc.handle('voice:status', event => {
      if (!isVoiceSender(event)) return { ok: false, error: '语音窗口无效' };
      return voiceWindow.__toggle ? { ...voiceStatus(), toggle: true } : voiceStatus();
    });
    windowIpc.handle('voice:open-settings', event => {
      if (!isVoiceSender(event)) return { ok: false, error: '语音窗口无效' };
      const win = voiceWindow;
      win?.close();
      showSettings();
      return { ok: true };
    });
    windowIpc.handle('voice:prime', (event, payload) => {
      if (!isVoiceSender(event) || voiceRequestController) return false;
      return primeVoice?.(payload?.pcm,payload?.tail === true) ?? false;
    });
    windowIpc.handle('voice:transcribe', async (event, payload) => {
      if (!isVoiceSender(event)) return { ok: false, error: '语音窗口无效' };
      const win = voiceWindow;
      if (voiceRequestController) return { ok: false, error: '正在识别上一段录音' };
      const language = getSettings()?.voiceLanguage || 'zh';
      const target = voiceSessionTarget;
      const controller = voiceRequestController = new AbortController();
      try {
        const blocked = await requireTrial?.(event.sender, { checkOnly: true });
        if (blocked) return blocked;
        if (controller.signal.aborted || voiceWindow !== win) return { ok: false, cancelled: true };
        const result = await transcribe({ pcm: payload?.pcm, language, signal: controller.signal });
        if (controller.signal.aborted || voiceWindow !== win) return { ok: false, cancelled: true };
        if (!result.ok) return result;
        if (!result.text?.trim()) return { ok: false, error: '没有识别到语音' };
        if (require('./speech-guard').repetitive(result.text)) return {ok:false,error:'检测到重复噪声，请重试'};
        let outputText = result.text;
        let voiceActionMode = '';
        const intent = !voiceSessionPreview ? detectVoiceCommand(result.text) : { isCommand: false };
        if (intent.isCommand && (typeof runVoiceAi === 'function' || typeof runVoiceTranslate === 'function')) {
          try {
            let contextText = '';
            if (typeof captureSelectionText === 'function' && voiceSessionForeground) {
              contextText = String(await captureSelectionText(voiceSessionForeground, { signal: controller.signal }) || '').trim();
            }
            if (controller.signal.aborted || voiceWindow !== win) return { ok: false, cancelled: true };
            if (!contextText && typeof readClipboardText === 'function') {
              contextText = String(await readClipboardText() || '').trim();
            }
            if (controller.signal.aborted || voiceWindow !== win) return { ok: false, cancelled: true };
            const acted = await runVoiceAction({
              transcript: result.text,
              contextText,
              runAi: runVoiceAi,
              runTranslate: runVoiceTranslate,
              signal: controller.signal
            });
            if (controller.signal.aborted || voiceWindow !== win || acted?.cancelled) {
              return { ok: false, cancelled: true };
            }
            if (acted.handled) {
              if (acted.ok === false) return { ok: false, error: acted.error || '语音指令执行失败' };
              if (acted.text) {
                outputText = acted.text;
                voiceActionMode = acted.mode;
              }
            }
          } catch (error) {
            if (controller.signal.aborted || voiceWindow !== win) return { ok: false, cancelled: true };
            return { ok: false, error: error?.message || '语音指令执行失败' };
          }
        }
        if (controller.signal.aborted || voiceWindow !== win) return { ok: false, cancelled: true };
        await writeClipboardText(outputText);
        await requireTrial?.(event.sender);
        // Check the same foreground window and native focused control immediately
        // before sending Ctrl+V. Dictation never activates a window behind the user.
        if (!target?.focusHwnd || controller.signal.aborted || voiceWindow !== win) {
          return voiceActionMode ? { ok: true, pasted: false, voiceActionMode } : { ok: true, pasted: false };
        }
        // A clipboard manager may have replaced the text while quota was being saved.
        if (readClipboardText && await readClipboardText() !== outputText) {
          return { ok: true, pasted: false, ...(voiceActionMode ? { voiceActionMode } : {}) };
        }
        if (controller.signal.aborted || voiceWindow !== win) return { ok:false, cancelled:true };
        const pasted = await pasteTo(target, { stayInForeground: true });
        if (controller.signal.aborted || voiceWindow !== win) return { ok: false, cancelled: true };
        return voiceActionMode ? { ok: true, pasted: pasted.ok, voiceActionMode } : { ok: true, pasted: pasted.ok };
      } finally {
        if (voiceRequestController === controller) voiceRequestController = null;
      }
    });
    windowIpc.handle('voice:close', event => {
      if (!isVoiceSender(event)) return { ok: false };
      voiceWindow.close();
      return { ok: true };
    });
  }

  return {
    open: openVoiceInput,
    registerIpc,
    registerPreload: options => session.fromPartition(PARTITION).registerPreloadScript(options)
  };
}

module.exports = { createVoiceWindow };
