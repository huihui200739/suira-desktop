'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const canvas = $('rec-canvas');
  const ctx = canvas.getContext('2d');
  const stageCanvas = document.createElement('canvas');
  // Desktop pixels are opaque. Avoid recording a second VP9 alpha stream.
  const stageCtx = stageCanvas.getContext('2d', { alpha: false });
  const reviewVideo = $('rec-review-video');
  const gifScratch = document.createElement('canvas');
  const gifCtx = gifScratch.getContext('2d', { willReadFrequently: true });
  const gifFrameCanvas = document.createElement('canvas');
  const gifFrameCtx = gifFrameCanvas.getContext('2d');
  const StudioCam = window.SuiraStudioCamera;
  const camera = StudioCam ? StudioCam.createStudioCamera({ zoomFactor: 1.22, holdMs: 2500 }) : null;
  const sourceMetaMap = new Map();
  let activeSourceMeta = { kind: 'screen', bounds: null };

  let stream = null;
  let canvasStream = null;
  let video = null;
  let recorder = null;
  let chunks = [];
  const palette = window.SuiraGifPalette;
  let gifPixels;
  let gifFrames = [];
  const gifProfiles = {
    gif: { fps:25, width:640, height:480, name:'流畅' },
    'gif-fast': { fps:50, width:1280, height:800, name:'高清' },
    'gif-fast-small': { fps:50, width:448, height:312, name:'高帧小巧' },
    'gif-detail': { fps:20, width:960, height:720, name:'清晰' },
    'gif-small': { fps:10, width:448, height:336, name:'小巧' }
  };
  let gifMaxFrames = 0, zoomAnimating = false;
  let gifColors, gifPrevious, gifScratchBytes, gifStoredBytes = 0;
  let gifReadIndex = -1, gifReadPixels = null, sampledVideoFrame = -1;
  let nextFrameAt = 0;
  let rafId = 0;
  let reviewRafId = 0;
  let timerId = 0;
  let stopFallbackTimer = 0;
  let pendingVideoFinalize = null;
  let startedAt = 0;
  let lastFrameAt = 0;
  let profile='normal',captureFps=30;
  let activeFormat = 'webm';
  let activeMime = 'video/webm';
  let unsubHud = null;
  let stopping = false;
  let exporting = false;
  let sessionActive = false;
  let recordingLive = false;
  let recordingPaused = false;
  let pausedAt = 0;
  let pausedDurationMs = 0;
  let discardingRecording = false;
  let sessionId = 0;
  let hudSyncSeq = 0;

  // Post-record Studio Review state
  let reviewState = null;
  const rangeBindings = [];

  const phaseLabels = {
    idle: '', preparing: '准备录制', recording: '正在录制', paused: '已暂停', stopping: '正在整理'
  };

  function setRecordingPhase(phase) {
    $('rec-shell').dataset.phase = phase;
    const paused = phase === 'paused';
    const canControl = paused || phase === 'recording';
    $('rec-pause').disabled = phase === 'preparing' || phase === 'stopping';
    $('rec-stop').disabled = !canControl;
    $('rec-pause').textContent = paused ? '继续' : '暂停';
    $('rec-pause').setAttribute('aria-label', paused ? '继续录制' : '暂停录制');
    $('rec-pill-label').textContent = phaseLabels[phase];
    if (phase === 'stopping') clearInterval(timerId);
  }

  function setRecordingVisual(active) {
    setRecordingPhase(active ? 'recording' : 'idle');
    const shell = $('rec-shell');
    if (shell) shell.dataset.recording = active ? 'true' : 'false';
    const badge = $('rec-stage-badge');
    if (badge) {
      if (active) badge.textContent = '录制中 · REC';
      else if (shell?.dataset.stage === 'review') badge.textContent = '成片微调';
      else badge.textContent = '实时预览';
    }
  }

  function refreshGlassSelect(idOrEl) {
    const el = typeof idOrEl === 'string' ? $(idOrEl) : idOrEl;
    if (el) window.SuiraGlassSelect?.refresh?.(el);
  }

  function updateRadiusReadout() {
    const rad = parseReviewRadius();
    const out = $('rec-radius-val');
    if (out) out.textContent = `${rad}px`;
  }

  function syncRangeVisuals() {
    for (const b of rangeBindings) b.sync();
    updateRadiusReadout();
  }

  const MAX_GIF_RAW_BYTES = 64 * 1024 * 1024;
  const MAX_GIF_FRAMES = 240;

  const hud = {
    keys: [],
    displayBounds: { x: 0, y: 0, width: 1920, height: 1080 }
  };

  function setStatus(msg) {
    const status = $('rec-status');
    if (status) status.textContent = msg;
  }

  function elapsedRecordingMs(now = Date.now()) {
    if (!startedAt) return 0;
    return Math.max(0, (recordingPaused ? pausedAt : now) - startedAt - pausedDurationMs);
  }

  function updateRecordingTimer() {
    const value = formatTime(elapsedRecordingMs());
    for (const id of ['rec-timer', 'rec-pill-timer']) {
      const timer = $(id);
      if (timer && timer.textContent !== value) timer.textContent = value;
    }
  }

  function resetRecordingClock() {
    startedAt = 0;
    pausedAt = 0;
    pausedDurationMs = 0;
    recordingPaused = false;
    updateRecordingTimer();
  }

  async function setRecorderMode(mode) {
    const shell = $('rec-shell');
    if (shell) shell.dataset.stage = mode;
    if (mode === 'recording') setRecordingPhase('preparing');
    $('rec-stage').hidden = mode !== 'review';
    canvas.hidden = mode !== 'review';
    $('rec-live-controls').hidden = mode !== 'setup';
    $('rec-recording-controls').hidden = mode !== 'recording';
    $('rec-studio-review').hidden = mode !== 'review';
    try {
      const result = await window.suira?.recorder?.setMode?.(mode, {
        sourceBounds: activeSourceMeta?.bounds || null,
        hideIcons: mode === 'recording' && Boolean($('rec-hide-icons')?.checked)
      });
      if (mode === 'recording' && result?.error) throw Error(result.error);
      return result?.ok !== false;
    } catch (error) {
      if (mode === 'recording') throw error;
      return false;
    }
  }

  function formatTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function parseFiniteNumber(val, fallback) {
    if (val === null || val === undefined || typeof val === 'boolean') return fallback;
    if (typeof val === 'string' && val.trim() === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function formatSec(sec) {
    const s = Math.max(0, parseFiniteNumber(sec, 0));
    const m = Math.floor(s / 60);
    const rem = (s % 60).toFixed(2).padStart(5, '0');
    return `${String(m).padStart(2, '0')}:${rem}`;
  }

  function roundedRectPath(c, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    c.beginPath();
    c.moveTo(x + rr, y);
    c.arcTo(x + w, y, x + w, y + h, rr);
    c.arcTo(x + w, y + h, x, y + h, rr);
    c.arcTo(x, y + h, x, y, rr);
    c.arcTo(x, y, x + w, y, rr);
    c.closePath();
  }

  function bytesToBase64(bytes) {
    if (Uint8Array.prototype.toBase64) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).toBase64();
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }

  function resolveBgColors(presetKey) {
    if (presetKey === 'none') return { a: '', b: '', none: true };
    const styles = getComputedStyle(document.documentElement);
    const preset = StudioCam?.STUDIO_BACKGROUNDS?.[presetKey];
    const read = (tok, fallback) => (tok ? styles.getPropertyValue(tok).trim() : '') || styles.getPropertyValue(fallback).trim();
    if (preset && preset.tokenA && preset.tokenB) {
      return {
        a: read(preset.tokenA, '--paper-soft'),
        b: read(preset.tokenB, '--line-strong'),
        none: false
      };
    }
    return {
      a: read('--accent-3', '--paper-soft'),
      b: read('--accent-6', '--line-strong'),
      none: false
    };
  }

  function parseReviewRadius() {
    const raw = $('rec-review-radius')?.value;
    const n = raw === '' || raw == null ? 16 : Number(raw);
    return Number.isFinite(n) ? Math.max(0, Math.min(36, n)) : 16;
  }

  async function syncHudTelemetry() {
    const seq = ++hudSyncSeq;
    const mySession = sessionId;
    const isWindowSource = activeSourceMeta?.kind === 'window';
    const wantKeyHud = Boolean($('rec-key-hud')?.checked);
    const wantClicks = !isWindowSource && Boolean($('rec-cursor-zoom')?.checked);
    if (!wantKeyHud) hud.keys = [];
    if (!sessionActive) return;
    if (!wantKeyHud && !wantClicks) {
      if (unsubHud) { try { unsubHud(); } catch {} unsubHud = null; }
      await window.suira?.recorder?.stopHud?.().catch?.(() => {});
      return;
    }
    if (!unsubHud && window.suira?.recorder?.onHudEvent) {
      unsubHud = window.suira.recorder.onHudEvent(handleHudEvent);
    }
    await window.suira?.recorder?.startHud?.({
      keyHud: wantKeyHud,
      clickZoom: wantClicks,
      cursorFollow: wantClicks,
      sourceKind: activeSourceMeta?.kind || 'screen',
      sourceBounds: activeSourceMeta?.bounds || null
    }).catch?.(() => {});
    if (seq !== hudSyncSeq || mySession !== sessionId || !sessionActive) {
      if (!sessionActive) await window.suira?.recorder?.stopHud?.().catch?.(() => {});
    }
  }

  function clearStopFallbackTimer() {
    if (stopFallbackTimer) {
      clearTimeout(stopFallbackTimer);
      stopFallbackTimer = 0;
    }
  }

  let mic=null;
  async function startCaptions(session) {
    const source=await navigator.mediaDevices.getUserMedia({video:false,audio:{
      channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:false
    }});
    if (session!==sessionId || !sessionActive) {source.getTracks().forEach(t=>t.stop());return;}
    const capture=mic={source,chunks:[],length:0};
    const context=capture.context=new AudioContext();
    await context.resume();
    if (mic!==capture) return;
    const node=capture.node=context.createScriptProcessor(2048,1,1);
    const converter=window.SuiraPcm.create(16000);
    node.onaudioprocess=event=>{
      if (!recordingLive || recordingPaused || stopping || mic!==capture) return;
      const data=converter.process(event.inputBuffer.getChannelData(0),context.sampleRate,600*16000-capture.length);
      if (data.length) {capture.chunks.push(data);capture.length+=data.length;}
      if (capture.length>=600*16000) stopRecording();
    };
    context.createMediaStreamSource(source).connect(node);
    const mute=context.createGain();
    mute.gain.value=0;
    node.connect(mute).connect(context.destination);
  }
  function endCaptions(keep=false) {
    if (!mic) return null;
    const capture=mic;
    mic=null;
    capture.source.getTracks().forEach(t=>t.stop());
    if (capture.node) {capture.node.onaudioprocess=null;capture.node.disconnect();}
    void capture.context?.close();
    const speech=keep ? new Int16Array(capture.length) : null;
    let offset=0;
    for (const block of capture.chunks) {
      speech?.set(block,offset);
      offset+=block.length;
      block.fill(0);
    }
    return speech;
  }

  function cleanupStreams() {
    endCaptions();
    clearStopFallbackTimer();
    sessionActive = false;
    recordingLive = false;
    recordingPaused = false;
    pausedAt = 0;
    setRecordingVisual(false);
    hudSyncSeq += 1;
    stopCaptureLoop();
    gifMaxFrames = 0;
    if (unsubHud) { try { unsubHud(); } catch {} unsubHud = null; }
    window.suira?.recorder?.stopHud?.().catch?.(() => {});
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    canvasStream?.getTracks().forEach(t => t.stop());
    canvasStream = null;
    if (video) {
      video.srcObject = null;
      video = null;
    }
  }

  function resetGifBuffers() {
    gifFrames = [];
    zoomAnimating = false;
    gifPixels = null;
    gifColors = gifPrevious = gifScratchBytes = gifReadPixels = null;
    gifReadIndex = -1;
    sampledVideoFrame = -1;
    gifStoredBytes = 0;
  }

  function clearReviewState() {
    reviewState?.speech?.fill(0);
    cancelAnimationFrame(reviewRafId);
    resetRecordingClock();
    reviewRafId = 0;
    if (reviewVideo) {
      reviewVideo.pause();
      reviewVideo.removeAttribute('src');
      reviewVideo.load();
      reviewVideo.hidden = true;
    }
    if (reviewState?.objectUrl) {
      try { URL.revokeObjectURL(reviewState.objectUrl); } catch {}
    }
    reviewState = null;
    resetGifBuffers();
    $('rec-studio-review').hidden = true;
    $('rec-live-controls').hidden = false;
    $('rec-recording-controls').hidden = true;
    $('rec-stage').hidden = true;
    $('rec-shell').dataset.stage = 'setup';
    setRecordingVisual(false);
    canvas.hidden = true;
    $('rec-start').disabled = false;
    stopping = false;
    discardingRecording = false;
  }

  function finishReturnToSetup(statusText) {
    sessionId += 1;
    clearStopFallbackTimer();
    pendingVideoFinalize = null;
    discardingRecording = false;
    stopping = false;
    chunks = [];
    resetGifBuffers();
    recorder = null;
    cleanupStreams();
    resetRecordingClock();
    $('rec-recording-controls').hidden = true;
    $('rec-live-controls').hidden = false;
    $('rec-stage').hidden = true;
    canvas.hidden = true;
    $('rec-shell').dataset.stage = 'setup';
    $('rec-start').disabled = false;
    void setRecorderMode('setup');
    if (statusText) setStatus(statusText);
  }

  function handleHudEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    const now = performance.now();
    if (ev.bounds && ev.bounds.width > 0 && ev.bounds.height > 0) {
      hud.displayBounds = ev.bounds;
    }
    const b = hud.displayBounds;
    if (ev.type === 'move') {
      const nx = Math.max(0.01, Math.min(0.99, (ev.x - b.x) / Math.max(1, b.width)));
      const ny = Math.max(0.01, Math.min(0.99, (ev.y - b.y) / Math.max(1, b.height)));
      camera?.onMove(nx, ny, now);
    } else if (ev.type === 'click') {
      const nx = Math.max(0.04, Math.min(0.96, (ev.x - b.x) / Math.max(1, b.width)));
      const ny = Math.max(0.04, Math.min(0.96, (ev.y - b.y) / Math.max(1, b.height)));
      camera?.setZoomFactor(Number($('rec-zoom-level')?.value) || 1.22);
      zoomAnimating = Boolean(camera && $('rec-cursor-zoom')?.checked);
      camera?.onClick(nx, ny, now, { autoZoom: zoomAnimating });
    } else if (ev.type === 'key' && ev.label) {
      if (!$('rec-key-hud')?.checked) return;
      hud.keys.push({ label: String(ev.label).slice(0, 28), start: now, duration: 1650 });
      if (hud.keys.length > 3) hud.keys.shift();
    }
  }

  function paintCompositeFrame(targetCtx, sourceMedia, { w, h, bgKey, beautify, radius, shadowOn, zoomOn, keyHudOn, now }) {
    if (!beautify && !keyHudOn && bgKey==='none') {
      const vw=sourceMedia.videoWidth || sourceMedia.width || w;
      const vh=sourceMedia.videoHeight || sourceMedia.height || h;
      const crop=zoomOn && camera ? camera.computeCrop(vw,vh) : {sx:0,sy:0,sw:vw,sh:vh};
      targetCtx.drawImage(sourceMedia,crop.sx,crop.sy,crop.sw,crop.sh,0,0,w,h);
      return;
    }
    const styles = getComputedStyle(document.documentElement);
    const hudBg = styles.getPropertyValue('--paper-raised').trim() || styles.getPropertyValue('--paper').trim();
    const hudInk = styles.getPropertyValue('--ink').trim();
    const hudLine = styles.getPropertyValue('--line-strong').trim();
    const vw = sourceMedia.videoWidth || sourceMedia.width || w;
    const vh = sourceMedia.videoHeight || sourceMedia.height || h;
    const crop = (zoomOn && camera) ? camera.computeCrop(vw, vh) : { sx: 0, sy: 0, sw: vw, sh: vh };
    window.paintRecordingFrame(targetCtx, w, h, frameColors(bgKey, shadowOn), radius,
      (x, y, dw, dh) => targetCtx.drawImage(sourceMedia, crop.sx, crop.sy, crop.sw, crop.sh, x, y, dw, dh));

    // Floating Keystroke HUD pill
    if (keyHudOn && hud.keys.length) {
      hud.keys = hud.keys.filter(k => now - k.start < k.duration);
      if (hud.keys.length) {
        const latest = hud.keys[hud.keys.length - 1];
        const age = (now - latest.start) / latest.duration;
        const alpha = age > 0.75 ? Math.max(0, (1 - age) / 0.25) : 1;
        const label = hud.keys.map(k => k.label).join('   ');
        targetCtx.save();
        targetCtx.globalAlpha = alpha * 0.94;
        targetCtx.font = '600 18px system-ui, -apple-system, sans-serif';
        const metrics = targetCtx.measureText(label);
        const pillW = Math.min(w - 64, metrics.width + 36);
        const pillH = 38;
        const px = (w - pillW) / 2;
        const py = h - pad - pillH - 18;
        roundedRectPath(targetCtx, px, py, pillW, pillH, 19);
        targetCtx.fillStyle = hudBg;
        targetCtx.fill();
        targetCtx.strokeStyle = hudLine;
        targetCtx.lineWidth = 1.5;
        targetCtx.stroke();
        targetCtx.fillStyle = hudInk;
        targetCtx.textAlign = 'center';
        targetCtx.textBaseline = 'middle';
        targetCtx.fillText(label, w / 2, py + pillH / 2 + 1);
        targetCtx.restore();
      }
    }
  }

  function stopCaptureLoop() {
    cancelAnimationFrame(rafId);
    rafId = 0;
    clearInterval(timerId);
    timerId = 0;
  }

  function drawFrame() {
    if (recordingPaused) return;
    if (!video || video.readyState < 2) {
      rafId = requestAnimationFrame(drawFrame);
      return;
    }
    const now = performance.now();
    if (now + 1 < nextFrameAt) {
      rafId=requestAnimationFrame(drawFrame);
      return;
    }
    const dtSec = lastFrameAt ? (now - lastFrameAt) / 1000 : 0.016;
    const interval = 1000 / captureFps;
    // Give a late desktop frame one sampling interval to arrive. While the
    // desktop is still, reuse the previous pixels without re-reading the GPU.
    if (gifScratchBytes && recordingLive && video.getVideoPlaybackQuality) {
      const frame = video.getVideoPlaybackQuality().totalVideoFrames;
      if (gifPrevious && nextFrameAt && !hud.keys.length && !zoomAnimating && frame>0 && frame===sampledVideoFrame) {
        if (now >= nextFrameAt+interval) {
          gifFrames.push(new Uint8Array(1));
          gifStoredBytes++;
          nextFrameAt += interval;
          if (gifFrames.length>=gifMaxFrames) { stopRecording(); return; }
        }
        rafId=requestAnimationFrame(drawFrame);
        return;
      }
      sampledVideoFrame = frame;
    }
    // Preserve elapsed time through dropped callbacks instead of speeding up
    // the remaining frames. The resume path resets the clock after a pause.
    if (gifPrevious && gifScratchBytes && nextFrameAt) {
      while (nextFrameAt+interval<=now && gifFrames.length<gifMaxFrames) {
        gifFrames.push(new Uint8Array(1));
        gifStoredBytes++;
        nextFrameAt+=interval;
      }
      if (gifFrames.length>=gifMaxFrames) { stopRecording(); return; }
    }
    nextFrameAt = (!nextFrameAt || now - nextFrameAt >= interval ? now : nextFrameAt) + interval;
    lastFrameAt = now;
    const isWindowSource = activeSourceMeta?.kind === 'window';
    const zoomOn = !isWindowSource && Boolean($('rec-cursor-zoom')?.checked);
    zoomAnimating = Boolean(camera && zoomOn && camera.step(dtSec, now, { autoZoom: true })?.zoom > 1.0001);
    // Scale the original video once. Avoid reading back an intermediate 1080p canvas.
    const gif = gifMaxFrames && recordingLive;
    const target = gif ? gifScratch : stageCanvas;
    paintCompositeFrame(gif ? gifCtx : stageCtx, video, {
      w: target.width,
      h: target.height,
      bgKey: 'none',
      beautify: false,
      radius: 0,
      shadowOn: false,
      zoomOn,
      keyHudOn: Boolean($('rec-key-hud')?.checked),
      now
    });
    if (gif) {
      const rgba = gifCtx.getImageData(0, 0, gifScratch.width, gifScratch.height).data;
      gifColors ||= palette.desktopPalette(rgba);
      const pixels = gifColors.quantize(rgba);
      const packet = gifScratchBytes ? palette.packChanges(gifPrevious,pixels,gifScratchBytes) : pixels;
      if (gifStoredBytes + packet.length + (gifScratchBytes ? gifMaxFrames-gifFrames.length : 0) > MAX_GIF_RAW_BYTES) {
        stopRecording();
        setStatus('已达到 GIF 容量上限，可裁剪并导出。较长录制建议使用视频格式');
        return;
      }
      gifStoredBytes += packet.length;
      gifPrevious = pixels;
      gifFrames.push(packet);
      if (gifFrames.length >= gifMaxFrames) { stopRecording(); return; }
    }
    rafId = requestAnimationFrame(drawFrame);
    if (canvas.hidden) return;
    // 2. Preview single-layer Studio card onto visible stage canvas
    const liveBg = $('rec-beautify')?.checked ? ($('rec-bg-preset')?.value || 'mist') : 'none';
    paintCompositeFrame(ctx, target, {
      w: canvas.width,
      h: canvas.height,
      bgKey: liveBg,
      beautify: liveBg !== 'none',
      radius: 16,
      shadowOn: Boolean($('rec-cursor-ripple')?.checked),
      zoomOn: false,
      keyHudOn: false,
      now
    });
  }

  /* ---------- Post-Record Studio Review & Trim ---------- */

  function stopReviewLoop() {
    cancelAnimationFrame(reviewRafId);
    reviewRafId = 0;
  }

  // Rebuild from the nearest preceding full frame on a seek or a trim.
  // Sequential preview and export only apply the changes since the last frame.
  function readGifFrame(packet) {
    if (!reviewState.changes) return packet;
    const {frames,width,height} = reviewState;
    const index = frames.indexOf(packet);
    if (!gifReadPixels) gifReadPixels = new Uint8Array(width*height);
    if (index<gifReadIndex || gifReadIndex<0) {
      let start=index;
      while(start>0 && frames[start].length!==gifReadPixels.length) start--;
      gifReadIndex=start-1;
    }
    while (gifReadIndex<index) palette.applyChanges(gifReadPixels,frames[++gifReadIndex]);
    return gifReadPixels;
  }

  function decodeGifFrameToCanvas(packet, width, height) {
    const indices=readGifFrame(packet);
    if (gifFrameCanvas.width !== width || gifFrameCanvas.height !== height) {
      gifFrameCanvas.width = width;
      gifFrameCanvas.height = height;
    }
    if (gifPixels?.width !== width || gifPixels.height !== height) gifPixels = gifFrameCtx.createImageData(width, height);
    palette.expand(indices, gifPixels.data, gifColors.table);
    gifFrameCtx.putImageData(gifPixels, 0, 0);
    return gifFrameCanvas;
  }

  function paintCurrentReviewFrame() {
    if (!reviewState) return;
    const bgKey = $('rec-review-bg')?.value || 'none';
    const radius = parseReviewRadius();
    if (reviewState.kind === 'gif') {
      const sliced = StudioCam.sliceGifFramesForTrim(reviewState.frames, reviewState.fps, reviewState.trimStart, reviewState.trimEnd);
      if (!sliced.length) return;
      const idx = Math.max(0, Math.min(sliced.length - 1, reviewState.frameIdx || 0));
      const frameSrc = decodeGifFrameToCanvas(sliced[idx], reviewState.width, reviewState.height);
      paintCompositeFrame(ctx, frameSrc, {
        w: canvas.width,
        h: canvas.height,
        bgKey,
        beautify: bgKey !== 'none',
        radius,
        shadowOn: true,
        zoomOn: false,
        keyHudOn: false,
        now: performance.now()
      });
      return;
    }
    if (reviewVideo.readyState >= 2) {
      paintCompositeFrame(ctx, reviewVideo, {
        w: canvas.width,
        h: canvas.height,
        bgKey,
        beautify: bgKey !== 'none',
        radius,
        shadowOn: true,
        zoomOn: false,
        keyHudOn: false,
        now: performance.now()
      });
    }
  }

  function startReviewLoop() {
    stopReviewLoop();
    if (!reviewState || exporting) return;
    if (reviewState.paused) {
      if (reviewState.kind === 'video') reviewVideo.pause();
      paintCurrentReviewFrame();
      return;
    }
    if (reviewState.kind === 'gif') {
      let lastTick = performance.now();
      const renderGifPreview = (now) => {
        if (!reviewState || reviewState.kind !== 'gif' || exporting) return;
        const advance = Math.floor((now - lastTick) * reviewState.fps / 1000);
        if (advance > 0) {
          lastTick += advance * 1000 / reviewState.fps;
          const sliced = StudioCam.sliceGifFramesForTrim(reviewState.frames, reviewState.fps, reviewState.trimStart, reviewState.trimEnd);
          if (sliced.length) {
            reviewState.frameIdx = ((reviewState.frameIdx || 0) + advance) % sliced.length;
            paintCurrentReviewFrame();
          }
        }
        reviewRafId = requestAnimationFrame(renderGifPreview);
      };
      paintCurrentReviewFrame();
      reviewRafId = requestAnimationFrame(renderGifPreview);
      return;
    }
    reviewVideo.play().catch(() => {});
    const renderVideoReview = () => {
      if (!reviewState || reviewState.kind !== 'video' || exporting) return;
      if (reviewVideo.readyState >= 2) {
        if (reviewVideo.currentTime < reviewState.trimStart || reviewVideo.currentTime >= reviewState.trimEnd) {
          reviewVideo.currentTime = reviewState.trimStart;
        }
        paintCurrentReviewFrame();
      }
      reviewRafId = requestAnimationFrame(renderVideoReview);
    };
    reviewRafId = requestAnimationFrame(renderVideoReview);
  }

  function normalizeTrimFallback(durationSec, startSec, endSec, minSpanSec = 0.3, activeHandle) {
    const dur = Math.round(Math.max(0, parseFiniteNumber(durationSec, 0)) * 100) / 100;
    if (dur <= 0) return { start: 0, end: 0, span: 0 };
    const spanMin = Math.min(dur, Math.max(0, parseFiniteNumber(minSpanSec, 0.3)));
    const rawStart = parseFiniteNumber(startSec, 0);
    const rawEnd = parseFiniteNumber(endSec, dur);
    let start;
    let end;
    if (activeHandle === 'start') {
      end = Math.max(spanMin, Math.min(dur, rawEnd));
      start = Math.max(0, Math.min(Math.max(0, end - spanMin), rawStart));
    } else {
      start = Math.max(0, Math.min(Math.max(0, dur - spanMin), rawStart));
      end = Math.max(Math.min(dur, start + spanMin), Math.min(dur, rawEnd));
    }
    start = Math.round(start * 100) / 100;
    end = Math.round(end * 100) / 100;
    return { start, end, span: Math.max(0, Math.round((end - start) * 100) / 100) };
  }

  function syncTrimUi(activeHandle) {
    if (!reviewState) return;
    const handle = activeHandle === 'start' || activeHandle === 'end' ? activeHandle : undefined;
    const startInput = $('rec-trim-start');
    const endInput = $('rec-trim-end');
    const dur = reviewState.durationSec;
    const rawStart = handle === 'end' ? reviewState.trimStart : startInput.value;
    const rawEnd = handle === 'start' ? reviewState.trimEnd : endInput.value;
    const range = StudioCam
      ? StudioCam.normalizeTrimRange(dur, rawStart, rawEnd, 0.3, { activeHandle: handle })
      : normalizeTrimFallback(dur, rawStart, rawEnd, 0.3, handle);
    reviewState.trimStart = range.start;
    reviewState.trimEnd = range.end;
    startInput.value = range.start.toFixed(2);
    endInput.value = range.end.toFixed(2);
    syncRangeVisuals();
    const spanBar = $('rec-trim-span');
    if (spanBar && dur > 0) {
      const leftPct = Math.max(0, Math.min(100, (range.start / dur) * 100));
      const widthPct = Math.max(0, Math.min(100 - leftPct, (range.span / dur) * 100));
      spanBar.style.left = `${Number(leftPct.toFixed(2))}%`;
      spanBar.style.width = `${Number(widthPct.toFixed(2))}%`;
    }
    $('rec-trim-readout').textContent = `${formatSec(range.start)} – ${formatSec(range.end)} · 共 ${range.span.toFixed(2)}s`;
    if (reviewState.kind === 'video' && reviewState.paused && reviewVideo.readyState >= 1) {
      reviewVideo.currentTime = range.start;
      reviewVideo.addEventListener('seeked', () => paintCurrentReviewFrame(), { once: true });
    } else if (reviewState.paused) {
      paintCurrentReviewFrame();
    }
  }

  function enterReviewMode(state) {
    const dur = Math.round(Math.max(state.kind === 'gif' ? 1 / state.fps : 0.3, parseFiniteNumber(state.durationSec, 1)) * 100) / 100;
    reviewState = { ...state, durationSec: dur, trimStart: 0, trimEnd: dur, frameIdx: 0 };
    $('rec-shell').dataset.stage = 'review';
    $('rec-stage').hidden = false;
    canvas.hidden = false;
    $('rec-recording-controls').hidden = true;
    setRecordingVisual(false);
    $('rec-live-controls').hidden = true;
    $('rec-studio-review').hidden = false;
    void setRecorderMode('review');
    const fmtSel = $('rec-review-format');
    if (fmtSel) {
      Array.from(fmtSel.options).forEach(opt => {
        opt.disabled = state.kind === 'gif' && opt.value !== 'gif';
      });
      fmtSel.value = state.kind === 'gif' ? 'gif' : (state.defaultFormat || activeFormat || 'webm');
      refreshGlassSelect(fmtSel);
    }
    $('rec-review-bg').value = state.initialBgKey || 'none';
    refreshGlassSelect('rec-review-bg');
    $('rec-review-radius').value = '16';
    syncRangeVisuals();
    $('rec-play-toggle').textContent = '暂停';

    const startInput = $('rec-trim-start');
    const endInput = $('rec-trim-end');
    startInput.min = '0';
    startInput.max = dur.toFixed(2);
    startInput.step = '0.01';
    startInput.value = '0';
    endInput.min = '0';
    endInput.max = dur.toFixed(2);
    endInput.step = '0.01';
    endInput.value = dur.toFixed(2);
    syncTrimUi();

    if (state.kind === 'gif') {
      reviewVideo.hidden = true;
      canvas.hidden = false;
      canvas.width = state.width;
      canvas.height = state.height;
      startReviewLoop();
      setStatus(`录制完成（${state.frames.length} 帧 GIF），可拖拽起止滑块并微调背景圆角后导出`);
      return;
    }

    // Video review: play trimmed loop cleanly onto composite stage canvas
    reviewVideo.hidden = true;
    canvas.hidden = false;
    reviewVideo.src = state.objectUrl;
    reviewVideo.muted = true;
    reviewVideo.currentTime = 0;
    reviewVideo.addEventListener('loadeddata', () => paintCurrentReviewFrame(), { once: true });
    startReviewLoop();
    setStatus('录制完成 · 进入成片微调页，可裁剪起止时间、微调背景与圆角后导出');
  }

  async function sampleTrimmedGifFromVideo(startSec, endSec, bgKey, radius) {
    const scale = Math.min(1, 640 / canvas.width, 480 / canvas.height);
    gifScratch.width = Math.max(16, Math.round(canvas.width * scale));
    gifScratch.height = Math.max(16, Math.round(canvas.height * scale));
    const frameBytes = gifScratch.width * gifScratch.height * 4;
    const maxFrames = Math.min(MAX_GIF_FRAMES, Math.max(1, Math.floor(MAX_GIF_RAW_BYTES / frameBytes)));
    const fps = 10;
    const duration = Math.max(0.2, endSec - startSec);
    const totalFrames = Math.min(maxFrames, Math.max(2, Math.round(duration * fps)));
    const outFrames = [];
    reviewVideo.pause();
    for (let i = 0; i < totalFrames; i += 1) {
      const targetTime = Math.min(endSec, startSec + (i / fps));
      await new Promise((resolve) => {
        const onSeeked = () => resolve();
        reviewVideo.addEventListener('seeked', onSeeked, { once: true });
        reviewVideo.currentTime = targetTime;
        setTimeout(resolve, 250);
      });
      paintCompositeFrame(ctx, reviewVideo, {
        w: canvas.width,
        h: canvas.height,
        bgKey,
        beautify: bgKey !== 'none',
        radius,
        shadowOn: true,
        zoomOn: false,
        keyHudOn: false,
        now: performance.now()
      });
      gifCtx.drawImage(canvas, 0, 0, gifScratch.width, gifScratch.height);
      const data = gifCtx.getImageData(0, 0, gifScratch.width, gifScratch.height).data;
      outFrames.push(bytesToBase64(data));
      setStatus(`正在提取 GIF 帧 (${i + 1}/${totalFrames})…`);
    }
    return { width: gifScratch.width, height: gifScratch.height, delayCs: 10, framesBase64: outFrames };
  }

  function frameColors(bgKey, shadowOn) {
    const bg = resolveBgColors(bgKey);
    if (bg.none) return null;
    const styles = getComputedStyle(document.documentElement);
    const shadow = styles.getPropertyValue('--shadow-color').trim() || styles.getPropertyValue('--slate-12').trim();
    return [bg.a, bg.b, shadowOn ? shadow : ''];
  }

  window.suira.recorder.onProgress?.(percent => {
    if (exporting) setStatus(percent === 'subtitles' ? '视频已保存，正在生成讲解字幕…' : '正在合成视频 · ' + percent + '%');
  });

  async function exportFromReview() {
    if (!reviewState || exporting) return;
    exporting = true;
    stopReviewLoop();
    reviewVideo.pause();
    $('rec-studio-review').inert = true;
    $('rec-export').disabled = true;
    $('rec-discard').disabled = true;
    const targetFormat = $('rec-review-format')?.value || 'webm';
    const bgKey = $('rec-review-bg')?.value || 'none';
    const radius = parseReviewRadius();
    try {
      if (reviewState.kind === 'gif') {
        const sliced = StudioCam.sliceGifFramesForTrim(reviewState.frames, reviewState.fps, reviewState.trimStart, reviewState.trimEnd);
        gifScratch.width = reviewState.width;
        gifScratch.height = reviewState.height;
        const styledFrames = [];
        let styledPrevious, totalBytes=0;
        const append = packet => {
          totalBytes+=packet.length;
          if (totalBytes>MAX_GIF_RAW_BYTES) throw Error('美化后的 GIF 超出容量上限，请缩短片段或关闭背景');
          styledFrames.push(bytesToBase64(packet));
        };
        for (let i = 0; i < sliced.length; i += 1) {
          if (i && i % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0));
          if (bgKey === 'none') {
            // A trimmed clip must never depend on pixels before the cut.
            append(i===0 ? readGifFrame(sliced[i]) : sliced[i]);
            continue;
          }
          const frameSrc = decodeGifFrameToCanvas(sliced[i], reviewState.width, reviewState.height);
          paintCompositeFrame(gifCtx, frameSrc, {
            w: gifScratch.width,
            h: gifScratch.height,
            bgKey,
            beautify: bgKey !== 'none',
            radius,
            shadowOn: true,
            zoomOn: false,
            keyHudOn: false,
            now: performance.now()
          });
          const data = gifCtx.getImageData(0, 0, gifScratch.width, gifScratch.height).data;
          const pixels=gifColors.quantize(data);
          append(reviewState.changes ? palette.packChanges(styledPrevious,pixels,gifScratchBytes) : pixels);
          styledPrevious=pixels;
        }
        setStatus(`正在编码 ${styledFrames.length} 帧 GIF 动图…`);
        const saved = await window.suira.recorder.save({
          format: 'gif',
          gif: { width: gifScratch.width, height: gifScratch.height, delayCs: 100 / reviewState.fps, indexed:true,
            changes:reviewState.changes, paletteBase64:bytesToBase64(gifColors.table), framesBase64: styledFrames }
        });
        if (saved?.ok) {
          setStatus(`已保存并加入浮引岛：${saved.name}`);
          clearReviewState();
          void setRecorderMode('setup');
        } else {
          setStatus(saved?.canceled ? '已取消保存，可继续微调' : ('保存失败：' + (saved?.error || '')));
        }
        return;
      }

      if (targetFormat === 'gif') {
        const gifPayload = await sampleTrimmedGifFromVideo(reviewState.trimStart, reviewState.trimEnd, bgKey, radius);
        setStatus(`正在编码 ${gifPayload.framesBase64.length} 帧 GIF 动图…`);
        const saved = await window.suira.recorder.save({ format: 'gif', gif: gifPayload });
        if (saved?.ok) {
          setStatus(`已保存并加入浮引岛：${saved.name}`);
          clearReviewState();
          void setRecorderMode('setup');
        } else {
          setStatus(saved?.canceled ? '已取消保存，可继续微调' : ('保存失败：' + (saved?.error || '')));
        }
        return;
      }

      const trimUntouched = reviewState.trimStart <= 0.005 && Math.abs(reviewState.trimEnd - reviewState.durationSec) <= 0.005;
      const direct = trimUntouched && bgKey === 'none' && targetFormat === reviewState.sourceFormat;
      setStatus(direct ? '正在保存原片…' : '正在合成视频 · 0%');
      const payload = {
        bytes: await reviewState.blob.arrayBuffer(),
        format: targetFormat,
        sourceFormat: reviewState.sourceFormat,
        advanced: reviewState.advanced,
        edit: direct ? null : {
          start: reviewState.trimStart, end: reviewState.trimEnd,
          colors: frameColors(bgKey, true), radius
        }
      };
      if (reviewState.speech) {
        payload.speech = reviewState.speech.slice(Math.round(reviewState.trimStart * 16000), Math.round(reviewState.trimEnd * 16000)).buffer;
      }
      const saved = await window.suira.recorder.save(payload);
      if (saved?.ok) {
        setStatus(saved.subtitle || `已保存并加入浮引岛：${saved.name}`);
        clearReviewState();
        void setRecorderMode('setup');
      } else {
        setStatus(saved?.canceled ? '已取消保存，可继续微调' : ('保存失败：' + (saved?.error || '')));
      }
    } catch (error) {
      setStatus('导出失败：' + (error?.message || '未知错误'));
    } finally {
      exporting = false;
      $('rec-studio-review').inert = false;
      $('rec-export').disabled = false;
      $('rec-discard').disabled = false;
      if (reviewState) startReviewLoop();
    }
  }

  async function chooseDirectory(pick = false) {
    try {
      const result = await window.suira.recorder.directory?.(pick);
      if (result?.path) {
        const folder = result.path.split(/[\\/]/).filter(Boolean).at(-1);
        $('rec-path').textContent = folder && !folder.endsWith(':') ? folder : result.path;
        $('rec-directory').setAttribute('aria-label', '更改录屏保存位置，当前为 ' + result.path);
        $('rec-directory').title = result.path;
      }
    } catch { setStatus('保存位置不可用，请重新选择'); }
  }
  $('rec-directory')?.addEventListener('click', () => chooseDirectory(true));
  $('rec-review-directory')?.addEventListener('click', () => chooseDirectory(true));

  async function loadSources(screensOnly = false) {
    const btn = $('rec-refresh');
    if (btn) {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
    }
    if (!screensOnly) setStatus('正在查找可录制的屏幕和窗口…');
    try {
      const res = await window.suira.recorder.sources(screensOnly);
      const list = Array.isArray(res) ? res : (res?.sources || []);
      sourceMetaMap.clear();
      for (const s of list) {
        sourceMetaMap.set(s.id, {
          kind: s.kind || (String(s.id || '').startsWith('screen:') ? 'screen' : 'window'),
          bounds: s.bounds || null
        });
      }
      const sel = $('rec-source');
      const prevId = sel.value;
      const ordered = [...list].sort((a, b) => {
        const ak = a.kind || (String(a.id || '').startsWith('screen:') ? 'screen' : 'window');
        const bk = b.kind || (String(b.id || '').startsWith('screen:') ? 'screen' : 'window');
        if (ak !== bk) return ak === 'screen' ? -1 : 1;
        return ak === 'screen' ? Number(Boolean(b.primary)) - Number(Boolean(a.primary)) : 0;
      });
      sel.replaceChildren(...ordered.map(s => new Option(s.name, s.id)));
      if (prevId && ordered.some(s => s.id === prevId)) sel.value = prevId;
      refreshGlassSelect(sel);
      if (!Array.isArray(res) && res?.ok === false) {
        const detail = res.error ? `${res.error}，` : '';
        setStatus(`无法读取录制来源。${detail}请点击「选择录制来源」重试`);
      } else if (!list.length) {
        setStatus('未找到可录制的屏幕或窗口，请点击「选择录制来源」重试');
      } else {
        if (!screensOnly && !countdown && !sessionActive && !reviewState) sel.click();
        setStatus(screensOnly ? '默认录制屏幕，也可以选择单个窗口' : '请选择要录制的屏幕或窗口');
      }
    } catch (error) {
      const detail = error?.message ? `${error.message}，` : '';
      setStatus(`无法读取录制来源。${detail}请点击「选择录制来源」重试`);
    } finally {
      if (btn) {
        btn.setAttribute('aria-busy', 'false');
        btn.disabled = Boolean(countdown);
      }
    }
  }

  function pickMime(format) {
    if (format === 'mp4') {
      if (MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42E01E')) return 'video/mp4;codecs=avc1.42E01E';
      if (MediaRecorder.isTypeSupported('video/mp4')) return 'video/mp4';
    }
    if (MediaRecorder.isTypeSupported('video/webm;codecs=vp9')) return 'video/webm;codecs=vp9';
    return 'video/webm';
  }

  async function startRecording() {
    const sourceId = $('rec-source').value;
    if (!sourceId) { setStatus('请先选择一个录屏源'); return; }
    clearReviewState();
    activeSourceMeta = sourceMetaMap.get(sourceId) || {
      kind: String(sourceId).startsWith('screen:') ? 'screen' : 'window',
      bounds: null
    };
    if (activeSourceMeta.bounds) hud.displayBounds = activeSourceMeta.bounds;
    const mySession = ++sessionId;
    const requestedFormat = $('rec-format')?.value || 'webm';
    const preset = gifProfiles[requestedFormat];
    activeFormat = preset ? 'gif' : requestedFormat;
    const advanced=!preset && !!$('rec-hq')?.checked;
    const subtitles=!preset && !!$('rec-srt')?.checked;
    if (advanced || subtitles || preset?.fps===50) {
      $('rec-start').disabled=true;
      const access=await window.suira.recorder.access().catch(()=>null);
      if (mySession!==sessionId) return;
      $('rec-start').disabled=false;
      if (!access?.pro) return setStatus('高帧率和麦克风自动字幕需要 Pro');
      if (subtitles && !access.voice) return setStatus('请先在设置中下载离线语音包');
    }
    const light=!advanced&&profile==='light'&&activeFormat!=='gif';
    captureFps = preset ? preset.fps : advanced ? 60 : light ? 15 : 30;
    $('rec-start').disabled = true;
    let myStream = null;
    try {
      // Hide before requesting pixels so the first frame cannot reuse an
      // earlier desktop snapshot with visible icons.
      const hideIcons = Boolean($('rec-hide-icons')?.checked);
      if (hideIcons) {
        sessionActive = true;
        if (!await setRecorderMode('recording')) throw Error('无法隐藏桌面图标');
        if (mySession !== sessionId) return;
      }
      myStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
            maxWidth: preset?.width || (light?1280:1920),
            maxHeight: preset?.height || (light?720:1080),
            maxFrameRate: preset?.fps===50 ? 60 : captureFps
          }
        }
      });
      if (mySession !== sessionId) {
        myStream.getTracks().forEach(t => t.stop());
        return;
      }
      stream = myStream;
      const rawTrack = myStream.getVideoTracks()[0];
      let trackEndedDuringInit = false;
      if (rawTrack) {
        rawTrack.addEventListener('ended', () => {
          if (mySession !== sessionId) return;
          if (!recordingLive) {
            trackEndedDuringInit = true;
            if (sessionActive && !stopping) {
              finishReturnToSetup('录屏画面源已关闭，已取消录制');
            }
            return;
          }
          if (!stopping && !$('rec-stop').disabled) {
            setStatus('录屏画面源已关闭，进入成片微调页…');
            stopRecording();
          }
        }, { once: true });
      }

      video = document.createElement('video');
      video.srcObject = myStream;
      video.muted = true;
      await video.play();
      if (mySession !== sessionId) {
        myStream.getTracks().forEach(t => t.stop());
        return;
      }
      canvas.width = Math.min(1920, Math.max(preset ? 16 : 640, video.videoWidth || 1280));
      canvas.height = Math.min(1080, Math.max(preset ? 16 : 360, video.videoHeight || 720));
      stageCanvas.width = canvas.width;
      stageCanvas.height = canvas.height;

      hud.keys = [];
      camera?.reset();
      camera?.setZoomFactor(Number($('rec-zoom-level')?.value) || 1.22);
      nextFrameAt = lastFrameAt = 0;
      stopping = false;
      sessionActive = true;
      if (subtitles) await startCaptions(mySession);
      await syncHudTelemetry();

      if (mySession !== sessionId) {
        myStream.getTracks().forEach(t => t.stop());
        return;
      }
      if (trackEndedDuringInit || !sessionActive || rawTrack?.readyState === 'ended') {
        finishReturnToSetup('录屏画面源已关闭，已取消录制');
        return;
      }

      if (!hideIcons && !await setRecorderMode('recording')) throw Error('无法切换录屏控制条');
      if (mySession !== sessionId || !sessionActive) return;
      drawFrame();
      startedAt = Date.now();
      pausedDurationMs = 0;
      pausedAt = 0;
      recordingPaused = false;
      updateRecordingTimer();
      timerId = setInterval(updateRecordingTimer, 200);

      if (activeFormat === 'gif') {
        const scale = Math.min(1, preset.width / canvas.width, preset.height / canvas.height);
        gifScratch.width = Math.max(16, Math.round(canvas.width * scale));
        gifScratch.height = Math.max(16, Math.round(canvas.height * scale));
        const frameBytes = gifScratch.width * gifScratch.height;
        gifCtx.imageSmoothingQuality = 'high';
        gifScratchBytes = preset.width>960 ? new Uint8Array(frameBytes) : null;
        gifMaxFrames = gifScratchBytes ? 480 : Math.min(captureFps===50?480:MAX_GIF_FRAMES, Math.max(1, Math.floor(MAX_GIF_RAW_BYTES / frameBytes)));
        const maxSecs = (gifMaxFrames / captureFps).toFixed(1).replace(/\.0$/, '');
        gifFrames = [];
        recordingLive = true;
        setRecordingVisual(true);
        $('rec-recording-controls').hidden = false;
        setStatus(`GIF 动图录制中（${captureFps}fps，最长 ${maxSecs} 秒）… 停止后可裁剪帧区间`);
        return;
      }

      canvasStream = stageCanvas.captureStream(captureFps);
      activeMime = pickMime(activeFormat);
      chunks = [];
      let recordedBytes = 0;
      const SAFE_RECORD_LIMIT = 92 * 1024 * 1024;
      const initialBgKey = $('rec-beautify')?.checked ? ($('rec-bg-preset')?.value || 'mist') : 'none';
      const currentRecorder = new MediaRecorder(canvasStream, { mimeType: activeMime, videoBitsPerSecond: advanced?9_000_000:light?1_800_000:4_500_000 });
      recorder = currentRecorder;
      let videoFinalized = false;
      const finalizeVideo = () => {
        if (videoFinalized) return;
        videoFinalized = true;
        if (recorder === currentRecorder) recorder = null;
        if (pendingVideoFinalize === finalizeVideo) pendingVideoFinalize = null;
        clearStopFallbackTimer();
        if (mySession !== sessionId) return;
        const durationSec = Math.max(0.4, elapsedRecordingMs() / 1000);
        const speech=endCaptions(!discardingRecording);
        cleanupStreams();
        if (discardingRecording) {
          finishReturnToSetup('\u5df2\u53d6\u6d88\u672c\u6b21\u5f55\u5236\uff0c\u53ef\u91cd\u65b0\u5f00\u59cb');
          return;
        }
        const recordedChunks = chunks;
        chunks = [];
        stopping = false;
        const blob = new Blob(recordedChunks, { type: activeMime });
        const objectUrl = URL.createObjectURL(blob);
        enterReviewMode({
          kind: 'video',advanced,speech,
          blob,
          objectUrl,
          durationSec,
          trimStart: 0,
          trimEnd: durationSec,
          paused: false,
          defaultFormat: activeFormat,
          sourceFormat: activeMime.startsWith('video/mp4') ? 'mp4' : 'webm',
          initialBgKey
        });
      };
      pendingVideoFinalize = finalizeVideo;
      currentRecorder.ondataavailable = (e) => {
        if (mySession !== sessionId) return;
        if (e.data && e.data.size > 0) {
          chunks.push(e.data);
          recordedBytes += e.data.size;
          if (recordedBytes >= SAFE_RECORD_LIMIT && currentRecorder.state === 'recording' && !stopping) {
            stopping = true;
            setRecordingPhase('stopping');
            setStatus('已达到 100MB 体积上限，正在进入微调页…');
            scheduleVideoStopFallback(mySession);
            try { currentRecorder.stop(); } catch {}
          }
        }
      };
      currentRecorder.onstop = finalizeVideo;
      recorder.start(500);
      recordingLive = true;
      setRecordingVisual(true);
      $('rec-recording-controls').hidden = false;
      const zooming = activeSourceMeta.kind !== 'window' && $('rec-cursor-zoom')?.checked;
      setStatus('正在录制 ' + activeFormat.toUpperCase() + (zooming ? ' · 点击自动缩放' : '') + ' · 停止后可裁剪');
    } catch (error) {
      if (mySession === sessionId) {
        finishReturnToSetup('无法开始录制：' + error.message);
      } else {
        myStream?.getTracks().forEach(t => t.stop());
      }
    }
  }

  function scheduleVideoStopFallback(expectedSession) {
    clearStopFallbackTimer();
    stopFallbackTimer = setTimeout(() => {
      stopFallbackTimer = 0;
      if (expectedSession !== sessionId || !stopping) return;
      if (chunks.length > 0 && typeof pendingVideoFinalize === 'function') {
        pendingVideoFinalize();
        return;
      }
      finishReturnToSetup('录制已停止');
    }, 2500);
  }

  function toggleRecordingPause() {
    if (!recordingLive || stopping) return;
    const now = Date.now();
    if (!recordingPaused) {
      if (activeFormat !== 'gif') {
        if (!recorder || recorder.state !== 'recording') return;
        try { recorder.pause(); } catch { return; }
        if (recorder.state !== 'paused') return;
      }
      recordingPaused = true;
      stopCaptureLoop();
      pausedAt = now;
      setRecordingPhase('paused');
      setStatus('\u5f55\u5236\u5df2\u6682\u505c');
      updateRecordingTimer();
      return;
    }
    if (activeFormat !== 'gif') {
      if (!recorder || recorder.state !== 'paused') return;
      try { recorder.resume(); } catch { return; }
      if (recorder.state !== 'recording') return;
    }
    pausedDurationMs += Math.max(0, now - pausedAt);
    nextFrameAt = lastFrameAt = 0;
    pausedAt = 0;
    recordingPaused = false;
    rafId = requestAnimationFrame(drawFrame);
    timerId = setInterval(updateRecordingTimer, 200);
    setRecordingPhase('recording');
    setStatus('\u5df2\u7ee7\u7eed\u5f55\u5236');
    updateRecordingTimer();
  }

  function cancelRecording() {
    if (!recordingLive && !sessionActive && !recorder) return;
    if (!window.confirm('丢弃本次录制？录制内容将无法恢复。')) return;
    const activeRecorder = recorder;
    sessionId += 1;
    discardingRecording = true;
    if (activeFormat !== 'gif' && activeRecorder && activeRecorder.state !== 'inactive') {
      try { activeRecorder.stop(); } catch {}
    }
    finishReturnToSetup('\u5df2\u53d6\u6d88\u672c\u6b21\u5f55\u5236\uff0c\u53ef\u91cd\u65b0\u5f00\u59cb');
  }

  function stopRecording() {
    if (stopping) return;
    stopping = true;
    setRecordingPhase('stopping');
    if (activeFormat === 'gif') {
      const captured = gifFrames;
      gifPrevious = null;
      gifFrames = [];
      cleanupStreams();
      if (!captured.length) {
        finishReturnToSetup('未采集到 GIF 画面帧');
        return;
      }
      const initialBgKey = $('rec-beautify')?.checked ? ($('rec-bg-preset')?.value || 'mist') : 'none';
      stopping = false;
      enterReviewMode({
        kind: 'gif',
        changes: Boolean(gifScratchBytes),
        frames: captured,
        width: gifScratch.width,
        height: gifScratch.height,
        fps: captureFps,
        durationSec: captured.length / captureFps,
        paused: false,
        defaultFormat: 'gif',
        initialBgKey
      });
      return;
    }
    if (recorder) {
      const activeRecorder = recorder;
      const expectedSession = sessionId;
      setStatus('正在整理成片预览…');
      scheduleVideoStopFallback(expectedSession);
      if (activeRecorder.state !== 'inactive') {
        try { activeRecorder.stop(); } catch {}
      }
      return;
    }
    finishReturnToSetup('录制已停止');
  }

  window.addEventListener('beforeunload', event => {
    if (reviewState || recordingLive || sessionActive || stopping || exporting) {
      event.preventDefault();
      event.returnValue = false;
    }
  });
  window.addEventListener('pagehide', () => {
    cleanupStreams();
    clearReviewState();
  });

  $('rec-key-hud')?.addEventListener('change', () => { syncHudTelemetry(); });
  $('rec-cursor-zoom')?.addEventListener('change', () => { syncHudTelemetry(); });
  $('rec-zoom-level')?.addEventListener('change', () => { camera?.setZoomFactor(Number($('rec-zoom-level').value) || 1.22); });
  $('rec-trim-start')?.addEventListener('input', () => syncTrimUi('start'));
  $('rec-trim-start')?.addEventListener('change', () => syncTrimUi('start'));
  $('rec-trim-end')?.addEventListener('input', () => syncTrimUi('end'));
  $('rec-trim-end')?.addEventListener('change', () => syncTrimUi('end'));
  $('rec-review-bg')?.addEventListener('change', () => paintCurrentReviewFrame());
  $('rec-review-radius')?.addEventListener('input', () => { updateRadiusReadout(); paintCurrentReviewFrame(); });
  $('rec-review-radius')?.addEventListener('change', () => { updateRadiusReadout(); paintCurrentReviewFrame(); });
  $('rec-play-toggle')?.addEventListener('click', () => {
    if (!reviewState || exporting) return;
    reviewState.paused = !reviewState.paused;
    $('rec-play-toggle').textContent = reviewState.paused ? '播放' : '暂停';
    startReviewLoop();
  });
  $('rec-discard')?.addEventListener('click', () => {
    if (!reviewState || exporting || !window.confirm('丢弃本次录制并重录？未保存的视频将无法恢复。')) return;
    clearReviewState();
    void setRecorderMode('setup');
    setStatus('已丢弃录制');
  });
  $('rec-export')?.addEventListener('click', exportFromReview);
  $('rec-refresh')?.addEventListener('click', () => loadSources());
  $('rec-win-min')?.addEventListener('click', () => {
    window.suira?.window?.minimize?.();
  });
  $('rec-win-close')?.addEventListener('click', () => {
    if (exporting) { setStatus('正在导出，请等待导出完成。'); return; }
    if (typeof window.suira?.window?.close === 'function') {
      window.suira.window.close();
    } else {
      window.close();
    }
  });
  // GIF text benefits from the whole frame. Respect a deliberate framing choice.
  let framingChosen=false;
  $('rec-beautify')?.addEventListener('change',()=>{framingChosen=true;});
  function showProfile(value){
    if (!framingChosen && $('rec-beautify')) $('rec-beautify').checked=value!=='gif';
    profile=value;
    const label = $('rec-gif-label');
    const preset = gifProfiles[$('rec-format').value] || gifProfiles.gif;
    if (label) label.textContent = preset.name + ' / ' + preset.fps + ' 帧';
    for(const btn of $('rec-profiles').querySelectorAll('button'))btn.setAttribute('aria-pressed',String(btn.dataset.profile===value));
  }
  if($('rec-profiles')){
    $('rec-profiles').onclick=event=>{
      const value=event.target.closest('button')?.dataset.profile;
      if(!value||countdown)return;
      const format=$('rec-format');
      if (value==='light' && $('rec-hq')) $('rec-hq').checked=false;
      if(value==='gif')format.value=gifProfiles[format.value] ? format.value : 'gif';
      else if(format.value.startsWith('gif'))format.value='webm';
      showProfile(value);
      refreshGlassSelect('rec-format');
      setStatus(value==='light'?'适合静态讲解，降低采集帧率和码率':value==='gif'?'适合短步骤，录完可裁剪':'适合动态演示，最高 1080p');
    };
    $('rec-format').addEventListener('change', () => {
      const format = $('rec-format').value;
      showProfile(format.startsWith('gif') ? 'gif' : profile === 'light' ? 'light' : 'normal');
      const preset = gifProfiles[format];
      if (preset) setStatus('GIF · 每秒 ' + preset.fps + ' 帧，最高 ' + preset.width + ' × ' + preset.height + (preset.fps===50 ? '，画面变化大时可录时长会缩短' : '，适合短片段'));
    });
  }
  $('rec-srt')?.addEventListener('change',()=>{
    if ($('rec-srt').checked) setStatus('仅视频可用。麦克风讲解仅生成 SRT 字幕，最长 10 分钟，不写入视频音轨。');
  });
  $('rec-hq')?.addEventListener('change',()=>{
    if ($('rec-hq').checked) setStatus('视频最高 1080p / 60 帧，画质优先，文件会更大');
  });
  const delayButton=$('rec-delay');
  let delaySeconds=0,countdown=null;
  function resetCountdown(canceled = true){
    if(!countdown)return;
    clearInterval(countdown);
    countdown=null;
    for(const id of ['rec-source','rec-refresh','rec-delay','rec-format'])$(id).disabled=false;
    refreshGlassSelect('rec-source');
    refreshGlassSelect('rec-format');
    $('rec-start').lastElementChild.textContent='开始录屏';
    if(canceled)setStatus('已取消倒计时');
  }
  if(delayButton)delayButton.onclick=()=>{
    delaySeconds=delaySeconds===0?3:delaySeconds===3?5:0;
    delayButton.textContent=delaySeconds?delaySeconds+' 秒':'无倒计时';
    delayButton.setAttribute('aria-pressed',String(Boolean(delaySeconds)));
  };
  $('rec-start').onclick = ()=>{
    if(countdown)return resetCountdown();
    if(!delaySeconds||!$('rec-source').value)return startRecording();
    const source=$('rec-source').value;
    for(const id of ['rec-source','rec-refresh','rec-delay','rec-format'])$(id).disabled=true;
    refreshGlassSelect('rec-source');
    refreshGlassSelect('rec-format');
    let left=delaySeconds;
    const draw=()=>{$('rec-start').lastElementChild.textContent='取消 · '+left;};
    draw();setStatus('准备录制，按 Esc 取消');
    countdown=setInterval(()=>{
      if(--left>0)return draw();
      resetCountdown(false);
      if(source===$('rec-source').value)void startRecording();
      else setStatus('画面源已变化，请重新确认');
    },1000);
  };
  $('rec-win-close')?.addEventListener('click',resetCountdown,true);
  $('rec-trim-readout')?.addEventListener('click',()=>{
    if(!reviewState)return;
    $('rec-trim-start').value='0';
    $('rec-trim-end').value=$('rec-trim-end').max;
    syncTrimUi('start');
    setStatus('已恢复完整片段');
  });
  document.addEventListener?.('keydown',event=>{
    if(event.repeat||event.isComposing||event.defaultPrevented)return;
    if(event.key==='Escape'&&countdown){event.preventDefault();resetCountdown();return;}
    if(event.target?.matches?.('input,select,textarea,[contenteditable=true]'))return;
    if(event.ctrlKey&&event.key==='Enter'&&!recordingLive&&!reviewState&&!countdown){
      event.preventDefault();$('rec-start').click();
    }else if(event.code==='Space'&&!event.target?.closest?.('button')&&(recordingLive||reviewState)){
      event.preventDefault();$(recordingLive?'rec-pause':'rec-play-toggle').click();
    }
  });
  $('rec-stop').onclick = stopRecording;
  $('rec-pause')?.addEventListener('click', toggleRecordingPause);
  $('rec-cancel')?.addEventListener('click', cancelRecording);

  // Bind UI Primitives switches & ranges
  for (const id of ['rec-beautify', 'rec-cursor-zoom', 'rec-key-hud', 'rec-cursor-ripple']) {
    const el = $(id);
    if (el) window.SuiraPrimitives?.enhanceSwitch?.(el, { variant: 'chip' });
  }
  for (const id of ['rec-trim-start', 'rec-trim-end', 'rec-review-radius']) {
    const el = $(id);
    if (el && window.SuiraPrimitives?.bindRange) {
      rangeBindings.push(window.SuiraPrimitives.bindRange(el));
    }
  }
  updateRadiusReadout();
  window.SuiraGlassSelect?.mount?.(document);
  void chooseDirectory();
  const showSources = () => loadSources(true);
  if (document.visibilityState) {
    $('rec-refresh').disabled = true;
    requestAnimationFrame(() => requestAnimationFrame(showSources));
  } else showSources();
})();
