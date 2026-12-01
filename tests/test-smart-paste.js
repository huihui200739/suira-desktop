'use strict';

const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { purifyUrl, inspectContent, PasteStack } = require('../src/smart-paste');

let passed = 0;
function t(name, fn) {
  fn();
  passed += 1;
  console.log('  PASS ', name);
}

console.log('\n== Smart Paste 智能识别与链接净化 ==');

t('净化带 utm_* / spm / 分享前缀的链接并保留合法括号与 YouTube 时间参数', () => {
  const res = purifyUrl('【分享一个超好用工具】 https://www.bilibili.com/video/BV1xx?utm_source=copy&spm_id_from=333.1007&p=2');
  assert.ok(res);
  assert.equal(res.dirty, true);
  assert.equal(res.cleanUrl, 'https://www.bilibili.com/video/BV1xx?p=2');
  assert.deepEqual(res.removedParams, ['utm_source', 'spm_id_from']);

  const wiki = purifyUrl('https://en.wikipedia.org/wiki/Mercury_(planet)');
  assert.equal(wiki.cleanUrl, 'https://en.wikipedia.org/wiki/Mercury_(planet)');
  assert.equal(wiki.dirty, false);

  const strayParen = purifyUrl('https://example.com/foo)');
  assert.equal(strayParen.cleanUrl, 'https://example.com/foo');
  assert.equal(strayParen.dirty, true);

  const cjkPunct = purifyUrl('https://example.test/search?term=apple。');
  assert.equal(cjkPunct.cleanUrl, 'https://example.test/search?term=apple');
  assert.equal(cjkPunct.dirty, true);

  const curlyQuote = purifyUrl('https://example.test/a_(b)”');
  assert.equal(curlyQuote.cleanUrl, 'https://example.test/a_(b)');
  assert.equal(curlyQuote.dirty, true);

  const ellipsis = purifyUrl('https://example.test/a_(b)……');
  assert.equal(ellipsis.cleanUrl, 'https://example.test/a_(b)');
  assert.equal(ellipsis.dirty, true);

  const yt = purifyUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&utm_source=share');
  assert.equal(yt.cleanUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s');

  const xPost = purifyUrl('https://x.com/user/status/123?s=20&t=abc');
  assert.equal(xPost.cleanUrl, 'https://x.com/user/status/123');
});

t('解码 10 位和 13 位 Unix 时间戳', () => {
  const s = inspectContent('1733049600');
  assert.equal(s?.type, 'timestamp');
  assert.match(s.summary, /^2024-12-0\d/);
  const ms = inspectContent('1733049600000');
  assert.equal(ms?.type, 'timestamp');
});

t('解码 JWT Header/Payload（含无 Buffer 渲染器 UTF-8 分支与超范围 exp 保护）', () => {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ sub: '小序🚀', exp: 1893456000 })).toString('base64url');
  const info = inspectContent(`${h}.${p}.signature12345678`);
  assert.equal(info?.type, 'jwt');
  assert.match(info.summary, /HS256/);
  assert.match(info.summary, /小序🚀/);

  // Out-of-range exp must never render NaN
  const pBad = Buffer.from(JSON.stringify({ sub: 'bob', exp: 9e18 })).toString('base64url');
  const badInfo = inspectContent(`${h}.${pBad}.signature12345678`);
  assert.equal(badInfo?.type, 'jwt');
  assert.ok(!badInfo.summary.includes('NaN'));

  // Browser sandbox without Buffer
  const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'smart-paste.js'), 'utf8');
  const sandbox = { atob: (b64) => Buffer.from(b64, 'base64').toString('binary'), TextDecoder };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  const browserJwt = sandbox.SuiraSmartPaste.inspectContent(`${h}.${p}.signature12345678`);
  assert.equal(browserJwt?.type, 'jwt');
  assert.match(browserJwt.decoded, /小序🚀/);
});

t('解析 Cron 表达式与有界 JSON 预览（防止深层嵌套输出膨胀）', () => {
  const cron = inspectContent('*/5 * * * *');
  assert.equal(cron?.type, 'cron');
  assert.match(cron.summary, /每 5 分钟/);
  const json = inspectContent('{"a":1,"b":[2,3]}');
  assert.equal(json?.type, 'json');
  assert.match(json.summary, /2 键/);

  // Deeply nested array (~2000 chars) must stay bounded well under 20KB
  const nested = '['.repeat(400) + '1' + ']'.repeat(400);
  const deepRes = inspectContent(nested);
  assert.equal(deepRes?.type, 'json');
  assert.ok(deepRes.decoded.length < 15000, `Expected bounded preview, got ${deepRes.decoded.length}`);

  // __proto__ key must be preserved cleanly without prototype mutation
  const protoRes = inspectContent('{"__proto__":{"role":"user"},"ok":true}');
  assert.equal(protoRes?.type, 'json');
  assert.match(protoRes.decoded, /"__proto__"/);
});

t('PasteStack 按顺序入队、防重、满载保护并依次吐出', () => {
  const stack = new PasteStack(2);
  assert.equal(stack.push({ id: 'a', text: 'first' }), true);
  assert.equal(stack.push({ id: 'a', text: 'dup' }), false, '重复入队返回 false');
  assert.equal(stack.push({ id: 'b', text: 'second' }), true);
  assert.equal(stack.push({ id: 'c', text: 'overflow' }), false, '超出上限返回 false');
  assert.equal(stack.size, 2);
  assert.equal(stack.indexOf('b'), 1);
  assert.equal(stack.shift().id, 'a');
  assert.equal(stack.peek().id, 'b');
  assert.equal(stack.size, 1);
});

console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
