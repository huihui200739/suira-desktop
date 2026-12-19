/**
 * High-DPI Procedural Textures for 3D Hero Props (Alt Keycap, Live Capture/Translate Canvas,
 * Color Picker Loupe, 4x Native C++20 DLL Crystal Monoliths).
 */
import * as THREE from '../../code-cinema/node_modules/three/build/three.module.js';

function finishTex(canvas, srgb = true) {
  const tex = new THREE.CanvasTexture(canvas);
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 16;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 1. Laser-etched frosted sapphire crystal Alt keycap face
 */
export function createAltKeyTexture() {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 1024;
  const ctx = c.getContext('2d');

  // Deep brushed anodized sapphire-obsidian center concavity
  const bg = ctx.createRadialGradient(512, 460, 60, 512, 512, 620);
  bg.addColorStop(0, '#18284a');
  bg.addColorStop(0.55, '#0e1629');
  bg.addColorStop(1, '#070b14');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1024, 1024);

  // Inner sculpted spherical dish highlight ring
  const dish = ctx.createRadialGradient(512, 490, 260, 512, 512, 460);
  dish.addColorStop(0, 'rgba(96, 165, 250, 0.04)');
  dish.addColorStop(0.7, 'rgba(56, 189, 248, 0.14)');
  dish.addColorStop(1, 'rgba(147, 197, 253, 0.02)');
  ctx.fillStyle = dish;
  ctx.fillRect(0, 0, 1024, 1024);

  // Subtle top bevel hairline
  ctx.strokeStyle = 'rgba(147, 197, 253, 0.32)';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.roundRect(74, 74, 876, 876, 128);
  ctx.stroke();

  // Glowing laser-etched "Alt" legend
  ctx.save();
  ctx.shadowColor = 'rgba(56, 189, 248, 0.95)';
  ctx.shadowBlur = 38;
  ctx.fillStyle = '#f8fafc';
  ctx.font = '600 250px "MiSans VF", "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Alt', 512, 492);
  ctx.restore();

  // Crisp top pass for tack-sharp edges
  ctx.fillStyle = '#ffffff';
  ctx.font = '600 250px "MiSans VF", "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Alt', 512, 492);

  // Minimal sub-label "SUIRA"
  ctx.fillStyle = 'rgba(125, 211, 252, 0.72)';
  ctx.font = '600 44px "MiSans VF", "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('SUIRA', 512, 742);

  // Subtle glowing status bar under Alt
  const barGrad = ctx.createLinearGradient(392, 0, 632, 0);
  barGrad.addColorStop(0, 'rgba(56, 189, 248, 0)');
  barGrad.addColorStop(0.5, 'rgba(56, 189, 248, 0.95)');
  barGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = barGrad;
  ctx.beginPath();
  ctx.roundRect(392, 650, 240, 8, 4);
  ctx.fill();

  return finishTex(c);
}

/**
 * 2. Live Capture Desktop Scene (Original English + In-Place Chinese Translated twin)
 */
export function createCaptureSceneTextures(lakeImg) {
  function drawVersion(translated) {
    const c = document.createElement('canvas');
    c.width = 1920;
    c.height = 1080;
    const ctx = c.getContext('2d');

    // Deep atmospheric desktop canvas background
    const bg = ctx.createLinearGradient(0, 0, 1920, 1080);
    bg.addColorStop(0, '#0d1526');
    bg.addColorStop(0.5, '#13203b');
    bg.addColorStop(1, '#090e1a');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 1920, 1080);

    // Subtle background browser/workspace window chrome
    ctx.fillStyle = 'rgba(255,255,255,0.035)';
    ctx.beginPath();
    ctx.roundRect(80, 62, 1760, 956, 26);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Window dots + address pill
    ['#ef4444', '#f59e0b', '#22c55e'].forEach((col, idx) => {
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(132 + idx * 28, 106, 7, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.beginPath();
    ctx.roundRect(560, 86, 800, 38, 19);
    ctx.fill();
    ctx.fillStyle = 'rgba(226,232,240,0.55)';
    ctx.font = '500 20px "MiSans VF", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('suira.studio / field-notes / morning-lake-expedition', 960, 112);

    // Main Hero Capture Card inside the selection region (UV approx x: 0.14..0.86, y: 0.18..0.84)
    const cardX = 270;
    const cardY = 178;
    const cardW = 1380;
    const cardH = 708;

    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 48;
    ctx.shadowOffsetY = 20;
    ctx.fillStyle = '#e8eef5';
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 24);
    ctx.fill();
    ctx.restore();

    // Left scenic photo (lake.webp)
    const imgX = cardX + 34;
    const imgY = cardY + 34;
    const imgW = 730;
    const imgH = cardH - 68;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(imgX, imgY, imgW, imgH, 16);
    ctx.clip();
    if (lakeImg) {
      const scale = Math.max(imgW / lakeImg.width, imgH / lakeImg.height);
      const dw = lakeImg.width * scale;
      const dh = lakeImg.height * scale;
      ctx.drawImage(lakeImg, imgX + (imgW - dw) / 2, imgY + (imgH - dh) / 2, dw, dh);
    } else {
      const g = ctx.createLinearGradient(imgX, imgY, imgX, imgY + imgH);
      g.addColorStop(0, '#dbeafe');
      g.addColorStop(1, '#334155');
      ctx.fillStyle = g;
      ctx.fillRect(imgX, imgY, imgW, imgH);
    }
    // Photo badge
    ctx.fillStyle = 'rgba(15, 23, 42, 0.62)';
    ctx.beginPath();
    ctx.roundRect(imgX + 22, imgY + 22, 186, 40, 20);
    ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.font = '600 18px "MiSans VF", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(translated ? '晨雾湖畔 · 06:15' : 'DAWN MIST · 06:15', imgX + 40, imgY + 48);
    ctx.restore();

    // Right Editorial Text Area (this gets OCR scanned & translated in-place!)
    const tx = imgX + imgW + 48;
    const tw = cardW - (tx - cardX) - 42;

    // Eyebrow pill
    ctx.fillStyle = translated ? '#dbeafe' : '#e2e8f0';
    ctx.beginPath();
    ctx.roundRect(tx, cardY + 54, translated ? 196 : 228, 36, 18);
    ctx.fill();
    ctx.fillStyle = translated ? '#1d4ed8' : '#334155';
    ctx.font = '700 17px "MiSans VF", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(translated ? '原地覆盖翻译 · 中文' : 'FIELD DISPATCH · 04', tx + 20, cardY + 78);

    // Headline
    ctx.fillStyle = '#0f172a';
    if (!translated) {
      ctx.font = '700 44px "MiSans VF", sans-serif';
      ctx.fillText('Capture What Matters.', tx, cardY + 162);
      ctx.fillText('Keep Your Flow.', tx, cardY + 218);
    } else {
      ctx.font = '700 46px "MiSans VF", sans-serif';
      ctx.fillText('顺手接住眼前所见，', tx, cardY + 162);
      ctx.fillText('让工作自然延续。', tx, cardY + 222);
    }

    // Body copy
    ctx.fillStyle = '#475569';
    ctx.font = '400 24px "MiSans VF", sans-serif';
    const lines = translated
      ? [
          '无需切换多个窗口，截图即刻识别文字，',
          '自动采样原图底色，在画面原地覆盖译文。',
          '',
          '提取灵感、标记重点，一键收进对应任务。'
        ]
      : [
          'Grab any window, region, or reference in',
          'milliseconds. Offline WinRT OCR extracts',
          'every line cleanly—and translates right',
          'over the original canvas without friction.'
        ];
    lines.forEach((line, idx) => {
      ctx.fillText(line, tx, cardY + 296 + idx * 42);
    });

    // Bottom info chips inside card
    const chips = translated
      ? ['✓ 离线 WinRT 识字', '✓ 原位底色融合', '✓ 一键收进任务']
      : ['✓ Offline WinRT OCR', '✓ In-Place Overlay', '✓ Collect to Task'];
    chips.forEach((label, idx) => {
      const cy = cardY + 495 + idx * 54;
      ctx.fillStyle = translated ? 'rgba(37, 99, 235, 0.09)' : '#f1f5f9';
      ctx.beginPath();
      ctx.roundRect(tx, cy, tw, 42, 12);
      ctx.fill();
      ctx.fillStyle = translated ? '#1e40af' : '#1e293b';
      ctx.font = '600 20px "MiSans VF", sans-serif';
      ctx.fillText(label, tx + 18, cy + 28);
    });

    return finishTex(c);
  }

  return {
    orig: drawVersion(false),
    trans: drawVersion(true)
  };
}

/**
 * 3. Suira Signature Green-Crosshair Color Picker Loupe
 */
export function createLoupeTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 640;
  const ctx = c.getContext('2d');

  ctx.clearRect(0, 0, 512, 640);
  // Crisp white rounded card
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(12, 12, 488, 616, 36);
  ctx.fill();
  ctx.strokeStyle = 'rgba(15,23,42,0.12)';
  ctx.lineWidth = 4;
  ctx.stroke();

  // Zoomed pixel grid preview (golden dawn lake sky tones)
  const gx = 32, gy = 32, gw = 448, gh = 404;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(gx, gy, gw, gh, 22);
  ctx.clip();

  const cols = 15, rows = 13;
  const cw = gw / cols, ch = gh / rows;
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      const t = (r * 0.6 + col * 0.4) / (rows + cols);
      const R = Math.round(246 - t * 28);
      const G = Math.round(216 - t * 38);
      const B = Math.round(132 - t * 44);
      ctx.fillStyle = `rgb(${R},${G},${B})`;
      ctx.fillRect(gx + col * cw, gy + r * ch, cw + 0.5, ch + 0.5);
    }
  }
  // Subtle pixel grid lines
  ctx.strokeStyle = 'rgba(255,255,255,0.22)';
  ctx.lineWidth = 1;
  for (let i = 1; i < cols; i++) {
    ctx.beginPath(); ctx.moveTo(gx + i * cw, gy); ctx.lineTo(gx + i * cw, gy + gh); ctx.stroke();
  }
  for (let j = 1; j < rows; j++) {
    ctx.beginPath(); ctx.moveTo(gx, gy + j * ch); ctx.lineTo(gx + gw, gy + j * ch); ctx.stroke();
  }

  // Signature Suira green crosshair!
  const cx = gx + Math.floor(cols / 2) * cw + cw / 2;
  const cy = gy + Math.floor(rows / 2) * ch + ch / 2;
  ctx.strokeStyle = '#16a34a';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(cx, gy); ctx.lineTo(cx, gy + gh);
  ctx.moveTo(gx, cy); ctx.lineTo(gx + gw, cy);
  ctx.stroke();
  ctx.strokeStyle = '#15803d';
  ctx.lineWidth = 5;
  ctx.strokeRect(cx - cw / 2, cy - ch / 2, cw, ch);
  ctx.restore();

  // Telemetry footer
  ctx.fillStyle = '#64748b';
  ctx.font = '500 24px "MiSans VF", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('坐标', 40, 488);
  ctx.fillText('色值', 40, 536);

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 24px "MiSans VF", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('1280, 720', 472, 488);
  ctx.fillText('#F0C856  240, 200, 86', 472, 536);

  ctx.fillStyle = '#f1f5f9';
  ctx.beginPath();
  ctx.roundRect(36, 562, 440, 44, 14);
  ctx.fill();
  ctx.fillStyle = '#475569';
  ctx.font = '500 21px "MiSans VF", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('按 Ctrl + C 复制色值', 256, 591);

  return finishTex(c);
}

/**
 * 4. Precision Hardware Crystal Card for each C++20 Native DLL
 */
export function createDllChipTexture({ dll, title, desc, metric, accent = '#38bdf8', idx = '01' }) {
  const c = document.createElement('canvas');
  c.width = 768;
  c.height = 1024;
  const ctx = c.getContext('2d');

  // Deep machined sapphire-obsidian silicon background
  const bg = ctx.createLinearGradient(0, 0, 768, 1024);
  bg.addColorStop(0, '#101b33');
  bg.addColorStop(0.55, '#091020');
  bg.addColorStop(1, '#050811');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 768, 1024);

  // Top subtle radial glow in accent color
  const glow = ctx.createRadialGradient(384, 210, 20, 384, 210, 420);
  glow.addColorStop(0, accent + '44');
  glow.addColorStop(1, accent + '00');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 768, 1024);

  // Subtle circuit trace pattern
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
  ctx.lineWidth = 2;
  for (let i = 0; i < 6; i++) {
    const x = 90 + i * 116;
    ctx.beginPath();
    ctx.moveTo(x, 0); ctx.lineTo(x, 1024);
    ctx.stroke();
  }

  // Inner metallic border
  ctx.strokeStyle = accent + '88';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(26, 26, 716, 972, 42);
  ctx.stroke();

  // Top header row: index + C++20 badge
  ctx.fillStyle = accent;
  ctx.font = '700 32px "MiSans VF", monospace';
  ctx.textAlign = 'left';
  ctx.fillText(idx, 68, 104);

  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.roundRect(516, 68, 184, 48, 24);
  ctx.fill();
  ctx.fillStyle = '#e2e8f0';
  ctx.font = '600 24px "MiSans VF", monospace';
  ctx.textAlign = 'center';
  ctx.fillText('C++20 DLL', 608, 100);

  // Center emblem chip visual
  ctx.save();
  ctx.strokeStyle = accent;
  ctx.lineWidth = 5;
  ctx.shadowColor = accent;
  ctx.shadowBlur = 24;
  ctx.beginPath();
  ctx.roundRect(264, 210, 240, 240, 48);
  ctx.stroke();
  ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
  ctx.fill();
  ctx.restore();

  // Inner core diamond
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.moveTo(384, 272);
  ctx.lineTo(442, 330);
  ctx.lineTo(384, 388);
  ctx.lineTo(326, 330);
  ctx.closePath();
  ctx.fill();

  // DLL Filename
  ctx.fillStyle = accent;
  ctx.font = '600 34px "Consolas", monospace';
  ctx.textAlign = 'center';
  ctx.fillText(dll, 384, 540);

  // Chinese Hero Title
  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 62px "MiSans VF", sans-serif';
  ctx.fillText(title, 384, 636);

  // Description
  ctx.fillStyle = 'rgba(203, 213, 225, 0.85)';
  ctx.font = '400 32px "MiSans VF", sans-serif';
  ctx.fillText(desc, 384, 712);

  // Bottom performance stat bar
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  ctx.beginPath();
  ctx.roundRect(68, 822, 632, 118, 26);
  ctx.fill();
  ctx.strokeStyle = accent + '55';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.font = '700 44px "MiSans VF", sans-serif';
  ctx.fillText(metric, 384, 896);

  return finishTex(c);
}
