'use strict';
const { transcribe } = require('./voice-input');
process.once('disconnect',()=>process.exit());
process.once('message',async payload=>{
  try {
    const result=await transcribe(payload);
    process.send({result,peak:process.resourceUsage().maxRSS},()=>process.disconnect());
  } catch {
    process.send({error:'语音识别失败，请重试'},()=>process.disconnect());
  }
});
