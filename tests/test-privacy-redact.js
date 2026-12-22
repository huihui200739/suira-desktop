'use strict';

const assert = require('node:assert/strict');
const { PNG } = require('pngjs');
const { findSensitiveSpans, findSensitiveBoxes } = require('../lib/privacy-redact');
const { OcrService } = require('../lib/ocr');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed += 1;
  console.log('  PASS ', name);
}

(async () => {
  console.log('\n== 离线智能脱敏（Privacy Auto-Blur）==');

  await t('精准识别手机号、邮箱、API Key、身份证与 IPv4', () => {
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

  await t('普通文案不误报', () => {
    assert.equal(findSensitiveSpans('今天下午三点开产品评审会议，共 12 人参加。').length, 0);
  });

  await t('将敏感片段映射到归一化坐标子框（有词框精准定位，无词框保守覆盖整行避免漏遮）', () => {
    const withWords = findSensitiveBoxes([
      {
        text: 'Tel: 13812345678',
        x: 0.1, y: 0.2, w: 0.5, h: 0.05,
        words: [
          { start: 0, end: 4, x: 0.1, y: 0.2, w: 0.12, h: 0.05 },
          { start: 5, end: 16, x: 0.25, y: 0.2, w: 0.35, h: 0.05 }
        ]
      },
      { text: 'Normal line', x: 0.1, y: 0.3, w: 0.4, h: 0.05 }
    ]);
    assert.equal(withWords.length, 1);
    assert.equal(withWords[0].kind, 'phone');
    assert.ok(withWords[0].x <= 0.25 && withWords[0].x > 0.2);
    assert.ok(withWords[0].x + withWords[0].w >= 0.6 && withWords[0].h >= 0.05);

    const lineOnly = findSensitiveBoxes([
      { text: 'Tel: 13812345678', x: 0.1, y: 0.2, w: 0.5, h: 0.05 }
    ]);
    assert.equal(lineOnly.length, 1);
    assert.equal(lineOnly[0].kind, 'phone');
    assert.ok(lineOnly[0].x <= 0.1, '缺少词框时应覆盖整行起点 0.1');
    assert.ok(lineOnly[0].x + lineOnly[0].w >= 0.6, '缺少词框时应覆盖整行终点 0.6');
  });

  await t('PP-OCRv4 的归一化识别框能匹配敏感区域', async () => {
    const png = new PNG({ width: 400, height: 200 });
    const buf = PNG.sync.write(png);
    const service = new OcrService({
      useWinOcr: false,
      paddleOcr: {
        canHandle: () => true,
        recognizeBuffer: async () => ({
          text: 'Title line\nPhone 13812345678',
          confidence: 95,
          boxes: [
            { text: 'Title line', x: 0.1, y: 0.05, w: 0.3, h: 0.1 },
            { text: 'Phone 13812345678', x: 0.1, y: 0.2, w: 0.5, h: 0.1 }
          ]
        })
      }
    });
    const out = await service.recognizeBuffer(buf, 'chi_sim+eng');
    assert.ok(Array.isArray(out.boxes) && out.boxes.length === 2);
    assert.equal(out.boxes[1].x, 0.1);
    assert.equal(out.boxes[1].y, 0.2);
    const matches = findSensitiveBoxes(out.boxes);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].kind, 'phone');
  });

  await t('带标签姓名精准定位（仅打码姓名值，不误伤标签与普通文案），并支持按分类筛选', () => {
    const boxes = [
      {
        text: '姓名：单传辉',
        x: 0.36, y: 0.78, w: 0.10, h: 0.025,
        words: [
          { start: 0, end: 1, x: 0.366, y: 0.787, w: 0.016, h: 0.021, text: '姓' },
          { start: 1, end: 2, x: 0.382, y: 0.787, w: 0.015, h: 0.022, text: '名' },
          { start: 2, end: 3, x: 0.401, y: 0.793, w: 0.003, h: 0.013, text: '：' },
          { start: 3, end: 4, x: 0.414, y: 0.787, w: 0.016, h: 0.022, text: '单' },
          { start: 4, end: 5, x: 0.430, y: 0.787, w: 0.016, h: 0.022, text: '传' },
          { start: 5, end: 6, x: 0.446, y: 0.787, w: 0.016, h: 0.022, text: '辉' }
        ]
      },
      {
        text: 'A · 妈妈电话： 17203939261',
        x: 0.134, y: 0.813, w: 0.38, h: 0.029,
        words: [
          { start: 0, end: 1, x: 0.134, y: 0.813, w: 0.011, h: 0.019, text: 'A' },
          { start: 4, end: 5, x: 0.152, y: 0.813, w: 0.015, h: 0.022, text: '妈' },
          { start: 5, end: 6, x: 0.168, y: 0.813, w: 0.016, h: 0.022, text: '妈' },
          { start: 6, end: 7, x: 0.367, y: 0.819, w: 0.015, h: 0.022, text: '电' },
          { start: 7, end: 8, x: 0.382, y: 0.820, w: 0.016, h: 0.022, text: '话' },
          { start: 8, end: 9, x: 0.401, y: 0.827, w: 0.003, h: 0.013, text: '：' },
          { start: 10, end: 21, x: 0.415, y: 0.821, w: 0.099, h: 0.019, text: '17203939261' }
        ]
      },
      { text: '姓名：未填写', x: 0.1, y: 0.1, w: 0.2, h: 0.02 },
      { text: 'Name: Alice Chen', x: 0.1, y: 0.2, w: 0.25, h: 0.02 }
    ];
    const all = findSensitiveBoxes(boxes);
    const nameHit = all.find((m) => m.category === 'name' && m.y > 0.7);
    const phoneHit = all.find((m) => m.category === 'phone');
    const enNameHit = all.find((m) => m.category === 'name' && m.y < 0.3);
    assert.ok(nameHit, '应检测到「单传辉」');
    assert.ok(nameHit.x > 0.405 && nameHit.x + nameHit.w < 0.475, '姓名打码框不应覆盖左侧「姓名：」');
    assert.ok(phoneHit, '应检测到手机号');
    assert.ok(phoneHit.x > 0.405 && phoneHit.w < 0.12, '手机号打码框不应偏离到左侧边栏');
    assert.ok(enNameHit, '应检测到英文带标签姓名');
    assert.equal(all.filter((m) => m.category === 'name').length, 2, '占位词「未填写」不应误报为姓名');

    const phoneOnly = findSensitiveBoxes(boxes, { categories: ['phone'] });
    assert.equal(phoneOnly.length, 1);
    assert.equal(phoneOnly[0].category, 'phone');
  });

  await t('preferWordBoxes 选项优先走带词框的 WinRT OCR 引擎', async () => {
    const png = new PNG({ width: 200, height: 100 });
    const buf = PNG.sync.write(png);
    const calls = [];
    const service = new OcrService({
      paddleOcr: {
        canHandle: () => true,
        recognizeBuffer: async () => {
          calls.push('paddle');
          return { text: 'Phone 13812345678', boxes: [{ text: 'Phone 13812345678', x: 0.1, y: 0.2, w: 0.5, h: 0.1 }] };
        }
      },
      winOcr: {
        unavailable: false,
        recognizeBuffer: async () => {
          calls.push('win');
          return {
            text: 'Phone 13812345678',
            boxes: [{
              text: 'Phone 13812345678', x: 0.1, y: 0.2, w: 0.5, h: 0.1,
              words: [{ start: 6, end: 17, x: 0.3, y: 0.2, w: 0.3, h: 0.1 }]
            }]
          };
        }
      }
    });
    const out = await service.recognizeBuffer(buf, 'chi_sim+eng', { preferWordBoxes: true });
    assert.deepEqual(calls, ['win']);
    assert.ok(Array.isArray(out.boxes[0].words), '应返回词级坐标');
  });

  console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
})().catch((err) => { console.error(err); process.exitCode = 1; });
