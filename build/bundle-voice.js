'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createModelPacks } = require('../lib/offline-packs');
const { voice } = require('../lib/offline-models.json');
const { createHash } = require('node:crypto');

const encoder = 'onnx/encoder_model_quantized.onnx';

// This is a build-time edit of ONE pinned ModelProto. Keep every node, input,
// initializer and the hidden-state output intact. The six diagnostic outputs
// otherwise force ONNX Runtime to retain 6 x 8 x 1500 x 1500 float32 values.
// Fail closed on any upstream layout change, checking both complete digests.
function dictationEncoder(bytes) {
  const digest = data => createHash('sha256').update(data).digest('hex');
  if (digest(bytes) !== voice.files[encoder].sha256) throw Error('Unexpected Whisper encoder version');
  // GraphProto.output (field 12), six consecutive ValueInfoProto records.
  const first = bytes.lastIndexOf('encoder_attentions.0') - 4;
  let end = first;
  for (let i = 0; i < 6; i++) {
    const name = 'encoder_attentions.' + i;
    if (bytes[end] !== 0x62 || bytes[end + 1] >= 128 || bytes[end + 2] !== 0x0a ||
        bytes[end + 3] !== name.length || bytes.toString('ascii', end + 4, end + 4 + name.length) !== name) {
      throw Error('Unexpected encoder output layout');
    }
    end += bytes[end + 1] + 2;
  }
  const result = Buffer.concat([bytes.subarray(0, first), bytes.subarray(end)]);
  // In this revision the ModelProto.graph length is a four-byte protobuf varint.
  const graph = 24;
  if (result[graph] !== 0x3a) throw Error('Unexpected Whisper graph');
  let size = 0;
  for (let i = 4; i > 0; i--) size = size * 128 + (result[graph + i] & 127);
  size -= end - first;
  for (let i = 1; i <= 4; i++) {
    result[graph + i] = (size & 127) | (i < 4 ? 128 : 0);
    size >>>= 7;
  }
  if (digest(result) !== voice.bundledFiles[encoder].sha256) throw Error('Invalid dictation graph');
  return result;
}

module.exports = async function bundleVoice(resources) {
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
  const output = path.join(target, voice.model, encoder);
  await fs.writeFile(output, dictationEncoder(await fs.readFile(output)));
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
