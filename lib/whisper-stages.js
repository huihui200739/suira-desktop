'use strict';

const CHUNK_SECONDS = 30;
const SAMPLE_RATE = 16000;

// Only the two verified Whisper Base layouts reach this worker. The encoder
// is highly parallel, while decoding produces one token at a time. Avoid
// retaining a second arena plan when a long recording revisits the encoder.
async function loadDictation(root, name) {
  const { join } = require('node:path');
  const { readFileSync } = require('node:fs');
  const { InferenceSession } = require('onnxruntime-node');
  const { AutoConfig, AutoProcessor, WhisperTokenizer, WhisperForConditionalGeneration,
    AutomaticSpeechRecognitionPipeline } = require('@huggingface/transformers');
  const cpu = require('node:os').availableParallelism();
  const local = { local_files_only: true };
  const json = file => JSON.parse(readFileSync(join(root, name, file), 'utf8'));

  // Avoid retaining two scratch arenas or reloading both graphs at 30 s.
  const session = (file, count, arena = false) => InferenceSession.create(join(root, name, 'onnx', file), {
    executionProviders: ['cpu'], graphOptimizationLevel: 'all', enableMemPattern: false, enableCpuMemArena: arena,
    intraOpNumThreads: Math.min(cpu, count), interOpNumThreads: 1
  });
  const config = await AutoConfig.from_pretrained(name, local);
  const processor = await AutoProcessor.from_pretrained(name, local);
  const makeEncoder = arena => session('encoder_model_quantized.onnx', cpu >= 12 ? 8 : 4, arena);
  const encoder = await makeEncoder(true);
  let decoder;
  try {
    decoder = await session('decoder_model_merged_quantized.onnx', 4);
    // No timestamp or alignment request is made. Do not materialize 12
    // discarded attention outputs in JS on every generated token.
    const outputNames = decoder.outputNames.filter(k => k === 'logits' || k.startsWith('present.'));
    const decode = { inputNames: decoder.inputNames, outputNames, handler: decoder.handler,
      run: inputs => decoder.run(inputs, outputNames) };
    const model = new WhisperForConditionalGeneration(config, { model: encoder,
      decoder_model_merged: decode }, { generation_config: json('generation_config.json') });
    // Dictation only decodes generated IDs. BPE merges are for encoding text.
    const vocab = json('tokenizer.json');
    vocab.model.merges = [];
    // Building a second 50k-entry string -> ID Map is unnecessary for
    // decode. Keep special tokens in both directions, as required by ASR.
    const base = vocab.model.vocab;
    vocab.model.vocab = {};
    const tokenizer = new WhisperTokenizer(vocab, json('tokenizer_config.json'));
    for (const token in base) tokenizer.model.vocab[base[token]] ??= token;
    const pipe = new AutomaticSpeechRecognitionPipeline({ task: 'automatic-speech-recognition', model, processor, tokenizer });
    // A one-shot utterance releases its fast arena before decoding. Before
    // any repeated runs, switch only the unused encoder, keeping the decoder.
    pipe.prepareWindows=async()=>{
      await encoder.release();
      model.sessions.model=await makeEncoder(false);
      delete pipe.prepareWindows;
    };
    return pipe;
  } catch (error) {
    await Promise.allSettled([encoder.release(), decoder?.release()]);
    throw error;
  }
}

// The UI caps a recording at 120 seconds (at most six overlapping windows).
// Reuse exact full windows. Release remaining encoder scratch space
// before the first decoder call. Never change chunk boundaries or token order.
const prefixes = new WeakMap();
const pauses = new WeakMap();
function fingerprint(samples) {
  // Dictation never requests timestamps. Changing only the length of
  // trailing zero padding leaves the 30 s model input exactly unchanged.
  let end = samples.length;
  while (end && samples[end-1] === 0) --end;
  return require('node:crypto').createHash('sha256').update(samples.subarray(0,end)).digest('hex');
}
async function primeWindow(pipe, samples, language, obsolete) {
  const tail = typeof obsolete === 'function';
  if (!pipe || (!tail && samples.length !== CHUNK_SECONDS * SAMPLE_RATE)) return;
  const cache = prefixes.get(pipe) || new Map();
  const key = fingerprint(samples);
  if (cache.has(key) || (!tail && cache.size>=5)) return;
  const pause = pauses.get(pipe);
  if (pause?.key===key) {
    if (!tail) { cache.set(key,pause); prefixes.set(pipe,cache); }
    return;
  }
  if (obsolete?.(key)) return;
  const features = await speechFeatures(pipe.processor, samples);
  if (language && typeof pipe.model.generate==='function') {
    const {loopingTail}=require('./speech-guard');
    let loop=false;
    const stop=rows=>rows.map(ids=>{loop ||= loopingTail(ids);return loop || !!obsolete?.(key);});
    let tokens;
    try {
      if (obsolete?.(key)) return;
      tokens=await pipe.model.generate({inputs:features.input_features,task:'transcribe',
        language,num_frames:Math.floor(samples.length/160),chunk_length_s:CHUNK_SECONDS,
        stride_length_s:5,stopping_criteria:[stop]});
    } finally { features.input_features.dispose(); }
    // The final pipeline still computes all overlaps and merges the original
    // token sequences, even when the last full window is also the final one.
    // A unique marker replaces the consumed spectrogram (almost 1 MiB).
    if (obsolete?.(key)) return;
    const entry={key,tokens,features:{input_features:{}},language,loop};
    if (tail) { pauses.set(pipe,entry); return; }
    cache.set(key,entry);
    prefixes.set(pipe,cache);
    return;
  }
  const input = features.input_features.ort_tensor;
  const result = await pipe.model.sessions.model.run({ input_features: input }, ['last_hidden_state']);
  cache.set(key, { features, result });
  prefixes.set(pipe, cache);
}

function stageDictation(pipe, sampleCount, language) {
  const { model, processor } = pipe;
  const encoder = model?.sessions?.model;
  if (typeof processor !== 'function' || !processor.feature_extractor ||
      encoder?.inputNames?.length !== 1 || encoder.inputNames[0] !== 'input_features' ||
      encoder.outputNames?.[0] !== 'last_hidden_state' ||
      typeof encoder.release !== 'function' || typeof encoder.run !== 'function') return false;

  if (sampleCount > 120 * SAMPLE_RATE) return false;
  const states = new WeakMap();
  let released = false;
  async function release() {
    if (released) return;
    released = true;
    await encoder.release();
  }
  const cache = prefixes.get(pipe) || new Map();
  const pause=pauses.get(pipe);
  if (pause) cache.set(pause.key,pause);
  const generated=new WeakMap();
  if (cache?.size && typeof model.generate==='function') {
    const generate=model.generate.bind(model);
    model.generate=async options=>{
      const hit=generated.get(options.inputs);
      if (!hit) return generate(options);
      await release();
      if (hit.loop) throw Error('repeated-speech');
      return hit.tokens;
    };
  }
  async function prepare(samples) {
    // Match the actual pipeline input, including overlap. On a miss the
    // original pipeline performs the full computation without skipping audio.
    if (cache.size) {
      const key = fingerprint(samples), hit = cache.get(key);
      if (hit && (!hit.tokens || hit.language===language)) {
        if (!hit.tokens) cache.delete(key);
        if (hit.tokens) generated.set(hit.features.input_features,hit);
        else states.set(hit.features.input_features.ort_tensor, hit.result);
        return hit.features;
      }
    }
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

function lastWindowKey(pcm) {
  let start=0;
  const data = new Int16Array(pcm);
  while (start+30*SAMPLE_RATE < data.length) start+=20*SAMPLE_RATE;
  // Hash the same normalized samples as fingerprint(), without copying
  // the whole tail twice while a speculative decode is still in flight.
  let end=data.length;
  while (end>start && data[end-1]===0) --end;
  const hash=require('node:crypto').createHash('sha256');
  const block=new Float32Array(Math.min(4096,end-start));
  try {
    while (start<end) {
      const count=Math.min(block.length,end-start);
      for (let i=0; i<count; i++) block[i]=data[start++]/32768;
      hash.update(block.subarray(0,count));
    }
    return hash.digest('hex');
  } finally { block.fill(0); }
}

module.exports = { lastWindowKey, loadDictation, primeWindow, CHUNK_SECONDS, stageDictation, speechFeatures, toSamples };
