'use strict';

/**
 * Shared Living Folder HTML builder for SUIRA Tasks and Markdown Home.
 * Renders a soft-pastel frosted folder with real peeking photo/text sheets
 * and a centered vector medallion badge.
 */
(function initLivingFolder(root) {
  const ICONS = {
    scene: 'M3 4h18v13H3zM12 17v3m-4 0h8M7 8h5v5H7z',
    image: 'M4 4h16v16H4zM4 16l5-5 4 4 2-2 5 5M15 8h1',
    link: 'M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2M14 11a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2',
    text: 'M5 3h10l4 4v14H5zM14 3v6h5M9 13h6m-6 4h4',
    files: 'M3 5h7l3 3h8v11H3z',
    markdown: 'M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zm3 9V9l2.5 3L12 9v6m4-6v6m-2-2 2 2 2-2',
    notes: 'M5 4.5h14v11l-4.5 4H5zM8.5 9h7M8.5 12.5h4.5'
  };

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;'
    })[ch]);
  }

  function trimSnippet(value, max = 56) {
    const clean = String(value || '')
      .replace(/[#>*`~_\-\[\]]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return '';
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  }

  function render({
    kind = 'files',
    photoUrl = '',
    primarySnippet = '',
    secondarySnippet = '',
    empty = false,
    size = 'default'
  } = {}) {
    const type = Object.hasOwn(ICONS, kind) ? kind : 'files';
    const svg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[type]}"/></svg>`;
    const safePhoto = /^data:image\/(png|jpeg|webp);base64,/i.test(String(photoUrl || '')) ? photoUrl : '';
    const mainText = trimSnippet(primarySnippet, 62);
    const altText = trimSnippet(secondarySnippet, 48);

    let sheetsHtml = '';
    if (empty && !safePhoto && !mainText) {
      sheetsHtml = '<span class="lf-sheet is-empty"><span class="lf-sheet-lines"><i></i><i></i><i></i></span></span>';
    } else {
      const leftInner = safePhoto
        ? `<img loading="lazy" decoding="async" alt="" src="${escapeHtml(safePhoto)}">`
        : altText
          ? `<span class="lf-sheet-snippet">${escapeHtml(altText)}</span>`
          : '<span class="lf-sheet-lines"><i></i><i></i><i></i></span>';
      const rightInner = mainText
        ? `<span class="lf-sheet-snippet">${escapeHtml(mainText)}</span>`
        : '<span class="lf-sheet-lines"><i></i><i></i><i></i></span>';
      sheetsHtml =
        `<span class="lf-sheet file-sheet is-left${safePhoto ? ' is-photo' : ''}">${leftInner}</span>` +
        `<span class="lf-sheet is-right">${rightInner}</span>`;
    }

    const sizeClass = size === 'compact' ? ' is-compact' : size === 'mini' ? ' is-mini' : '';
    return `<span class="lf-stage task-symbol${sizeClass}" data-kind="${type}" aria-hidden="true">` +
      `<span class="lf-back"></span>` +
      `<span class="lf-sheets">${sheetsHtml}</span>` +
      `<span class="lf-pocket file-pocket"><span class="lf-badge">${svg}</span></span>` +
      `</span>`;
  }

  const api = { render, trimSnippet };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SuiraLivingFolder = api;
})(typeof window !== 'undefined' ? window : globalThis);
