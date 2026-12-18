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
    await t('主动分享多行文字，停止后清空本次共享',async()=>{
      const text='会议安排\n周三 10:30';
      server.shareText({text,name:'会议'});
      const res=await fetch('http://127.0.0.1:'+server.port+'/api/shared-items?token='+server.token);
      const {items}=await res.json();
      assert.ok(items.some(item=>item.kind==='text'&&item.text===text));
      await server.stop();
      assert.deepEqual(server.listSharedItems(),[]);
    });
  } finally {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('\n== 本地 Ollama / LM Studio 自动探测 ==');
  await t('解析 Ollama/LM Studio 标准响应，拒绝缺少 object:list、非流式响应体与重定向', async () => {
    const res = await detectLocalLlm({
      fetchImpl: async (url, init) => {
        assert.equal(init.redirect, 'error', '必须禁止重定向以防越出回环地址');
        if (url.includes('11434')) {
          return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.2:latest' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: [{ id: 'fake-model' }] }), { status: 200 }); // missing object:'list'
      }
    });
    assert.equal(res.ok, true);
    assert.equal(res.services.length, 1, '缺少 object:list 的响应必须被过滤');
    assert.equal(res.recommended.id, 'ollama');
    assert.deepEqual(res.recommended.models, ['qwen2.5:7b', 'llama3.2:latest']);

    // Valid LM Studio with object:'list' succeeds, non-streaming body rejected
    const lmsOk = await detectLocalLlm({
      fetchImpl: async (url) => {
        if (url.includes('1234')) {
          return new Response(JSON.stringify({ object: 'list', data: [{ id: 'qwen-coder' }] }), { status: 200 });
        }
        return { ok: true, text: async () => JSON.stringify({ models: [{ name: 'no-stream' }] }) };
      }
    });
    assert.equal(lmsOk.ok, true);
    assert.equal(lmsOk.services.length, 1);
    assert.equal(lmsOk.services[0].id, 'lmstudio');
    assert.deepEqual(lmsOk.services[0].models, ['qwen-coder']);
  });

  console.log('\n== 场景感知动态上下文行 ==');
  await t('进程名优先于窗口标题识别场景，并安全忽略非字符串输入', async () => {
    assert.equal(detectContextScene('Code.exe', 'app.js')?.id, 'dev');
    assert.equal(detectContextScene('WeChat.exe', '微信')?.id, 'chat');
    assert.equal(detectContextScene('msedge.exe', 'Visual Studio Code - Docs')?.id, 'reading', '浏览器打开 VS Code 网页仍为阅读场景');
    assert.equal(detectContextScene('Figma.exe', 'Design')?.id, 'design');
    assert.equal(detectContextScene('notepad.exe', 'Untitled'), null);
    assert.equal(detectContextScene(null, 12345), null);
  });

  console.log('\n== 快捷短语、工作区布局与脚本命令 ==');
  await t('展开 {date} {time} {clipboard} {uuid} {cursor} 与计算多窗布局', async () => {
    const { expandSnippetDetailed, computeLayoutRects } = require('../lib/snippets-scripts');
    const fixed = new Date(2026, 11, 1, 9, 5, 0);
    const out = expandSnippet('[{date} {time}] {clipboard} ({uuid})', { clipboard: '测试', now: fixed });
    assert.match(out, /^\[2026-12-01 09:05\] 测试 \([0-9a-f-]{36}\)$/);
    const detailed = expandSnippetDetailed('Hi {cursor}!', {});
    assert.equal(detailed.text, 'Hi !');
    assert.equal(detailed.cursorBack, 1);
    const safeClip = expandSnippetDetailed('Clip={clipboard}', { clipboard: '$& {uuid} {cursor}' });
    assert.equal(safeClip.text, 'Clip=$& {uuid} {cursor}', '剪贴板内容不得被二次展开或解析 $&');
    assert.equal(safeClip.cursorBack, 0);
    const rects = computeLayoutRects('ide-browser-60-40', { x: 0, y: 0, width: 1000, height: 800 });
    assert.equal(rects.length, 2);
    assert.equal(rects[0].w, 600);
    assert.equal(rects[1].w, 400);
    assert.equal(computeLayoutRects('triple-studio', { x: 0, y: 0, width: 1000, height: 800 }).length, 3);
    assert.ok(cleanSnippet({ trigger: ';hi', body: 'Hello' }));
    assert.equal(cleanSnippet({ trigger: '', body: 'x' }), null);
    assert.equal(buildScriptInvocation('C:\\tool.ps1')?.command, 'powershell.exe');
    assert.equal(buildScriptInvocation('C:\\tool.exe'), null);
  });

  console.log('\n== 遥测与短语展开生命周期安全回归 ==');
  await t('InputTelemetryWatcher 等待 READY、隔离旧进程事件并在启动失败后允许重试', async () => {
    const { EventEmitter } = require('node:events');
    const { InputTelemetryWatcher } = require('../lib/input-telemetry');
    const makeFakeChild = () => {
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      c.stdout.setEncoding = () => {};
      c.stdin = { end() {} };
      c.killed = false;
      c.kill = () => { c.killed = true; };
      return c;
    };
    const spawned = [];
    const events = [];
    const watcher = new InputTelemetryWatcher({
      mode: 'hud',
      readyTimeoutMs: 500,
      resolveHost: async () => 'C:\\fake\\host.exe',
      spawnImpl: () => {
        const c = makeFakeChild();
        spawned.push(c);
        return c;
      },
      onEvent: (ev) => events.push(ev)
    });
    // First start fails with spawn error -> returns false and clears child for retry
    const p1 = watcher.start();
    await new Promise(r => setTimeout(r, 10));
    spawned[0].emit('error', new Error('ENOENT'));
    assert.equal(await p1, false);
    assert.equal(watcher.child, null);

    // Second start succeeds on READY; old child output is ignored after stop
    const p2 = watcher.start();
    await new Promise(r => setTimeout(r, 10));
    spawned[1].stdout.emit('data', 'READY\nKEY A\n');
    assert.equal(await p2, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].label, 'A');
    watcher.stop();
    spawned[1].stdout.emit('data', 'KEY B\n');
    assert.equal(events.length, 1, 'stop() 后旧子进程输出不得再触发回调');

    // Late ENOENT / stdin EPIPE after stop() must NOT throw uncaught errors
    const cLate = makeFakeChild();
    cLate.stdin = new EventEmitter();
    cLate.stdin.end = () => {};
    const lateWatcher = new InputTelemetryWatcher({
      mode: 'hud',
      readyTimeoutMs: 500,
      resolveHost: async () => 'C:\\fake\\missing.exe',
      spawnImpl: () => cLate
    });
    const pLate = lateWatcher.start();
    await new Promise(r => setTimeout(r, 10));
    lateWatcher.stop();
    assert.equal(await pLate, false);
    assert.doesNotThrow(() => {
      cLate.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
      cLate.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    }, 'stop() 后迟到的子进程/stdin 错误不得触发未捕获异常');

    // Verify input-hud-host.cs includes navigation reset keys inside resetVks & Ctrl+Backspace RESET, and is pure ASCII
    const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'assets', 'input-hud-host.cs'), 'utf8');
    assert.ok(/^[\x00-\x7f]*$/.test(hostSrc), 'input-hud-host.cs 必须为纯 ASCII 源码');
    const resetMatch = hostSrc.match(/int\[\]\s+resetVks\s*=\s*new\s+int\[\]\s*\{([^}]+)\}/);
    assert.ok(resetMatch, '必须声明 resetVks 数组');
    const resetTokens = new Set(resetMatch[1].split(',').map(s => s.trim()));
    for (const vkHex of ['0x21', '0x22', '0x23', '0x24', '0x2D', '0x2E']) {
      assert.ok(resetTokens.has(vkHex), `resetVks 数组字面量必须包含导航/删除键 ${vkHex}`);
    }
    assert.match(hostSrc, /\(ctrl \|\| alt \|\| win\)\s*\?\s*"RESET"\s*:\s*"BS"/, '修饰键+Backspace 必须发送 RESET');
  });

  await t('SnippetExpanderService 按窗口绑定缓冲、防跨窗拼接、防 RESET 误触发并用剪贴板序列号校验归属', async () => {
    const { SnippetExpanderService } = require('../lib/snippet-expander');
    let clipText = 'old-clip';
    let clipSeq = 10;
    const sentCalls = [];
    let currentFg = { hwnd: '100', pid: 999, processName: 'notepad.exe', title: 'Doc' };
    const svc = new SnippetExpanderService({
      getSnippets: () => [{ id: 's1', trigger: 'ab', body: 'EXPANDED' }],
      isEnabled: () => true,
      getForeground: () => currentFg,
      isBlockedForeground: () => false,
      readClipboard: async () => clipText,
      writeClipboard: async (v) => { clipText = v; clipSeq += 1; },
      getClipboardSequence: () => clipSeq,
      sendKeys: async (bs, left, hwnd) => { sentCalls.push({ bs, left, hwnd }); return true; }
    });
    // Type 'a' in window 100, then 'b' in window 200 -> must NOT trigger across windows!
    await svc._onEvent({ type: 'char', hwnd: '100', ch: 'a' });
    currentFg = { hwnd: '200', pid: 999, processName: 'notepad.exe', title: 'Other' };
    await svc._onEvent({ type: 'char', hwnd: '200', ch: 'b' });
    assert.equal(sentCalls.length, 0, '跨窗口输入不得拼接触发短语');

    // Type 'a', 'x', Ctrl+Backspace (emits RESET), 'b' -> must NOT trigger 'ab'
    await svc._onEvent({ type: 'char', hwnd: '200', ch: 'a' });
    await svc._onEvent({ type: 'char', hwnd: '200', ch: 'x' });
    await svc._onEvent({ type: 'reset' });
    await svc._onEvent({ type: 'char', hwnd: '200', ch: 'b' });
    assert.equal(sentCalls.length, 0, 'RESET 后不得与之前缓冲拼接触发短语');

    // Window switch during async readClipboard must NOT overwrite clipboard
    let switchedDuringRead = false;
    const svcSwitch = new SnippetExpanderService({
      getSnippets: () => [{ id: 's1', trigger: 'ab', body: 'SHOULD_NOT_WRITE' }],
      isEnabled: () => true,
      getForeground: () => currentFg,
      isBlockedForeground: () => false,
      readClipboard: async () => {
        currentFg = { hwnd: '300', pid: 999, processName: 'notepad.exe', title: 'Switched' };
        switchedDuringRead = true;
        return clipText;
      },
      writeClipboard: async (v) => { clipText = v; clipSeq += 1; },
      getClipboardSequence: () => clipSeq,
      sendKeys: async (bs, left, hwnd) => { sentCalls.push({ bs, left, hwnd }); return true; }
    });
    await svcSwitch._onEvent({ type: 'char', hwnd: '200', ch: 'a' });
    await svcSwitch._onEvent({ type: 'char', hwnd: '200', ch: 'b' });
    assert.equal(switchedDuringRead, true);
    assert.equal(clipText, 'old-clip', '读剪贴板期间切窗不得覆盖剪贴板');
    currentFg = { hwnd: '200', pid: 999, processName: 'notepad.exe', title: 'Other' };

    // Type 'ab' in same window 200, then user copies same text (advancing clipSeq) before 220ms restore
    await svc._onEvent({ type: 'char', hwnd: '200', ch: 'a' });
    await svc._onEvent({ type: 'char', hwnd: '200', ch: 'b' });
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].hwnd, '200');
    assert.equal(clipText, 'EXPANDED');
    // Simulate user copying identical text (sequence number advances!)
    clipSeq += 1;
    await new Promise(r => setTimeout(r, 260));
    assert.equal(clipText, 'EXPANDED', '序列号变化后不得覆盖用户新复制的剪贴板内容');
  });

  console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
})().catch((err) => { console.error(err); process.exit(1); });
