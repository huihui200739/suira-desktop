'use strict';

/**
 * Middle-truncation utility for file names and file items (window.SuiraFileName).
 * - Uses Intl.Segmenter grapheme clusters so emoji/ZWJ/combining sequences are never split.
 * - Preserves full extensions (including compound extensions like .tar.gz) & trailing stem chars.
 * - Extracts full untruncated basenames from structured item paths (meta.files / text / filePath)
 *   so capture-time tail truncation never causes double ellipses or lost extensions.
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

  const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

  function splitGraphemes(text) {
    const str = String(text ?? '');
    if (!str) return [];
    if (segmenter) return Array.from(segmenter.segment(str), (part) => part.segment);
    return Array.from(str);
  }

  function basenameOf(filePath) {
    const raw = String(filePath ?? '').trim();
    if (!raw) return '';
    const parts = raw.split(/[\\/]/);
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (parts[i]) return parts[i];
    }
    return raw;
  }

  function extractExtension(fileName) {
    const raw = String(fileName ?? '');
    if (!raw || (raw.startsWith('.') && raw.indexOf('.', 1) === -1)) return '';
    const lower = raw.toLowerCase();
    for (const compound of COMPOUND_EXTS) {
      if (lower.endsWith(compound) && raw.length > compound.length) {
        return raw.slice(raw.length - compound.length);
      }
    }
    const dot = raw.lastIndexOf('.');
    if (dot <= 0 || dot === raw.length - 1) return '';
    const ext = raw.slice(dot);
    // Treat implausibly long tokens or whitespace after a dot as non-extensions.
    if (ext.length > 12 || /[\s/\\]/.test(ext)) return '';
    return ext;
  }

  /**
   * Truncate a single file name in the middle rather than at the end.
   * Prioritizes preserving the full extension whenever space allows;
   * if maxChars is narrower than ext + 2, degrades gracefully to head + '…' + extension tail.
   * @param {string} value
   * @param {number} [maxChars=28]
   * @returns {string}
   */
  function truncateMiddleFileName(value, maxChars = 28) {
    const text = String(value ?? '').trim();
    const limit = Math.max(6, Math.floor(Number(maxChars) || 28));
    const chars = splitGraphemes(text);
    if (chars.length <= limit) return text;

    const ext = extractExtension(text);
    const extChars = splitGraphemes(ext);
    const stemChars = extChars.length ? chars.slice(0, chars.length - extChars.length) : chars;
    const budget = limit - 1; // Reserve 1 grapheme for '…'

    if (extChars.length && extChars.length <= budget - 1) {
      const remaining = budget - extChars.length;
      if (remaining >= 5) {
        const tailStemCount = Math.min(Math.max(2, Math.floor(remaining * 0.32)), remaining - 3);
        const headStemCount = remaining - tailStemCount;
        return `${stemChars.slice(0, headStemCount).join('')}…${stemChars.slice(-tailStemCount).join('')}${ext}`;
      }
      // Tight budget: keep at least 1 leading stem grapheme + full extension.
      const headStemCount = Math.max(1, remaining);
      return `${stemChars.slice(0, headStemCount).join('')}…${ext}`;
    }

    // Tight compound extension (e.g. .tar.gz with maxChars=7): fall back to final single extension (.gz).
    if (extChars.length) {
      const lastDot = ext.lastIndexOf('.');
      if (lastDot > 0) {
        const shortExt = ext.slice(lastDot);
        const shortExtChars = splitGraphemes(shortExt);
        if (shortExtChars.length <= budget - 1) {
          const headCount = Math.max(1, budget - shortExtChars.length);
          return `${chars.slice(0, headCount).join('')}…${shortExt}`;
        }
      }
    }

    // No extension or extremely narrow limit smaller than ext + 2: keep prefix + tail of original string.
    const headCount = Math.max(1, Math.ceil(budget * 0.52));
    const tailCount = Math.max(1, budget - headCount);
    return `${chars.slice(0, headCount).join('')}…${chars.slice(-tailCount).join('')}`;
  }

  /**
   * Split a file name into { head, tail } for CSS flex-based middle truncation
   * where .head shrinks with ellipsis and .tail (suffix + extension) stays pinned and visible.
   * @param {string} value
   * @param {number} [tailStemChars=2]
   * @returns {{ head: string, tail: string }}
   */
  function splitForMiddleEllipsis(value, tailStemChars = 2) {
    const text = String(value ?? '').trim();
    if (!text) return { head: '', tail: '' };
    const ext = extractExtension(text);
    const chars = splitGraphemes(text);
    if (!ext) {
      if (chars.length <= 6) return { head: text, tail: '' };
      const tailLen = Math.min(3, Math.floor(chars.length / 3));
      return {
        head: chars.slice(0, chars.length - tailLen).join(''),
        tail: chars.slice(-tailLen).join('')
      };
    }
    const extChars = splitGraphemes(ext);
    const stemChars = chars.slice(0, chars.length - extChars.length);
    if (stemChars.length <= 3) return { head: stemChars.join(''), tail: ext };
    const keepTail = Math.max(0, Math.min(Number(tailStemChars) || 0, Math.max(0, stemChars.length - 3)));
    const head = stemChars.slice(0, stemChars.length - keepTail).join('');
    const tail = `${keepTail > 0 ? stemChars.slice(-keepTail).join('') : ''}${ext}`;
    return { head, tail };
  }

  /**
   * Extract structured full file basenames from a clipboard/library/task item.
   * @param {object} item
   * @returns {string[]}
   */
  function extractItemFileNames(item) {
    if (!item || typeof item !== 'object') return [];
    const seen = new Set();
    const names = [];
    const addPath = (raw) => {
      const value = String(raw || '').trim();
      if (!value) return;
      const key = value.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const base = basenameOf(value);
      if (base) names.push(base);
    };
    if (Array.isArray(item.meta?.files)) {
      for (const p of item.meta.files) addPath(p);
    }
    if (typeof item.text === 'string' && item.text.trim()) {
      for (const line of item.text.split(/\r?\n/)) addPath(line);
    }
    if (typeof item.filePath === 'string' && item.filePath.trim()) {
      addPath(item.filePath);
    }
    return names;
  }

  /**
   * Format a structured array of file names without splitting single names that contain '、'.
   * @param {string[]} names
   * @param {number} [maxChars=28]
   * @returns {{ display: string, full: string }}
   */
  function formatFileNames(names, maxChars = 28) {
    const list = (Array.isArray(names) ? names : []).map((n) => String(n ?? '').trim()).filter(Boolean);
    if (!list.length) return { display: '', full: '' };
    const full = list.length <= 3
      ? list.join('、')
      : `${list.slice(0, 3).join('、')} 等 ${list.length} 个`;
    const limit = Math.max(8, Math.floor(Number(maxChars) || 28));
    if (list.length === 1) {
      return { display: truncateMiddleFileName(list[0], limit), full };
    }
    if (list.length === 2) {
      const ext0 = splitGraphemes(extractExtension(list[0])).length;
      const ext1 = splitGraphemes(extractExtension(list[1])).length;
      const avail = Math.max(12, limit - 1);
      // Allocate proportional room prioritizing each file's extension so compound extensions stay intact.
      const min0 = Math.max(6, ext0 + 2);
      const min1 = Math.max(6, ext1 + 2);
      if (min0 + min1 <= avail) {
        const extra = avail - min0 - min1;
        const b0 = min0 + Math.ceil(extra / 2);
        const b1 = min1 + Math.floor(extra / 2);
        return {
          display: `${truncateMiddleFileName(list[0], b0)}、${truncateMiddleFileName(list[1], b1)}`,
          full
        };
      }
      const suffix = ' 等 2 个';
      const firstBudget = Math.max(8, limit - splitGraphemes(suffix).length);
      return { display: `${truncateMiddleFileName(list[0], firstBudget)}${suffix}`, full };
    }
    const suffix = ` 等 ${list.length} 个`;
    const firstBudget = Math.max(8, limit - splitGraphemes(suffix).length);
    return { display: `${truncateMiddleFileName(list[0], firstBudget)}${suffix}`, full };
  }

  /**
   * Resolve display + full tooltip labels for a file item from its untruncated paths.
   * Falls back cleanly to item.title if no path list is available.
   * @param {object} item
   * @param {number} [maxChars=28]
   * @param {string} [fallbackTitle='']
   * @returns {{ display: string, full: string }}
   */
  function describeFileItem(item, maxChars = 28, fallbackTitle = '') {
    const names = extractItemFileNames(item);
    if (names.length) return formatFileNames(names, maxChars);
    const raw = String(fallbackTitle || item?.title || '').trim();
    return {
      display: raw ? truncateMiddleFileName(raw, maxChars) : '文件',
      full: raw || '文件'
    };
  }

  /**
   * Backward-compatible single-string formatter (never splits single filenames on '、').
   * @param {string} name
   * @param {number} [maxChars=28]
   * @returns {string}
   */
  function formatFileLabel(name, maxChars = 28) {
    return truncateMiddleFileName(name, maxChars);
  }

  return {
    basenameOf,
    extractExtension,
    truncateMiddleFileName,
    splitForMiddleEllipsis,
    extractItemFileNames,
    formatFileNames,
    describeFileItem,
    formatFileLabel
  };
});
