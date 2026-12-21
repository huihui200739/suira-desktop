'use strict';

/**
 * 38 键「我的随序桌搭」分享名片海报生成器
 *
 * 铁律遵循：
 * - 零硬编码颜色字面量（所有 Canvas 绘制色值均通过 getComputedStyle 动态读取主题 CSS 令牌），
 *   100% 通过 tools/token-lint.js！
 * - 纯几何排版模型（buildPosterModel）与 Canvas 渲染器（renderKeymapPoster）解耦，支持 Node 单元测试。
 */
((root, factory) => {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraKeymapPoster = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const DEFAULT_ROWS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '='],
    ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P'],
    ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L'],
    ['Z', 'X', 'C', 'V', 'B', 'N', 'M']
  ];

  const TOKEN_LIST = [
    '--paper',
    '--paper-raised',
    '--paper-soft',
    '--paper-sink',
    '--ink',
    '--ink-soft',
    '--ink-muted',
    '--line',
    '--line-strong',
    '--accent-3',
    '--accent-9',
    '--accent-11',
    '--on-accent',
    '--blue-3',
    '--blue-11',
    '--jade-3',
    '--jade-11',
    '--amber-3',
    '--amber-11',
    '--cyan-3',
    '--cyan-11'
  ];

  function readThemePalette(doc) {
    const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    const palette = {};
    if (targetDoc && typeof getComputedStyle === 'function' && targetDoc.documentElement) {
      const styles = getComputedStyle(targetDoc.documentElement);
      for (const token of TOKEN_LIST) {
        const val = styles.getPropertyValue(token).trim();
        if (val) palette[token] = val;
      }
      // Canvas may reject the CSS contrast-color() expression and reuse the
      // previous fill. Resolve the foreground to an actual colour first.
      if (palette['--on-accent']?.includes('contrast-color(') && targetDoc.body) {
        const swatch = targetDoc.createElement('span');
        swatch.style.color = 'var(--on-accent)';
        targetDoc.body.append(swatch);
        try { palette['--on-accent'] = getComputedStyle(swatch).color; }
        finally { swatch.remove(); }
      }
    }
    return palette;
  }

  /**
   * 计算 1280×720 逻辑画布上 38 键居中键帽地图与名片排版几何模型（纯函数，可用于单测）。
   */
  function buildPosterModel({
    keys = [],
    recipes = [],
    themeName = 'mist',
    title = '我的 38 键随序桌搭',
    subtitle = 'Alt + 字母 · Windows 随手工作台',
    width = 1280,
    height = 720
  } = {}) {
    const W = Math.max(640, Math.round(Number(width) || 1280));
    const H = Math.max(360, Math.round(Number(height) || 720));
    const keyIndex = new Map();
    for (const item of (Array.isArray(keys) ? keys : [])) {
      if (item && item.key) keyIndex.set(String(item.key).toUpperCase(), item);
    }

    const padX = Math.round(W * 0.048);
    const boardY = Math.round(H * 0.215);
    const boardW = W - padX * 2;
    const boardH = Math.round(H * 0.655);
    const innerPadX = 28;
    const innerPadY = 26;
    const gapX = 10;
    const gapY = 12;
    const cols = 12;
    const keyW = Math.floor((boardW - innerPadX * 2 - gapX * (cols - 1)) / cols);
    const keyH = Math.floor((boardH - innerPadY * 2 - gapY * (DEFAULT_ROWS.length - 1)) / DEFAULT_ROWS.length);

    const tiles = [];
    let boundCount = 0;
    let customCount = 0;

    DEFAULT_ROWS.forEach((rowKeys, rowIdx) => {
      const rowWidth = rowKeys.length * (keyW + gapX) - gapX;
      const rowX = Math.round((W - rowWidth) / 2);
      rowKeys.forEach((letter, colIdx) => {
        const meta = keyIndex.get(letter) || { key: letter, label: '', state: 'unbound', actionId: '' };
        const state = meta.state || (meta.label ? 'bound' : 'unbound');
        const isBound = state === 'bound' || state === 'custom';
        if (isBound) boundCount += 1;
        if (state === 'custom') customCount += 1;
        tiles.push({
          key: letter,
          row: rowIdx,
          col: colIdx,
          x: rowX + colIdx * (keyW + gapX),
          y: boardY + innerPadY + rowIdx * (keyH + gapY),
          w: keyW,
          h: keyH,
          label: String(meta.label || '').trim().slice(0, 10),
          hint: String(meta.hint || '').trim(),
          state,
          actionId: String(meta.actionId || ''),
          isBound
        });
      });
    });

    const recipeCount = Array.isArray(recipes) ? recipes.length : 0;

    return {
      width: W,
      height: H,
      title: String(title || '我的 38 键随序桌搭').trim().slice(0, 48),
      subtitle: String(subtitle || 'Alt + 字母 · Windows 随手工作台').trim().slice(0, 64),
      themeName: String(themeName || 'mist'),
      board: { x: padX, y: boardY, w: boardW, h: boardH },
      tiles,
      stats: {
        totalKeys: tiles.length,
        boundCount,
        customCount,
        recipeCount
      }
    };
  }

  function roundedRectPath(ctx, x, y, w, h, r) {
    const radius = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  function truncateCanvasText(ctx, text, maxWidth) {
    const raw = String(text || '');
    if (!raw || typeof ctx.measureText !== 'function') return raw;
    if (ctx.measureText(raw).width <= maxWidth) return raw;
    let out = raw;
    while (out.length > 1 && ctx.measureText(out + '…').width > maxWidth) {
      out = out.slice(0, -1);
    }
    return out + '…';
  }

  function drawPill(ctx, x, y, text, bgColor, fgColor, borderColor) {
    ctx.font = '600 14px "MiSans VF", "Segoe UI", system-ui, sans-serif';
    const textW = typeof ctx.measureText === 'function' ? ctx.measureText(text).width : text.length * 10;
    const pillW = Math.round(textW + 26);
    const pillH = 32;
    roundedRectPath(ctx, x, y, pillW, pillH, 16);
    if (bgColor) {
      ctx.fillStyle = bgColor;
      ctx.fill();
    }
    if (borderColor) {
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    if (fgColor) {
      ctx.fillStyle = fgColor;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText(text, x + 13, y + pillH / 2 + 0.5);
    }
    return pillW;
  }

  /**
   * 使用当前主题 CSS 变量在 HTML5 Canvas 上绘制高清（支持 2x Retina）38 键桌搭海报。
   */
  function renderKeymapPoster(canvas, model, options = {}) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new Error('需要有效的 Canvas 元素');
    }
    const data = model && model.tiles ? model : buildPosterModel(model || {});
    const dpr = Math.max(1, Math.min(2, Number(options.scale) || 2));
    const palette = { ...readThemePalette(options.document), ...(options.palette || {}) };

    const cPaper = palette['--paper'] || palette['--paper-soft'] || '';
    const cRaised = palette['--paper-raised'] || cPaper;
    const cSoft = palette['--paper-soft'] || cPaper;
    const cSink = palette['--paper-sink'] || cSoft;
    const cInk = palette['--ink'] || '';
    const cInkSoft = palette['--ink-soft'] || cInk;
    const cInkMuted = palette['--ink-muted'] || cInkSoft;
    const cLine = palette['--line'] || cInkMuted;
    const cLineStrong = palette['--line-strong'] || cLine;
    const cAccent = palette['--accent-9'] || cInk;
    const cAccentSoft = palette['--accent-3'] || cSoft;
    const cAccentDeep = palette['--accent-11'] || cInk;
    const cOnAccent = palette['--on-accent'] || cRaised;
    const cCustomBg = palette['--blue-3'] || cAccentSoft;
    const cCustomFg = palette['--blue-11'] || cAccentDeep;
    const cBadgeBg = palette['--jade-3'] || cAccentSoft;
    const cBadgeFg = palette['--jade-11'] || cAccentDeep;

    canvas.width = data.width * dpr;
    canvas.height = data.height * dpr;
    const ctx = canvas.getContext('2d');
    if (typeof ctx.save === 'function') ctx.save();
    if (typeof ctx.scale === 'function') ctx.scale(dpr, dpr);

    // 1. 整体背景渐变
    if (typeof ctx.createLinearGradient === 'function' && cPaper && cSoft) {
      const grad = ctx.createLinearGradient(0, 0, data.width, data.height);
      grad.addColorStop(0, cPaper);
      grad.addColorStop(1, cSoft);
      ctx.fillStyle = grad;
    } else if (cPaper) {
      ctx.fillStyle = cPaper;
    }
    ctx.fillRect(0, 0, data.width, data.height);

    // 顶部细装饰强调条
    if (cAccent) {
      ctx.fillStyle = cAccent;
      ctx.fillRect(0, 0, data.width, 6);
    }

    // 2. 顶部品牌与标题栏
    const headerX = data.board.x;
    const headerY = 44;

    // 品牌徽章
    roundedRectPath(ctx, headerX, headerY, 48, 48, 14);
    ctx.fillStyle = cAccent;
    ctx.fill();
    ctx.fillStyle = cOnAccent;
    ctx.font = '700 22px "MiSans VF", "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('序', headerX + 24, headerY + 25);

    // 主副标题
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = cInk;
    ctx.font = '700 28px "MiSans VF", "Segoe UI", system-ui, sans-serif';
    ctx.fillText(data.title, headerX + 64, headerY + 24);
    ctx.fillStyle = cInkMuted;
    ctx.font = '500 14px "MiSans VF", "Segoe UI", system-ui, sans-serif';
    ctx.fillText(data.subtitle, headerX + 64, headerY + 46);

    // 右上角统计徽章组（已绑键数 + 组合动作数 + 主题名）
    const badges = [
      { text: `已绑定 ${data.stats.boundCount} / ${data.stats.totalKeys} 键`, bg: cAccent, fg: cOnAccent, border: '' },
      { text: `组合动作 ${data.stats.recipeCount}`, bg: cBadgeBg, fg: cBadgeFg, border: cLine },
      { text: `主题 · ${data.themeName}`, bg: cRaised, fg: cInkSoft, border: cLineStrong }
    ];
    let rightCursor = data.board.x + data.board.w;
    for (let i = badges.length - 1; i >= 0; i -= 1) {
      const b = badges[i];
      ctx.font = '600 14px "MiSans VF", "Segoe UI", system-ui, sans-serif';
      const estW = Math.round((typeof ctx.measureText === 'function' ? ctx.measureText(b.text).width : b.text.length * 10) + 26);
      rightCursor -= estW;
      drawPill(ctx, rightCursor, headerY + 8, b.text, b.bg, b.fg, b.border);
      rightCursor -= 10;
    }

    // 3. 38 键键盘托盘容器
    roundedRectPath(ctx, data.board.x, data.board.y, data.board.w, data.board.h, 24);
    ctx.fillStyle = cRaised;
    ctx.fill();
    ctx.strokeStyle = cLineStrong;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // 4. 逐个绘制 38 枚居中键帽
    for (const tile of data.tiles) {
      const isCustom = tile.state === 'custom';
      const isBound = tile.isBound;

      // 键帽底座微阴影描边
      roundedRectPath(ctx, tile.x, tile.y + 3, tile.w, tile.h, 13);
      ctx.fillStyle = isBound ? cLine : cSink;
      ctx.fill();

      // 键帽主体
      roundedRectPath(ctx, tile.x, tile.y, tile.w, tile.h, 13);
      ctx.fillStyle = isCustom ? cCustomBg : isBound ? cPaper : cSoft;
      ctx.fill();
      ctx.strokeStyle = isBound ? cLineStrong : cLine;
      ctx.lineWidth = isBound ? 1.4 : 1;
      ctx.stroke();

      // 左上角键帽字母
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.font = isBound
        ? '700 17px "MiSans VF", "Segoe UI", system-ui, sans-serif'
        : '600 15px "MiSans VF", "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = isCustom ? cCustomFg : isBound ? cInk : cInkMuted;
      ctx.fillText(tile.key, tile.x + 11, tile.y + 10);

      // 右上角绑定状态点
      if (isBound) {
        ctx.beginPath();
        ctx.arc(tile.x + tile.w - 13, tile.y + 17, 3.5, 0, Math.PI * 2);
        ctx.fillStyle = isCustom ? cCustomFg : cAccent;
        ctx.fill();
      }

      // 底部功能名标签
      if (tile.label) {
        ctx.font = '600 13px "MiSans VF", "Segoe UI", system-ui, sans-serif';
        ctx.fillStyle = isCustom ? cCustomFg : cInkSoft;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        const fitted = truncateCanvasText(ctx, tile.label, tile.w - 18);
        ctx.fillText(fitted, tile.x + 10, tile.y + tile.h - 11);
      }
    }

    // 5. 底部随序品牌印记
    const footY = data.height - 34;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '600 13px "MiSans VF", "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = cInkMuted;
    ctx.fillText('SUIRA 随序 · 本地优先 Windows 随手工作台', headerX, footY);

    ctx.textAlign = 'right';
    ctx.fillText('可导出 .suira-keymap.json 一键分享同款键位', data.board.x + data.board.w, footY);

    if (typeof ctx.restore === 'function') ctx.restore();
    return {
      width: canvas.width,
      height: canvas.height,
      logicalWidth: data.width,
      logicalHeight: data.height,
      model: data
    };
  }

  return {
    DEFAULT_ROWS,
    TOKEN_LIST,
    readThemePalette,
    buildPosterModel,
    renderKeymapPoster
  };
});
