'use strict';
const { encodeGif } = require('./recorder-export');
process.once('disconnect',()=>process.exit());
process.once('message',({width,height,framesBase64,delayCs,indexed,changes,paletteBase64}) => {
  let result;
  try {
    const frames=framesBase64.map(value=>Buffer.from(value,'base64'));
    result={result:encodeGif({width,height,frames,delayCs,indexed,changes,paletteBase64})};
  } catch (error) { result={ok:false,error:error.message}; }
  process.send({...result,peak:process.resourceUsage().maxRSS},()=>process.disconnect());
});
