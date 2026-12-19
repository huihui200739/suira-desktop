/**
 * Bright Apple-White / Ceramic Pearl High-DPI Procedural Textures
 * (Alt Keycap, Bright Live Capture/Translate Canvas, Color Picker Loupe, 4x C++20 Ceramic Cards)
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
 * 1. Sculpted Pearl-White Ceramic Alt Keycap Face (Apple Magic Keyboard × Sapphire Legend)
 */
export function createAltKeyTexture() {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 1024;
  const ctx = c.getContext('2d');

  // Rounded-corner alpha mask so face sits 100% flush inside sculpted 3D bevel
  ctx.clearRect(0, 0, 1024, 1024);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(16, 16, 992, 992, 160);
  ctx.clip();

  // Luminous pearl-ceramic radial concavity
  const bg = ctx.createRadialGradient(512, 460, 80, 512, 512, 640);
  bg.addColorStop(0, '#ffffff');
  bg.addColorStop(0.58, '#f0f5fd');
  bg.addColorStop(1, '#dce6f5');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1024, 1024);

  // Delicate inner sculpted dish ring
  ctx.strokeStyle = 'rgba(37, 99, 235, 0.16)';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.roundRect(76, 76, 872, 872, 132);
  ctx.stroke();

  // Crisp Royal-Sapphire "Alt" legend
  ctx.save();
  ctx.shadowColor = 'rgba(37, 99, 235, 0.22)';
  ctx.shadowBlur = 22;
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 256px "MiSans VF", "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Alt', 512, 488);
  ctx.restore();

  // Glowing sky-azure accent bar beneath Alt
  const barGrad = ctx.createLinearGradient(362, 0, 662, 0);
  barGrad.addColorStop(0, 'rgba(37, 99, 235, 0)');
  barGrad.addColorStop(0.5, 'rgba(37, 99, 235, 0.95)');
  barGrad.addColorStop(1, 'rgba(14, 165, 233, 0)');
  ctx.fillStyle = barGrad;
  ctx.beginPath();
  ctx.roundRect(362, 646, 300, 10, 5);
  ctx.fill();

  // Crisp sub-label
  ctx.fillStyle = '#2563eb';
  ctx.font = '700 44px "MiSans VF", "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('SUIRA', 512, 742);

  return finishTex(c);
}

/**
 * 2. Bright Sunlit Live Capture Desktop Scene (Original English + In-Place Chinese Translated)
 */
export function createCaptureSceneTextures(lakeImg) {
  function drawVersion(translated) {
    const c = document.createElement('canvas');
    c.width = 1920;
    c.height = 1080;
    const ctx = c.getContext('2d');

    // Bright airy sky-mist desktop wallpaper
    const bg = ctx.createLinearGradient(0, 0, 1920, 1080);
    bg.addColorStop(0, '#dde9fb');
    bg.addColorStop(0.5, '#edf4fe');
    bg.addColorStop(1, '#e1ecfc');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 1920, 1080);

    // Subtle frosted light desktop browser window
    ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
    ctx.beginPath();
    ctx.roundRect(80, 62, 1760, 956, 26);
    ctx.fill();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Window traffic lights + light address pill
    ['#f87171', '#fbbf24', '#34d399'].forEach((col, idx) => {
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(132 + idx * 28, 106, 7.5, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.fillStyle = '#f1f5f9';
    ctx.beginPath();
    ctx.roundRect(560, 86, 800, 38, 19);
    ctx.fill();
    ctx.fillStyle = '#64748b';
    ctx.font = '500 20px "MiSans VF", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('suira.studio / field-notes / morning-lake-expedition', 960, 112);

    // Crisp elevated white editorial card inside selection region
    const cardX = 270;
    const cardY = 178;
    const cardW = 1380;
    const cardH = 708;

    ctx.save();
    ctx.shadowColor = 'rgba(15, 23, 42, 0.14)';
    ctx.shadowBlur = 42;
    ctx.shadowOffsetY = 16;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 24);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.9)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 24);
    ctx.stroke();

    // Left scenic lake photo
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
    }
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.beginPath();
    ctx.roundRect(imgX + 22, imgY + 22, 198, 40, 20);
    ctx.fill();
    ctx.fillStyle = '#0f172a';
    ctx.font = '700 18px "MiSans VF", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(translated ? '晨雾湖畔 · 06:15' : 'DAWN MIST · 06:15', imgX + 40, imgY + 48);
    ctx.restore();

    // Right Editorial Text Area
    const tx = imgX + imgW + 48;
    const tw = cardW - (tx - cardX) - 42;

    ctx.fillStyle = translated ? '#dbeafe' : '#eff6ff';
    ctx.beginPath();
    ctx.roundRect(tx, cardY + 54, translated ? 202 : 228, 36, 18);
    ctx.fill();
    ctx.fillStyle = '#1d4ed8';
    ctx.font = '700 17px "MiSans VF", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(translated ? '原地覆盖翻译 · 中文' : 'FIELD DISPATCH · 04', tx + 20, cardY + 78);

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

    ctx.fillStyle = '#334155';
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

    const chips = translated
      ? ['✓ 离线 WinRT 识字', '✓ 原位底色融合', '✓ 一键收进任务']
      : ['✓ Offline WinRT OCR', '✓ In-Place Overlay', '✓ Collect to Task'];
    chips.forEach((label, idx) => {
      const cy = cardY + 495 + idx * 54;
      ctx.fillStyle = translated ? '#eff6ff' : '#f8fafc';
      ctx.beginPath();
      ctx.roundRect(tx, cy, tw, 42, 12);
      ctx.fill();
      ctx.strokeStyle = translated ? '#bfdbfe' : '#e2e8f0';
      ctx.lineWidth = 1.5;
      ctx.stroke();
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
  ctx.save();
  ctx.shadowColor = 'rgba(15, 23, 42, 0.20)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 10;
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(18, 18, 476, 604, 36);
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.38)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(18, 18, 476, 604, 36);
  ctx.stroke();

  const gx = 36, gy = 36, gw = 440, gh = 396;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(gx, gy, gw, gh, 22);
  ctx.clip();

  const cols = 15, rows = 13;
  const cw = gw / cols, ch = gh / rows;
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      const t = (r * 0.6 + col * 0.4) / (rows + cols);
      const R = Math.round(248 - t * 24);
      const G = Math.round(218 - t * 34);
      const B = Math.round(134 - t * 40);
      ctx.fillStyle = `rgb(${R},${G},${B})`;
      ctx.fillRect(gx + col * cw, gy + r * ch, cw + 0.5, ch + 0.5);
    }
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.28)';
  ctx.lineWidth = 1;
  for (let i = 1; i < cols; i++) {
    ctx.beginPath(); ctx.moveTo(gx + i * cw, gy); ctx.lineTo(gx + i * cw, gy + gh); ctx.stroke();
  }
  for (let j = 1; j < rows; j++) {
    ctx.beginPath(); ctx.moveTo(gx, gy + j * ch); ctx.lineTo(gx + gw, gy + j * ch); ctx.stroke();
  }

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

  ctx.fillStyle = '#64748b';
  ctx.font = '500 24px "MiSans VF", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('坐标', 44, 486);
  ctx.fillText('色值', 44, 534);

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 24px "MiSans VF", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('1280, 720', 468, 486);
  ctx.fillText('#F0C856  240, 200, 86', 468, 534);

  ctx.fillStyle = '#f1f5f9';
  ctx.beginPath();
  ctx.roundRect(40, 560, 432, 44, 14);
  ctx.fill();
  ctx.fillStyle = '#334155';
  ctx.font = '500 21px "MiSans VF", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('按 Ctrl + C 复制色值', 256, 589);

  return finishTex(c);
}

/**
 * 4. Bright Ceramic-White Apple-Silicon Style C++20 Native DLL Hardware Card
 */
export function createDllChipTexture({ dll, title, desc, metric, accent = '#2563eb', softBg = '#eff6ff', idx = '01' }) {
  const c = document.createElement('canvas');
  c.width = 768;
  c.height = 1024;
  const ctx = c.getContext('2d');

  // Pure luminous porcelain card surface
  const bg = ctx.createLinearGradient(0, 0, 768, 1024);
  bg.addColorStop(0, '#ffffff');
  bg.addColorStop(0.55, '#f8fbff');
  bg.addColorStop(1, '#eef4fc');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 768, 1024);

  // Airy tinted top glow halo
  const glow = ctx.createRadialGradient(384, 240, 30, 384, 240, 400);
  glow.addColorStop(0, accent + '26');
  glow.addColorStop(1, accent + '00');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 768, 1024);

  // Subtle silver architectural traces
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.lineWidth = 2;
  for (let i = 0; i < 6; i++) {
    const x = 90 + i * 116;
    ctx.beginPath();
    ctx.moveTo(x, 0); ctx.lineTo(x, 1024);
    ctx.stroke();
  }

  // Crisp accent border hairline
  ctx.strokeStyle = accent + '55';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(26, 26, 716, 972, 42);
  ctx.stroke();

  // Header index + C++20 pill
  ctx.fillStyle = accent;
  ctx.font = '700 34px "MiSans VF", monospace';
  ctx.textAlign = 'left';
  ctx.fillText(idx, 68, 104);

  ctx.fillStyle = softBg;
  ctx.beginPath();
  ctx.roundRect(510, 68, 190, 48, 24);
  ctx.fill();
  ctx.strokeStyle = accent + '44';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = accent;
  ctx.font = '700 24px "MiSans VF", monospace';
  ctx.textAlign = 'center';
  ctx.fillText('C++20 DLL', 605, 100);

  // Center jewel silicon emblem
  ctx.save();
  ctx.shadowColor = accent + '38';
  ctx.shadowBlur = 32;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(264, 206, 240, 240, 52);
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = accent + '66';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(264, 206, 240, 240, 52);
  ctx.stroke();

  // Vivid colored inner gem diamond
  const gemGrad = ctx.createLinearGradient(324, 266, 444, 386);
  gemGrad.addColorStop(0, accent);
  gemGrad.addColorStop(1, accent + 'bb');
  ctx.fillStyle = gemGrad;
  ctx.beginPath();
  ctx.moveTo(384, 264);
  ctx.lineTo(446, 326);
  ctx.lineTo(384, 388);
  ctx.lineTo(322, 326);
  ctx.closePath();
  ctx.fill();

  // DLL Filename
  ctx.fillStyle = accent;
  ctx.font = '700 34px "Consolas", monospace';
  ctx.textAlign = 'center';
  ctx.fillText(dll, 384, 540);

  // Chinese Hero Title
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 62px "MiSans VF", sans-serif';
  ctx.fillText(title, 384, 636);

  // Description
  ctx.fillStyle = '#475569';
  ctx.font = '500 32px "MiSans VF", sans-serif';
  ctx.fillText(desc, 384, 712);

  // Bottom stat pill
  ctx.fillStyle = softBg;
  ctx.beginPath();
  ctx.roundRect(68, 822, 632, 118, 28);
  ctx.fill();
  ctx.strokeStyle = accent + '44';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 44px "MiSans VF", sans-serif';
  ctx.fillText(metric, 384, 896);

  return finishTex(c);
}
