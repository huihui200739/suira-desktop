'use strict';

const CHUNK_SECONDS = 30;
const SAMPLE_RATE = 16000;

// A Worker processes one recording. Single-window dictation can release
// the encoder before allocating the decoder's scratch space. For overlapping
// windows keep Transformers.js's native encoder/decoder scheduling.
function stageDictation(pipe, sampleCount) {
  const { model, processor } = pipe;
  const encoder = model?.sessions?.model;
  if (typeof processor !== 'function' || !processor.feature_extractor ||
      encoder?.inputNames?.length !== 1 || encoder.inputNames[0] !== 'input_features' ||
      encoder.outputNames?.[0] !== 'last_hidden_state' ||
      typeof encoder.release !== 'function' || typeof encoder.run !== 'function') return false;

  if (sampleCount > CHUNK_SECONDS * SAMPLE_RATE) {
    // Shorten only the padded tail. Never reorder or retain multiple chunks.
    pipe.processor = Object.assign(samples => speechFeatures(processor, samples), {
      feature_extractor: processor.feature_extractor
    });
    return true;
  }
  const states = new WeakMap();
  let released = false;
  async function release() {
    if (released) return;
    released = true;
    await encoder.release();
  }
  async function prepare(samples) {
    const features = await speechFeatures(processor, samples);
    const input = features.input_features.ort_tensor;
    const result = await encoder.run({ input_features: input }, ['last_hidden_state']);
    states.set(input, result);
    return features;
  }
  prepare.feature_extractor = processor.feature_extractor;
  pipe.processor = prepare;
  model.sessions.model = {
    inputNames: encoder.inputNames,
    // If generation fails before the first read, model.dispose still releases it.
    handler: { dispose: release },
    async run({ input_features }) {
      const value = states.get(input_features);
      if (!value) throw Error('Missing Whisper chunk');
      states.delete(input_features);
      await release();
      return value;
    }
  };
  return true;
}

function toSamples(pcm) {
  const raw = new Int16Array(pcm);
  const samples = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) samples[i] = raw[i] / 32768;
  raw.fill(0);
  return samples;
}

// A 2-second utterance normally incurs 30 seconds of Fourier transforms.
// Keep a full FFT window plus one hop of zeros beyond the last sample.
// All later columns are identical normalized silence. Copy that measured
// column instead of guessing a value. The encoder still sees [1,80,3000].
async function speechFeatures(processor, samples) {
  const extract = processor.feature_extractor;
  const config = extract?.config;
  if (config?.n_fft !== 400 || config.hop_length !== 160 || config.nb_max_frames !== 3000 ||
      config.n_samples !== 480000 || config.feature_size !== 80) return processor(samples);
  const frames = Math.ceil((samples.length + config.n_fft + config.hop_length) / (config.hop_length * 16)) * 16;
  if (frames > config.nb_max_frames * 0.8) return processor(samples);
  const { input_features: part } = await extract(samples, { max_length: frames * config.hop_length });
  const width = config.nb_max_frames;
  try {
    if (part.dims[2] !== frames || part.dims[1] !== 80) return processor(samples);
    const data = part.data;
    const full = new Float32Array(80 * width);
    for (let r = 0; r < 80; ++r) {
      const stop = (r + 1) * frames;
      full.set(data.subarray(stop - frames, stop), r * width);
      full.fill(data[stop - 1], r * width + frames, (r + 1) * width);
    }
    const { Tensor } = require('@huggingface/transformers');
    return { input_features: new Tensor('float32', full, [1, 80, width]) };
  } finally { part.dispose(); }
}

module.exports = { CHUNK_SECONDS, stageDictation, speechFeatures, toSamples };
