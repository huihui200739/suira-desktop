'use strict';

/**
 * Unified Smart Content Card renderer (SuiraSmartCard).
 * Renders structured semantic chips and rich previews for colors (HEX/RGB/HSL),
 * code/JSON, URLs, images/dimensions, and local file paths across Clipboard Bar and Library.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraSmartCard = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, (root) => {
  function parseColorSwatch(raw) {
    const text = String(raw || '').trim();
    const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
    if (!hexMatch) return null;
    let hex = hexMatch[1];
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    const num = parseInt(hex, 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    const rn = r / 255, gn = g / 255, bn = b / 255;
    const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
      else if (max === gn) h = (bn - rn) / d + 2;
      else h = (rn - gn) / d + 4;
      h *= 60;
    }
    const upperHex = '#' + hex.toUpperCase();
    return {
      type: 'color',
      badge: '色值',
      hex: upperHex,
      rgb: `rgb(${r}, ${g}, ${b})`,
      hsl: `hsl(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`,
      summary: `${upperHex} · rgb(${r}, ${g}, ${b})`
    };
  }

  function formatBytes(size) {
    const n = Number(size) || 0;
    if (n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function describeItem(item) {
    if (!item || typeof item !== 'object') return null;
    if (item.kind === 'image') {
      const w = Number(item.meta?.width || item.width || 0);
      const h = Number(item.meta?.height || item.height || 0);
      return {
        type: 'image',
        badge: w && h ? `图片 ${w}×${h}` : '图片',
        summary: item.meta?.qrText ? '含二维码' : (w && h ? `${w} × ${h} px` : '截图素材')
      };
    }
    if (item.kind === 'files' || item.kind === 'file' || item.filePath || Array.isArray(item.meta?.paths) || Array.isArray(item.filePaths)) {
      const list = Array.isArray(item.meta?.paths) && item.meta.paths.length
        ? item.meta.paths
        : (Array.isArray(item.filePaths) && item.filePaths.length
          ? item.filePaths
          : (item.filePath ? [item.filePath] : []));
      const firstPath = String(list[0] || '');
      const name = firstPath.split(/[\\/]/).pop() || item.title || '文件';
      const ext = name.includes('.') ? name.split('.').pop().toUpperCase() : 'FILE';
      const sizeStr = formatBytes(item.meta?.size || item.size);
      const countTag = list.length > 1 ? `等 ${list.length} 个文件` : sizeStr;
      return {
        type: 'file',
        badge: list.length > 1 ? `${list.length} 文件` : ext.slice(0, 6),
        summary: [name, countTag].filter(Boolean).join(' · ')
      };
    }
    const text = String(item.text || '').trim();
    if (!text) return null;
    const color = parseColorSwatch(text);
    if (color) return color;
    const smart = root?.SuiraSmartPaste?.inspectContent?.(text) || null;
    return smart;
  }

  function buildMetaNode(desc, { onCopy = null } = {}) {
    if (!desc || typeof document === 'undefined') return null;
    const wrap = document.createElement('div');
    wrap.className = `smart-card-meta smart-card-${desc.type || 'info'}`;
    const badge = document.createElement('span');
    badge.className = 'smart-card-badge';
    badge.textContent = desc.badge || '';
    const summary = document.createElement('span');
    summary.className = 'smart-card-summary';
    summary.textContent = desc.summary || '';
    wrap.append(badge, summary);

    if (desc.type === 'color' && typeof onCopy === 'function') {
      for (const [label, val] of [['HEX', desc.hex], ['RGB', desc.rgb], ['HSL', desc.hsl]]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'smart-card-chip';
        btn.textContent = label;
        btn.title = val;
        btn.onclick = (e) => { e.stopPropagation(); onCopy(val, label); };
        wrap.append(btn);
      }
    } else if (desc.actionLabel && desc.actionText && typeof onCopy === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'smart-card-chip';
      btn.textContent = desc.actionLabel;
      btn.onclick = (e) => { e.stopPropagation(); onCopy(desc.actionText, desc.actionLabel); };
      wrap.append(btn);
    }
    return wrap;
  }

  return {
    parseColorSwatch,
    formatBytes,
    describeItem,
    buildMetaNode
  };
});
