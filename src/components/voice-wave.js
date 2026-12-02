'use strict';

/**
 * Real-time acoustic vocal-band waveform physics engine (SuiraVoiceWave).
 * Maps FFT frequency bins symmetrically across 17 bars with noise-floor gating
 * and independent per-bar spring-damped motion for organic speech response.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraVoiceWave = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function createVoiceWaveEngine({ barCount = 17, noiseFloor = 0.05, stiffness = 240, damping = 22, sampleRate = 48000, fftSize = 256 } = {}) {
    const count = Math.max(5, Math.floor(Number(barCount) || 17));
    const pos = new Float32Array(count).fill(0.14);
    const vel = new Float32Array(count).fill(0);
    const mid = (count - 1) / 2;

    function step(freqBins, rms = 0, dtSec = 0.016, audioMeta = null) {
      const dt = clamp(Number(dtSec) || 0.016, 0.004, 0.05);
      const safeRms = Math.max(0, Number(rms) || 0);
      const hasBins = freqBins && typeof freqBins.length === 'number' && freqBins.length > 4;
      const sr = Math.max(8000, Number(audioMeta?.sampleRate) || Number(sampleRate) || 48000);
      const fft = Math.max(32, Number(audioMeta?.fftSize) || Number(fftSize) || (hasBins ? freqBins.length * 2 : 256));
      const hzPerBin = sr / fft;
      const out = new Array(count);

      // Map strictly onto human speech formants (~85 Hz .. 3,800 Hz) using real sampleRate / fftSize.
      const minBin = hasBins ? Math.max(1, Math.min(freqBins.length - 2, Math.floor(85 / hzPerBin))) : 1;
      const maxBin = hasBins ? Math.max(minBin + 1, Math.min(freqBins.length - 1, Math.round(3800 / hzPerBin))) : 20;

      for (let i = 0; i < count; i += 1) {
        const normDist = mid > 0 ? Math.abs(i - mid) / mid : 0;
        const envelope = 0.42 + 0.58 * Math.cos(normDist * Math.PI * 0.46);
        let energy = safeRms;

        if (hasBins) {
          const span = maxBin - minBin;
          const halfStep = mid > 0 ? 0.5 / mid : 0.5;
          const bLo = Math.max(minBin, Math.floor(minBin + Math.max(0, normDist - halfStep) * span));
          const bHi = Math.min(maxBin, Math.ceil(minBin + Math.min(1, normDist + halfStep) * span));
          let sum = 0;
          let peak = 0;
          let nBins = 0;
          for (let b = bLo; b <= bHi; b += 1) {
            const v = (freqBins[b] || 0) / 255;
            sum += v;
            if (v > peak) peak = v;
            nBins += 1;
          }
          const avg = nBins > 0 ? sum / nBins : 0;
          const band = avg * 0.5 + peak * 0.5;
          energy = Math.max(band * 1.15, safeRms * 0.72 + band * 0.42);
        }

        const gated = energy <= noiseFloor ? 0 : (energy - noiseFloor) / (1 - noiseFloor);
        const shaped = Math.pow(clamp(gated, 0, 1), 0.78);
        const target = clamp(0.14 + shaped * envelope * 0.86, 0.14, 1);

        const force = (target - pos[i]) * stiffness;
        const accel = force - vel[i] * damping;
        vel[i] += accel * dt;
        pos[i] = clamp(pos[i] + vel[i] * dt, 0.12, 1);
        out[i] = Math.round(pos[i] * 1000) / 1000;
      }
      return out;
    }

    function reset() {
      pos.fill(0.14);
      vel.fill(0);
    }

    return { step, reset, get barCount() { return count; } };
  }

  return { createVoiceWaveEngine };
});
