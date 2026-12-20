'use strict';

// Optional integration check for packaging. Run with two offline-models
// directories (original and packaged) on the same CPU and ONNX Runtime.
const assert = require('node:assert/strict');
const path = require('node:path');
const ort = require('onnxruntime-node');
const { createModelPacks } = require('../lib/offline-packs');
const { voice } = require('../lib/offline-models.json');

async function encode(root, outputCount, samples) {
  const encoder = path.join(root, voice.model, 'onnx/encoder_model_quantized.onnx');
  const session = await ort.InferenceSession.create(encoder, {
    executionProviders: ['cpu'], graphOptimizationLevel: 'all',
    intraOpNumThreads: Math.min(4, require('node:os').availableParallelism()), interOpNumThreads: 1
  });
  try {
    assert.equal(session.outputNames.length, outputCount);
    assert.equal(session.outputNames[0], 'last_hidden_state');
    const results = [];
    for (const features of samples) {
      const output = await session.run(
        { input_features: new ort.Tensor('float32', features, [1, 80, 3000]) },
        ['last_hidden_state']
      );
      const state = output.last_hidden_state;
      assert.deepEqual(state.dims, [1, 1500, 512]);
      results.push(Buffer.from(new Uint8Array(state.data.buffer, state.data.byteOffset, state.data.byteLength)));
      state.dispose();
    }
    return results;
  } finally { await session.release(); }
}

async function main(original, packaged) {
  assert(original && packaged, 'Expected upstream and bundled offline-models directories');
  const raw = createModelPacks(original);
  const bundle = createModelPacks(original, { bundledRoot: packaged });
  assert(await raw.verify('voice'));
  assert(await bundle.verify('voice'));
  assert.equal(bundle.rootFor('voice'), packaged, 'packaged model did not pass verification');
  const samples = [
    new Float32Array(80 * 3000).fill(-1.5),
    Float32Array.from({ length: 80 * 3000 }, (_, i) => Math.sin(i / 57) * Math.cos(i / 171))
  ];
  const expected = await encode(original, 7, samples);
  const actual = await encode(packaged, 1, samples);
  for (const [i, result] of actual.entries()) {
    assert(result.equals(expected[i]), 'Whisper hidden state differs at sample ' + i);
    console.log('PASS sample', i, result.length, 'identical bytes');
  }
}
main(...process.argv.slice(2)).catch(e => { console.error(e); process.exitCode = 1; });
