'use strict';
/**
 * Shared pure-logic helpers for screenshot overlay & image editor:
 * - Smart window / child-control snap hierarchy resolution
 * - Annotation geometry, hit-testing, translation, and cloning (secondary editing)
 * - CleanShot-X-style beautify frame geometry & preset definitions (color tokens only)
 *
 * Works both in browser (window.SuiraOverlayTools) and Node unit tests (module.exports).
 */
(function (root) {
  function rectArea(r) {
    return Math.max(0, r.width) * Math.max(0, r.height);
  }

  function pointInRect(p, r) {
    return p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
  }

  function rectKey(r) {
    return `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`;
  }

  function rectContains(outer, inner) {
    return outer.x <= inner.x + 1 && outer.y <= inner.y + 1
      && outer.x + outer.width >= inner.x + inner.width - 1
      && outer.y + outer.height >= inner.y + inner.height - 1;
  }

  /**
   * Build the snap hierarchy stack under cursor `p` (from deepest non-occluded child control -> parent window -> display).
   * Respects front-to-back Z-order for both top-level windows and sibling child controls.
   */
  function buildSnapStack(p, snapRects, displays, virtualBounds) {
    const stack = [];
    const seen = new Set();
    const push = (rect, kind) => {
      if (!rect || rect.width < 12 || rect.height < 12) return;
      const key = rectKey(rect);
      if (seen.has(key)) return;
      seen.add(key);
      stack.push({ x: rect.x, y: rect.y, w: rect.width, h: rect.height, kind });
    };

    if (Array.isArray(snapRects)) {
      const topWindow = snapRects.find((win) => pointInRect(p, win));
      if (topWindow) {
        const allChildren = Array.isArray(topWindow.children) ? topWindow.children : [];
        const parentById = new Map();
        for (const c of allChildren) if (c && c.id !== undefined) parentById.set(c.id, c.parent);
        const isDescendant = (child, ancestor) => {
          if (child?.id === undefined || ancestor?.id === undefined) return rectContains(ancestor, child);
          let cur = child.parent;
          const walked = new Set();
          while (cur !== undefined && !walked.has(cur)) {
            if (cur === ancestor.id) return true;
            walked.add(cur);
            cur = parentById.get(cur);
          }
          return false;
        };
        const hitInZOrder = allChildren.filter((child) => pointInRect(p, child));
        const visibleChain = [];
        for (const child of hitInZOrder) {
          // An earlier sibling in Z-order that covers `p` and is not a real HWND ancestor occludes `child`.
          const occluded = visibleChain.some((earlier) => !isDescendant(child, earlier));
          if (!occluded) visibleChain.push(child);
        }
        visibleChain.sort((a, b) => rectArea(a) - rectArea(b));
        for (const child of visibleChain) push(child, 'control');
        push(topWindow, 'window');
      }
    }

    if (Array.isArray(displays) && virtualBounds) {
      for (const display of displays) {
        if (!display?.bounds) continue;
        const local = {
          x: display.bounds.x - virtualBounds.x,
          y: display.bounds.y - virtualBounds.y,
          width: display.bounds.width,
          height: display.bounds.height
        };
        if (pointInRect(p, local)) {
          push(local, 'screen');
          break;
        }
      }
    }
    return stack;
  }

  function estimateTextWidth(str, fontSize) {
    let units = 0;
    for (const ch of String(str || '')) units += ch.charCodeAt(0) > 255 ? 1 : 0.58;
    return units * fontSize;
  }

  function wrapTextLines(text, maxWidth, fontSize = 18, measureFn = null) {
    const rawLines = String(text || '').split(/\r?\n/);
    const limit = Number(maxWidth);
    if (!Number.isFinite(limit) || limit <= 0) return rawLines;
    const measure = typeof measureFn === 'function' ? measureFn : (s) => estimateTextWidth(s, fontSize);
    const out = [];
    for (const raw of rawLines) {
      if (!raw) { out.push(''); continue; }
      let line = '';
      let lastBreak = -1;
      for (const ch of raw) {
        const next = line + ch;
        if (measure(next) > limit && line.length > 0) {
          if (lastBreak > 0 && ch !== ' ' && /\S/.test(ch)) {
            out.push(line.slice(0, lastBreak).trimEnd());
            line = line.slice(lastBreak + 1) + ch;
          } else {
            out.push(line.trimEnd());
            line = ch === ' ' ? '' : ch;
          }
          lastBreak = line.lastIndexOf(' ');
        } else {
          line = next;
          if (ch === ' ') lastBreak = line.length - 1;
        }
      }
      if (line.length > 0) out.push(line);
    }
    return out.length ? out : [''];
  }

  function annotationBounds(item, measureFn = null) {
    if (!item) return null;
    if (['pen','highlighter','eraser','mosaicBrush'].includes(item.type)) {
      if (!item.points?.length) return null;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const pt of item.points) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      const pad = ['eraser','mosaicBrush'].includes(item.type) ? item.width*3 : item.type === 'highlighter' ? highlighterWidth(item) / 2 : Math.max(4, (item.width || 4) / 2);
      return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
    }
    if (item.type === 'arrow' || item.type === 'line') {
      const minX = Math.min(item.from.x, item.to.x);
      const minY = Math.min(item.from.y, item.to.y);
      const maxX = Math.max(item.from.x, item.to.x);
      const maxY = Math.max(item.from.y, item.to.y);
      const pad = Math.max(8, (item.width || 4) * 2);
      return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
    }
    if (item.type === 'steps') {
      const r = 14 * (item.unit || 1);
      return { x: item.x - r, y: item.y - r, w: r * 2, h: r * 2 };
    }
    if (item.type === 'sticker') {
      const size = item.size || 40;
      return { x: item.x - size / 2, y: item.y - size / 2, w: size, h: size };
    }
    if (item.type === 'text') {
      const unit = item.unit || 1;
      const fontSize = Math.max(14 * unit, (item.width || 4) * 4);
      const wrapLimit = Number(item.maxWidth) > 0 ? Number(item.maxWidth) * unit : 0;
      const measure = typeof measureFn === 'function' ? (str) => measureFn(str, fontSize, item.bold) : (str) => estimateTextWidth(str, fontSize);
      const lines = wrapTextLines(item.text || '', wrapLimit, fontSize, measure);
      const measuredMax = Math.max(28 * unit, ...lines.map((line) => Math.ceil(measure(line))));
      const width = wrapLimit > 0 ? Math.min(Math.max(measuredMax, 28 * unit), Math.ceil(wrapLimit)) : measuredMax;
      const height = Math.max(fontSize * 1.35, lines.length * fontSize * 1.35);
      return { x: item.x, y: item.y, w: width, h: height };
    }
    const x = Math.min(item.x, item.x + item.w);
    const y = Math.min(item.y, item.y + item.h);
    return { x, y, w: Math.abs(item.w), h: Math.abs(item.h) };
  }

  function distToSegment(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  }

  function hitTestSingle(item, p, tolerance = 8, measureFn = null) {
    if (!item || !p) return false;
    if (['pen','highlighter','eraser','mosaicBrush'].includes(item.type)) {
      if (item.type === 'eraser') return false;
      const pts = item.points || [];
      if (!pts.length) return false;
      const width = item.type === 'mosaicBrush' ? item.width * 6 : item.type === 'highlighter' ? highlighterWidth(item) : (item.width || 4);
      const hit = Math.max(tolerance, width / 2 + 4);
      if (pts.length === 1) return Math.hypot(p.x - pts[0].x, p.y - pts[0].y) <= hit;
      for (let i = 1; i < pts.length; i += 1) {
        if (distToSegment(p, pts[i - 1], pts[i]) <= hit) return true;
      }
      return false;
    }
    if (item.type === 'arrow' || item.type === 'line') {
      return distToSegment(p, item.from, item.to) <= Math.max(tolerance + 2, (item.width || 4) * 2);
    }
    if (item.type === 'steps') {
      const r = 14 * (item.unit || 1) + 4;
      return Math.hypot(p.x - item.x, p.y - item.y) <= r;
    }
    if (item.type === 'rect' || item.type === 'roundRect' || item.type === 'triangle' || item.type === 'diamond' || item.type === 'star') {
      const b = annotationBounds(item, measureFn);
      const hit = Math.max(tolerance, (item.width || 4) / 2 + 4);
      return p.x >= b.x - hit && p.x <= b.x + b.w + hit && p.y >= b.y - hit && p.y <= b.y + b.h + hit;
    }
    if (item.type === 'ellipse') {
      const b = annotationBounds(item, measureFn);
      const rx = b.w / 2, ry = b.h / 2;
      if (rx < 1 || ry < 1) return false;
      const cx = b.x + rx, cy = b.y + ry;
      const hit = Math.max(tolerance, (item.width || 4) / 2 + 4);
      const nxOuter = (p.x - cx) / (rx + hit), nyOuter = (p.y - cy) / (ry + hit);
      return nxOuter * nxOuter + nyOuter * nyOuter <= 1;
    }
    const b = annotationBounds(item, measureFn);
    if (!b) return false;
    return p.x >= b.x - 4 && p.x <= b.x + b.w + 4 && p.y >= b.y - 4 && p.y <= b.y + b.h + 4;
  }

  function hitTestAnnotations(annotations, p, tolerance = 8, measureFn = null) {
    if (!Array.isArray(annotations)) return null;
    for (let i = annotations.length - 1; i >= 0; i -= 1) {
      if (hitTestSingle(annotations[i], p, tolerance, measureFn)) return annotations[i];
    }
    return null;
  }

  function cloneAnnotation(item) {
    if (!item) return null;
    const copy = { ...item };
    if (Array.isArray(item.points)) copy.points = item.points.map((pt) => ({ x: pt.x, y: pt.y }));
    if (item.from) copy.from = { x: item.from.x, y: item.from.y };
    if (item.to) copy.to = { x: item.to.x, y: item.to.y };
    return copy;
  }

  function translateAnnotation(item, dx, dy) {
    if (!item || (!dx && !dy)) return item;
    if (['pen','highlighter','eraser','mosaicBrush'].includes(item.type)) {
      if (Array.isArray(item.points)) {
        for (const pt of item.points) {
          pt.x += dx;
          pt.y += dy;
        }
      }
      return item;
    }
    if (item.type === 'arrow' || item.type === 'line') {
      if (item.from) { item.from.x += dx; item.from.y += dy; }
      if (item.to) { item.to.x += dx; item.to.y += dy; }
      return item;
    }
    if (Number.isFinite(item.x)) item.x += dx;
    if (Number.isFinite(item.y)) item.y += dy;
    return item;
  }

  const SHAPE_TYPES = ['rect', 'roundRect', 'ellipse', 'triangle', 'diamond', 'star'];
  const RESIZABLE_BOX_TYPES = [...SHAPE_TYPES, 'spotlight', 'mosaic', 'blur'];

  function annotationHandles(item, measureFn = null) {
    if (!item) return [];
    if ((item.type === 'arrow' || item.type === 'line') && item.from && item.to) {
      const handles = [
        { id: 'from', x: item.from.x, y: item.from.y, cursor: 'grab' },
        { id: 'to', x: item.to.x, y: item.to.y, cursor: 'grab' }
      ];
      if (Math.hypot(item.to.x - item.from.x, item.to.y - item.from.y) >= 24) {
        handles.push({
          id: 'rotate',
          kind: 'rotate',
          x: (item.from.x + item.to.x) / 2,
          y: (item.from.y + item.to.y) / 2,
          cursor: 'grab'
        });
      }
      return handles;
    }
    if (item.type === 'sticker') {
      const b = annotationBounds(item);
      return [{ id: 'se', x: b.x + b.w, y: b.y + b.h, cursor: 'nwse-resize' }];
    }
    if (!RESIZABLE_BOX_TYPES.includes(item.type)) return [];
    const b = annotationBounds(item, measureFn);
    if (!b) return [];
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    const list = [
      { id: 'nw', x: b.x, y: b.y, cursor: 'nwse-resize' },
      { id: 'ne', x: b.x + b.w, y: b.y, cursor: 'nesw-resize' },
      { id: 'se', x: b.x + b.w, y: b.y + b.h, cursor: 'nwse-resize' },
      { id: 'sw', x: b.x, y: b.y + b.h, cursor: 'nesw-resize' }
    ];
    if (b.w >= 28) {
      list.push(
        { id: 'n', x: cx, y: b.y, cursor: 'ns-resize' },
        { id: 's', x: cx, y: b.y + b.h, cursor: 'ns-resize' }
      );
    }
    if (b.h >= 28) {
      list.push(
        { id: 'e', x: b.x + b.w, y: cy, cursor: 'ew-resize' },
        { id: 'w', x: b.x, y: cy, cursor: 'ew-resize' }
      );
    }
    return list;
  }

  function hitTestAnnotationHandle(item, p, radius = 7, measureFn = null) {
    if (!item || !p) return null;
    const handles = annotationHandles(item, measureFn);
    let best = null;
    let bestDist = Infinity;
    for (const h of handles) {
      const limit = h.kind === 'rotate' ? radius + 3 : radius;
      const d = Math.hypot(p.x - h.x, p.y - h.y);
      if (d <= limit && d < bestDist) {
        best = h;
        bestDist = d;
      }
    }
    return best;
  }

  function resizeAnnotation(item, handleId, p, originBounds, originSegment = null) {
    if (!item || !handleId || !p) return item;
    if (item.type === 'arrow' || item.type === 'line') {
      if (handleId === 'rotate') {
        const mx = originSegment ? originSegment.mx : (item.from.x + item.to.x) / 2;
        const my = originSegment ? originSegment.my : (item.from.y + item.to.y) / 2;
        const halfLen = originSegment ? originSegment.halfLen : Math.hypot(item.to.x - item.from.x, item.to.y - item.from.y) / 2;
        const dx = p.x - mx;
        const dy = p.y - my;
        if (Math.hypot(dx, dy) >= 4 && halfLen > 0.5) {
          let angle = Math.atan2(dy, dx);
          if (p.shiftKey) angle = Math.round(angle / (Math.PI / 12)) * (Math.PI / 12);
          item.from = { x: mx - Math.cos(angle) * halfLen, y: my - Math.sin(angle) * halfLen };
          item.to = { x: mx + Math.cos(angle) * halfLen, y: my + Math.sin(angle) * halfLen };
        }
        return item;
      }
      if (handleId === 'from') {
        if (p.shiftKey && item.to) {
          const dx = p.x - item.to.x, dy = p.y - item.to.y, len = Math.hypot(dx, dy);
          const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 12)) * (Math.PI / 12);
          item.from = { x: item.to.x + Math.cos(angle) * len, y: item.to.y + Math.sin(angle) * len };
        } else {
          item.from = { x: p.x, y: p.y };
        }
      } else if (handleId === 'to') {
        if (p.shiftKey && item.from) {
          const dx = p.x - item.from.x, dy = p.y - item.from.y, len = Math.hypot(dx, dy);
          const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 12)) * (Math.PI / 12);
          item.to = { x: item.from.x + Math.cos(angle) * len, y: item.from.y + Math.sin(angle) * len };
        } else {
          item.to = { x: p.x, y: p.y };
        }
      }
      return item;
    }
    if (item.type === 'sticker') {
      item.size = Math.max(16, Math.min(192, 2 * Math.max(p.x - item.x, p.y - item.y)));
      return item;
    }
    if (!RESIZABLE_BOX_TYPES.includes(item.type)) return item;
    const o = originBounds || annotationBounds(item);
    if (!o) return item;
    let left = o.x;
    let top = o.y;
    let right = o.x + o.w;
    let bottom = o.y + o.h;
    if (handleId.includes('w')) left = p.x;
    if (handleId.includes('e')) right = p.x;
    if (handleId.includes('n')) top = p.y;
    if (handleId.includes('s')) bottom = p.y;
    const minX = Math.min(left, right);
    const maxX = Math.max(left, right);
    const minY = Math.min(top, bottom);
    const maxY = Math.max(top, bottom);
    item.x = minX;
    item.y = minY;
    item.w = Math.max(4, maxX - minX);
    item.h = Math.max(4, maxY - minY);
    return item;
  }

  function highlighterWidth(item) {
    return Math.max(12 * (item.unit || 1), (item.width || 4) * 3.5);
  }

  function constrainPoint(type, start, end, bounds) {
    const dx = end.x - start.x, dy = end.y - start.y;
    if (type === 'highlighter') return { x: end.x, y: start.y };
    if (SHAPE_TYPES.includes(type)) {
      const maxX = dx < 0 ? start.x - bounds.x : bounds.x + bounds.w - start.x;
      const maxY = dy < 0 ? start.y - bounds.y : bounds.y + bounds.h - start.y;
      const size = Math.min(Math.max(Math.abs(dx), Math.abs(dy)), maxX, maxY);
      return { x: start.x + (dx < 0 ? -size : size), y: start.y + (dy < 0 ? -size : size) };
    }
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI / 4;
    const x = Math.round(Math.cos(angle) * 1e6) / 1e6, y = Math.round(Math.sin(angle) * 1e6) / 1e6;
    const maxX = x ? (x < 0 ? bounds.x - start.x : bounds.x + bounds.w - start.x) / x : Infinity;
    const maxY = y ? (y < 0 ? bounds.y - start.y : bounds.y + bounds.h - start.y) / y : Infinity;
    const length = Math.min(Math.hypot(dx, dy), maxX, maxY);
    return { x: start.x + x * length, y: start.y + y * length };
  }

  const BEAUTIFY_PRESETS = [
    { id: 'aurora', label: '冰川雾蓝', mode: 'bloom', start: 'beautify-1-a', end: 'beautify-1-c', clouds: ['beautify-1-a', 'beautify-1-b', 'beautify-1-c'], angle: 135 },
    { id: 'sunset', label: '蜜桃晴云', mode: 'bloom', start: 'beautify-2-a', end: 'beautify-2-c', clouds: ['beautify-2-a', 'beautify-2-b', 'beautify-2-c'], angle: 135 },
    { id: 'wisteria', label: '紫藤晨雾', mode: 'bloom', start: 'beautify-7-a', end: 'beautify-7-c', clouds: ['beautify-7-a', 'beautify-7-b', 'beautify-7-c'], angle: 135 },
    { id: 'mint', label: '抹茶清露', mode: 'bloom', start: 'beautify-4-a', end: 'beautify-4-c', clouds: ['beautify-4-a', 'beautify-4-b', 'beautify-4-c'], angle: 135 },
    { id: 'coral', label: '珊瑚晨曦', mode: 'bloom', start: 'beautify-8-a', end: 'beautify-8-c', clouds: ['beautify-8-a', 'beautify-8-b', 'beautify-8-c'], angle: 135 },
    { id: 'ocean', label: '海风青蓝', mode: 'bloom', start: 'beautify-3-a', end: 'beautify-3-c', clouds: ['beautify-3-a', 'beautify-3-b', 'beautify-3-c'], angle: 135 },
    { id: 'rose', label: '玫瑰石英', mode: 'bloom', start: 'beautify-9-a', end: 'beautify-9-c', clouds: ['beautify-9-a', 'beautify-9-b', 'beautify-9-c'], angle: 135 },
    { id: 'champagne', label: '蜂蜜香槟', mode: 'bloom', start: 'beautify-10-a', end: 'beautify-10-c', clouds: ['beautify-10-a', 'beautify-10-b', 'beautify-10-c'], angle: 135 },
    { id: 'obsidian', label: '夜幕石板', mode: 'bloom-dark', start: 'beautify-5-a', end: 'beautify-5-c', clouds: ['beautify-5-a', 'beautify-5-b', 'beautify-5-c'], angle: 135 },
    { id: 'paper', label: '纯白留白', mode: 'linear', start: 'beautify-6-a', end: 'beautify-6-b', angle: 135 }
  ];

  const MAX_EXPORT_SIDE = 16384;
  const MAX_EXPORT_PIXELS = 40_000_000;

  function computeBeautifyLayout(contentWidth, contentHeight, config) {
    let pad = Math.max(0, Math.round(Number(config?.padding) || 0));
    let radius = Math.max(0, Math.round(Number(config?.radius) || 0));
    let titleBar = config?.windowChrome ? 32 : 0;
    let imageW = Math.max(1, Math.round(contentWidth));
    let imageH = Math.max(1, Math.round(contentHeight));
    let width = imageW + pad * 2;
    let height = imageH + titleBar + pad * 2;
    let scale = 1;
    if (width > MAX_EXPORT_SIDE) scale = Math.min(scale, MAX_EXPORT_SIDE / width);
    if (height > MAX_EXPORT_SIDE) scale = Math.min(scale, MAX_EXPORT_SIDE / height);
    if (width * height * scale * scale > MAX_EXPORT_PIXELS) {
      scale = Math.min(scale, Math.sqrt(MAX_EXPORT_PIXELS / (width * height)));
    }
    if (scale < 1) {
      pad = Math.floor(pad * scale);
      titleBar = titleBar ? Math.max(16, Math.floor(titleBar * scale)) : 0;
      imageW = Math.max(1, Math.floor(imageW * scale));
      imageH = Math.max(1, Math.floor(imageH * scale));
      radius = Math.floor(radius * scale);
      width = imageW + pad * 2;
      height = imageH + titleBar + pad * 2;
      while ((width > MAX_EXPORT_SIDE || height > MAX_EXPORT_SIDE || width * height > MAX_EXPORT_PIXELS) && imageW > 1 && imageH > 1) {
        if (pad > 0) pad -= 1;
        else { imageW = Math.max(1, imageW - 1); imageH = Math.max(1, imageH - 1); }
        width = imageW + pad * 2;
        height = imageH + titleBar + pad * 2;
      }
    }
    const cardWidth = imageW;
    const cardHeight = imageH + titleBar;
    return {
      width,
      height,
      pad,
      radius: Math.min(radius, Math.floor(Math.min(cardWidth, cardHeight) / 2)),
      titleBar,
      cardX: pad,
      cardY: pad,
      cardWidth,
      cardHeight,
      imageX: pad,
      imageY: pad + titleBar,
      imageW,
      imageH
    };
  }

  const api = {
    SHAPE_TYPES,
    buildSnapStack,
    wrapTextLines,
    annotationBounds,
    hitTestSingle,
    hitTestAnnotations,
    cloneAnnotation,
    translateAnnotation,
    annotationHandles,
    hitTestAnnotationHandle,
    resizeAnnotation,
    highlighterWidth,
    constrainPoint,
    BEAUTIFY_PRESETS,
    computeBeautifyLayout
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SuiraOverlayTools = api;
})(typeof window !== 'undefined' ? window : globalThis);
