'use strict';

const assert = require('node:assert/strict');
const { purifyUrl, inspectContent, PasteStack } = require('../src/smart-paste');

let passed = 0;
function t(name, fn) {
  fn();
  passed += 1;
  console.log('  PASS ', name);
}

console.log('\n== Smart Paste 智能识别与链接净化 ==');

t('净化带 utm_* / spm / 分享前缀的链接', () => {
  const res = purifyUrl('【分享一个超好用工具】 https://www.bilibili.com/video/BV1xx?utm_source=copy&spm_id_from=333.1007&p=2');
  assert.ok(res);
  assert.equal(res.dirty, true);
  assert.equal(res.cleanUrl, 'https://www.bilibili.com/video/BV1xx?p=2');
  assert.deepEqual(res.removedParams, ['utm_source', 'spm_id_from']);
});

t('解码 10 位和 13 位 Unix 时间戳', () => {
  const s = inspectContent('1733049600');
  assert.equal(s?.type, 'timestamp');
  assert.match(s.summary, /^2024-12-0\d/);
  const ms = inspectContent('1733049600000');
  assert.equal(ms?.type, 'timestamp');
});

t('解码 JWT Header 与 Payload', () => {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ sub: 'alice', exp: 1893456000 })).toString('base64url');
  const info = inspectContent(`${h}.${p}.signature12345678`);
  assert.equal(info?.type, 'jwt');
  assert.match(info.summary, /HS256/);
  assert.match(info.summary, /alice/);
});

t('解析 Cron 表达式与 JSON 摘要', () => {
  const cron = inspectContent('*/5 * * * *');
  assert.equal(cron?.type, 'cron');
  assert.match(cron.summary, /每 5 分钟/);
  const json = inspectContent('{"a":1,"b":[2,3]}');
  assert.equal(json?.type, 'json');
  assert.match(json.summary, /2 键/);
});

t('PasteStack 按顺序入队并依次吐出', () => {
  const stack = new PasteStack();
  stack.push({ id: 'a', text: 'first' });
  stack.push({ id: 'b', text: 'second' });
  stack.push({ id: 'c', text: 'third' });
  assert.equal(stack.size, 3);
  assert.equal(stack.indexOf('b'), 1);
  assert.equal(stack.shift().id, 'a');
  assert.equal(stack.shift().id, 'b');
  assert.equal(stack.peek().id, 'c');
  assert.equal(stack.size, 1);
});

console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
