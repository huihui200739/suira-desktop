'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModelPacks } = require('../lib/offline-packs');
const { createLocalTasks, prompts, translationLines } = require('../lib/offline-tasks');
const { runVoiceAction } = require('../lib/voice-action');

test('clean install uses only verified bundled speech and can repair a damaged copy offline', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-builtin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const bundledRoot = path.join(root, 'resources');
  const filename = path.join(bundledRoot, 'speech/model.onnx');
  const spec = { size: 5, sha256: createHash('sha256').update('valid').digest('hex') };
  const manifest = { voice: { model: 'speech', files: { 'model.onnx': spec } } };
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, 'valid');
  const models = createModelPacks(profile, { bundledRoot, manifest, fetchImpl: () => assert.fail('download') });
  const events = [];
  const tasks = createLocalTasks({ root: profile, models, beforeLoad: () => events.push('trim'),
    runJob: async (_, task) => { events.push(task.root); return { ok: true }; } });
  assert.ok(models.status()[0].bundled);
  assert.ok((await tasks.transcribe({ pcm: new ArrayBuffer(12) })).ok);
  assert.deepEqual(events, ['trim', bundledRoot]);
  assert.equal(tasks.busy(), false);
  assert.ok((await models.install('voice')).ok);
  assert.equal(fs.existsSync(profile), false);
  fs.writeFileSync(filename, 'wrong');
  fs.utimesSync(filename, 100, 101);
  assert.equal(await models.verify('voice'), false);
  assert.equal(models.status()[0].bundled, false);
  fs.mkdirSync(path.join(root, 'speech'));
  fs.writeFileSync(path.join(root, 'speech/model.onnx'), 'valid');
  await models.importFolder(root);
  assert.ok(await models.verify('voice'));
  assert.equal(models.rootFor('voice'), profile);
  assert.equal(fs.readFileSync(filename, 'utf8'), 'wrong');
});

test('a recent rewrite with identical timestamps must be rechecked, stable models reuse verification', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-voice-stamp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const name = path.join(root, 'graph');
  fs.writeFileSync(name, 'good');
  const spec = {size:4, sha256:createHash('sha256').update('good').digest('hex')};
  const packs = createModelPacks(root, {manifest:{voice:{model:'.',files:{graph:spec}}}});
  const original = fs.lstatSync, read = fs.createReadStream;
  const tick = original(name, {bigint:true});
  const start = Date.now();
  let reads = 0;
  t.mock.method(Date, 'now', () => start);
  t.mock.method(fs, 'lstatSync', (path, opts) => path === name ? tick : original(path, opts));
  t.mock.method(fs, 'createReadStream', (path, opts) => {
    if (path === name) reads++;
    return read(path, opts);
  });
  assert.ok(await packs.verify('voice'));
  fs.writeFileSync(name, 'oops');
  assert.equal(await packs.verify('voice'), false);
  fs.writeFileSync(name, 'good');
  assert.ok(await packs.verify('voice'));
  Date.now.mock.mockImplementation(() => start + 3000);
  assert.ok(await packs.verify('voice'));
  assert.ok(await packs.verify('voice'));
  assert.equal(reads, 4, 'only the final stable check may reuse the result');
});

test('a packaged dictation graph and its upstream repair file have independent digests', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-voice-graph-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundledRoot = path.join(root, 'resources');
  const profile = path.join(root, 'user');
  const file = 'encoder.onnx';
  const digest = s => ({ size: s.length, sha256: createHash('sha256').update(s).digest('hex') });
  const manifest = { voice: { model: 'voice',
    files: { [file]: digest('upstream') }, bundledFiles: { [file]: digest('lean') } } };
  for (const base of [profile, bundledRoot]) fs.mkdirSync(path.join(base, 'voice'), { recursive: true });
  const bundled = path.join(bundledRoot, 'voice', file);
  const local = path.join(profile, 'voice', file);
  fs.writeFileSync(bundled, 'lean');
  const packs = createModelPacks(profile, { manifest, bundledRoot });
  assert.equal(packs.status()[0].size, 4);
  assert.ok(await packs.verify('voice'));
  fs.writeFileSync(bundled, 'fake');
  fs.utimesSync(bundled, 100, 101);
  fs.writeFileSync(local, 'lean');
  assert.equal(await packs.verify('voice'), false);
  fs.writeFileSync(local, 'upstream');
  assert.ok(await packs.verify('voice'));
  assert.equal(packs.rootFor('voice'), profile);
  assert.equal(packs.status()[0].size, 8);
});

test('staged dictation preserves PCM values and releases the encoder before decoding', async () => {
  const { stageDictation, toSamples } = require('../lib/whisper-stages');
  const pcm = Int16Array.from({ length: 65536 }, (_, i) => i - 32768);
  const expected = Float32Array.from(pcm, value => value / 32768);
  assert.deepEqual(toSamples(pcm.buffer), expected);
  assert.ok(pcm.every(n => n === 0));

  const calls = [];
  const processor = async id => ({ input_features: { ort_tensor: { id } } });
  processor.feature_extractor = {};
  const encoder = {
    inputNames: ['input_features'], outputNames: ['last_hidden_state', 'encoder_attentions.0'],
    async run({ input_features }, outputs) {
      assert.deepEqual(outputs, ['last_hidden_state']);
      calls.push(input_features.id);
      return { last_hidden_state: input_features.id };
    },
    async release() { calls.push('release'); }
  };
  const pipe = { processor, model: { sessions: { model: encoder } } };
  assert.equal(stageDictation(pipe, 480000), true);
  assert.equal(pipe.processor.feature_extractor, processor.feature_extractor);
  const first = await pipe.processor(1), second = await pipe.processor(2);
  const session = pipe.model.sessions.model;
  const read = features => session.run({ input_features: features.input_features.ort_tensor });
  assert.deepEqual(calls, [1, 2]);
  assert.equal((await read(second)).last_hidden_state, 2);
  assert.deepEqual(calls, [1, 2, 'release']);
  assert.equal((await read(first)).last_hidden_state, 1);
  await assert.rejects(read(first), /Missing Whisper chunk/);
  await session.handler.dispose();
  assert.deepEqual(calls, [1, 2, 'release']);
  const cancelled = { processor, model: { sessions: { model: encoder } } };
  stageDictation(cancelled, 1);
  await cancelled.model.sessions.model.handler.dispose();
  assert.deepEqual(calls, [1, 2, 'release', 'release']);
  assert.equal(stageDictation({ processor, model: { sessions: {} } }, 1), false);
  const long = { processor, model: { sessions: { model: encoder } } };
  assert.equal(stageDictation(long, 480001), true);
  assert.notEqual(long.model.sessions.model, encoder);
  const a = await long.processor(3), b = await long.processor(4);
  const get = f => long.model.sessions.model.run({ input_features: f.input_features.ort_tensor });
  assert.equal((await get(a)).last_hidden_state, 3);
  assert.equal((await get(b)).last_hidden_state, 4);
  assert.deepEqual(calls, [1, 2, 'release', 'release', 3, 4, 'release']);
  assert.equal(stageDictation({ processor, model: { sessions: { model: encoder } } }, 120 * 16000 + 1), false);
});

test('packs resume, reject corrupt weights, verify on reuse and never fetch during inference', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-packs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const body = Buffer.from('valid');
  const spec = { size: body.length, sha256: createHash('sha256').update(body).digest('hex') };
  const manifest = { ai: { model: 'test/model', revision: 'pinned', files: { 'model.onnx': spec } } };
  const filename = path.join(root, 'test/model/model.onnx');
  let requests = 0;
  const packs = createModelPacks(root, { manifest, fetchImpl: async (url, options) => {
    requests++;
    assert.equal(url, 'https://huggingface.co/test/model/resolve/pinned/model.onnx');
    if (requests === 1) return new Response('wrong');
    assert.equal(options.headers.Range, 'bytes=2-');
    return new Response('lid', { status: 206, headers: { 'Content-Range': 'bytes 2-4/5' } });
  } });
  assert.equal((await packs.install('../ai')).ok, false);
  assert.equal((await packs.install('ai')).ok, false);
  assert.equal(fs.existsSync(filename), false);
  fs.writeFileSync(filename + '.part', 'va');
  assert.ok((await packs.install('ai')).ok);
  assert.ok(await packs.verify('ai'));
  assert.ok((await packs.install('ai')).ok);
  assert.equal(requests, 2);
  fs.writeFileSync(filename, 'wrong');
  fs.utimesSync(filename, 100, 101);
  assert.equal(await packs.verify('ai'), false);
  const tasks = createLocalTasks({ root, models: packs, runJob: () => assert.fail('cannot run unverified model') });
  assert.equal((await tasks.ai('reply', 'hello')).ok, false);
  assert.equal(requests, 2);
});

test('missing models never cause cloud fallback, audio cleared even on cancellation', async () => {
  const models = createModelPacks(__dirname, { fetchImpl: () => assert.fail('unexpected download') });
  const tasks = createLocalTasks({ root: __dirname, models, runJob: () => assert.fail('unexpected job') });
  for (const mode of Object.keys(prompts)) assert.equal((await tasks.ai(mode, 'test')).ok, false);
  assert.equal((await tasks.translate('hello')).ok, false);
  const pcm = new Int16Array([10, -20]);
  assert.ok((await tasks.transcribe({ pcm, signal: AbortSignal.abort() })).cancelled);
  assert.deepEqual([...pcm], [0, 0]);
});

test('local jobs route by language and purpose, prefer Qwen3 with OPUS fallback, leave overlay markers intact, and serialize', async () => {
  const jobs = [];
  let running = 0, peak = 0;
  const tasks = createLocalTasks({
    root: 'fixture', models: { ready: () => true, verify: async () => true },
    runJob: async (_, payload) => {
      jobs.push(payload);
      peak = Math.max(++running, peak);
      await new Promise(resolve => setImmediate(resolve));
      running--;
      return { ok: true, text: 'result' };
    }
  });
  await Promise.all([tasks.translate('A longer sentence'), tasks.translate('文字', { target: 'en' }), tasks.translate('A longer sentence', { target: 'ja' })]);
  assert.equal(peak, 1);
  assert.deepEqual(jobs.map(x => x.id), ['ai', 'ai', 'ai']);

  // Without Qwen3 installed, EN<->ZH routes to OPUS-MT
  const opusJobs = [];
  const opusOnly = createLocalTasks({
    root: 'fixture', models: { ready: id => id === 'en' || id === 'zh', verify: async () => true },
    runJob: async (_, payload) => { opusJobs.push(payload.id); return { ok: true, text: 'ok' }; }
  });
  await opusOnly.translate('A longer sentence');
  await opusOnly.translate('文字', { target: 'en' });
  assert.deepEqual(opusJobs, ['en', 'zh']);

  // If Qwen3 fails on EN->ZH while OPUS-MT is installed, fall back automatically to OPUS-MT
  const fallbackJobs = [];
  const fallbackTasks = createLocalTasks({
    root: 'fixture', models: { ready: () => true, verify: async () => true },
    runJob: async (_, payload) => {
      fallbackJobs.push(payload.id);
      return payload.id === 'ai' ? { ok: false, error: 'quality' } : { ok: true, text: '回退成功' };
    }
  });
  const fbRes = await fallbackTasks.translate('A longer sentence');
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.text, '回退成功');
  assert.deepEqual(fallbackJobs, ['ai', 'en']);

  const command = await runVoiceAction({ transcript: '帮我总结这段文字。', contextText: 'test', runAi: tasks.ai });
  assert.ok(command.handled && command.ok);
  assert.equal(jobs.at(-1).mode, 'summarize');
  for (const job of jobs) assert.ok(!('apiKey' in job || 'baseUrl' in job));
  const results = await translationLines('⟪§1⟫ Hi\n\n⟪§2⟫ 42\n⟪§3⟫ bye', async text => text.toUpperCase());
  assert.equal(results, '⟪§1⟫ HI\n\n⟪§2⟫ 42\n⟪§3⟫ BYE');
});

test('local import only copies pinned assets and never tries to repair over the network', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-import-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pack = path.join(dir, 'media/test/model');
  const root = path.join(dir, 'data');
  const manifest = { ai: { model: 'test/model', files: { 'weights': {
    size: 5, sha256: createHash('sha256').update('valid').digest('hex')
  } } } };
  const models = createModelPacks(root, { manifest, fetchImpl: () => assert.fail('network') });
  assert.equal((await models.importFolder(dir)).ok, false);
  fs.mkdirSync(pack, { recursive: true });
  fs.writeFileSync(path.join(pack, 'extra'), 'not part of package');
  for (const content of ['wrong', 'valid']) {
    fs.writeFileSync(path.join(pack, 'weights'), content);
    const result = await models.importFolder(path.join(dir, 'media'));
    assert.equal(result.ok, content === 'valid');
    assert.equal(await models.verify('ai'), result.ok);
  }
  assert.deepEqual(fs.readdirSync(path.join(root, 'test/model')), ['weights']);
  assert.ok(await createModelPacks(root, { manifest }).verify('ai'));
});

test('pause a streaming transfer, restart the app and resume at the on-disk offset', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-resume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const body = Buffer.alloc(131072, 42);
  const manifest = { voice: { model: 'x/y', files: { weights: {
    size: body.length, sha256: createHash('sha256').update(body).digest('hex')
  } } } };
  const file = path.join(root, 'x/y/weights');
  const first = createModelPacks(root, { manifest, fetchImpl: async () => new Response(new ReadableStream({
    start(c) { c.enqueue(body.subarray(0, 65536)); }
  })) });
  const pending = first.install('voice');
  for (let i = 0; i < 200 && !fs.statSync(file + '.part', { throwIfNoEntry: false })?.size; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  first.cancel('voice');
  assert.ok((await pending).cancelled);
  assert.equal(first.ready('voice'), false);
  const next = createModelPacks(root, { manifest, fetchImpl: async (_, { headers }) => {
    assert.equal(headers.Range, 'bytes=65536-');
    return new Response(body.subarray(65536), { status: 206, headers: { 'content-range': 'bytes 65536-131071/131072' } });
  } });
  assert.ok((await next.install('voice')).ok);
  assert.ok(await next.verify('voice'));
  assert.equal(fs.existsSync(file + '.part'), false);
});

test('typed writing shares one atomic allowance, ignores failures and never double spends the last use', async () => {
  const { createMeteredWriter } = require('../lib/offline-tasks');
  const license = require('../lib/license-service');
  const settings = {};
  const store = { getSettings: () => settings, updateSettings: patch => Object.assign(settings, patch) };
  const calls = [];
  const writer = createMeteredWriter(async (mode, text) => {
    calls.push(mode);
    if (text === 'error') return { ok: false };
    if (text === 'cancel') return { ok: false, cancelled: true };
    return { ok: true, text: mode };
  }, async options => {
    const r = await license.consumeTrial(store, 'writing', options);
    return r.allowed ? null : { ok: false, exhausted: true };
  });
  for (const text of ['error', 'cancel']) assert.equal((await writer('summarize', text)).ok, false);
  assert.equal(license.getTrialSummary(store).writing.used, 0);
  for (let i = 0; i < 4; i++) assert.ok((await writer(Object.keys(prompts)[i % 4], 'x')).ok);
  const last = await Promise.all([writer('rewrite', 'x'), writer('explain', 'x')]);
  assert.equal(last.filter(r => r.ok).length, 1);
  assert.equal(license.getTrialSummary(store).writing.used, 5);
  assert.equal(license.getTrialSummary(store).voice.used, 0);
  const n = calls.length;
  assert.ok((await writer('reply', 'x')).exhausted);
  assert.equal(calls.length, n);
  assert.ok((await license.consumeTrial(store, 'translate')).allowed);
});

test('short phrases and notices use only verified local files and preserve constraints', async () => {
  const { compactNotice, translatePhrase, brokenTranslation, preservesFacts } = require('../lib/offline-text');
  const text = '周五下午三点召开项目会议，讨论新品发布计划。请各组提前准备进度报告。';
  const summary = compactNotice(text);
  assert.match(summary, /周五下午三点.*新品发布.*各组提前准备进度报告/);
  assert.equal(compactNotice('是不是下周再开会？'), '');
  assert.equal(translatePhrase('Hello, world!', 'zh'), '');
  assert.equal(translatePhrase('Hello.', 'zh'), '你好。');
  assert.equal(translatePhrase('早上好。', 'ja'), 'おはようございます。');
  assert.equal(translatePhrase('谢谢！', 'ko'), '감사합니다!');
  assert.equal(translatePhrase('明天上午十点半开会。', 'ja'), '明日10:30から会議です。');
  assert.equal(translatePhrase('会议将在下午三点开始。', 'fr'), 'La réunion aura lieu à 15 h 00.');
  assert.equal(translatePhrase('昨天取消了下午三点的会。', 'fr'), '');
  assert.equal(translatePhrase('请在周四前回复。', 'ko'), '목요일 전에 답변해 주세요.');
  assert.equal(translatePhrase('请把这份文件发给我。', 'de'), 'Bitte senden Sie mir diese Datei.');
  assert.ok(brokenTranslation('Hello.', '你好。。。。。你好。', 'zh'));
  assert.ok(brokenTranslation('请回复。', '请回复。', 'ko'));
  assert.ok(!preservesFacts('今天不得支出 300 元', '今天支出 300 元'));
  assert.ok(!preservesFacts('明天 15:30 前提交', '明天 15:00 前提交'));
  assert.ok(!preservesFacts('周二前发货', '请在周三前发货'));
  let verified = 0;
  const tasks = createLocalTasks({
    root: 'fixture', models: { ready: () => true, verify: async () => ++verified > 1 },
    runJob: () => assert.fail('unnecessary inference')
  });
  assert.equal((await tasks.ai('summarize', text)).ok, false);
  assert.equal((await tasks.ai('summarize', text)).text, summary);
  assert.equal((await tasks.translate('Hello.')).text, '你好。');
  assert.equal(verified, 3);

  const { splitTranslationSegments, prepareOfflineTranslationInput, polishOfflineTranslationOutput } = require('../lib/offline-text');
  assert.deepEqual(
    splitTranslationSegments('1. Audit root AGENTS.md first. Most bloat is loaded late. Propose fix.', { singleSentence: true }),
    ['1. Audit root AGENTS.md first.', 'Most bloat is loaded late.', 'Propose fix.']
  );
  assert.deepEqual(
    splitTranslationSegments('Use e.g. Waza to prune. Then confirm.', { singleSentence: true }),
    ['Use e.g. Waza to prune.', 'Then confirm.']
  );
  assert.equal(
    prepareOfflineTranslationInput('deleting 20% to 30% of rules', { modelId: 'en', target: 'zh' }),
    'deleting 20 percent to 30 percent of rules'
  );
  assert.equal(
    polishOfflineTranslationOutput('每隔几个月,你应该删除20%到30%的 代理规则和技能', { source: 'Every few months, delete 20% to 30% of rules.', target: 'zh' }),
    '每隔几个月，你应该删除20%到30%的代理规则和技能。'
  );
  assert.equal(
    polishOfflineTranslationOutput('如果你使用Waza, 请更新并访问 https://suira.me/', { source: 'If you use Waza, update.', target: 'zh' }),
    '如果你使用Waza，请更新并访问 https://suira.me/。'
  );
  assert.equal(
    polishOfflineTranslationOutput('译文："每隔几个月，你应该删掉 20% 到 30% 的规则。"', { source: 'Every few months, delete 20% to 30% of rules.', target: 'zh', modelId: 'ai' }),
    '每隔几个月，你应该删掉 20% 到 30% 的规则。'
  );
});

test('verified mirror resumes at the same offset if the primary model host is unreachable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'suira-mirror-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const sha256 = createHash('sha256').update('valid').digest('hex');
  const manifest = {ai:{model:'test/model', revision:'pinned', files:{'model.onnx':{size:5,sha256}}}};
  fs.mkdirSync(path.join(root,'test/model'),{recursive:true});
  fs.writeFileSync(path.join(root,'test/model/model.onnx.part'),'va');
  const requests = [];
  const packs = createModelPacks(root,{manifest,fetchImpl: async (url, opts) => {
    requests.push([new URL(url).host,opts.headers.Range,opts.credentials]);
    if (requests.length === 1) throw Error('offline');
    return new Response('lid',{status:206,headers:{'content-range':'bytes 2-4/5'}});
  }});
  assert.ok((await packs.install('ai')).ok);
  assert.ok(await packs.verify('ai'));
  assert.deepEqual(requests,[['huggingface.co','bytes=2-','omit'],['hf-mirror.com','bytes=2-','omit']]);
});

test('voice precompute reuses only identical complete audio within this recording', async () => {
  const { primeWindow, stageDictation } = require('../lib/whisper-stages');
  let runs = 0;
  function make() {
    const processor = async samples => ({input_features:{ort_tensor:{v:samples[0]}}});
    processor.feature_extractor = {};
    const encoder = { inputNames:['input_features'], outputNames:['last_hidden_state'],
      async release() {}, async run({input_features}) {
        runs++;
        return {last_hidden_state:input_features.v};
      } };
    return {processor, model:{sessions:{model:encoder}}};
  }
  const pipe = make(), samples = new Float32Array(480000);
  samples[0] = 0.5;
  await primeWindow(pipe, samples.subarray(0,479999));
  assert.equal(runs,0);
  await primeWindow(pipe,samples);
  await primeWindow(pipe,samples.slice());
  assert.equal(runs,1);
  stageDictation(pipe, 800000);
  const a = await pipe.processor(samples.slice());
  assert.equal(runs,1);
  samples[0] = 0.75;
  const b = await pipe.processor(samples);
  assert.equal(runs,2);
  for (const [part,expected] of [[a,0.5],[b,0.75]]) {
    const result = await pipe.model.sessions.model.run({input_features:part.input_features.ort_tensor});
    assert.equal(result.last_hidden_state,expected);
  }
  const another = make();
  stageDictation(another, 480000);
  samples[0] = 0.5;
  await another.processor(samples);
  assert.equal(runs,3);
});

test('window warmup stays inside a verified recording and cannot bypass normal transcription', async () => {
  const { EventEmitter } = require('node:events');
  const sent = [];
  let terminated = 0;
  const worker = Object.assign(new EventEmitter(), {
    postMessage(m) { sent.push(m.prepare); },
    terminate() { terminated++; }
  });
  const tasks = createLocalTasks({
    root: __dirname,
    models: {ready: () => true, verify: async () => true},
    startJob: () => worker,
    runJob: () => assert.fail('warmup must not request a transcript')
  });
  const window = () => new ArrayBuffer(960000);
  assert.equal(tasks.primeVoice(window()), false);
  tasks.prepareVoice('zh');
  assert.equal(tasks.primeVoice(window()), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tasks.primeVoice(new ArrayBuffer(16)), false);
  const frame = window();
  new Uint8Array(frame).fill(1);
  assert.equal(tasks.primeVoice(frame), true);
  assert.ok(new Uint8Array(frame).every(x => !x));
  for (let i=1;i<5;i++) assert.equal(tasks.primeVoice(window()), true);
  assert.equal(tasks.primeVoice(window()), false);
  assert.deepEqual(sent, ['voice', ...Array(5).fill('window')]);
  await tasks.cancelRecording();
  assert.equal(terminated,1);
  assert.equal(tasks.primeVoice(window()), false);
  assert.equal(tasks.busy(), false);
});

test('dictation pause reuse requires exact audio, including low-level speech and language', async () => {
  const {primeWindow,stageDictation,lastWindowKey}=require('../lib/whisper-stages');
  for (const mode of ['silence','resumed','language','obsolete']) {
    let runs=0;
    const processor=async()=>({input_features:{ort_tensor:{},dispose(){}}});
    processor.feature_extractor={};
    const encoder={inputNames:['input_features'],outputNames:['last_hidden_state'],
      async release(){},async run(){runs++;return {last_hidden_state:1};}};
    const pipe={processor,model:{sessions:{model:encoder},async generate(){return [7n];}}};
    const audio=new Int16Array(41*16000);
    audio[20*16000+200]=42;
    const tail=Float32Array.from(audio.subarray(20*16000),n=>n/32768);
    const key=lastWindowKey(audio.buffer);
    await primeWindow(pipe,tail,'zh',k=>k!==key || mode==='obsolete');
    const more=new Float32Array(tail.length+320);
    more.set(tail);
    if (mode==='resumed') more[more.length-1]=1/32768;
    stageDictation(pipe, audio.length+320,mode==='language'?'en':'zh');
    const features=await pipe.processor(more);
    assert.equal(runs,mode==='silence'?0:1,mode);
    if (!runs) assert.deepEqual(await pipe.model.generate({inputs:features.input_features}),[7n]);
  }
});

test('一键下载跳过已安装包，暂停后不会启动下一个包，可重新续装', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-model-batch-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const spec = { size:5, sha256:createHash('sha256').update('valid').digest('hex') };
  const manifest = Object.fromEntries(['voice','en','zh'].map(model=>[model,{model,revision:'r',files:{'file.bin':spec}}]));
  fs.mkdirSync(path.join(root,'voice'));
  fs.writeFileSync(path.join(root,'voice/file.bin'),'valid');
  const calls=[];
  let block = true, ready;
  const started = new Promise(resolve=>{ready=resolve});
  const models = createModelPacks(root,{manifest,fetchImpl:async(url,{signal})=>{
    calls.push(url.split('/')[3]);
    if (block) {
      ready();
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    }
    return new Response('valid');
  }});
  const task = models.installMissing();
  await started;
  assert.ok(models.status()[1].batch);
  assert.equal((await models.installMissing()).ok,false);
  models.cancelBatch();
  assert.equal((await task).cancelled,true);
  assert.deepEqual(calls,['en']);
  block=false;
  assert.equal((await models.installMissing()).ok,true);
  assert.deepEqual(calls,['en','en','zh']);
  assert.ok(models.status().every(p=>p.ready && !p.batch && !p.downloading));
});

test('optional voice downloads use the verified mirror, resume and reuse the installed model offline', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-voice-pack-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const spec = data => ({size:data.length,sha256:createHash('sha256').update(data).digest('hex')});
  const manifest = { voice: { model:'model',revision:'v',files:{graph:spec('original')},bundledFiles:{graph:spec('fast')} } };
  const opts = {manifest,voiceMirror:true,fetchImpl:async(url,{headers})=>{
    assert.equal(url,'https://download.suira.me/voice/'+spec('fast').sha256);
    assert.equal(headers.Range,'bytes=2-');
    return new Response('st',{status:206,headers:{'Content-Range':'bytes 2-3/4'}});
  }};
  fs.mkdirSync(path.join(dir,'suira-voice-v1/model'),{recursive:true});
  fs.writeFileSync(path.join(dir,'suira-voice-v1/model/graph.part'),'fa');
  const models=createModelPacks(dir,opts);
  assert.equal(models.ready('voice'),false);
  assert.equal((await models.install('voice')).ok,true);
  assert.equal(await models.verify('voice'),true);
  const next=createModelPacks(dir,{...opts,fetchImpl:()=>assert.fail('unexpected fetch')});
  assert.equal(next.ready('voice'),true);
  assert.equal(next.status()[0].bundled,false);
  assert.equal((await next.install('voice')).ok,true);
  fs.writeFileSync(path.join(next.rootFor('voice'),'model/graph'),'oops');
  assert.equal(await next.verify('voice'),false);
  const repair=createModelPacks(dir,{...opts,fetchImpl:async url=>url.includes('huggingface.co')?new Response('original'):new Response('oops')});
  assert.equal((await repair.install('voice')).ok,true);
  assert.equal(await repair.verify('voice'),true);
  assert.equal(repair.rootFor('voice'),dir);
});
