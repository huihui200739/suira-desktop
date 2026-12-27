'use strict';
/**
 * Regression verification for SUIRA Typography System (Cuvii typography rules):
 * - Metric-calibrated MiSans Fallback @font-face & shared typography tokens
 * - Active text-autospace: normal on prose surfaces, no-autospace on code & raw editors
 * - 45ic (~720px) editorial & technical measure, asymmetric heading proximity, 0.85em borderless inline code
 * - Conservative geometric paragraph unwrap for OCR reading view (unwrapOcrBoxes)
 * - Non-destructive number + unit non-breaking space binding in Markdown preview/export
 * - Unified Quick Notes vertical alignment axis across meta, title, and body
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { openPageSession, findChrome } = require('../tools/cdp-browser');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.ttf': 'font/ttf'
};

function startServer() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/+/, '');
    if (rel === '__typo_md.html') {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(`<!doctype html>
<html class="liquid-ui tool-window" data-tool="markdown" data-theme="mist" lang="zh-CN">
<head><meta charset="utf-8">
<link rel="stylesheet" href="/theme.css">
<link rel="stylesheet" href="/styles.css">
<link rel="stylesheet" href="/workbench-surface.css">
<link rel="stylesheet" href="/workspace-mist.css">
<link rel="stylesheet" href="/document-editor.css">
<script src="/vendor/marked.js"></script>
<script src="/vendor/purify.js"></script>
<script src="/markdown-format.js"></script>
</head><body>
<div class="mia-shell mia-hide-library"><div class="mia-main"><div class="markdown-split" data-view="preview">
  <div class="md-source-pane"><textarea id="md-editor">raw 128 GB</textarea></div>
  <article class="markdown-preview" id="md-preview"></article>
</div></div></div>
<script>
const sample = '# 标题Test\\n\\n正文支持128 GB与60 fps，行内\`128 GB\`保持原样，链接[128 GB](https://example.com)保持原样。\\n\\n## 第二节\\n\\n段落正文。';
document.getElementById('md-preview').innerHTML = window.SuiraMarkdown.renderWithOutline(sample).html;
</script></body></html>`);
      return;
    }
    if (rel === '__typo_notes.html') {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(`<!doctype html>
<html class="notes-window" data-theme="mist" lang="zh-CN">
<head><meta charset="utf-8">
<link rel="stylesheet" href="/theme.css">
<link rel="stylesheet" href="/notes.css">
</head><body>
<main class="note" data-state="ready" data-tone="0"><div class="note-page">
  <header class="note-head"><h1 class="note-title">速记</h1></header>
  <section class="note-writing">
    <div class="note-page-meta"><span class="note-meta-page">第 1 页</span></div>
    <input class="note-page-title" data-has-title="true" value="测试标题Checklist">
    <div class="note-body"><div class="tiptap"><p>第一段128 GB说明。</p><h2>子标题</h2><p>包含<code>code</code>的正文。</p></div></div>
  </section>
</div></main></body></html>`);
      return;
    }
    const candidates = [path.join(ROOT, 'src', rel), path.join(ROOT, rel)];
    const filePath = candidates.find((p) => p.startsWith(ROOT) && fs.existsSync(p) && fs.statSync(p).isFile());
    if (!filePath) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
    res.end(fs.readFileSync(filePath));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })));
}

(async () => {
  // 1. Static CSS token & rule checks
  const theme = read('src/theme.css');
  assert.ok(theme.includes('font-family: "MiSans Fallback"'), 'MiSans Fallback @font-face exists');
  assert.ok(theme.includes('size-adjust: 98.5%'), 'MiSans Fallback calibrates size-adjust');
  assert.ok(theme.includes('--prose-measure: 45ic;'), 'Shared 45ic prose measure token exists');
  assert.ok(theme.includes('text-autospace: normal;'), 'Global text-autospace: normal enabled');
  assert.ok(theme.includes('text-spacing-trim: normal;'), 'Global text-spacing-trim enabled');

  const docCss = read('src/document-editor.css');
  assert.equal(docCss.includes('ideograph-alpha ideograph-numeric'), false, 'Broken Chromium-rejected text-autospace keywords must be gone');

  const utilityCss = read('src/utility-surface.css');
  assert.ok(utilityCss.includes('text-autospace:no-autospace'), 'Text tools raw convert editors preserve literal whitespace');
  assert.ok(utilityCss.includes('#tool-content[aria-labelledby="tab-translate"] .text-tool-split textarea') &&
    utilityCss.includes('text-autospace:normal'), 'Text tools translate mode enables text-autospace: normal');

  // OCR / Live Translation / Pin Text typography invariants
  const LiveText = require('../src/components/live-text-layer');
  const ocrWrapRes = LiveText.unwrapOcrBoxes([
    { x: 0.08, y: 0.45, w: 0.48, h: 0.04, text: 'Keep a copy of this folder on your device. Changes will sync' },
    { x: 0.08, y: 0.50, w: 0.28, h: 0.04, text: 'automatically when you go online.' }
  ]);
  assert.equal(ocrWrapRes.mergedCount, 1, 'Mid-sentence wrapped English prose must unwrap into one paragraph');
  assert.equal(
    ocrWrapRes.text,
    'Keep a copy of this folder on your device. Changes will sync automatically when you go online.'
  );
  const ocrCodeRes = LiveText.unwrapOcrBoxes([
    { x: 0.08, y: 0.10, w: 0.40, h: 0.04, text: 'const a = 1;' },
    { x: 0.08, y: 0.15, w: 0.40, h: 0.04, text: 'const b = 2;' }
  ]);
  assert.equal(ocrCodeRes.mergedCount, 0, 'Code statements ending with semicolons must stay separate lines');
  assert.equal(ocrCodeRes.text, 'const a = 1;\nconst b = 2;');
  const kinsokuFit = LiveText.fitTextLines('测试中文排版禁则，避免标点出现在行首。', 120, 120, null, 16);
  assert.ok(kinsokuFit.lines.length >= 2, `Expected multi-line wrap, got ${JSON.stringify(kinsokuFit.lines)}`);
  assert.ok(kinsokuFit.lines.every((line) => !/^[，。！？；：、）》」』】]/.test(line)),
    `Translated wrap must respect CJK kinsoku (no forbidden line-start punctuation): ${JSON.stringify(kinsokuFit.lines)}`);
  const unitFit = LiveText.fitTextLines('当前设备支持高速存储128 GB与刷新率60 fps输出', 150, 120, null, 14);
  assert.ok(unitFit.lines.some((line) => line.includes('128 GB')),
    `Translated wrap must keep 128 GB atomic on one line: ${JSON.stringify(unitFit.lines)}`);
  const balancedHeading = LiveText.fitTextLines('6 Clipboard LongBook Preview & OCR Literacy Contrast', 240, 80, null, 14);
  assert.equal(balancedHeading.lines.length, 2, `Expected balanced 2-line heading: ${JSON.stringify(balancedHeading.lines)}`);
  assert.ok(balancedHeading.lines[1].trim().split(/\s+/).length >= 2,
    `Balanced 2-line heading must not strand a single orphan word like "Contrast": ${JSON.stringify(balancedHeading.lines)}`);
  assert.ok(read('src/pin.css').includes('.pin-text') && read('src/pin.css').includes('text-autospace:normal'),
    'Pinned text notes override <pre> with text-autospace: normal');
  for (const rel of ['src/overlay.css', 'src/pin.css', 'src/ocr-window.css']) {
    assert.ok(read(rel).includes('text-autospace: normal'), `${rel} translated overlays enable text-autospace: normal`);
  }

  // Wave 2 full-product coverage invariants
  const firstRun = read('src/first-run.css');
  assert.ok(firstRun.includes('letter-spacing: -0.025em') && firstRun.includes('text-wrap: balance'), 'Onboarding hero uses negative display tracking and balanced wrap');
  const licenseCss = read('src/license-modal.css');
  assert.equal(licenseCss.includes('Consolas'), false, 'License modal uses shared --font-mono token instead of hardcoded Consolas');
  const lanCss = read('src/lan-share.css');
  assert.equal(lanCss.includes('Consolas'), false, 'LAN share uses shared --font-mono token');
  const stepshotCss = read('src/stepshot.css');
  assert.ok(stepshotCss.includes('text-autospace:normal') && stepshotCss.includes('text-wrap:balance'), 'StepShot print/UI typography upgraded');
  const lanMobile = read('lib/lan-transfer.js');
  assert.ok(lanMobile.includes('text-autospace:normal') && lanMobile.includes('text-wrap:balance'), 'LAN mobile HTML page uses modern CJK-Latin typography');
  for (const rel of ['pay-portal/public/site.css', 'pay-portal/public/inbox.css', 'pay-portal/public/cashier.html']) {
    const portalSrc = read(rel);
    assert.ok(portalSrc.includes('text-autospace:normal'), `${rel} enables text-autospace: normal`);
  }

  // 2. Live Chromium computed style & geometry verification
  if (findChrome()) {
    const { server, port } = await startServer();
    const session = await openPageSession({ width: 1120, height: 820 });
    try {
      await session.send('Page.navigate', { url: `http://127.0.0.1:${port}/__typo_md.html` });
      await session.evaluate('document.fonts.ready');
      const md = await session.evaluate(`(() => {
        const p = document.querySelector('#md-preview p');
        const h2 = document.querySelector('#md-preview h2');
        const code = document.querySelector('#md-preview code');
        const link = document.querySelector('#md-preview a');
        const ed = document.getElementById('md-editor');
        return {
          pWidth: Math.round(p.getBoundingClientRect().width),
          pAutospace: getComputedStyle(p).textAutospace,
          pTextWrap: getComputedStyle(p).textWrap,
          h2Top: parseFloat(getComputedStyle(h2).marginTop),
          h2Bottom: parseFloat(getComputedStyle(h2).marginBottom),
          h2Wrap: getComputedStyle(h2).textWrap,
          codeSize: parseFloat(getComputedStyle(code).fontSize),
          codeBorderWidth: parseFloat(getComputedStyle(code).borderTopWidth),
          pSize: parseFloat(getComputedStyle(p).fontSize),
          codeAutospace: getComputedStyle(code).textAutospace,
          edAutospace: getComputedStyle(ed).textAutospace,
          pText: p.textContent,
          codeText: code.textContent,
          linkText: link.textContent
        };
      })()`);
      assert.equal(md.pWidth, 720, `Markdown preview prose width should be 720px (45ic), got ${md.pWidth}`);
      assert.equal(md.codeBorderWidth, 0, `Inline code must be borderless for quiet reading flow, got ${md.codeBorderWidth}px`);
      assert.equal(md.pAutospace, 'normal', 'Markdown preview must enable text-autospace: normal');
      assert.equal(md.pTextWrap, 'pretty', 'Markdown paragraphs must use text-wrap: pretty');
      assert.ok(md.h2Top >= md.h2Bottom * 3, `H2 proximity ratio should be >= 3:1, got ${md.h2Top}/${md.h2Bottom}`);
      assert.equal(md.h2Wrap, 'balance', 'Markdown headings must use text-wrap: balance');
      assert.ok(Math.abs(md.codeSize / md.pSize - 0.85) < 0.02, `Inline code scale should be ~0.85em, got ${md.codeSize}/${md.pSize}`);
      assert.equal(md.codeAutospace, 'no-autospace', 'Inline code must disable text-autospace');
      assert.equal(md.edAutospace, 'no-autospace', 'Raw Markdown source editor must disable text-autospace');
      assert.ok(md.pText.includes('128\u00A0GB') && md.pText.includes('60\u00A0fps'), 'Prose number+unit bound with NBSP');
      assert.equal(md.codeText, '128 GB', 'Inline code must not be modified by NBSP unit binding');
      assert.equal(md.linkText, '128 GB', 'Links must not be modified by NBSP unit binding');

      await session.send('Page.navigate', { url: `http://127.0.0.1:${port}/__typo_notes.html` });
      await session.evaluate('document.fonts.ready');
      const notes = await session.evaluate(`(() => {
        const meta = document.querySelector('.note-page-meta');
        const title = document.querySelector('.note-page-title');
        const tiptap = document.querySelector('.note-body .tiptap');
        const h2 = document.querySelector('.note-body h2');
        const code = document.querySelector('.note-body code');
        return {
          metaLeft: Math.round(meta.getBoundingClientRect().left),
          titleLeft: Math.round(title.getBoundingClientRect().left),
          bodyLeft: Math.round(tiptap.getBoundingClientRect().left),
          bodyWidth: Math.round(tiptap.getBoundingClientRect().width),
          h2Top: parseFloat(getComputedStyle(h2).marginTop),
          h2Bottom: parseFloat(getComputedStyle(h2).marginBottom),
          bodyAutospace: getComputedStyle(tiptap).textAutospace,
          codeAutospace: getComputedStyle(code).textAutospace
        };
      })()`);
      assert.equal(notes.bodyWidth, 620, `Quick Notes wide measure should be 620px, got ${notes.bodyWidth}`);
      assert.ok(Math.abs(notes.metaLeft - notes.bodyLeft) <= 1 && Math.abs(notes.titleLeft - notes.bodyLeft) <= 1,
        `Quick Notes meta/title/body must align on one left axis: ${JSON.stringify(notes)}`);
      assert.ok(notes.h2Top >= notes.h2Bottom * 4, `Quick Notes H2 proximity ratio should be >= 4:1, got ${notes.h2Top}/${notes.h2Bottom}`);
      assert.equal(notes.bodyAutospace, 'normal');
      assert.equal(notes.codeAutospace, 'no-autospace');
    } finally {
      await session.close();
      server.close();
    }
  }

  console.log('PASS typography system: tokens, MiSans Fallback, text-autospace, 45ic measure, proximity, borderless inline code, NBSP units, OCR unwrap, and Quick Notes alignment');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
