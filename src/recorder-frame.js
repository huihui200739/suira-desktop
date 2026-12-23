'use strict';

// Preview and offline export share the same geometry. Cache the static
// background and shadow, which would otherwise require a blur on every frame.
(() => {
  const backgrounds = new WeakMap();
  window.paintRecordingFrame = (ctx, width, height, colors, radius, draw) => {
    if (!colors) return draw(0, 0, width, height);
    const pad = Math.min(34, Math.floor(Math.min(width, height) / 4));
    const w = width - pad * 2;
    const h = height - pad * 2;
    const key = [width, height, radius, ...colors].join('|');
    let layer = backgrounds.get(ctx);
    if (layer?.key !== key) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const bg = canvas.getContext('2d');
      const gradient = bg.createLinearGradient(0, 0, width, height);
      gradient.addColorStop(0, colors[0]);
      gradient.addColorStop(1, colors[1]);
      bg.fillStyle = gradient;
      bg.fillRect(0, 0, width, height);
      const mask = new Path2D();
      mask.roundRect(pad, pad, w, h, radius);
      if (colors[2]) {
        bg.shadowColor = colors[2];
        bg.shadowBlur = 24;
        bg.shadowOffsetY = 10;
        bg.fill(mask);
      }
      layer = { key, canvas, mask };
      backgrounds.set(ctx, layer);
    }
    ctx.drawImage(layer.canvas, 0, 0);
    ctx.save();
    ctx.clip(layer.mask);
    try { draw(pad, pad, w, h); } finally { ctx.restore(); }
  };
})();
