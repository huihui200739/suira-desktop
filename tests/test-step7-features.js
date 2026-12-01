'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { PNG } = require('pngjs');
const { packFilesToZip, stitchPngsVertically, summarizeBundleToNote } = require('../lib/island-bundle');
const { detectVoiceCommand, runVoiceAction } = require('../lib/voice-action');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed += 1;
  console.log('  PASS ', name);
}

function makePng(filePath, w, h, rgb) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = rgb[0];
    png.data[i + 1] = rgb[1];
    png.data[i + 2] = rgb[2];
    png.data[i + 3] = 255;
  }
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-step7-'));
  try {
    console.log('\n== 浮引岛多模态 Context Bundle ==');
    await t('竖向拼接多张 PNG 为一张长图并保持正确尺寸', async () => {
      const a = path.join(tmpDir, 'a.png');
      const b = path.join(tmpDir, 'b.png');
      const out = path.join(tmpDir, 'stitched.png');
      makePng(a, 60, 40, [200, 60, 60]);
      makePng(b, 80, 50, [60, 120, 220]);
      const res = await stitchPngsVertically([a, b], out, { gap: 10, padding: 10 });
      assert.equal(res.ok, true);
      assert.equal(res.width, 100);
      assert.equal(res.height, 120);
      assert.ok(fs.existsSync(out));
    });

    await t('将多个暂存文件安全打包为 ZIP 压缩包', async () => {
      const f1 = path.join(tmpDir, 'note 1.txt');
      const f2 = path.join(tmpDir, '中文文件.txt');
      fs.writeFileSync(f1, 'hello', 'utf8');
      fs.writeFileSync(f2, 'world', 'utf8');
      const zipPath = path.join(tmpDir, 'bundle.zip');
      const res = await packFilesToZip([f1, f2], zipPath);
      assert.equal(res.ok, true);
      assert.equal(res.count, 2);
      assert.ok(fs.statSync(zipPath).size > 20);
    });

    await t('生成结构化速记汇总清单', () => {
      const text = summarizeBundleToNote([
        { name: 'report.pdf', kind: 'doc', path: 'C:\\report.pdf' },
        { name: 'shot.png', kind: 'image', path: 'C:\\shot.png' }
      ], new Date(2026, 11, 1, 19, 0, 0));
      assert.match(text, /共 2 项/);
      assert.match(text, /report\.pdf/);
      assert.match(text, /shot\.png/);
    });

    console.log('\n== Voice-to-Action 语音指令联动 ==');
    await t('区分普通听写与语音动作指令', () => {
      assert.equal(detectVoiceCommand('今天下午两点开会').isCommand, false);
      assert.equal(detectVoiceCommand('把这段翻译成英文').mode, 'translate');
      assert.equal(detectVoiceCommand('帮我总结一下').mode, 'summarize');
      assert.equal(detectVoiceCommand('改得更正式一点').mode, 'rewrite');
    });

    await t('语音指令命中时自动结合剪贴板上下文调用翻译或 AI', async () => {
      const tr = await runVoiceAction({
        transcript: '把这段翻译成英文',
        contextText: '随手工作台',
        runTranslate: async (txt, lang) => ({ text: `[${lang}] ${txt}` })
      });
      assert.equal(tr.handled, true);
      assert.equal(tr.text, '[en] 随手工作台');

      const ai = await runVoiceAction({
        transcript: '帮我润色一下',
        contextText: '这东西挺好用',
        runAi: async (mode, input) => ({ text: `${mode}: 优化完成 (${input.length})` })
      });
      assert.equal(ai.handled, true);
      assert.match(ai.text, /^rewrite:/);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
})().catch((err) => { console.error(err); process.exit(1); });
