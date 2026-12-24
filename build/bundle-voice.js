'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createModelPacks } = require('../lib/offline-packs');
const { voice } = require('../lib/offline-models.json');
const { createHash } = require('node:crypto');



exports.prepareMirror = async function prepareMirror(resources) {
  const { transform, encoder, decoder } = require('./whisper-graphs');
  const target = path.join(resources, 'offline-models');
  const packs = createModelPacks(target);
  const source = process.env.SUIRA_MODEL_SOURCE;
  if (source) {
    for (const name of Object.keys(voice.files)) {
      const filename = path.join(target, voice.model, name);
      await fs.mkdir(path.dirname(filename), { recursive: true });
      await fs.copyFile(path.join(source, voice.model, name), filename);
    }
  } else {
    const result = await packs.install('voice');
    if (!result.ok) throw Error(result.error + '，或用 SUIRA_MODEL_SOURCE 指定本地模型目录');
  }
  if (!await packs.verify('voice')) throw Error('Whisper 文件校验失败，停止打包');
  for (const name of [encoder, decoder]) {
    const output = path.join(target, voice.model, name);
    const bytes = transform(name, await fs.readFile(output));
    const spec = voice.bundledFiles[name];
    if (bytes.length !== spec.size || createHash('sha256').update(bytes).digest('hex') !== spec.sha256) {
      throw Error('Invalid dictation graph ' + name);
    }
    await fs.writeFile(output, bytes);
  }
};

exports.copyNotices = async function copyNotices(resources) {
  const licenseDir = path.join(resources, 'licenses');
  await fs.mkdir(licenseDir, { recursive: true });
  for (const name of ['Apache-2.0.txt', 'Whisper-MIT.txt', 'offline-models.txt']) {
    await fs.copyFile(path.join(__dirname, '../assets/licenses', name), path.join(licenseDir, name));
  }
  if (process.env.SUIRA_DAILY_PUBLIC_KEY) {
    const pem = process.env.SUIRA_DAILY_PUBLIC_KEY.replace(/\\n/g, '\n');
    const key = require('node:crypto').createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw Error('Invalid daily grant public key');
    await fs.writeFile(path.join(resources, 'daily-public.pem'), key.export({ format: 'pem', type: 'spki' }));
  }
};
