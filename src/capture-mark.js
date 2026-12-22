'use strict';

// Shared watermark geometry & studio renderer for interactive overlay, editor, and stitched long captures.
// Zero hardcoded colour literals (colours come from theme.css tokens or user-selected customColor).
const SuiraCaptureMark = (() => {
  const LAYOUTS = ['top-left', 'top-right', 'center', 'left', 'corner', 'tile', 'band'];
  const STYLES = ['plain', 'badge', 'stamp', 'gradient', 'neon'];
  const COLORS = ['white', 'dark', 'blue', 'coral', 'amber', 'jade', 'violet', 'rainbow', 'custom'];
  const FONTS = {
    sans: { label: '现代', stack: '"MiSans VF", "Microsoft YaHei UI", "Segoe UI", sans-serif', weight: 600 },
    serif: { label: '宋体', stack: '"Songti SC", "SimSun", "NSimSun", Georgia, serif', weight: 600 },
    kai: { label: '楷体', stack: '"KaiTi", "STKaiti", "FangSong", serif', weight: 500 },
    mono: { label: '等宽', stack: '"Cascadia Code", "Consolas", "Courier New", monospace', weight: 600 },
    display: { label: '粗黑', stack: '"YouYuan", "Microsoft YaHei UI", "Arial Black", sans-serif', weight: 800 }
  };
  const HEX_RE = /^#[0-9a-f]{6}$/i;

  const limit = (value, low, high, fallback) => Number.isFinite(Number(value))
    ? Math.round(Math.max(low, Math.min(high, Number(value)))) : fallback;

  function normalize(value) {
    const mark = value || {};
    const layout = LAYOUTS.includes(mark.layout) ? mark.layout : 'corner';
    const defaultAngle = layout === 'tile' ? -25 : 0;
    const rawAngle = mark.angle === undefined || mark.angle === null || mark.angle === '' ? defaultAngle : Number(mark.angle);
    const color = COLORS.includes(mark.color) ? mark.color : 'white';
    const customColor = typeof mark.customColor === 'string' && HEX_RE.test(mark.customColor.trim())
      ? mark.customColor.trim()
      : '';
    return {
      enabled: mark.enabled === true,
      auto: mark.auto === true,
      text: typeof mark.text === 'string' ? mark.text.replace(/[\x00-\x1f]/g, '').slice(0, 80) : '',
      layout,
      style: STYLES.includes(mark.style) ? mark.style : 'plain',
      color: color === 'custom' && !customColor ? 'white' : color,
      customColor,
      font: Object.prototype.hasOwnProperty.call(FONTS, mark.font) ? mark.font : 'sans',
      bold: mark.bold !== false,
      opacity: limit(mark.opacity, 10, 100, 68),
      size: limit(mark.size, 10, 56, 18),
      angle: limit(rawAngle, -45, 45, defaultAngle)
    };
  }

  function fontDeclaration(mark, px, fallbackStack) {
    const spec = FONTS[mark.font] || FONTS.sans;
    const weight = mark.bold === false ? Math.min(400, spec.weight) : Math.max(600, spec.weight);
    const family = mark.font === 'sans' && fallbackStack ? fallbackStack : spec.stack;
    return `${weight} ${px}px ${family}`;
  }

  function positions(mark, w, h) {
    const size = Math.min(mark.size, h * 0.35, w * 0.35);
    const pad = Math.max(12, size * 0.78);
    const max = Math.max(1, w - pad * 2);
    const angle = Number.isFinite(mark.angle) ? mark.angle : (mark.layout === 'tile' ? -25 : 0);

    if (mark.layout === 'tile') {
      const charSpan = Math.max(8, mark.text.trim().length + 3);
      const cols = Math.max(1, Math.floor(w / (size * charSpan * 0.9)));
      const rows = Math.max(1, Math.min(Math.floor(4096 / cols), Math.floor(h / (size * 5.2))));
      const width = Math.min(max, (w / cols) * 0.88, (h / rows) * 1.8);
      return Array.from({ length: cols * rows }, (_, i) => ({
        size,
        width,
        x: ((i % cols) + 0.5) * (w / cols),
        y: (Math.floor(i / cols) + 0.5) * (h / rows),
        angle,
        align: 'center'
      }));
    }
    if (mark.layout === 'band') {
      return [{ size, width: max, x: w / 2, y: h - Math.max(size * 0.95, 18), angle: 0, align: 'center', isBand: true }];
    }
    if (mark.layout === 'top-left') {
      return [{ size, width: max, x: pad, y: pad + size * 0.55, angle, align: 'left' }];
    }
    if (mark.layout === 'top-right') {
      return [{ size, width: max, x: w - pad, y: pad + size * 0.55, angle, align: 'right' }];
    }
    const middle = mark.layout === 'center';
    const left = mark.layout === 'left';
    return [{
      size,
      width: max,
      x: middle ? w / 2 : left ? pad : w - pad,
      y: middle ? h / 2 : h - pad - size * 0.55,
      angle,
      align: middle ? 'center' : left ? 'left' : 'right'
    }];
  }

  function roundedRect(ctx, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  function resolveInk(ctx, mark, textW, align, tokens, light, dark) {
    const tok = (k, fb) => (tokens && tokens[k]) || fb;
    const isGradient = mark.style === 'gradient' || mark.color === 'rainbow';
    if (isGradient && typeof ctx.createLinearGradient === 'function') {
      const startX = align === 'center' ? -textW / 2 : align === 'right' ? -textW : 0;
      const endX = startX + Math.max(40, textW);
      const grad = ctx.createLinearGradient(startX, -12, endX, 12);
      const cA = tok('gradA', light);
      const cB = tok('gradB', light);
      const cC = tok('gradC', light);
      const cD = tok('gradD', light);
      if (mark.color === 'blue') {
        grad.addColorStop(0, tok('gradA', light));
        grad.addColorStop(1, tok('blue', light));
      } else if (mark.color === 'coral') {
        grad.addColorStop(0, tok('coral', light));
        grad.addColorStop(1, tok('amber', light));
      } else if (mark.color === 'jade') {
        grad.addColorStop(0, tok('gradA', light));
        grad.addColorStop(1, tok('jade', light));
      } else if (mark.color === 'violet') {
        grad.addColorStop(0, tok('violet', light));
        grad.addColorStop(1, tok('coral', light));
      } else if (mark.color === 'amber') {
        grad.addColorStop(0, tok('amber', light));
        grad.addColorStop(1, tok('coral', light));
      } else {
        grad.addColorStop(0, cA);
        grad.addColorStop(0.35, cB);
        grad.addColorStop(0.7, cC);
        grad.addColorStop(1, cD);
      }
      return { fill: grad, solid: tok('violet', light), isDarkInk: false };
    }
    if (mark.color === 'custom' && mark.customColor) {
      return { fill: mark.customColor, solid: mark.customColor, isDarkInk: false };
    }
    if (mark.color === 'dark') {
      const c = tok('dark', dark);
      return { fill: c, solid: c, isDarkInk: true };
    }
    if (mark.color === 'white') {
      const c = tok('white', light);
      return { fill: c, solid: c, isDarkInk: false };
    }
    const c = tok(mark.color, light);
    return { fill: c, solid: c, isDarkInk: false };
  }

  function draw(ctx, rawMark, box, font, light, dark, tokens = null) {
    const mark = normalize(rawMark);
    const text = mark.text.trim();
    if (!mark.enabled || !text) return;
    const tok = (k, fb) => (tokens && tokens[k]) || fb;
    const alpha = mark.opacity / 100;

    ctx.save();
    ctx.translate(box.x, box.y);
    ctx.beginPath();
    ctx.rect(0, 0, box.w, box.h);
    ctx.clip();
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    const cells = positions(mark, box.w, box.h);

    // 底部横幅条模式：加一层通栏磨砂签名底带
    if (mark.layout === 'band' && cells[0]) {
      const bandH = Math.max(cells[0].size * 1.9, 34);
      ctx.save();
      ctx.globalAlpha = Math.min(0.92, alpha * 0.9);
      ctx.fillStyle = mark.color === 'dark' ? tok('badgeDarkBg', light) : tok('badgeLightBg', dark);
      ctx.fillRect(0, box.h - bandH, box.w, bandH);
      ctx.fillStyle = mark.color === 'dark' ? tok('badgeRimDark', dark) : tok('badgeRimLight', light);
      ctx.fillRect(0, box.h - bandH, box.w, 1);
      ctx.restore();
    }

    for (const p of cells) {
      ctx.save();
      ctx.font = fontDeclaration(mark, p.size, font);
      const measured = typeof ctx.measureText === 'function' ? Math.min(p.width, ctx.measureText(text).width) : p.size * text.length * 0.7;
      const rad = ((p.angle || 0) * Math.PI) / 180;
      const extraPadX = mark.style === 'badge' || mark.style === 'stamp' ? Math.max(12, p.size * 0.64) : 4;
      const extraPadY = mark.style === 'badge' || mark.style === 'stamp' ? Math.max(7, p.size * 0.42) : 4;
      let tx = p.x;
      let ty = p.y;
      let drawAlign = p.align;
      if (p.angle && !p.isBand && mark.layout !== 'tile' && mark.layout !== 'center') {
        // Rotate around the visual center and clamp inside the selection box so tilted corner stamps never clip.
        const totalW = measured + extraPadX * 2;
        const totalH = p.size + extraPadY * 2;
        const halfRotW = (Math.abs(Math.cos(rad)) * totalW + Math.abs(Math.sin(rad)) * totalH) / 2;
        const halfRotH = (Math.abs(Math.sin(rad)) * totalW + Math.abs(Math.cos(rad)) * totalH) / 2;
        const margin = Math.max(10, p.size * 0.4);
        const cx = p.align === 'left' ? p.x + measured / 2 : p.align === 'right' ? p.x - measured / 2 : p.x;
        tx = Math.max(halfRotW + margin, Math.min(box.w - halfRotW - margin, cx));
        ty = Math.max(halfRotH + margin, Math.min(box.h - halfRotH - margin, p.y));
        drawAlign = 'center';
      } else if (!p.isBand && mark.layout !== 'tile' && (mark.style === 'badge' || mark.style === 'stamp')) {
        if (p.align === 'left') tx = Math.max(tx, extraPadX + 6);
        else if (p.align === 'right') tx = Math.min(tx, box.w - extraPadX - 6);
        ty = Math.max(p.size / 2 + extraPadY + 6, Math.min(box.h - p.size / 2 - extraPadY - 6, ty));
      }
      ctx.translate(tx, ty);
      if (p.angle) ctx.rotate(rad);
      ctx.textAlign = drawAlign;

      const ink = resolveInk(ctx, mark, measured, drawAlign, tokens, light, dark);
      const boxLeft = drawAlign === 'center' ? -measured / 2 : drawAlign === 'right' ? -measured : 0;

      if (mark.style === 'badge') {
        const padX = Math.max(10, p.size * 0.62);
        const padY = Math.max(5, p.size * 0.34);
        const pillW = measured + padX * 2;
        const pillH = p.size + padY * 2;
        const rx = boxLeft - padX;
        const ry = -pillH / 2;
        ctx.globalAlpha = alpha;
        roundedRect(ctx, rx, ry, pillW, pillH, pillH / 2);
        ctx.fillStyle = ink.isDarkInk ? tok('badgeDarkBg', light) : tok('badgeLightBg', dark);
        ctx.fill();
        ctx.strokeStyle = ink.isDarkInk ? tok('badgeRimDark', dark) : tok('badgeRimLight', light);
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.fillStyle = ink.fill;
        ctx.fillText(text, 0, 0.5, p.width);
      } else if (mark.style === 'stamp') {
        const padX = Math.max(11, p.size * 0.58);
        const padY = Math.max(5, p.size * 0.34);
        const sw = measured + padX * 2;
        const sh = p.size + padY * 2;
        const rx = boxLeft - padX;
        const ry = -sh / 2;
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = ink.fill;
        ctx.lineWidth = Math.max(1.8, p.size * 0.11);
        roundedRect(ctx, rx, ry, sw, sh, Math.max(5, p.size * 0.25));
        ctx.stroke();
        ctx.globalAlpha = alpha * 0.55;
        ctx.lineWidth = 1;
        roundedRect(ctx, rx + 3, ry + 3, Math.max(2, sw - 6), Math.max(2, sh - 6), Math.max(3, p.size * 0.16));
        ctx.stroke();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = ink.fill;
        ctx.fillText(text, 0, 0.5, p.width);
      } else if (mark.style === 'neon') {
        ctx.globalAlpha = alpha;
        ctx.shadowColor = ink.solid;
        ctx.shadowBlur = Math.max(10, p.size * 0.65);
        ctx.fillStyle = ink.fill;
        ctx.fillText(text, 0, 0, p.width);
        ctx.shadowBlur = Math.max(4, p.size * 0.22);
        ctx.fillText(text, 0, 0, p.width);
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
      } else if (mark.style === 'gradient') {
        ctx.shadowColor = dark;
        ctx.shadowBlur = Math.max(4, p.size * 0.26);
        ctx.shadowOffsetY = 1.5;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = ink.fill;
        ctx.fillText(text, 0, 0, p.width);
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
      } else {
        // 简约描边
        ctx.lineWidth = Math.max(1.5, p.size * 0.12);
        ctx.strokeStyle = ink.isDarkInk ? tok('white', light) : tok('dark', dark);
        ctx.globalAlpha = alpha * 0.62;
        ctx.strokeText(text, 0, 0, p.width);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = ink.fill;
        ctx.fillText(text, 0, 0, p.width);
      }
      ctx.restore();
    }
    ctx.restore();
  }

  return { LAYOUTS, STYLES, COLORS, FONTS, normalize, positions, draw };
})();
if (typeof module !== 'undefined') module.exports = SuiraCaptureMark;
