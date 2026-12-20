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

// Exercise both branches of the merged decoder, including the final short
// vocabulary tile. Compare every score, not just the winning token.
async function decode(root, state) {
  const decoder = path.join(root, voice.model, 'onnx/decoder_model_merged_quantized.onnx');
  const session = await ort.InferenceSession.create(decoder, {
    executionProviders: ['cpu'], graphOptimizationLevel: 'all', enableMemPattern: false,
    intraOpNumThreads: Math.min(4, require('node:os').availableParallelism()), interOpNumThreads: 1
  });
  const scores = [];
  try {
    const feeds = {
      encoder_hidden_states: new ort.Tensor('float32', new Float32Array(state.buffer, state.byteOffset, state.length / 4), [1,1500,512])
    };
    const past = session.inputNames.filter(k => k.startsWith('past_key_values.'));
    for (const k of past) feeds[k] = new ort.Tensor('float32', new Float32Array(0), [1,8,0,64]);
    for (const cached of [false,true]) {
      const ids = cached ? [100n] : [50258n,50260n,50359n,50363n];
      feeds.input_ids = new ort.Tensor('int64', BigInt64Array.from(ids), [1,ids.length]);
      feeds.use_cache_branch = new ort.Tensor('bool', Uint8Array.of(Number(cached)), [1]);
      const out = await session.run(feeds, session.outputNames.filter(k => k === 'logits' || k.startsWith('present.')));
      assert.deepEqual(out.logits.dims, [1,ids.length,51865]);
      scores.push(Buffer.from(new Uint8Array(out.logits.data.buffer, out.logits.data.byteOffset, out.logits.data.byteLength)));
      if (!cached) for (const k of past) feeds[k] = out[k.replace('past_key_values.', 'present.')];
    }
    return Buffer.concat(scores);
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
    const reference = await decode(original, expected[i]);
    assert(reference.equals(await decode(packaged, result)), 'Whisper decoder differs at sample ' + i);
    console.log('PASS decoder', i, reference.length, 'identical bytes');
    console.log('PASS sample', i, result.length, 'identical bytes');
  }
}
main(...process.argv.slice(2)).catch(e => { console.error(e); process.exitCode = 1; });
