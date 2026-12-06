'use strict';

/**
 * Regression & contract tests for:
 *   1. Network resilience (retry/backoff/jitter, non-transient fail-fast, AbortSignal, CircuitBreaker)
 *   2. Hardened translate, AI, calendar-sync, LAN transfer, and key-watch auto-restart supervision
 *   3. Memory & hot-path optimizations (clipboard image cache trim, store-writer ciphertext memoization)
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { PassThrough } = require('node:stream');

const {
  fetchWithRetry,
  createCircuitBreaker,
  isTransientHttpStatus,
  isTransientNetworkError
} = require('../lib/net-resilience');
const translate = require('../lib/translate');
const { runAi } = require('../lib/ai-actions');
const { fetchRemoteIcs } = require('../lib/calendar-sync');
const { LanTransferServer } = require('../lib/lan-transfer');
const { KeyWatchProbe } = require('../lib/key-watch');
const { createClipboardImageLoader } = require('../lib/clipboard-image-cache');
const createStoreWriter = require('../lib/store-writer');
const { decryptItem, decryptTask } = require('../lib/crypto-store');

let pass = 0;
let fail = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log('  PASS  ' + name);
    pass += 1;
  } catch (err) {
    console.error('  FAIL  ' + name + ' -> ' + (err?.stack || err?.message || err));
    fail += 1;
  }
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = 9999;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.emit('exit', 0, 'SIGTERM'));
    return true;
  };
  return child;
}

(async () => {
  console.log('\n== 1. 网络弹性和熔断器 ==');

  await test('成功路径一次即返回，无额外重试开销', async () => {
    let calls = 0;
    const res = await fetchWithRetry(async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }, 'https://example.invalid', {}, { maxRetries: 2, baseDelayMs: 5 });
    assert.equal(res.status, 200);
    assert.equal(calls, 1);
  });

  await test('瞬断错误与 503/429 自动指数退避重试并恢复成功', async () => {
    let calls = 0;
    const res = await fetchWithRetry(async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      if (calls === 2) return { ok: false, status: 503, headers: new Map() };
      return { ok: true, status: 200 };
    }, 'https://example.invalid', {}, { maxRetries: 3, baseDelayMs: 5, maxDelayMs: 20 });
    assert.equal(res.status, 200);
    assert.equal(calls, 3);
    assert.equal(isTransientHttpStatus(429), true);
    assert.equal(isTransientHttpStatus(401), false);
    assert.equal(isTransientNetworkError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
  });

  await test('401/403 鉴权错误立即返回，不浪费重试', async () => {
    let calls = 0;
    const res = await fetchWithRetry(async () => {
      calls += 1;
      return { ok: false, status: 401 };
    }, 'https://example.invalid', {}, { maxRetries: 3, baseDelayMs: 5 });
    assert.equal(res.status, 401);
    assert.equal(calls, 1);
  });

  await test('调用方 AbortSignal 取消时立即中止且不重试', async () => {
    let calls = 0;
    const ac = new AbortController();
    await assert.rejects(
      () => fetchWithRetry(async () => {
        calls += 1;
        ac.abort();
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }, 'https://example.invalid', {}, { maxRetries: 3, baseDelayMs: 10, signal: ac.signal }),
      (err) => err && err.userAborted === true
    );
    assert.equal(calls, 1);
  });

  await test('熔断器在连续失败后短时熔断，冷却后半开探测并恢复', async () => {
    let clock = 1000;
    const breaker = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 5000, now: () => clock });
    assert.equal(breaker.canRequest('k'), true);
    breaker.recordFailure('k');
    assert.equal(breaker.canRequest('k'), true);
    breaker.recordFailure('k');
    assert.equal(breaker.canRequest('k'), false);
    assert.equal(breaker.state('k').status, 'open');
    clock += 5000;
    assert.equal(breaker.canRequest('k'), true);
    breaker.recordSuccess('k');
    assert.equal(breaker.state('k').status, 'closed');
  });

  console.log('\n== 2. 翻译 / AI / 日历 / 局域网 / 助手自愈 ==');

  await test('translateText 遇到瞬时 503 后自动恢复成功', async () => {
    let calls = 0;
    const result = await translate.translateText({
      config: { provider: 'openai', apiKey: 'k', baseUrl: 'https://x.invalid/v1', model: 'm', source: 'en', target: 'zh' },
      text: 'Hello',
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return { ok: false, status: 503, headers: new Map(), json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '你好' } }] }) };
      }
    });
    assert.equal(result.ok, true);
    assert.equal(result.text, '你好');
    assert.equal(calls, 2);
  });

  await test('runAi 遇到瞬时 502 后自动恢复成功', async () => {
    let calls = 0;
    const result = await runAi({
      mode: 'summarize',
      text: 'Some text to summarize',
      config: { provider: 'openai', apiKey: 'k', baseUrl: 'https://x.invalid/v1', model: 'm' },
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return { ok: false, status: 502, headers: new Map(), json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '摘要结果' } }] }) };
      }
    });
    assert.equal(result.ok, true);
    assert.equal(result.text, '摘要结果');
    assert.equal(calls, 2);
  });

  await test('fetchRemoteIcs 遇到瞬时 503 后自动恢复并解析 ICS', async () => {
    let calls = 0;
    const ics = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nSUMMARY:Test\r\nDTSTART:20261206T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
    const result = await fetchRemoteIcs('https://example.invalid/cal.ics', {
      skipDnsCheck: true,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return { ok: false, status: 503, headers: new Map(), text: async () => '' };
        return { ok: true, status: 200, redirected: false, text: async () => ics };
      }
    });
    assert.equal(result.ok, true);
    assert.equal(result.events.length, 1);
    assert.equal(calls, 2);
  });

  await test('LanTransferServer 配置 Keep-Alive 超时、/api/ping 健康接口与移动端自动重连', async () => {
    const srv = new LanTransferServer();
    try {
      const started = await srv.start('127.0.0.1');
      assert.equal(started.ok, true);
      assert.ok(srv.server.keepAliveTimeout >= 30000);
      const ping = await fetch(`http://127.0.0.1:${srv.port}/api/ping?token=${srv.token}`);
      assert.equal(ping.status, 200);
      const pingBody = await ping.json();
      assert.equal(pingBody.ok, true);
      const pageRes = await fetch(`http://127.0.0.1:${srv.port}/?token=${srv.token}`);
      const html = await pageRes.text();
      assert.ok(html.includes('fetchRetry') && html.includes("addEventListener('online'"));
    } finally {
      await srv.stop();
    }
  });

  await test('KeyWatchProbe 开启 autoRestart 后异常退出可自动拉起，stop 后不再重启', async () => {
    const children = [];
    const restarts = [];
    const probe = new KeyWatchProbe({
      accelerator: 'Alt+F1',
      autoRestart: true,
      restartBaseMs: 25,
      healthyResetMs: 50,
      onRestart: (info) => restarts.push(info),
      spawnImpl: () => {
        const c = makeFakeChild();
        children.push(c);
        return c;
      }
    });
    const starting = probe.start();
    children[0].stdout.write('READY\n');
    assert.equal((await starting).ok, true);
    assert.equal(probe.status, 'watching');

    // Simulate unexpected crash of helper #1.
    children[0].emit('exit', 1, null);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(children.length, 2, '应自动拉起第 2 个助手进程');
    assert.equal(restarts.length, 1);
    children[1].stdout.write('READY\n');
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(probe.status, 'watching');
    assert.equal(probe._restartAttempts, 0, '稳定运行后应清零连续重启计数');

    await probe.stop();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(children.length, 2, 'stop 后不得再重启');
  });

  console.log('\n== 3. 内存缓存回收与加密持久化热路径 ==');

  await test('clipboard-image-cache 支持闲置按字节上限收缩缓存', async () => {
    const loader = createClipboardImageLoader({ nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) } });
    loader.previewCache.set('p1', 'a', 1000);
    loader.previewCache.set('p2', 'b', 2000);
    loader.nativeCache.set('n1', 'x', 5000);
    loader.nativeCache.set('n2', 'y', 3000);
    loader.trim({ previewMaxBytes: 0, nativeMaxBytes: 4000 });
    const st = loader.stats();
    assert.equal(st.previewBytes, 0);
    assert.equal(st.previewEntries, 0);
    assert.equal(st.nativeBytes, 3000);
    assert.equal(st.nativeEntries, 1);
  });

  await test('store-writer 对未改动的加密记录复用密文，改动后生成新 IV 且解密 100% 一致', async () => {
    const serialize = createStoreWriter();
    const key = crypto.randomBytes(32);
    const makePayload = (overrideText) => ({
      items: Array.from({ length: 120 }, (_, i) => ({
        id: `it-${i}`,
        kind: 'text',
        title: `标题 ${i}`,
        text: i === 0 ? overrideText : `正文内容 ${i}`
      })),
      notes: [{ id: 'n-1', title: '速记', text: '速记正文' }],
      tasks: [{ id: 't-1', title: '任务标题', snapshot: { pins: [1, 2] } }]
    });
    try {
      const buf1 = await serialize(makePayload('初始正文'), Buffer.from(key));
      const p1 = JSON.parse(Buffer.from(buf1).toString('utf8'));
      const buf2 = await serialize(makePayload('修改后的正文'), Buffer.from(key));
      const p2 = JSON.parse(Buffer.from(buf2).toString('utf8'));

      // Unchanged item #1 reuses exact ciphertext envelope; edited item #0 gets fresh IV & ciphertext.
      assert.deepEqual(p2.items[1].text, p1.items[1].text);
      assert.notEqual(p2.items[0].text.iv, p1.items[0].text.iv);
      assert.equal(decryptItem(key, p2.items[0]).text, '修改后的正文');
      assert.equal(decryptItem(key, p2.items[1]).text, '正文内容 1');
      assert.equal(decryptItem(key, p2.notes[0]).text, '速记正文');
      const decTask = decryptTask(key, p2.tasks[0]);
      assert.equal(decTask.title, '任务标题');
      assert.deepEqual(decTask.snapshot, { pins: [1, 2] });
    } finally {
      await serialize.dispose();
    }
  });

  console.log(`\n========== ${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
