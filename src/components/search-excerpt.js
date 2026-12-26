'use strict';

// Render only the excerpt. Clipboard payloads and original file names stay intact.
(() => {
  const escape = value => value.replace(/[&<>]/g, ch => ({'&':'&amp;', '<':'&lt;', '>':'&gt;'})[ch]);
  const literal = term => term.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&');
  let segmenter;
  function startOfCluster(text, index) {
    if (!index || index >= text.length) return index;
    segmenter ??= new Intl.Segmenter(undefined, {granularity:'grapheme'});
    return segmenter.segment(text).containing(index).index;
  }

  function create(query, multiple = false) {
    const raw = String(query || '').trim();
    if (!raw) return null;
    // Same quoted phrases as collection.pageOf. Bound the work for pasted queries.
    const terms = multiple ? (raw.match(/"[^"]+"|“[^”]+”|\S+/g) || [])
      .slice(0, 12).map(term => term.replace(/^"(.+)"$|^“(.+)”$/, '$1$2')) : [raw];
    const pattern = terms.filter(term => term.length <= 512).sort((a,b) => b.length - a.length).map(literal).join('|');
    if (!pattern) return null;
    const first = new RegExp(pattern, 'iu');
    const matches = new RegExp(pattern, 'giu');

    function html(value, limit = Infinity, before = 10) {
      const text = String(value || '');
      const hit = first.exec(text);
      if (!hit) return escape(text.slice(0, limit));
      const start = Number.isFinite(limit) && hit.index > before * 2 ? startOfCluster(text, hit.index - before) : 0;
      const end = startOfCluster(text, Math.min(text.length, start + limit));
      const snippet = text.slice(start, end);
      let result = start ? '…' : '';
      let cursor = 0;
      let count = 0;
      for (const match of snippet.matchAll(matches)) {
        result += escape(snippet.slice(cursor, match.index)) + '<mark class="search-hit">' + escape(match[0]) + '</mark>';
        cursor = match.index + match[0].length;
        if (++count >= 24) break;
      }
      return result + escape(snippet.slice(cursor)) + (end < text.length ? '…' : '');
    }
    return {html, test: value => first.test(value)};
  }
  window.SuiraSearchExcerpt = {create};
})();
