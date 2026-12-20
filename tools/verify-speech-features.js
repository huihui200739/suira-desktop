'use strict';

// Run explicitly with an offline-models directory. Compare the complete tensor
// before ONNX, including reflection, the last real frame and the silent tail.
const assert = require('node:assert/strict');
const path = require('node:path');
const { env, AutoProcessor } = require('@huggingface/transformers');
const { voice } = require('../lib/offline-models.json');
const { createModelPacks } = require('../lib/offline-packs');
const { speechFeatures } = require('../lib/whisper-stages');

async function main(folder) {
  assert(folder, 'Pass the packaged or upstream offline-models directory');
  const root = path.resolve(folder);
  const original = createModelPacks(root);
  const bundled = createModelPacks(path.join(root, '.no-repair'), { bundledRoot: root });
  assert(await original.verify('voice') || await bundled.verify('voice'), 'Unverified voice model');
  env.allowRemoteModels = false;
  env.localModelPath = root;
  env.useFSCache = false;
  const processor = await AutoProcessor.from_pretrained(voice.model, { local_files_only: true });
  let checked = 0;
  let shortened = 0;
  const probe = async samples => processor(samples);
  probe.feature_extractor = Object.assign(async (samples, options) => {
    assert(options.max_length >= samples.length + 560);
    assert(options.max_length < 480000);
    shortened++;
    return processor.feature_extractor(samples, options);
  }, { config: processor.feature_extractor.config });
  for (const length of [1, 160, 399, 400, 480, 1000, 1999, 2000, 2001, 2559, 2560, 2561,
    8192, 26342, 41632, 128765, 266666, 383440, 383441, 479999, 480000]) {
    const samples = Float32Array.from({ length }, (_, i) =>
      Math.round(30000 * Math.sin(i / 150) * Math.cos(i / 19)) / 32768);
    if (length === 8192) samples.fill(0);
    else samples[length - 1] = -1;
    const a = (await processor(samples)).input_features;
    const b = (await speechFeatures(probe, samples)).input_features;
    try {
      const bytes = x => Buffer.from(x.data.buffer, x.data.byteOffset, x.data.byteLength);
      assert.deepEqual(a.dims, b.dims);
      assert(bytes(a).equals(bytes(b)), 'Whisper features changed at length ' + length);
      checked++;
    } finally { a.dispose(); b.dispose(); }
  }
  assert.equal(shortened, 18);
  console.log('PASS', checked, 'full feature tensors are byte-identical,', shortened, 'on shortened input');
}
main(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
