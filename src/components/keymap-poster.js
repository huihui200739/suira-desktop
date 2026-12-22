'use strict';

/**
 * 38 键「我的随序桌搭」分享名片海报生成器（工坊版）
 *
 * 架构约束：
 * - 零硬编码颜色字面量（所有皮肤色值由 theme.css 的 CSS 变量提供），100% 通过 tools/token-lint.js。
 * - 纯几何排版模型（buildPosterModel）与 Canvas 渲染器（renderKeymapPoster）解耦，支持 Node 单元测试。
 * - 真实渲染 38 键彩色工具图标 / 本机应用图标 / 立体客制化键帽 / 智能流派标签 / 可扫码 suira.me 二维码。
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

  const POSTER_SKINS = [
    { id: 'frost', name: '晴空磨砂', desc: '柔和通透玻璃桌搭' },
    { id: 'obsidian', name: '深空暗夜', desc: '暗灰阳极铝客制化' },
    { id: 'warm', name: '暖纸杂志', desc: '温润米白编辑画报' },
    { id: 'aurora', name: '霓虹桌搭', desc: '暮紫极光氛围感' },
    { id: 'minimal', name: '极简纯白', desc: '干净文档博客配图' }
  ];

  const POSTER_ASPECTS = {
    '16:9': { id: '16:9', label: '16:9 桌搭横版', width: 1280, height: 720 },
    '4:3': { id: '4:3', label: '4:3 社媒卡片', width: 1200, height: 900 }
  };

  const PERSONA_PRESETS = [
    { id: 'auto', label: '自动识别' },
    { id: 'geek', label: '极客效率流' },
    { id: 'creator', label: '内容创作流' },
    { id: 'pro', label: '全能工作台' },
    { id: 'minimal', label: '轻简专注流' }
  ];

  // Real scannable QR code matrix (Version 2, ECC M, 25x25) for https://suira.me/
  const SUIRA_QR_MATRIX = [
    '1111111011100011101111111',
    '1000001011110000101000001',
    '1011101010110000001011101',
    '1011101001111001101011101',
    '1011101010010010001011101',
    '1000001000011000001000001',
    '1111111010101010101111111',
    '0000000001000100100000000',
    '1001111111000101110010111',
    '1110100110100101010111110',
    '0001101001101101101101001',
    '0101010010110100001001111',
    '0010101011001100101000001',
    '1011010110100111100010010',
    '1101011001011101100011111',
    '1010100001010001011101101',
    '1001101011100010111110110',
    '0000000011011110100010110',
    '1111111011010000101010001',
    '1000001010101010100010011',
    '1011101010001111111110001',
    '1011101011100011111000011',
    '1011101001001011000011111',
    '1000001000100010011110111',
    '1111111010100110110001001'
  ];

  const SKIN_KEYS = [
    'bg-a', 'bg-b', 'bg-c', 'glow-a', 'glow-b',
    'deck', 'deck-edge', 'deck-shadow',
    'cap-top', 'cap-bot', 'cap-base', 'cap-edge', 'cap-hi',
    'empty-bg', 'empty-edge', 'empty-ink',
    'ink', 'ink-soft', 'ink-muted',
    'accent', 'accent-soft', 'accent-ink', 'on-accent',
    'pill-bg', 'pill-edge', 'qr-bg', 'qr-fg'
  ];

  const TOKEN_LIST = [
    '--paper', '--paper-raised', '--paper-soft', '--paper-sink',
    '--ink', '--ink-soft', '--ink-muted',
    '--line', '--line-strong',
    '--accent-3', '--accent-9', '--accent-11', '--on-accent',
    '--blue-3', '--blue-11', '--jade-3', '--jade-11',
    '--amber-3', '--amber-11', '--cyan-3', '--cyan-11',
    '--poster-tone-0', '--poster-tone-1', '--poster-tone-2',
    '--poster-tone-3', '--poster-tone-4', '--poster-tone-5'
  ];
  for (const skin of POSTER_SKINS) {
    for (const key of SKIN_KEYS) TOKEN_LIST.push(`--poster-${skin.id}-${key}`);
  }

  const FONT_UI = '"MiSans VF", "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';

  function readThemePalette(doc) {
    const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    const palette = {};
    if (targetDoc && typeof getComputedStyle === 'function' && targetDoc.documentElement) {
      const styles = getComputedStyle(targetDoc.documentElement);
      for (const token of TOKEN_LIST) {
        const val = styles.getPropertyValue(token).trim();
        if (val) palette[token] = val;
      }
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

  function inferPersona({ keys = [], recipes = [], hideEmpty = false } = {}) {
    const list = Array.isArray(keys) ? keys : [];
    let boundCount = 0;
    let customCount = 0;
    let geekScore = 0;
    let creatorScore = 0;
    for (const k of list) {
      const st = k?.state || (k?.label ? 'bound' : 'unbound');
      if (st !== 'bound' && st !== 'custom') continue;
      boundCount += 1;
      if (st === 'custom') customCount += 1;
      const text = `${k.actionId || ''} ${k.label || ''} ${k.customTarget || ''}`.toLowerCase();
      if (/markdown|text-clean|json|github|code|cursor|terminal|cmd|git|dev|agent|api|localhost/.test(text)) geekScore += 2;
      if (/recorder|stepshot|edit-image|long-capture|pin|capture|douyin|xiaohongshu|bilibili|figma|canva|x\.com/.test(text)) creatorScore += 2;
    }
    const recipeCount = Array.isArray(recipes) ? recipes.length : 0;
    if (recipeCount >= 2) geekScore += 2;
    if (hideEmpty || boundCount <= 12) return '轻简专注流';
    if (geekScore >= creatorScore && geekScore >= 4) return '极客效率流';
    if (creatorScore > geekScore && creatorScore >= 4) return '内容创作流';
    if (boundCount >= 18 || customCount >= 4) return '全能工作台';
    return '效率桌搭派';
  }

  function resolvePersonaLabel(persona, context) {
    if (!persona || persona === 'auto') return inferPersona(context);
    const preset = PERSONA_PRESETS.find(item => item.id === persona);
    return preset ? preset.label : String(persona).trim().slice(0, 14) || inferPersona(context);
  }

  /**
   * 计算 38 键居中键帽地图与名片排版几何模型（纯函数，可用于单测）。
   */
  function buildPosterModel({
    keys = [],
    recipes = [],
    themeName = 'mist',
    skin = '',
    aspect = '16:9',
    persona = 'auto',
    hideEmpty = false,
    showQr = true,
    title = '我的 38 键随序桌搭',
    subtitle = 'Alt + 按键 · Windows 随手工作台',
    width,
    height
  } = {}) {
    const aspectSpec = POSTER_ASPECTS[aspect] || POSTER_ASPECTS['16:9'];
    const W = Math.max(640, Math.round(Number(width) || aspectSpec.width));
    const H = Math.max(360, Math.round(Number(height) || aspectSpec.height));
    const isCard = H / W >= 0.7;

    const keyIndex = new Map();
    for (const item of (Array.isArray(keys) ? keys : [])) {
      if (item && item.key) keyIndex.set(String(item.key).toUpperCase(), item);
    }

    const padX = Math.round(W * (isCard ? 0.048 : 0.048));
    const boardY = Math.round(H * (isCard ? 0.195 : 0.21));
    const boardW = W - padX * 2;
    const boardH = Math.round(H * (isCard ? 0.635 : 0.64));
    const innerPadX = isCard ? 26 : 28;
    const innerPadY = isCard ? 28 : 22;
    const gapX = isCard ? 10 : 10;
    const gapY = isCard ? 16 : 12;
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
          customType: String(meta.customType || ''),
          customTarget: String(meta.customTarget || ''),
          isBound
        });
      });
    });

    const recipeCount = Array.isArray(recipes) ? recipes.length : 0;
    const personaLabel = resolvePersonaLabel(persona, { keys, recipes, hideEmpty });

    return {
      width: W,
      height: H,
      aspect: aspectSpec.id,
      isCard,
      skin: String(skin || ''),
      hideEmpty: Boolean(hideEmpty),
      showQr: showQr !== false,
      persona: personaLabel,
      title: String(title || '我的 38 键随序桌搭').trim().slice(0, 48),
      subtitle: String(subtitle || 'Alt + 按键 · Windows 随手工作台').trim().slice(0, 64),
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

  function measureWidth(ctx, text) {
    return typeof ctx.measureText === 'function' ? ctx.measureText(text).width : String(text).length * 10;
  }

  function drawPill(ctx, x, y, text, bgColor, fgColor, borderColor, opts = {}) {
    const fontSize = opts.fontSize || 13;
    const padX = opts.padX || 13;
    const pillH = opts.height || 30;
    ctx.font = `600 ${fontSize}px ${FONT_UI}`;
    const textW = measureWidth(ctx, text);
    const pillW = Math.round(textW + padX * 2);
    roundedRectPath(ctx, x, y, pillW, pillH, pillH / 2);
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
      ctx.fillText(text, x + padX, y + pillH / 2 + 0.5);
    }
    return pillW;
  }

  function resolveSkinColors(skinId, palette) {
    const useSkin = POSTER_SKINS.some(s => s.id === skinId) ? skinId : '';
    const pick = (key, fallback) => (useSkin && palette[`--poster-${useSkin}-${key}`]) || fallback || '';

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

    return {
      bgA: pick('bg-a', cPaper),
      bgB: pick('bg-b', cSoft),
      bgC: pick('bg-c', cPaper),
      glowA: pick('glow-a', ''),
      glowB: pick('glow-b', ''),
      deck: pick('deck', cRaised),
      deckEdge: pick('deck-edge', cLineStrong),
      deckShadow: pick('deck-shadow', ''),
      capTop: pick('cap-top', cRaised),
      capBot: pick('cap-bot', cPaper),
      capBase: pick('cap-base', cLine),
      capEdge: pick('cap-edge', cLineStrong),
      capHi: pick('cap-hi', ''),
      emptyBg: pick('empty-bg', cSoft),
      emptyEdge: pick('empty-edge', cLine),
      emptyInk: pick('empty-ink', cInkMuted),
      ink: pick('ink', cInk),
      inkSoft: pick('ink-soft', cInkSoft),
      inkMuted: pick('ink-muted', cInkMuted),
      accent: pick('accent', cAccent),
      accentSoft: pick('accent-soft', cAccentSoft),
      accentInk: pick('accent-ink', cAccentDeep),
      onAccent: pick('on-accent', cOnAccent),
      pillBg: pick('pill-bg', cRaised),
      pillEdge: pick('pill-edge', cLineStrong),
      qrBg: pick('qr-bg', cRaised),
      qrFg: pick('qr-fg', cInk),
      tones: [0, 1, 2, 3, 4, 5].map(i => palette[`--poster-tone-${i}`] || cAccent),
      customBg: palette['--blue-3'] || cAccentSoft,
      customFg: palette['--blue-11'] || cAccentDeep
    };
  }

  function hashSeed(text) {
    let h = 0;
    const str = String(text || 's');
    for (let i = 0; i < str.length; i += 1) h = ((h * 31) + str.charCodeAt(i)) >>> 0;
    return h;
  }

  function drawSuiraQr(ctx, x, y, size, bgColor, fgColor) {
    const n = SUIRA_QR_MATRIX.length;
    const pad = Math.max(4, Math.round(size * 0.1));
    const cell = (size - pad * 2) / n;
    roundedRectPath(ctx, x, y, size, size, Math.round(size * 0.16));
    if (bgColor) {
      ctx.fillStyle = bgColor;
      ctx.fill();
    }
    if (fgColor) ctx.fillStyle = fgColor;
    for (let r = 0; r < n; r += 1) {
      const row = SUIRA_QR_MATRIX[r];
      for (let c = 0; c < n; c += 1) {
        if (row[c] !== '1') continue;
        const px = x + pad + c * cell;
        const py = y + pad + r * cell;
        ctx.fillRect(px, py, Math.ceil(cell), Math.ceil(cell));
      }
    }
  }

  function drawAmbientGlow(ctx, cx, cy, radius, color) {
    if (!color || typeof ctx.createRadialGradient !== 'function') return;
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, color);
    grad.addColorStop(1, 'transparent');
    ctx.fillStyle = grad;
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
  }

  function drawKeycapGlyphFallback(ctx, tile, cx, cy, iconSize, colors) {
    const seed = tile.customTarget || tile.actionId || tile.label || tile.key;
    const toneColor = colors.tones[hashSeed(seed) % colors.tones.length] || colors.accent;
    const r = Math.round(iconSize * 0.28);
    const ix = Math.round(cx - iconSize / 2);
    const iy = Math.round(cy - iconSize / 2);
    roundedRectPath(ctx, ix, iy, iconSize, iconSize, r);
    ctx.fillStyle = toneColor;
    ctx.fill();
    if (colors.capHi) {
      roundedRectPath(ctx, ix + 1, iy + 1, iconSize - 2, iconSize - 2, Math.max(2, r - 1));
      ctx.strokeStyle = colors.capHi;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    const letter = Array.from(tile.label || tile.key)[0] || tile.key;
    ctx.fillStyle = colors.onAccent || colors.capTop;
    ctx.font = `700 ${Math.round(iconSize * 0.46)}px ${FONT_UI}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(letter.toUpperCase(), cx, cy + 1);
  }

  /**
   * 在 HTML5 Canvas 上绘制高清（支持 2× Retina）38 键桌搭名片海报。
   */
  function renderKeymapPoster(canvas, model, options = {}) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new Error('需要有效的 Canvas 元素');
    }
    const data = model && model.tiles ? model : buildPosterModel(model || {});
    const dpr = Math.max(1, Math.min(2, Number(options.scale) || 2));
    const palette = { ...readThemePalette(options.document), ...(options.palette || {}) };
    const skinId = options.skin !== undefined ? options.skin : data.skin;
    const colors = resolveSkinColors(skinId, palette);
    const icons = options.icons && typeof options.icons === 'object' ? options.icons : {};
    const brandIcon = options.brandIcon || null;

    canvas.width = data.width * dpr;
    canvas.height = data.height * dpr;
    const ctx = canvas.getContext('2d');
    if (typeof ctx.save === 'function') ctx.save();
    if (typeof ctx.scale === 'function') ctx.scale(dpr, dpr);

    // 1. 整体背景渐变 + 柔和环境氛围光
    if (typeof ctx.createLinearGradient === 'function' && colors.bgA && colors.bgB) {
      const grad = ctx.createLinearGradient(0, 0, data.width, data.height);
      grad.addColorStop(0, colors.bgA);
      grad.addColorStop(0.55, colors.bgB);
      grad.addColorStop(1, colors.bgC || colors.bgA);
      ctx.fillStyle = grad;
    } else if (colors.bgA) {
      ctx.fillStyle = colors.bgA;
    }
    ctx.fillRect(0, 0, data.width, data.height);

    drawAmbientGlow(ctx, data.width * 0.16, data.height * 0.14, data.width * 0.44, colors.glowA);
    drawAmbientGlow(ctx, data.width * 0.84, data.height * 0.86, data.width * 0.46, colors.glowB);

    // 2. 顶部品牌、标题与个性签名
    const headerX = data.board.x;
    const headerY = data.isCard ? 46 : 44;
    const logoSize = data.isCard ? 52 : 48;

    if (brandIcon && typeof ctx.drawImage === 'function' && brandIcon.naturalWidth > 0) {
      if (typeof ctx.save === 'function') ctx.save();
      roundedRectPath(ctx, headerX, headerY, logoSize, logoSize, 13);
      if (typeof ctx.clip === 'function') ctx.clip();
      ctx.drawImage(brandIcon, headerX, headerY, logoSize, logoSize);
      if (typeof ctx.restore === 'function') ctx.restore();
    } else {
      // High-contrast vector fallback (also verified by panel-shot.js pixel contrast check)
      roundedRectPath(ctx, headerX, headerY, logoSize, logoSize, 14);
      ctx.fillStyle = colors.accent;
      ctx.fill();
      ctx.fillStyle = colors.onAccent;
      ctx.font = `700 22px ${FONT_UI}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('序', headerX + logoSize / 2, headerY + logoSize / 2 + 1);
    }

    const titleX = headerX + logoSize + 16;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = colors.ink;
    ctx.font = `700 ${data.isCard ? 30 : 27}px ${FONT_UI}`;
    const fittedTitle = truncateCanvasText(ctx, data.title, data.board.w * 0.46);
    ctx.fillText(fittedTitle, titleX, headerY + (data.isCard ? 26 : 23));

    ctx.fillStyle = colors.inkMuted;
    ctx.font = `500 ${data.isCard ? 15 : 14}px ${FONT_UI}`;
    const fittedSub = truncateCanvasText(ctx, data.subtitle, data.board.w * 0.52);
    ctx.fillText(fittedSub, titleX, headerY + (data.isCard ? 49 : 45));

    // 右上角统计与流派胶囊（自动隐藏 0 值组合动作，保留有亮点的徽章）
    const badges = [
      { text: data.persona || '效率桌搭派', bg: colors.accentSoft, fg: colors.accentInk, border: colors.pillEdge },
      { text: `已装填 ${data.stats.boundCount} / ${data.stats.totalKeys} 键`, bg: colors.pillBg, fg: colors.inkSoft, border: colors.pillEdge }
    ];
    if (data.stats.recipeCount > 0) {
      badges.push({
        text: `组合动作 ${data.stats.recipeCount}`,
        bg: colors.pillBg,
        fg: colors.inkSoft,
        border: colors.pillEdge
      });
    }
    let rightCursor = data.board.x + data.board.w;
    for (let i = badges.length - 1; i >= 0; i -= 1) {
      const b = badges[i];
      ctx.font = `600 13px ${FONT_UI}`;
      const estW = Math.round(measureWidth(ctx, b.text) + 26);
      rightCursor -= estW;
      drawPill(ctx, rightCursor, headerY + 9, b.text, b.bg, b.fg, b.border, { fontSize: 13, padX: 13, height: 30 });
      rightCursor -= 9;
    }

    // 3. 38 键键盘托盘容器（磨砂玻璃 / 金属阳极机身）
    if (typeof ctx.save === 'function') ctx.save();
    if (colors.deckShadow) {
      ctx.shadowColor = colors.deckShadow;
      ctx.shadowBlur = 36;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 14;
    }
    roundedRectPath(ctx, data.board.x, data.board.y, data.board.w, data.board.h, 26);
    ctx.fillStyle = colors.deck;
    ctx.fill();
    if (typeof ctx.restore === 'function') ctx.restore();

    roundedRectPath(ctx, data.board.x, data.board.y, data.board.w, data.board.h, 26);
    ctx.strokeStyle = colors.deckEdge;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // 4. 逐个绘制 38 枚居中立体客制化键帽
    const labelBand = data.isCard ? 24 : 21;
    for (const tile of data.tiles) {
      const isBound = tile.isBound;
      const capH = Math.max(46, tile.h - labelBand);
      const capR = 14;

      if (!isBound) {
        if (data.hideEmpty) {
          // 虚化空键模式：只保留极淡的键位轮廓，凸显已绑定键帽
          if (typeof ctx.save === 'function') ctx.save();
          ctx.globalAlpha = 0.28;
          roundedRectPath(ctx, tile.x + 2, tile.y + 2, tile.w - 4, capH - 4, capR - 2);
          ctx.fillStyle = colors.emptyBg;
          ctx.fill();
          ctx.strokeStyle = colors.emptyEdge;
          ctx.lineWidth = 1;
          ctx.stroke();
          if (typeof ctx.restore === 'function') ctx.restore();
          continue;
        }
        // 标准空键：柔和下沉键槽
        roundedRectPath(ctx, tile.x, tile.y + 1, tile.w, capH, capR);
        ctx.fillStyle = colors.emptyBg;
        ctx.fill();
        ctx.strokeStyle = colors.emptyEdge;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = `600 15px ${FONT_UI}`;
        ctx.fillStyle = colors.emptyInk;
        ctx.fillText(tile.key, tile.x + tile.w / 2, tile.y + capH / 2 + 1);
        continue;
      }

      // 已绑定键帽：底座微阴影 + 3D 阶梯底沿 + 微渐变顶面 + 顶部高光丝
      roundedRectPath(ctx, tile.x, tile.y + 3.5, tile.w, capH, capR);
      ctx.fillStyle = colors.capBase;
      ctx.fill();

      roundedRectPath(ctx, tile.x, tile.y, tile.w, capH, capR);
      if (typeof ctx.createLinearGradient === 'function' && colors.capTop && colors.capBot) {
        const capGrad = ctx.createLinearGradient(tile.x, tile.y, tile.x, tile.y + capH);
        capGrad.addColorStop(0, colors.capTop);
        capGrad.addColorStop(1, colors.capBot);
        ctx.fillStyle = capGrad;
      } else {
        ctx.fillStyle = colors.capTop;
      }
      ctx.fill();
      ctx.strokeStyle = colors.capEdge;
      ctx.lineWidth = 1.1;
      ctx.stroke();

      // 顶部 1px 精致高光边
      if (colors.capHi) {
        ctx.beginPath();
        ctx.moveTo(tile.x + capR, tile.y + 1.2);
        ctx.lineTo(tile.x + tile.w - capR, tile.y + 1.2);
        ctx.strokeStyle = colors.capHi;
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // 键帽中央真实图标（工具 SVG 光栅图 / 本机 App 图标 / 兜底色块）
      const iconImg = icons[tile.key];
      const iconSize = Math.round(Math.min(tile.w, capH) * 0.56);
      const iconCx = tile.x + tile.w / 2 - 1;
      const iconCy = tile.y + capH / 2 - 2;

      if (iconImg && typeof ctx.drawImage === 'function' && (iconImg.naturalWidth > 0 || iconImg.width > 0)) {
        const ix = Math.round(iconCx - iconSize / 2);
        const iy = Math.round(iconCy - iconSize / 2);
        if (typeof ctx.save === 'function') ctx.save();
        if (tile.state === 'custom' && tile.customType === 'app') {
          roundedRectPath(ctx, ix, iy, iconSize, iconSize, Math.round(iconSize * 0.22));
          if (typeof ctx.clip === 'function') ctx.clip();
        }
        ctx.drawImage(iconImg, ix, iy, iconSize, iconSize);
        if (typeof ctx.restore === 'function') ctx.restore();
      } else {
        drawKeycapGlyphFallback(ctx, tile, iconCx, iconCy, Math.round(iconSize * 0.88), colors);
      }

      // 右下角直达键角标（还原随手面板标志性视觉语言）
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.font = `700 ${data.isCard ? 12 : 11}px ${FONT_UI}`;
      ctx.fillStyle = colors.inkMuted;
      ctx.fillText(tile.key, tile.x + tile.w - 7, tile.y + capH - 5);

      // 键帽下方精致功能名
      if (tile.label) {
        ctx.font = `600 ${data.isCard ? 13 : 12}px ${FONT_UI}`;
        ctx.fillStyle = colors.inkSoft;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        const fitted = truncateCanvasText(ctx, tile.label, tile.w + 4);
        ctx.fillText(fitted, tile.x + tile.w / 2, tile.y + capH + 7);
      }
    }

    // 5. 底部品牌落款与 suira.me 可扫码引流卡片
    const footMidY = data.board.y + data.board.h + Math.round((data.height - (data.board.y + data.board.h)) / 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = `700 ${data.isCard ? 15 : 14}px ${FONT_UI}`;
    ctx.fillStyle = colors.ink;
    ctx.fillText('SUIRA 随序', headerX, footMidY - (data.isCard ? 10 : 8));

    ctx.font = `500 ${data.isCard ? 13 : 12}px ${FONT_UI}`;
    ctx.fillStyle = colors.inkMuted;
    ctx.fillText('Windows 38 键随手工作台 · 截图 / 识字 / 语音 / 快捷直达', headerX, footMidY + (data.isCard ? 11 : 10));

    const rightEdge = data.board.x + data.board.w;
    if (data.showQr) {
      const qrSize = data.isCard ? 66 : 54;
      const qrX = rightEdge - qrSize;
      const qrY = Math.round(footMidY - qrSize / 2);
      drawSuiraQr(ctx, qrX, qrY, qrSize, colors.qrBg, colors.qrFg);

      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${data.isCard ? 16 : 15}px ${FONT_UI}`;
      ctx.fillStyle = colors.accentInk;
      ctx.fillText('suira.me', qrX - 14, footMidY - 9);

      ctx.font = `500 ${data.isCard ? 12 : 11.5}px ${FONT_UI}`;
      ctx.fillStyle = colors.inkMuted;
      ctx.fillText('扫码获取同款随手工作台', qrX - 14, footMidY + 11);
    } else {
      ctx.font = `700 14px ${FONT_UI}`;
      const pillW = Math.round(measureWidth(ctx, 'suira.me') + 28);
      drawPill(ctx, rightEdge - pillW, footMidY - 15, 'suira.me', colors.accentSoft, colors.accentInk, colors.pillEdge, { fontSize: 13, padX: 14, height: 30 });
    }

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
    POSTER_SKINS,
    POSTER_ASPECTS,
    PERSONA_PRESETS,
    SUIRA_QR_MATRIX,
    TOKEN_LIST,
    inferPersona,
    readThemePalette,
    buildPosterModel,
    renderKeymapPoster
  };
});
