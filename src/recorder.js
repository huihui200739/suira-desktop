'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const canvas = $('rec-canvas');
  const ctx = canvas.getContext('2d');
  const gifScratch = document.createElement('canvas');
  const gifCtx = gifScratch.getContext('2d', { willReadFrequently: true });

  let stream = null;
  let canvasStream = null;
  let video = null;
  let recorder = null;
  let chunks = [];
  let gifFrames = [];
  let gifTimerId = 0;
  let rafId = 0;
  let timerId = 0;
  let startedAt = 0;
  let activeFormat = 'webm';
  let activeMime = 'video/webm';
  let unsubHud = null;
  let stopping = false;
  let sessionActive = false;
  let recordingLive = false;
  let sessionId = 0;
  let hudSyncSeq = 0;
  const MAX_GIF_RAW_BYTES = 64 * 1024 * 1024;
  const MAX_GIF_FRAMES = 240;

  async function syncHudTelemetry() {
    const seq = ++hudSyncSeq;
    const mySession = sessionId;
    const wantKeyHud = Boolean($('rec-key-hud')?.checked);
    const wantClicks = Boolean($('rec-cursor-zoom')?.checked);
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
    await window.suira?.recorder?.startHud?.({ keyHud: wantKeyHud, clickZoom: wantClicks }).catch?.(() => {});
    if (seq !== hudSyncSeq || mySession !== sessionId || !sessionActive) {
      if (!sessionActive) await window.suira?.recorder?.stopHud?.().catch?.(() => {});
    }
  }

  // Smooth cursor zoom, click ripples & keystroke HUD state
  const hud = {
    curNx: 0.5, curNy: 0.5,
    targetNx: 0.5, targetNy: 0.5,
    zoom: 1, targetZoom: 1, zoomUntil: 0,
    ripples: [],
    keys: [],
    displayBounds: { x: 0, y: 0, width: 1920, height: 1080 }
  };

  function cleanupStreams() {
    sessionActive = false;
    recordingLive = false;
    hudSyncSeq += 1;
    cancelAnimationFrame(rafId);
    rafId = 0;
    clearInterval(timerId);
    timerId = 0;
    clearInterval(gifTimerId);
    gifTimerId = 0;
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

  function setStatus(msg) {
    $('rec-status').textContent = msg;
  }

  function formatTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function roundedRectPath(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  function bytesToBase64(bytes) {
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }

  function handleHudEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    const now = performance.now();
    if (ev.bounds && ev.bounds.width > 0 && ev.bounds.height > 0) {
      hud.displayBounds = ev.bounds;
    }
    if (ev.type === 'click') {
      const b = hud.displayBounds;
      const nx = Math.max(0.05, Math.min(0.95, (ev.x - b.x) / Math.max(1, b.width)));
      const ny = Math.max(0.05, Math.min(0.95, (ev.y - b.y) / Math.max(1, b.height)));
      hud.targetNx = nx;
      hud.targetNy = ny;
      hud.ripples.push({ nx, ny, start: now, duration: 560 });
      if (hud.ripples.length > 8) hud.ripples.shift();
      if ($('rec-cursor-zoom')?.checked) {
        hud.targetZoom = 1.55;
        hud.zoomUntil = now + 1800;
      }
    } else if (ev.type === 'key' && ev.label) {
      if (!$('rec-key-hud')?.checked) return;
      hud.keys.push({ label: String(ev.label).slice(0, 28), start: now, duration: 1650 });
      if (hud.keys.length > 3) hud.keys.shift();
    }
  }

  function drawFrame() {
    if (!video || video.readyState < 2) {
      rafId = requestAnimationFrame(drawFrame);
      return;
    }
    const now = performance.now();
    const beautify = $('rec-beautify').checked;
    const shadowOn = $('rec-cursor-ripple').checked;
    const zoomOn = $('rec-cursor-zoom').checked;
    const keyHudOn = $('rec-key-hud').checked;
    const w = canvas.width;
    const h = canvas.height;
    const styles = getComputedStyle(document.documentElement);
    const bgA = styles.getPropertyValue('--accent-3').trim() || styles.getPropertyValue('--paper-soft').trim();
    const bgB = styles.getPropertyValue('--accent-6').trim() || styles.getPropertyValue('--line-strong').trim();
    const accent = styles.getPropertyValue('--accent-9').trim() || styles.getPropertyValue('--ink').trim();
    const hudBg = styles.getPropertyValue('--paper-raised').trim() || styles.getPropertyValue('--paper').trim();
    const hudInk = styles.getPropertyValue('--ink').trim();
    const hudLine = styles.getPropertyValue('--line-strong').trim();

    if (!zoomOn || now > hud.zoomUntil) hud.targetZoom = 1;
    // Smooth underdamped-feel exponential ease for camera zoom & pan
    hud.zoom += (hud.targetZoom - hud.zoom) * 0.14;
    if (Math.abs(hud.zoom - 1) < 0.002 && hud.targetZoom === 1) hud.zoom = 1;
    hud.curNx += (hud.targetNx - hud.curNx) * 0.16;
    hud.curNy += (hud.targetNy - hud.curNy) * 0.16;

    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, bgA);
    grad.addColorStop(1, bgB);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    const pad = beautify ? 34 : 0;
    const radius = beautify ? 16 : 0;
    const dw = w - pad * 2;
    const dh = h - pad * 2;

    ctx.save();
    if (beautify && shadowOn) {
      ctx.shadowColor = styles.getPropertyValue('--shadow-color').trim() || styles.getPropertyValue('--slate-12').trim();
      ctx.shadowBlur = 24;
      ctx.shadowOffsetY = 10;
    }
    roundedRectPath(ctx, pad, pad, dw, dh, radius);
    ctx.clip();

    // Smooth cursor-focused zoom crop from source video
    const vw = video.videoWidth || w;
    const vh = video.videoHeight || h;
    const z = zoomOn ? hud.zoom : 1;
    const sw = vw / z;
    const sh = vh / z;
    const sx = Math.max(0, Math.min(vw - sw, hud.curNx * vw - sw / 2));
    const sy = Math.max(0, Math.min(vh - sh, hud.curNy * vh - sh / 2));
    ctx.drawImage(video, sx, sy, sw, sh, pad, pad, dw, dh);

    // Click ripple overlay inside clipped stage
    if (zoomOn && hud.ripples.length) {
      hud.ripples = hud.ripples.filter(r => now - r.start < r.duration);
      for (const r of hud.ripples) {
        const t = (now - r.start) / r.duration;
        const rx = pad + ((r.nx * vw - sx) / sw) * dw;
        const ry = pad + ((r.ny * vh - sy) / sh) * dh;
        ctx.save();
        ctx.globalAlpha = (1 - t) * 0.85;
        ctx.strokeStyle = accent;
        ctx.lineWidth = Math.max(2, 4 * (1 - t));
        ctx.beginPath();
        ctx.arc(rx, ry, 10 + t * 38, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.restore();

    // Floating Keystroke HUD pill at bottom-center
    if (keyHudOn && hud.keys.length) {
      hud.keys = hud.keys.filter(k => now - k.start < k.duration);
      if (hud.keys.length) {
        const latest = hud.keys[hud.keys.length - 1];
        const age = (now - latest.start) / latest.duration;
        const alpha = age > 0.75 ? Math.max(0, (1 - age) / 0.25) : 1;
        const label = hud.keys.map(k => k.label).join('   ');
        ctx.save();
        ctx.globalAlpha = alpha * 0.94;
        ctx.font = '600 18px system-ui, -apple-system, sans-serif';
        const metrics = ctx.measureText(label);
        const pillW = Math.min(w - 64, metrics.width + 36);
        const pillH = 38;
        const px = (w - pillW) / 2;
        const py = h - pad - pillH - 18;
        roundedRectPath(ctx, px, py, pillW, pillH, 19);
        ctx.fillStyle = hudBg;
        ctx.fill();
        ctx.strokeStyle = hudLine;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = hudInk;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, w / 2, py + pillH / 2 + 1);
        ctx.restore();
      }
    }

    rafId = requestAnimationFrame(drawFrame);
  }

  async function loadSources() {
    const btn = $('rec-refresh');
    if (btn) btn.disabled = true;
    try {
      const res = await window.suira.recorder.sources();
      const list = Array.isArray(res) ? res : (res?.sources || []);
      const sel = $('rec-source');
      sel.replaceChildren(...list.map(s => new Option(s.name, s.id)));
      if (!Array.isArray(res) && res?.ok === false) {
        const detail = res.error ? `${res.error}，` : '';
        setStatus(`读取屏幕源失败：${detail}请点击「刷新源」重试`);
      } else if (!list.length) {
        setStatus('未检测到可用屏幕源，请点击「刷新源」重试');
      } else {
        setStatus('选择画面源与导出格式后点击开始，自带圆角套壳、点击放大与按键 HUD');
      }
    } catch (error) {
      const detail = error?.message ? `${error.message}，` : '';
      setStatus(`读取屏幕源失败：${detail}请点击「刷新源」重试`);
    } finally {
      if (btn) btn.disabled = false;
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

  async function saveGifRecording() {
    try {
      cleanupStreams();
      if (!gifFrames.length) {
        setStatus('保存失败：未采集到 GIF 画面帧');
        return;
      }
      setStatus(`正在编码 ${gifFrames.length} 帧 GIF 动图…`);
      const saved = await window.suira.recorder.save({
        format: 'gif',
        gif: {
          width: gifScratch.width,
          height: gifScratch.height,
          delayCs: 10,
          framesBase64: gifFrames
        }
      });
      if (saved?.ok) setStatus(`已保存并加入浮引岛：${saved.name}`);
      else setStatus(saved?.canceled ? '已取消保存' : ('保存失败：' + (saved?.error || '')));
    } catch (error) {
      setStatus('保存失败：' + (error?.message || '未知错误'));
    } finally {
      gifFrames = [];
      $('rec-start').disabled = false;
      $('rec-stop').disabled = true;
    }
  }

  async function startRecording() {
    const sourceId = $('rec-source').value;
    if (!sourceId) { setStatus('请先选择一个录屏源'); return; }
    const mySession = ++sessionId;
    activeFormat = $('rec-format')?.value || 'webm';
    $('rec-start').disabled = true;
    let myStream = null;
    try {
      myStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
            maxWidth: 1920,
            maxHeight: 1080,
            maxFrameRate: 30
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
              cleanupStreams();
              setStatus('录屏画面源已关闭，已取消录制');
              $('rec-start').disabled = false;
              $('rec-stop').disabled = true;
            }
            return;
          }
          if (!stopping && !$('rec-stop').disabled) {
            setStatus('录屏画面源已关闭，正在自动保存…');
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
      canvas.width = Math.min(1920, Math.max(640, video.videoWidth || 1280));
      canvas.height = Math.min(1080, Math.max(360, video.videoHeight || 720));

      hud.ripples = [];
      hud.keys = [];
      hud.zoom = 1;
      hud.targetZoom = 1;
      stopping = false;
      sessionActive = true;
      await syncHudTelemetry();

      if (mySession !== sessionId) {
        myStream.getTracks().forEach(t => t.stop());
        return;
      }
      if (trackEndedDuringInit || !sessionActive || rawTrack?.readyState === 'ended') {
        cleanupStreams();
        setStatus('录屏画面源已关闭，已取消录制');
        $('rec-start').disabled = false;
        $('rec-stop').disabled = true;
        return;
      }

      drawFrame();
      startedAt = Date.now();
      timerId = setInterval(() => { $('rec-timer').textContent = formatTime(Date.now() - startedAt); }, 250);

      if (activeFormat === 'gif') {
        const scale = Math.min(1, 640 / canvas.width, 480 / canvas.height);
        gifScratch.width = Math.max(16, Math.round(canvas.width * scale));
        gifScratch.height = Math.max(16, Math.round(canvas.height * scale));
        const frameBytes = gifScratch.width * gifScratch.height * 4;
        const gifMaxFrames = Math.min(MAX_GIF_FRAMES, Math.max(1, Math.floor(MAX_GIF_RAW_BYTES / frameBytes)));
        const maxSecs = (gifMaxFrames / 10).toFixed(1).replace(/\.0$/, '');
        gifFrames = [];
        recordingLive = true;
        gifTimerId = setInterval(() => {
          if (gifFrames.length >= gifMaxFrames) {
            setStatus(`GIF 已达到 64MB 内存上限（${gifMaxFrames} 帧），正在自动导出…`);
            stopRecording();
            return;
          }
          gifCtx.drawImage(canvas, 0, 0, gifScratch.width, gifScratch.height);
          const data = gifCtx.getImageData(0, 0, gifScratch.width, gifScratch.height).data;
          gifFrames.push(bytesToBase64(data));
          if (gifFrames.length >= gifMaxFrames) {
            setStatus(`GIF 已达到 64MB 内存上限（${gifMaxFrames} 帧），正在自动导出…`);
            stopRecording();
          }
        }, 100);
        $('rec-stop').disabled = false;
        setStatus(`GIF 动图录制中（10fps，当前分辨率最长 ${maxSecs} 秒）… 点击「停止并保存」导出`);
        return;
      }

      canvasStream = canvas.captureStream(30);
      activeMime = pickMime(activeFormat);
      chunks = [];
      let recordedBytes = 0;
      const SAFE_RECORD_LIMIT = 92 * 1024 * 1024;
      recorder = new MediaRecorder(canvasStream, { mimeType: activeMime, videoBitsPerSecond: 4_500_000 });
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          chunks.push(e.data);
          recordedBytes += e.data.size;
          if (recordedBytes >= SAFE_RECORD_LIMIT && recorder && recorder.state === 'recording') {
            $('rec-stop').disabled = true;
            setStatus('已达到 100MB 体积上限，正在自动停止并导出…');
            recorder.stop();
          }
        }
      };
      recorder.onstop = async () => {
        try {
          cleanupStreams();
          const blob = new Blob(chunks, { type: activeMime });
          const arrayBuf = await blob.arrayBuffer();
          const base64 = bytesToBase64(new Uint8Array(arrayBuf));
          const containerFormat = activeMime.startsWith('video/mp4') ? 'mp4' : 'webm';
          const saved = await window.suira.recorder.save({
            base64,
            format: activeFormat,
            sourceFormat: containerFormat
          });
          if (saved?.ok) setStatus(`已保存并加入浮引岛：${saved.name}`);
          else setStatus(saved?.canceled ? '已取消保存' : ('保存失败：' + (saved?.error || '')));
        } catch (error) {
          setStatus('保存失败：' + (error?.message || '未知错误'));
        } finally {
          chunks = [];
          $('rec-start').disabled = false;
          $('rec-stop').disabled = true;
        }
      };
      recordingLive = true;
      recorder.start(500);
      $('rec-stop').disabled = false;
      setStatus(`录制中（${activeFormat.toUpperCase()}）… 点击「停止并保存」导出`);
    } catch (error) {
      if (mySession === sessionId) {
        cleanupStreams();
        setStatus('无法开始录制：' + error.message);
        $('rec-start').disabled = false;
      } else {
        myStream?.getTracks().forEach(t => t.stop());
      }
    }
  }

  function stopRecording() {
    if (stopping) return;
    stopping = true;
    $('rec-stop').disabled = true;
    setStatus('正在编码导出…');
    if (activeFormat === 'gif') {
      saveGifRecording();
      return;
    }
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
    } else {
      cleanupStreams();
      $('rec-start').disabled = false;
    }
  }

  window.addEventListener('beforeunload', cleanupStreams);

  $('rec-key-hud')?.addEventListener('change', () => { syncHudTelemetry(); });
  $('rec-cursor-zoom')?.addEventListener('change', () => { syncHudTelemetry(); });
  $('rec-refresh')?.addEventListener('click', loadSources);
  $('rec-start').onclick = startRecording;
  $('rec-stop').onclick = stopRecording;
  loadSources();
})();
