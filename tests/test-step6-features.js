'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { LanTransferServer } = require('../lib/lan-transfer');
const { detectLocalLlm } = require('../lib/local-llm-detect');
const { detectContextScene } = require('../lib/context-row');
const { expandSnippet, cleanSnippet, buildScriptInvocation } = require('../lib/snippets-scripts');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed += 1;
  console.log('  PASS ', name);
}

(async () => {
  console.log('\n== 局域网扫码随手传（Local AirDrop）==');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-lan-test-'));
  const receivedTexts = [];
  const receivedFiles = [];
  const server = new LanTransferServer({
    uploadDir: tmpDir,
    getPcText: async () => '来自电脑的剪贴板',
    onReceiveText: async (text) => receivedTexts.push(text),
    onReceiveFile: async (info) => receivedFiles.push(info)
  });

  try {
    await t('启动服务生成随机令牌与二维码，拒绝无效令牌访问', async () => {
      const started = await server.start('127.0.0.1');
      assert.equal(started.ok, true);
      assert.ok(started.port > 0);
      assert.match(started.qrDataUrl, /^data:image\/png;base64,/);
      const denied = await fetch(`http://127.0.0.1:${started.port}/?token=wrong`);
      assert.equal(denied.status, 403);
    });

    await t('合法令牌支持手机发文字、传文件与拉取电脑剪贴板', async () => {
      const { port } = server.status();
      const token = server.token;
      const pcRes = await fetch(`http://127.0.0.1:${port}/api/pc-clipboard?token=${token}`);
      const pcJson = await pcRes.json();
      assert.equal(pcJson.ok, true);
      assert.equal(pcJson.text, '来自电脑的剪贴板');

      const txtRes = await fetch(`http://127.0.0.1:${port}/api/text?token=${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '手机拍下的灵感' })
      });
      assert.equal((await txtRes.json()).ok, true);
      assert.deepEqual(receivedTexts, ['手机拍下的灵感']);

      const fileRes = await fetch(`http://127.0.0.1:${port}/api/file?token=${token}&name=../../evil.txt`, {
        method: 'POST',
        body: Buffer.from('hello-airdrop')
      });
      const fileJson = await fileRes.json();
      assert.equal(fileJson.ok, true);
      assert.equal(fileJson.name, 'evil.txt', '自动清洗路径穿越字符');
      assert.equal(receivedFiles.length, 1);
      assert.ok(fs.existsSync(receivedFiles[0].filePath));
    });

    await t('超出体积上限的上传返回清晰的 413 响应而不撕毁连接', async () => {
      const smallServer = new LanTransferServer({ uploadDir: tmpDir, maxUploadBytes: 32 });
      try {
        const started = await smallServer.start('127.0.0.1');
        const overRes = await fetch(`http://127.0.0.1:${started.port}/api/file?token=${smallServer.token}&name=big.bin`, {
          method: 'POST',
          body: Buffer.alloc(128, 65)
        });
        assert.equal(overRes.status, 413);
        const overJson = await overRes.json();
        assert.equal(overJson.ok, false);
      } finally {
        await smallServer.stop();
      }
    });
  } finally {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('\n== 本地 Ollama / LM Studio 自动探测 ==');
  await t('解析 Ollama 模型列表与推荐配置', async () => {
    const res = await detectLocalLlm({
      fetchImpl: async (url) => {
        if (url.includes('11434')) {
          return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.2:latest' }] }) };
        }
        throw new Error('ECONNREFUSED');
      }
    });
    assert.equal(res.ok, true);
    assert.equal(res.recommended.id, 'ollama');
    assert.deepEqual(res.recommended.models, ['qwen2.5:7b', 'llama3.2:latest']);
  });

  console.log('\n== 场景感知动态上下文行 ==');
  await t('按前台应用精确识别开发 / 沟通 / 阅读 / 视觉场景', async () => {
    assert.equal(detectContextScene('Code.exe', 'app.js')?.id, 'dev');
    assert.equal(detectContextScene('WeChat.exe', '微信')?.id, 'chat');
    assert.equal(detectContextScene('msedge.exe', 'GitHub')?.id, 'reading');
    assert.equal(detectContextScene('Figma.exe', 'Design')?.id, 'design');
    assert.equal(detectContextScene('notepad.exe', 'Untitled'), null);
  });

  console.log('\n== 快捷短语与脚本命令 ==');
  await t('展开 {date} {time} {clipboard} {uuid} 动态变量', async () => {
    const fixed = new Date(2026, 11, 1, 9, 5, 0);
    const out = expandSnippet('[{date} {time}] {clipboard} ({uuid})', { clipboard: '测试', now: fixed });
    assert.match(out, /^\[2026-12-01 09:05\] 测试 \([0-9a-f-]{36}\)$/);
    assert.ok(cleanSnippet({ trigger: ';hi', body: 'Hello' }));
    assert.equal(cleanSnippet({ trigger: '', body: 'x' }), null);
    assert.equal(buildScriptInvocation('C:\\tool.ps1')?.command, 'powershell.exe');
    assert.equal(buildScriptInvocation('C:\\tool.exe'), null);
  });

  console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
})().catch((err) => { console.error(err); process.exit(1); });
