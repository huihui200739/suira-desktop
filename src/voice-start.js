'use strict';

// Start the device as soon as the trusted dictation page is parsed.
// Never keep a microphone or an idle renderer open between sessions.
window.voiceStart = Promise.resolve(window.suiraVoice.initial ?? window.suiraVoice.status()).then(async status => {
  if (!status?.configured) return {status};
  const context = new AudioContext({latencyHint:'interactive'});
  const ready = context.resume().then(()=>true,()=>false);
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({audio:{
      channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:status.soft===true
    },video:false});
    // Capture immediately after permission, even while CSS and waveform code
    // are loading. Keep at most the first second and hand off synchronously.
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(512,1,1);
    const mute = context.createGain();
    mute.gain.value = 0;
    const opening = [];
    const limit = Math.ceil(context.sampleRate / processor.bufferSize);
    processor.onaudioprocess = event => {
      if (opening.length < limit) opening.push(event.inputBuffer.getChannelData(0).slice());
    };
    source.connect(processor);
    processor.connect(mute);
    mute.connect(context.destination);
    if (!await ready) throw Error('Audio unavailable');
    return {status,context,stream,source,processor,mute,attach(consume) {
      processor.onaudioprocess = event => consume(event.inputBuffer.getChannelData(0));
      try { for (const input of opening) consume(input); }
      finally { for (const input of opening) input.fill(0); opening.length=0; }
    }};
  } catch (error) {
    for (const track of stream?.getTracks() || []) track.stop();
    void context.close();
    throw error;
  }
}).catch(error=>({error}));
