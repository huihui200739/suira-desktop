'use strict';

const assert = require('node:assert/strict');
const { findSensitiveSpans, findSensitiveBoxes } = require('../lib/privacy-redact');

let passed = 0;
function t(name, fn) {
  fn();
  passed += 1;
  console.log('  PASS ', name);
}

console.log('\n== 离线智能脱敏（Privacy Auto-Blur）==');

t('精准识别手机号、邮箱、API Key、身份证与 IPv4', () => {
  const samples = [
    ['联系我 13812345678 谢谢', 'phone'],
    ['邮箱 alice@example.com 请查收', 'email'],
    ['OPENAI_KEY=sk-abc1234567890xyz99', 'api-key'],
    ['证件号 11010119900307123X', 'id-card'],
    ['服务器 192.168.1.105 已启动', 'ipv4']
  ];
  for (const [text, expectedKind] of samples) {
    const spans = findSensitiveSpans(text);
    assert.ok(spans.some(s => s.kind === expectedKind), `未能识别 ${expectedKind}: ${text}`);
  }
});

t('普通文案不误报', () => {
  assert.equal(findSensitiveSpans('今天下午三点开产品评审会议，共 12 人参加。').length, 0);
});

t('将敏感片段映射到归一化坐标子框', () => {
  const boxes = [
    { text: 'Tel: 13812345678', x: 0.1, y: 0.2, w: 0.5, h: 0.05 },
    { text: 'Normal line', x: 0.1, y: 0.3, w: 0.4, h: 0.05 }
  ];
  const rects = findSensitiveBoxes(boxes);
  assert.equal(rects.length, 1);
  assert.equal(rects[0].kind, 'phone');
  assert.ok(rects[0].x > 0.2 && rects[0].x < 0.4);
  assert.ok(rects[0].w > 0.2 && rects[0].h >= 0.05);
});

console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
