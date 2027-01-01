'use strict';

/**
 * 虚拟桌面几何计算。
 *
 * 多显示器时，副屏可能在主屏左侧或上方，坐标为负值。
 * 这段计算直接决定截图覆盖范围，抽成纯函数以便测试。
 */

/**
 * 计算所有显示器组成的虚拟桌面并集。
 *
 * @param {Array<{bounds:{x:number,y:number,width:number,height:number}}>} displays
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
function unionBounds(displays) {
  if (!Array.isArray(displays) || displays.length === 0) return null;
  const valid = displays.filter((d) => d && d.bounds);
  if (valid.length === 0) return null;

  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;

  for (const display of valid) {
    const { x, y, width, height } = display.bounds;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + width);
    bottom = Math.max(bottom, y + height);
  }

  if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * 取所有显示器中最大的 scaleFactor，用于合成时保持最清晰屏幕的分辨率。
 * @param {Array} displays
 * @returns {number}
 */
function maxScaleFactor(displays) {
  if (!Array.isArray(displays) || displays.length === 0) return 1;
  return displays.reduce((max, d) => Math.max(max, Number(d?.scaleFactor) || 1), 1);
}

/**
 * 计算每个显示器画面在合成图中的位置与尺寸。
 *
 * @param {Array} displays
 * @param {{x:number,y:number}} origin 虚拟桌面左上角
 * @param {number} scale 统一缩放比
 * @returns {Array<{id:any,x:number,y:number,width:number,height:number}>}
 */
function tileLayout(displays, origin, scale) {
  if (!Array.isArray(displays)) return [];
  const s = Number(scale) || 1;
  const ox = Number(origin?.x) || 0;
  const oy = Number(origin?.y) || 0;
  return displays
    .filter((d) => d && d.bounds)
    .map(({ id, bounds }) => {
      // Round shared edges once. Rounding each width independently can leave a
      // one-pixel hole or overlap at 125% / 150% on a multi-monitor desktop.
      const x = Math.round((bounds.x - ox) * s);
      const y = Math.round((bounds.y - oy) * s);
      const right = Math.round((bounds.x + bounds.width - ox) * s);
      const bottom = Math.round((bounds.y + bounds.height - oy) * s);
      return { id, x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) };
    });
}

/**
 * 校验并修复记忆中的主窗口边界。
 *
 * 为什么要单独做：显示器可能被拔掉、分辨率可能改、窗口可能被记在已经不在的副屏上。
 * 直接 setBounds 到不存在的坐标会让窗口「消失」，用户只能去任务栏找。
 *
 * 规则：
 * - 边界必须与至少一个显示器的工作区有明显交集（默认至少 80×40 可见），否则回落到默认值；
 * - 尺寸夹到 [minWidth, 该屏宽度] / [minHeight, 该屏高度]；
 * - 位置保证窗口左上角在虚拟桌面范围内。
 *
 * @param {{x:number,y:number,width:number,height:number}} bounds 记忆的边界
 * @param {Array<{bounds:{x:number,y:number,width:number,height:number},workArea?:object}>} displays
 * @param {{width:number,height:number,minVisibleWidth?:number,minVisibleHeight?:number}} fallback 默认尺寸
 * @returns {{x:number,y:number,width:number,height:number}}
 */
function sanitizeWindowBounds(bounds, displays, fallback = {}) {
  const defaultWidth = Math.max(320, Number(fallback.width) || 1180);
  const defaultHeight = Math.max(240, Number(fallback.height) || 820);
  const minVisibleWidth = Number(fallback.minVisibleWidth) || 80;
  const minVisibleHeight = Number(fallback.minVisibleHeight) || 40;
  const list = Array.isArray(displays) ? displays.filter((d) => d && (d.workArea || d.bounds)) : [];
  const areaOf = (display) => display.workArea || display.bounds;
  const makeDefault = () => {
    if (!list.length) return { x: 0, y: 0, width: defaultWidth, height: defaultHeight };
    const area = areaOf(list[0]);
    return {
      x: Math.round(area.x + Math.max(0, (area.width - defaultWidth) / 2)),
      y: Math.round(area.y + Math.max(0, (area.height - defaultHeight) / 2)),
      width: Math.min(defaultWidth, area.width),
      height: Math.min(defaultHeight, area.height)
    };
  };

  if (!bounds || typeof bounds !== 'object') return makeDefault();
  const x = Number(bounds.x);
  const y = Number(bounds.y);
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if (![x, y, width, height].every((value) => Number.isFinite(value)) || width < 200 || height < 150) {
    return makeDefault();
  }

  // 找与窗口重叠面积最大的显示器工作区
  let best = null;
  let bestOverlap = 0;
  for (const display of list) {
    const area = areaOf(display);
    const overlapWidth = Math.max(0, Math.min(x + width, area.x + area.width) - Math.max(x, area.x));
    const overlapHeight = Math.max(0, Math.min(y + height, area.y + area.height) - Math.max(y, area.y));
    const overlap = overlapWidth * overlapHeight;
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = area;
    }
  }

  const visibleWidth = best ? Math.min(x + width, best.x + best.width) - Math.max(x, best.x) : 0;
  const visibleHeight = best ? Math.min(y + height, best.y + best.height) - Math.max(y, best.y) : 0;
  if (!best || visibleWidth < minVisibleWidth || visibleHeight < minVisibleHeight) return makeDefault();

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(320, Math.min(Math.round(width), best.width)),
    height: Math.max(240, Math.min(Math.round(height), best.height))
  };
}

// 与预览工具共用尺寸；工作区单位是 DIP，不额外乘显示器缩放比。
const QUICK_PANEL_SIZE = Object.freeze({ width: 1160, height: 620 });
const CLIPBOARD_SHELF_SIZE = Object.freeze({ width: 1600, height: 282 });

function clipboardShelfBounds(area) {
  const margin = Math.min(16, Math.floor(Math.min(area.width, area.height) / 8));
  const width = Math.max(1, Math.min(CLIPBOARD_SHELF_SIZE.width, area.width - margin * 2));
  const height = Math.max(1, Math.min(CLIPBOARD_SHELF_SIZE.height, area.height - margin * 2));
  return { x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + area.height - height - margin), width, height };
}

// 裁的是原生 HWND，而非只在页面里画圆角：亚克力也不会露出矩形底板。
function roundedWindowShape(width, height, radius = 24) {
  const r = Math.max(0, Math.min(Math.round(radius), Math.floor(width / 2), Math.floor(height / 2)));
  if (!r) return [{ x: 0, y: 0, width, height }];
  const rects = [{ x: 0, y: r, width, height: height - r * 2 }];
  for (let row = 0; row < r; row++) {
    const dy = r - row - .5;
    const inset = Math.ceil(r - Math.sqrt(r * r - dy * dy));
    rects.push({ x: inset, y: row, width: width - inset * 2, height: 1 },
      { x: inset, y: height - row - 1, width: width - inset * 2, height: 1 });
  }
  return rects.filter(rect => rect.width > 0 && rect.height > 0);
}

function quickPanelBounds(area) {
  const width = Math.max(1, Math.min(QUICK_PANEL_SIZE.width, area.width - 24));
  const height = Math.max(1, Math.min(QUICK_PANEL_SIZE.height, area.height - 24));
  const freeHeight = Math.max(0, area.height - height);
  const top = Math.min(110, Math.max(48, freeHeight * 0.24), freeHeight / 2);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + top),
    width,
    height
  };
}

/**
 * Clamp a dragged floating-panel position so the panel always stays reachable
 * on a connected display's workArea (keeping at least the header strip visible).
 */
function clampQuickPosition(position, size, displays, fallbackArea) {
  const list = Array.isArray(displays) ? displays.filter((d) => d && (d.workArea || d.bounds)) : [];
  const areaOf = (display) => display.workArea || display.bounds;
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y) || !list.length) {
    return fallbackArea ? quickPanelBounds(fallbackArea) : null;
  }
  const width = Math.max(240, Math.round(Number(size?.width) || QUICK_PANEL_SIZE.width));
  const height = Math.max(180, Math.round(Number(size?.height) || QUICK_PANEL_SIZE.height));
  const cx = position.x + width / 2;
  const cy = position.y + height / 2;
  let bestArea = areaOf(list[0]);
  let bestScore = -Infinity;
  for (const display of list) {
    const area = areaOf(display);
    const ox = Math.max(0, Math.min(position.x + width, area.x + area.width) - Math.max(position.x, area.x));
    const oy = Math.max(0, Math.min(position.y + height, area.y + area.height) - Math.max(position.y, area.y));
    const overlap = ox * oy;
    if (overlap > 0 && overlap > bestScore) {
      bestScore = overlap;
      bestArea = area;
    } else if (bestScore <= 0) {
      const dx = cx - (area.x + area.width / 2);
      const dy = cy - (area.y + area.height / 2);
      const distScore = -(dx * dx + dy * dy);
      if (distScore > bestScore) {
        bestScore = distScore;
        bestArea = area;
      }
    }
  }
  const fitW = Math.min(width, Math.max(1, bestArea.width - 24));
  const fitH = Math.min(height, Math.max(1, bestArea.height - 24));
  const minVisibleX = Math.min(180, fitW);
  const minVisibleY = Math.min(72, fitH);
  const minX = bestArea.x - fitW + minVisibleX;
  const maxX = bestArea.x + bestArea.width - minVisibleX;
  const minY = bestArea.y;
  const maxY = bestArea.y + bestArea.height - minVisibleY;
  return {
    x: Math.round(Math.max(minX, Math.min(maxX, position.x))),
    y: Math.round(Math.max(minY, Math.min(maxY, position.y))),
    width: fitW,
    height: fitH
  };
}

/**
 * 计算剪贴板预览浮窗位置与尺寸，严格夹在 workArea 内（含窄屏/小图场景）。
 *
 * @param {object|null} item
 * @param {{x:number,y:number,width:number,height:number}} area
 * @param {{height:number}|null} [barBounds]
 * @returns {{x:number,y:number,width:number,height:number}}
 */
function computeClipboardPreviewBounds(item, area, barBounds = null) {
  const ax = Number(area?.x) || 0;
  const ay = Number(area?.y) || 0;
  const aw = Math.max(1, Math.round(Number(area?.width) || 800));
  const ah = Math.max(1, Math.round(Number(area?.height) || 600));
  const rawBarH = barBounds && Number.isFinite(barBounds.height) ? barBounds.height + 24 : 0;
  const maxReserve = Math.max(0, Math.floor(ah * 0.45));
  const barReserve = rawBarH > 0 ? Math.min(340, maxReserve, Math.max(0, Math.round(rawBarH))) : Math.min(120, maxReserve);
  const marginX = aw > 420 ? 32 : Math.min(12, Math.floor(aw * 0.04));
  const availW = Math.max(1, aw - marginX * 2);
  const topRegionH = Math.max(1, ah - barReserve);
  const marginY = topRegionH > 260 ? 24 : Math.min(8, Math.floor(topRegionH * 0.04));
  const availH = Math.max(1, topRegionH - marginY);
  let width;
  let height;
  if (item?.kind === 'image') {
    const nw = Number(item.meta?.width) || 0;
    const nh = Number(item.meta?.height) || 0;
    if (nw > 0 && nh > 0) {
      const pad = Math.min(24, Math.max(8, Math.floor(Math.min(availW, availH) * 0.1)));
      const maxImgW = Math.max(1, availW - pad);
      const maxImgH = Math.max(1, availH - pad);
      const scale = Math.min(1, maxImgW / nw, maxImgH / nh);
      const minW = Math.min(availW, 64);
      const minH = Math.min(availH, 48);
      width = Math.min(availW, Math.max(minW, Math.round(nw * scale) + pad));
      height = Math.min(availH, Math.max(minH, Math.round(nh * scale) + pad));
    } else {
      width = Math.min(720, availW);
      height = Math.min(520, availH);
    }
  } else {
    width = Math.min(760, Math.max(Math.min(460, availW), Math.min(760, availW)));
    height = Math.min(540, Math.max(Math.min(320, availH), Math.min(540, availH)));
  }
  width = Math.max(1, Math.min(aw, Math.round(width)));
  height = Math.max(1, Math.min(ah, Math.round(height)));
  const rawX = Math.round(ax + (aw - width) / 2);
  const rawY = Math.round(ay + Math.max(0, (topRegionH - height) / 2));
  const x = Math.max(ax, Math.min(ax + aw - width, rawX));
  const y = Math.max(ay, Math.min(ay + ah - height, rawY));
  return { x, y, width, height };
}

/**
 * 纯净图片预览整窗等比缩放：围绕当前窗口中心缩放整个浮窗，并严格夹在 workArea 内，绝不裁切原图。
 *
 * @param {{currentBounds:{x:number,y:number,width:number,height:number},naturalWidth:number,naturalHeight:number,scale:number,pad?:number,workArea:{x:number,y:number,width:number,height:number}}} options
 * @returns {{x:number,y:number,width:number,height:number,appliedScale:number}}
 */
function computeScaledPreviewBounds({ currentBounds, naturalWidth, naturalHeight, scale, pad = 24, workArea }) {
  const ax = Number(workArea?.x) || 0;
  const ay = Number(workArea?.y) || 0;
  const aw = Math.max(80, Math.round(Number(workArea?.width) || 1280));
  const ah = Math.max(60, Math.round(Number(workArea?.height) || 800));
  const nw = Math.max(1, Math.round(Number(naturalWidth) || 400));
  const nh = Math.max(1, Math.round(Number(naturalHeight) || 300));
  const safePad = Math.max(0, Math.min(36, Math.round(Number(pad) || 0)));
  const margin = aw > 420 && ah > 300 ? 16 : 8;
  const maxImgW = Math.max(1, aw - margin - safePad);
  const maxImgH = Math.max(1, ah - margin - safePad);
  const maxScale = Math.max(0.001, Math.min(4, maxImgW / nw, maxImgH / nh));
  const minSideScale = Math.max(0.001, Math.min(1, 64 / Math.max(nw, nh)));
  const minScale = Math.min(maxScale, minSideScale);
  const requested = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1;
  const appliedScale = Math.round(Math.max(minScale, Math.min(maxScale, requested)) * 10000) / 10000;
  const width = Math.max(Math.min(aw, 64), Math.min(aw, Math.round(nw * appliedScale) + safePad));
  const height = Math.max(Math.min(ah, 48), Math.min(ah, Math.round(nh * appliedScale) + safePad));
  const cx = Number.isFinite(currentBounds?.x) && Number.isFinite(currentBounds?.width)
    ? currentBounds.x + currentBounds.width / 2
    : ax + aw / 2;
  const cy = Number.isFinite(currentBounds?.y) && Number.isFinite(currentBounds?.height)
    ? currentBounds.y + currentBounds.height / 2
    : ay + ah / 2;
  const x = Math.max(ax, Math.min(ax + aw - width, Math.round(cx - width / 2)));
  const y = Math.max(ay, Math.min(ay + ah - height, Math.round(cy - height / 2)));
  return { x, y, width, height, appliedScale };
}

/**
 * 校验并计算剪贴板预览缩放请求（主进程与测试共用）：拒绝切图后的过期 session/seq/itemId 请求。
 */
function resolvePreviewResizeRequest({ payload, activeState, currentBounds, workArea, pad = 24 }) {
  if (
    !activeState?.itemId ||
    Number(payload?.session) !== Number(activeState.session) ||
    Number(payload?.seq) !== Number(activeState.seq) ||
    String(payload?.itemId || '') !== String(activeState.itemId)
  ) {
    return { ok: false, stale: true };
  }
  const nw = Number(payload?.naturalWidth);
  const nh = Number(payload?.naturalHeight);
  const scale = Number(payload?.scale);
  if (!Number.isFinite(nw) || !Number.isFinite(nh) || nw <= 0 || nh <= 0) {
    return { ok: false, error: '无效的图片尺寸' };
  }
  const next = computeScaledPreviewBounds({ currentBounds, naturalWidth: nw, naturalHeight: nh, scale, pad, workArea });
  return { ok: true, x: next.x, y: next.y, width: next.width, height: next.height, scale: next.appliedScale };
}

function centeredToolBounds(area, desiredWidth, desiredHeight, minWidth, minHeight) {
  const width=Math.min(desiredWidth,Math.max(1,area.width-40));
  const height=Math.min(desiredHeight,Math.max(1,area.height-40));
  return {width,height,minWidth:Math.min(width,minWidth),minHeight:Math.min(height,minHeight),
    x:area.x+Math.floor((area.width-width)/2),y:area.y+Math.floor((area.height-height)/2)};
}

function sameCaptureLayout(before, after) {
  return before.length === after.length && before.every(display => {
    const current = after.find(d => d.id === display.id);
    return current && (current.scaleFactor || 1) === (display.scaleFactor || 1) &&
      (current.rotation || 0) === (display.rotation || 0) &&
      ['x', 'y', 'width', 'height'].every(key => current.bounds[key] === display.bounds[key]);
  });
}

module.exports = { centeredToolBounds, unionBounds, maxScaleFactor, tileLayout, sameCaptureLayout, sanitizeWindowBounds, QUICK_PANEL_SIZE, quickPanelBounds,
  clampQuickPosition, CLIPBOARD_SHELF_SIZE, clipboardShelfBounds, computeClipboardPreviewBounds, computeScaledPreviewBounds,
  resolvePreviewResizeRequest, roundedWindowShape };
