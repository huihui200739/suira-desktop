'use strict';

// Start the device as soon as the trusted dictation page is parsed.
// Never keep a microphone or an idle renderer open between sessions.
window.voiceStart = Promise.resolve(window.suiraVoice.initial ?? window.suiraVoice.status()).then(async status => {
  if (!status?.configured) return {status};
  const context = new AudioContext({latencyHint:'interactive'});
  const ready = context.resume().then(()=>true,()=>false);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({audio:{
      channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:status.soft===true
    },video:false});
    if (!await ready) {
      stream.getTracks().forEach(track=>track.stop());
      throw Error('Audio unavailable');
    }
    return {status,context,stream};
  } catch (error) { void context.close(); throw error; }
}).catch(error=>({error}));
