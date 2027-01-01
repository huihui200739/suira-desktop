'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: wait } = require('node:timers/promises');
const { findChrome, openPageSession } = require('../tools/cdp-browser');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const css = Object.fromEntries(['quickpanel', 'overlay', 'clipboardbar', 'styles', 'shelf'].map(name => [
  name, read(`src/${name}.css`).replace(/\/\*[\s\S]*?\*\//g, '')
]));

const benchmark = fs.readFileSync(path.join(root, 'tools/mem-bench.ps1'));
assert.ok(benchmark.every(byte => byte <= 0x7f), 'mem-bench.ps1 must stay ASCII for PowerShell 5.1');
for (const pattern of [
  /\$proc\.HandleCount/, /\$proc\.Threads\.Count/, /handles = \$handles/, /threads = \$threads/,
  /totalHandles = .*Measure-Object handles -Sum/, /totalThreads = .*Measure-Object threads -Sum/,
  /\$MaxIdlePrivateMB = 0/, /\$MaxIdleWorkingSetMB = 0/
]) {
  assert.match(benchmark.toString('ascii'), pattern);
}
for (const [source, selector] of [
  [css.clipboardbar, '\\.bar-card'],
  [css.styles, '\\.library-card'],
  [css.shelf, '#page-shelf \\.shelf-row']
]) {
  const declarations = source.match(new RegExp(`(?:^|\\n)${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  assert.match(declarations, /content-visibility:\s*auto\s*;/);
  assert.match(declarations, /contain-intrinsic-size:\s*auto\b/);
  assert.match(declarations, /contain:\s*layout style\s*;/);
}
const library = read('src/workspace-mist.css').match(/html\.workbench #page-library \.library-card\s*\{([^}]*)\}/)?.[1] ?? '';
assert.match(library, /content-visibility:\s*auto\s*;/);
assert.match(library, /contain-intrinsic-size:\s*auto\b/);
assert.match(library, /contain:\s*strict\s*;/);
const backdropCount = Object.values(css).reduce(
  (sum, source) => sum + (source.match(/(?:^|[;{])\s*(?:-webkit-)?backdrop-filter\s*:/g) ?? []).length, 0
);
assert.ok(backdropCount <= 21, `Found ${backdropCount} backdrop filters (cap: 21). Reuse the existing surface blur.`);
console.log(`PASS ASCII, process metrics, list containment and backdrop budget (${backdropCount}/21)`);

async function until(predicate, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await wait(50);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function checkClipboard() {
  const chrome = findChrome();
  if (!chrome && !process.env.SUIRA_SHARED_CHROME_PORT) {
    console.log('SKIP clipboard DOM checks: no Chrome/Edge found');
    return;
  }
  const page = await openPageSession({ width: 1280, height: 340, chromePath: chrome });
  try {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.items = Array.from({ length: 2000 }, (_, index) => ({
        id: 'item-' + index,
        kind: index === 0 || index === 1999 ? 'image' : 'text',
        title: 'Item ' + index,
        text: 'Searchable record ' + index
      }));
      window.suira = {
        content: {
          list: async () => window.items,
          onChanged: callback => { window.refresh = callback; }
        },
        clipboardBar: { copyImages: async () => ({ ok: true }) }
      };
    ` });
    await page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
    });
    await page.send('Page.navigate', { url: pathToFileURL(path.join(root, 'src/clipboardbar.html')).href });
    const evaluate = (expression) => page.evaluate(expression);
    const count = () => evaluate('document.querySelectorAll(".bar-card").length');
    const selected = () => evaluate('document.querySelector(".bar-card.is-selected")?.dataset.id');
    const key = (name) => evaluate(`(document.activeElement || document.body).dispatchEvent(
      new KeyboardEvent('keydown', { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true })
    )`);
    // A mocked list can resolve while the launcher is still parsing and hidden.
    await until(() => evaluate('document.querySelector(".bar-card.is-selected")?.checkVisibility()'), 'visible first card');
    assert.equal(await selected(), 'item-0');
    assert.equal(await count(), 20, 'first paint should create only the initial window');
    await evaluate(`
      window.initialCard = document.getElementById('bar-card-0');
      window.initialCard.focus();
    `);
    await key('ArrowRight');
    assert.equal(await selected(), 'item-1');
    assert.equal(await evaluate(`document.activeElement.id`), 'bar-card-1');
    assert.equal(await evaluate(`window.initialCard === document.getElementById('bar-card-0') &&
      window.initialCard.tabIndex === -1 && !window.initialCard.hasAttribute('aria-current')`), true);
    await key('Home');
    await evaluate(`document.querySelector('#bar-card-0 .card-select').click()`);
    await key('End');
    assert.equal(await selected(), 'item-1999');
    assert.ok(await count() <= 21, 'End must keep a bounded number of cards');
    await evaluate(`document.querySelector('#bar-card-1999 .card-select').click()`);
    assert.match(await evaluate(`document.getElementById('bar-share-images').textContent`), /2/);
    await key('Home');
    assert.equal(await selected(), 'item-0');
    assert.equal(await evaluate(`document.querySelector('#bar-card-0 .card-select').getAttribute('aria-pressed')`), 'true');
    await key('Escape');
    await key('End');
    await key(' ');
    await until(() => evaluate(`!document.getElementById('bar-preview').hidden`), 'preview of the last item');
    await key('Escape');
    assert.equal(await evaluate('document.activeElement.id'), 'bar-card-1999');

    await key('Home');
    for (const [axis, step] of [['scrollLeft', 232], ['scrollTop', 62]]) {
      if (axis === 'scrollTop') await evaluate(`document.getElementById('bar-view-toggle').click()`);
      await evaluate(`document.getElementById('bar-track').${axis} = 700 * ${step}`);
      await until(() => evaluate(`Boolean(document.getElementById('bar-card-700'))`), `window on ${axis}`);
      assert.equal(await selected(), 'item-0', 'scrolling should preserve selection');
      assert.ok(await count() <= 21, 'scrolling should keep a bounded number of cards');
      const cardPosition = await evaluate(`(() => {
        const card = document.getElementById('bar-card-700').getBoundingClientRect();
        const track = document.getElementById('bar-track').getBoundingClientRect();
        return ${axis === 'scrollTop' ? 'card.top - track.top' : 'card.left - track.left'};
      })()`);
      assert.ok(cardPosition >= 0 && cardPosition <= 16, `The spacer must preserve the ${axis} position`);
    }
    await evaluate(`
      window.anchor = document.getElementById('bar-card-700');
      window.anchorTop = window.anchor.getBoundingClientRect().top;
      window.items.unshift(...Array.from({ length: 100 }, (_, index) => ({
        id: 'new-' + index, title: 'New item ' + index, kind: 'text'
      })));
      window.refresh();
    `);
    await until(() => evaluate(`document.getElementById('bar-card-800') === window.anchor`), 'refresh preserving the scrolled card');
    assert.equal(await evaluate(`window.anchor.getBoundingClientRect().top`), await evaluate('window.anchorTop'));
    assert.equal(await selected(), 'item-0');
    await evaluate(`
      const search = document.getElementById('bar-search');
      search.value = 'Searchable record 1850';
      search.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await until(async () => await selected() === 'item-1850', 'search result outside the mounted window');
    assert.equal(await count(), 1);
    assert.equal(await evaluate(`document.querySelector('.bar-card').getAttribute('aria-setsize')`), '1');
    console.log('PASS 2,000-item clipboard: bounded DOM, keyboard, preview, batch selection, both scroll axes and search');
  } finally {
    await page.close();
  }
}

checkClipboard().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
