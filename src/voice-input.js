'use strict';

const $ = selector => document.querySelector(selector);
const api = window.suiraVoice;
const SAMPLE_RATE = 16000;
const MAX_SAMPLES = SAMPLE_RATE * 120;
const SILENCE_MS = 1350;
const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
const timerLabel = $('#duration');
let lastSecond = -1;
const WAIT_FOR_SPEECH_MS = 12000;
const state = {
  stream: null, context: null, source: null, analyser: null, processor: null, mute: null,
  pcm: null, sampleCount: 0, resampler: null, phase: 'opening', closing: false,
  freqBins: null, latestRms: 0, waveRaf: 0, lastFrameAt: 0
};
const waveEngine = window.SuiraVoiceWave?.createVoiceWaveEngine?.({ barCount: 17, noiseFloor: 0.045, stiffness: 250, damping: 21 }) || null;
const bars = Array.from({ length: 17 }, (_, i) => {
  const bar = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  bar.setAttribute('x', i * 6);
  bar.setAttribute('y', 2);
  bar.setAttribute('width', 3);
  bar.setAttribute('height', 24);
  bar.setAttribute('rx', 1.5);
  bar.style.transform = 'scaleY(0.14)';
  $('#wave').append(bar);
  return bar;
});
let closeTimer;
let fadeTimer;

function applyBarRatios(ratios) {
  for (let i = 0; i < bars.length; i += 1) {
    const r = Number.isFinite(ratios[i]) ? ratios[i] : 0.14;
    bars[i].style.transform = `scaleY(${r.toFixed(3)})`;
  }
}

function stopWaveLoop() {
  if (state.waveRaf) {
    cancelAnimationFrame(state.waveRaf);
    state.waveRaf = 0;
  }
  state.lastFrameAt = 0;
}

function tickWave(now) {
  if (state.phase !== 'recording' || state.closing) {
    state.waveRaf = 0;
    return;
  }
  if (now - state.lastFrameAt < (motion.matches ? 200 : 32)) {
    state.waveRaf = requestAnimationFrame(tickWave);
    return;
  }
  const dtSec = state.lastFrameAt ? (now - state.lastFrameAt) / 1000 : 0.016;
  state.lastFrameAt = now;
  if (motion.matches) {
    applyBarRatios(bars.map(() => 0.18 + Math.min(0.6, state.latestRms * 4)));
    state.waveRaf = requestAnimationFrame(tickWave);
    return;
  }
  if (state.analyser && state.freqBins) {
    state.analyser.getByteFrequencyData(state.freqBins);
  }
  if (waveEngine) {
    applyBarRatios(waveEngine.step(state.freqBins, Math.min(1, state.latestRms * 6), dtSec, {
      sampleRate: state.context?.sampleRate || 48000,
      fftSize: state.analyser?.fftSize || 256
    }));
  } else {
    const level = Math.min(1, state.latestRms * 6);
    applyBarRatios(bars.map((_, i) => 0.14 + level * (0.45 + 0.55 * Math.sin(((i + 0.5) / bars.length) * Math.PI)) * 0.86));
  }
  state.waveRaf = requestAnimationFrame(tickWave);
}

function phase(name, message = '') {
  state.phase = name;
  const shell = $('.dictation');
  shell.dataset.phase = name;
  if (name === 'opening' || name === 'transcribing') {
    $('#voice-progress').textContent = name === 'opening' ? '正在连接麦克风' : '本地识别中';
  }
  shell.classList.remove('is-fading-out');
  const showMorphVisual = name === 'recording' || name === 'transcribing' || name === 'opening';
  $('#record').disabled = name !== 'recording';
  $('#record').hidden = !showMorphVisual;
  $('#notice').hidden = showMorphVisual || !message;
  $('#notice').textContent = message;
  $('#notice').disabled = name !== 'configure';
  document.title = message || (name === 'transcribing' ? '随序 · 正在识别…' : '随序 · 正在录音');
  if (name === 'recording') {
    if (!state.waveRaf) state.waveRaf = requestAnimationFrame(tickWave);
  } else {
    stopWaveLoop();
  }
}

function smoothClose(delayMs = 0) {
  clearTimeout(closeTimer);
  clearTimeout(fadeTimer);
  const shell = $('.dictation');
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  const fadeLead = reduced ? 0 : 240;
  const wait = Math.max(0, delayMs - fadeLead);
  fadeTimer = setTimeout(() => {
    if (!state.closing) shell?.classList.add('is-fading-out');
  }, wait);
  closeTimer = setTimeout(close, Math.max(0, delayMs));
}

function notice(name, message, timeout) {
  if (state.phase==='opening') void api.ready().catch(()=>{});
  phase(name, message);
  if (timeout) smoothClose(timeout);
}

function releaseMicrophone() {
  stopWaveLoop();
  if (state.processor) state.processor.onaudioprocess = null;
  for (const node of [state.source, state.analyser, state.processor, state.mute]) {
    try { node?.disconnect(); } catch {}
  }
  for (const track of state.stream?.getTracks() || []) track.stop();
  if (state.context && state.context.state !== 'closed') state.context.close().catch(() => {});
  state.stream = state.context = state.source = state.analyser = state.processor = state.mute = state.freqBins = null;
  state.latestRms = 0;
}

function close() {
  state.closing = true;
  clearTimeout(closeTimer);
  clearTimeout(fadeTimer);
  releaseMicrophone();
  clearAudioBuffers();
  api.close().catch(() => {});
}

function clearAudioBuffers() {
  state.pcm?.fill(0,0,state.sampleCount);
  state.pcm = null;
  state.quietSamples = 0;
  state.lastPrime = 0;
  state.sampleCount = 0;
  state.nextWindow = 30 * SAMPLE_RATE;
  state.resampler = window.SuiraPcm.create(SAMPLE_RATE);
}

function appendAudio(input, inputRate) {
  const chunk = state.resampler.process(input, inputRate, MAX_SAMPLES - state.sampleCount);
  if (!chunk.length) return;
  // One bounded backing buffer, no growing list of tiny audio callbacks.
  state.pcm ??= new Int16Array(MAX_SAMPLES);
  state.pcm.set(chunk,state.sampleCount);
  state.sampleCount += chunk.length;
  const lastSound = chunk.findLastIndex(sample => sample !== 0);
  const wasQuiet = lastSound === -1 ? state.quietSamples : 0;
  state.quietSamples = wasQuiet + chunk.length - lastSound - 1;
  chunk.fill(0);
  const start = state.nextWindow - 30 * SAMPLE_RATE;
  const tail = state.sampleCount < state.nextWindow;
  if (tail) {
    // Whisper pads each window with zeros. A pause containing actual digital
    // silence may be prepared exactly. Never trim room noise or quiet speech.
    if (!state.detected || state.quietSamples < SAMPLE_RATE/6 ||
        wasQuiet >= SAMPLE_RATE/6 ||
        state.sampleCount - state.lastPrime < 6*SAMPLE_RATE ||
        state.nextWindow - state.sampleCount < 2*SAMPLE_RATE) return;
  }
  const frame = state.pcm.slice(start,tail ? state.sampleCount : state.nextWindow);
  if (!tail) state.nextWindow += 20 * SAMPLE_RATE;
  state.lastPrime = state.sampleCount;
  void api.prime(frame.buffer,tail).catch(()=>{}).finally(()=>frame.fill(0));
}

async function startRecording() {
  try {
    const {status,context,stream,source,processor,mute,attach,error}=await window.voiceStart;
    window.voiceStart=null;
    if (error) throw error;
    if (!status?.configured) return notice('configure', '点击下载语音包');
    state.stream=stream;
    state.context=context;
    if (state.closing) return releaseMicrophone();
    Object.assign(state,{source,processor,mute});
    state.analyser = context.createAnalyser();
    state.analyser.fftSize = 256;
    state.analyser.smoothingTimeConstant = 0.65;
    state.freqBins = new Uint8Array(state.analyser.frequencyBinCount);
    clearAudioBuffers();
    waveEngine?.reset();
    const gate=window.speechGate(status.soft);
    let silenceMs = 0;
    let elapsedMs = 0;
    const consume = input => {
      if (state.phase !== 'recording') return;
      let power = 0;
      for (const sample of input) power += sample * sample;
      const rms = Math.sqrt(power / input.length);
      state.latestRms = rms;
      const ms = input.length * 1000 / context.sampleRate;
      elapsedMs += ms;
      const seconds = Math.floor(elapsedMs / 1000);
      if (seconds !== lastSecond) {
        lastSecond = seconds;
        timerLabel.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
      }
      const {active,detected}=gate(rms,ms);
      state.detected=detected;
      silenceMs=active ? 0 : silenceMs+ms;
      appendAudio(input, context.sampleRate);
      if (state.sampleCount >= MAX_SAMPLES || (!status.toggle && state.detected && silenceMs >= SILENCE_MS)) stopRecording();
      else if (!state.detected && elapsedMs >= WAIT_FOR_SPEECH_MS) {
        releaseMicrophone(); clearAudioBuffers(); notice('error', '没有听到声音', 3200);
      }
    };
    for (const track of stream.getAudioTracks()) track.addEventListener('ended', () => {
      if (state.stream !== stream) return;
      if (state.detected) stopRecording();
      else { releaseMicrophone(); clearAudioBuffers(); notice('error', '麦克风已断开', 4000); }
    });
    state.source.connect(state.analyser);
    phase('recording');
    attach(consume);
    void api.ready().catch(()=>{});
    $('#voice-progress').textContent = status.toggle ? '再按一次快捷键结束' : '正在录音';
  } catch (error) {
    releaseMicrophone();
    if (!state.closing) notice('error', error?.name === 'NotAllowedError' ? '请允许麦克风访问' : '麦克风不可用', 5000);
  }
}

async function stopRecording() {
  if (state.phase === 'opening') return close();
  if (state.phase !== 'recording') return;
  if (!state.detected) {
    releaseMicrophone(); clearAudioBuffers();
    return notice('error','没有听清，请靠近麦克风',2200);
  }
  // In-place morph: waveform bars converge smoothly into the rotating breathing capsule
  phase('transcribing', '正在识别…');
  releaseMicrophone();
  if (!state.sampleCount) return notice('error', '没有听到声音', 3200);
  // Give the finished recording to IPC without a second full-length copy.
  const buffer = state.pcm.buffer;
  const pcm = typeof buffer.transfer === 'function'
    ? new Int16Array(buffer.transfer(state.sampleCount * 2)) : state.pcm.slice(0,state.sampleCount);
  if (buffer.byteLength === 0) state.pcm = null;
  clearAudioBuffers();
  try {
    const request = api.transcribe(pcm.buffer);
    pcm.fill(0);
    const result = await request;
    if (state.closing) return;
    if (result?.pasted) {
      const preview = String(result.text || '').trim().replace(/\s+/g, ' ').slice(0, 14);
      notice('done', preview ? `已输入 · ${preview}` : '已输入', 680);
    } else if (result?.ok) {
      notice('copied', '已复制 · Ctrl+V 粘贴', 2800);
    } else {
      $('#notice').title = result?.error || '语音识别失败';
      if (result?.proRequired || result?.code === 'GRANT_REQUIRED') return notice('error', result?.proRequired ? '今日额度已用完' : '请联网刷新额度', 3000);
      if (result?.error?.includes('模型') || result?.error?.includes('语音包')) return notice('configure', '点此检查本地模型', 6000);
      notice('error', result?.error || '识别失败，请重试', 4800);
    }
  } catch {
    if (!state.closing) notice('error', '语音识别失败', 5000);
  } finally {
    pcm.fill(0);
  }
}

$('#record').addEventListener('click', stopRecording);
$('#close').addEventListener('click', close);
$('#notice').addEventListener('click', () => api.openSettings());
api.onStop(stopRecording);
window.addEventListener('beforeunload', () => { state.closing = true; releaseMicrophone(); clearAudioBuffers(); });
applyBarRatios(bars.map(() => 0.14));
startRecording();
