'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const canvas = $('rec-canvas');
  const ctx = canvas.getContext('2d');
  let stream = null;
  let canvasStream = null;
  let video = null;
  let recorder = null;
  let chunks = [];
  let rafId = 0;
  let timerId = 0;
  let startedAt = 0;

  function cleanupStreams() {
    cancelAnimationFrame(rafId);
    rafId = 0;
    clearInterval(timerId);
    timerId = 0;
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

  function drawFrame() {
    if (!video || video.readyState < 2) {
      rafId = requestAnimationFrame(drawFrame);
      return;
    }
    const beautify = $('rec-beautify').checked;
    const shadowOn = $('rec-cursor-ripple').checked;
    const w = canvas.width;
    const h = canvas.height;
    const styles = getComputedStyle(document.documentElement);
    const bgA = styles.getPropertyValue('--accent-3').trim() || styles.getPropertyValue('--paper-soft').trim();
    const bgB = styles.getPropertyValue('--accent-6').trim() || styles.getPropertyValue('--line-strong').trim();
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
    ctx.drawImage(video, pad, pad, dw, dh);
    ctx.restore();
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
        setStatus('选择屏幕源后点击开始，自带圆角套壳与高清 WebM 导出');
      }
    } catch (error) {
      const detail = error?.message ? `${error.message}，` : '';
      setStatus(`读取屏幕源失败：${detail}请点击「刷新源」重试`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function startRecording() {
    const sourceId = $('rec-source').value;
    if (!sourceId) { setStatus('请先选择一个录屏源'); return; }
    $('rec-start').disabled = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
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
      video = document.createElement('video');
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      canvas.width = Math.min(1920, Math.max(640, video.videoWidth || 1280));
      canvas.height = Math.min(1080, Math.max(360, video.videoHeight || 720));
      drawFrame();

      canvasStream = canvas.captureStream(30);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
      chunks = [];
      recorder = new MediaRecorder(canvasStream, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
      recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      recorder.onstop = async () => {
        try {
          cleanupStreams();
          const blob = new Blob(chunks, { type: mime });
          const arrayBuf = await blob.arrayBuffer();
          const bytes = new Uint8Array(arrayBuf);
          let bin = '';
          const step = 0x8000;
          for (let i = 0; i < bytes.length; i += step) {
            bin += String.fromCharCode(...bytes.subarray(i, i + step));
          }
          const base64 = btoa(bin);
          const saved = await window.suira.recorder.save({ base64 });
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
      recorder.start(500);
      startedAt = Date.now();
      timerId = setInterval(() => { $('rec-timer').textContent = formatTime(Date.now() - startedAt); }, 250);
      $('rec-stop').disabled = false;
      setStatus('录制中… 点击「停止并保存」导出高清美化 WebM');
    } catch (error) {
      cleanupStreams();
      setStatus('无法开始录制：' + error.message);
      $('rec-start').disabled = false;
    }
  }

  window.addEventListener('beforeunload', cleanupStreams);

  $('rec-refresh')?.addEventListener('click', loadSources);
  $('rec-start').onclick = startRecording;
  $('rec-stop').onclick = () => {
    $('rec-stop').disabled = true;
    setStatus('正在编码导出…');
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  };
  loadSources();
})();
