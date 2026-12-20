'use strict';

// Run explicitly with a model directory and a 16 kHz mono PCM16 WAV of
// “帮我总结这段文字”。 No model or audio files are part of the test suite.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

function denyNetwork() {
  throw new Error('Unexpected network access in local inference');
}
require('node:net').Socket.prototype.connect = denyNetwork;
require('node:dns').lookup = denyNetwork;
globalThis.fetch = denyNetwork;

// The same file runs as a preload inside every forked inference worker.
if (require.main === module) {
  process.env.NODE_OPTIONS = '--require=' + JSON.stringify(__filename.replaceAll('\\', '/'));
  check().catch(error => { console.error(error); process.exitCode = 1; });
}

async function check() {
  const { createModelPacks } = require('../lib/offline-packs');
  const { createLocalTasks } = require('../lib/offline-tasks');
  const { runVoiceAction } = require('../lib/voice-action');
  const jobs = require('../lib/job-process');
  const [, , folder, audio] = process.argv;
  assert(folder && audio, 'Usage: node tools/offline-runtime-check.js <offline-models> <command.wav>');
  const root = path.resolve(folder);
  const models = createModelPacks(root, { fetchImpl: denyNetwork });
  for (const pack of models.status()) assert(await models.verify(pack.id), pack.label);
  const tasks = createLocalTasks({ root, models, runJob: jobs.runJob, startJob: jobs.startJob });
  const wav = fs.readFileSync(audio);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  const fmt = wav.indexOf('fmt ') + 8;
  assert(fmt > 7 && wav.readUInt16LE(fmt) === 1 && wav.readUInt16LE(fmt + 2) === 1);
  assert(wav.readUInt32LE(fmt + 4) === 16000 && wav.readUInt16LE(fmt + 14) === 16);
  const data = wav.indexOf('data', fmt + 16);
  assert(data > 0);
  const pcm = Uint8Array.from(wav.subarray(data + 8, data + 8 + wav.readUInt32LE(data + 4)));
  const contextText = '周五下午三点召开项目会议，讨论新品发布计划。请各组提前准备进度报告。';
  async function result(name, task) {
    const start = Date.now();
    const output = await task;
    assert(output.ok && output.text?.trim(), name + ' ' + output.error);
    assert.equal(jobs.metrics().active, 0);
    if (!output.handled) assert.equal(output.provider, 'local');
    console.log(name, Date.now() - start + ' ms', output.text);
    return output;
  }
  tasks.prepareVoice();
  await new Promise(resolve => setTimeout(resolve, pcm.byteLength / 32));
  const voice = await result('voice (after recording)', tasks.transcribe({ pcm, language: 'zh' }));
  assert(pcm.every(value => value === 0));
  const command = await result('command', runVoiceAction({ transcript: voice.text, contextText, runAi: tasks.ai }));
  assert.equal(command.mode, 'summarize');
  const zh = await result('en-zh', tasks.translate('This is an offline translation test.'));
  assert.match(zh.text, /翻译/);
  const en = await result('zh-en', tasks.translate('⟪§1⟫ 你好，世界！', { target: 'en' }));
  assert.match(en.text, /^⟪§1⟫ .*world/i);
  assert.match(command.text, /周五下午三点.*新品发布计划.*进度报告/);
  await result('summarize', tasks.ai('summarize', '新版本增加了离线听写、翻译和写作。用户可选择单独下载需要的模型。下载完成以后，即使没有网络也可以继续使用。'));
  assert.equal((await tasks.translate('Hello.')).text, '你好。');
  assert.equal((await tasks.translate('早上好。', { target: 'ja' })).text, 'おはようございます。');
  assert.equal((await tasks.translate('明天下午三点开会。', { target: 'ja' })).text, '明日15:00から会議です。');
  await result('rewrite', tasks.ai('rewrite', '明天别忘了把会议纪要发我。'));
  await result('explain', tasks.ai('explain', '什么是离线使用？'));
  await result('reply', tasks.ai('reply', '明天能把文件发给我吗？'));
}
