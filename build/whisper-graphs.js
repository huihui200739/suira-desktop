'use strict';

// Build only. Read the ONNX protobuf schema from the locked Transformers.js
// dependency. The web runtime and this module are excluded from the desktop.
const { onnx } = require('../node_modules/onnxruntime-web/lib/onnxjs/ort-schema/protobuf/onnx.js');
const { createHash } = require('node:crypto');
const { voice } = require('../lib/offline-models.json');

const encoder = 'onnx/encoder_model_quantized.onnx';
const decoder = 'onnx/decoder_model_merged_quantized.onnx';
const axis = i => ({ name: 'axis', type: 2, i });
const node = (name, opType, input, output, attribute = []) => ({ name, opType, input, output, attribute });

// The pinned graph reshapes [8,1500,1500] to [1,8,1500,1500] and back
// solely to expose diagnostic attentions. Split independent attention heads,
// keeping the entire time axis intact for both matmuls and softmax.
function splitHeads(graph) {
  graph.output = graph.output.filter(out => out.name === 'last_hidden_state');
  for (let layer = 0; layer < 6; layer++) {
    const prefix = '/layers.' + layer + '/self_attn/';
    const byName = new Map(graph.node.map(n => [n.name, n]));
    const score = byName.get(prefix + 'MatMul');
    const mix = byName.get(prefix + 'MatMul_1');
    const replaced = new Set(['MatMul', 'Softmax', 'Reshape_6', 'Reshape_7', 'MatMul_1'].map(name => prefix + name));
    const blocks = [0, 1, 2, 3];
    const ops = [...score.input, mix.input[1]].map((input, i) =>
      node(prefix + 'blocked/split_' + i, 'Split', [input], blocks.map(j => prefix + 'split_' + i + '_' + j), [axis(0)]));
    const output = blocks.map(j => {
      const name = prefix + 'block_' + j;
      ops.push(
        node(prefix + 'blocked/mul_qk_' + j, 'MatMul', [ops[0].output[j], ops[1].output[j]], [name + '_s']),
        node(prefix + 'blocked/normalize_' + j, 'Softmax', [name + '_s'], [name + '_p'], [axis(2)]),
        node(prefix + 'blocked/mul_v_' + j, 'MatMul', [name + '_p', ops[2].output[j]], [name])
      );
      return name;
    });
    ops.push(node(prefix + 'blocked/join', 'Concat', output, mix.output, [axis(0)]));
    graph.node = graph.node.flatMap(n => n === mix ? ops : replaced.has(n.name) ? [] : [n]);
  }
}

// Bound the temporary float projection of the 51,865 x 512 vocabulary.
// Partition output columns, never the dot product. Reassemble all scores in
// their original order before sampling. Apply to both cached and first steps.
function splitVocabulary(graph) {
  const width = 4096;
  for (const branch of graph.node.find(n => n.opType === 'If').attribute) {
    const subgraph = branch.g;
    const end = subgraph.node.findIndex(n => n.output[0] === 'logits');
    const [transpose, dequant, matmul] = subgraph.node.slice(end - 2, end + 1);
    if (transpose.opType !== 'Transpose' || dequant.opType !== 'DequantizeLinear' || matmul.opType !== 'MatMul') {
      throw Error('Unexpected Whisper projection layout');
    }
    const sizes = [], parts = [], outputs = [], ops = [];
    for (let offset = 0; offset < 51865; offset += width) {
      sizes.push(Math.min(width, 51865 - offset));
      const base = 'tile_' + offset;
      parts.push(base);
      outputs.push(base + '_logits');
      ops.push(
        { ...transpose, name: base + '_t', input: [base], output: [base + '_T'] },
        { ...dequant, name: base + '_d', input: [base + '_T', ...dequant.input.slice(1)], output: [base + '_D'] },
        { ...matmul, name: base + '_m', input: [matmul.input[0], base + '_D'], output: [base + '_logits'] }
      );
    }
    subgraph.node.splice(end - 2, 3,
      node('tiles', 'Split', transpose.input, parts, [{ type: 7, name: 'split', ints: sizes }, axis(0)]),
      ...ops, node('join_tiles', 'Concat', outputs, matmul.output, [axis(-1)]));
  }
}

function transform(name, bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== voice.files[name].sha256) {
    throw Error('Unexpected Whisper version ' + name);
  }
  const model = onnx.ModelProto.decode(bytes);
  if (name === encoder) splitHeads(model.graph);
  else if (name === decoder) splitVocabulary(model.graph);
  else throw Error('Unexpected Whisper graph ' + name);
  return onnx.ModelProto.encode(model).finish();
}

module.exports = { transform, encoder, decoder };
