'use strict';

/**
 * Middle-truncation utility for file names and file paths (window.SuiraFileName).
 * Preserves the recognizable prefix AND the trailing version/extension so users
 * can always distinguish files like "Q4_Report_Final_v3.pdf" without losing ".pdf".
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraFileName = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const COMPOUND_EXTS = [
    '.tar.gz', '.tar.bz2', '.tar.xz', '.tar.zst',
    '.d.ts', '.spec.js', '.test.js', '.min.js', '.min.css'
  ];

  function splitChars(text) {
    return Array.from(String(text ?? ''));
  }

  function extractExtension(fileName) {
    const raw = String(fileName ?? '');
    if (!raw || raw.startsWith('.') && raw.indexOf('.', 1) === -1) return '';
    const lower = raw.toLowerCase();
    for (const compound of COMPOUND_EXTS) {
      if (lower.endsWith(compound) && raw.length > compound.length) {
        return raw.slice(raw.length - compound.length);
      }
    }
    const dot = raw.lastIndexOf('.');
    if (dot <= 0 || dot === raw.length - 1) return '';
    const ext = raw.slice(dot);
    // Treat implausibly long tokens after a dot (e.g. prose with periods) as non-extensions.
    if (ext.length > 12 || /[\s/\\]/.test(ext)) return '';
    return ext;
  }

  /**
   * Truncate a file name in the middle rather than at the end.
   * @param {string} value - Original file name (or display title for a file item).
   * @param {number} [maxChars=28] - Maximum visible character count including ellipsis.
   * @returns {string}
   */
  function truncateMiddleFileName(value, maxChars = 28) {
    const text = String(value ?? '').trim();
    const limit = Math.max(8, Math.floor(Number(maxChars) || 28));
    const chars = splitChars(text);
    if (chars.length <= limit) return text;

    const ext = extractExtension(text);
    const extChars = splitChars(ext);
    const stemChars = extChars.length ? chars.slice(0, chars.length - extChars.length) : chars;
    const budget = limit - 1; // Reserve 1 char for '…'

    if (extChars.length && extChars.length < budget - 3) {
      const remaining = budget - extChars.length;
      const tailStemCount = Math.min(Math.max(2, Math.floor(remaining * 0.32)), Math.max(2, remaining - 3));
      const headStemCount = Math.max(2, remaining - tailStemCount);
      const head = stemChars.slice(0, headStemCount).join('');
      const tail = tailStemCount > 0 ? stemChars.slice(-tailStemCount).join('') : '';
      return `${head}…${tail}${ext}`;
    }

    const headCount = Math.ceil(budget * 0.58);
    const tailCount = Math.max(1, budget - headCount);
    return `${chars.slice(0, headCount).join('')}…${chars.slice(-tailCount).join('')}`;
  }

  /**
   * Format a multi-file label or single file name cleanly with middle truncation.
   * @param {string} name
   * @param {number} [maxChars=28]
   * @returns {string}
   */
  function formatFileLabel(name, maxChars = 28) {
    const raw = String(name ?? '').trim();
    if (!raw) return '';
    // Keep multi-file enumerations like "a.pdf、b.pdf 等 3 个文件" readable by truncating each segment if needed.
    if (raw.includes('、')) {
      const parts = raw.split('、');
      if (parts.length === 2) {
        const half = Math.max(10, Math.floor((maxChars - 1) / 2));
        return `${truncateMiddleFileName(parts[0], half)}、${truncateMiddleFileName(parts[1], half)}`;
      }
    }
    return truncateMiddleFileName(raw, maxChars);
  }

  return {
    extractExtension,
    truncateMiddleFileName,
    formatFileLabel
  };
});
