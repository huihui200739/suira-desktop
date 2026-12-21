'use strict';

// Inspect only a bounded tail of generated tokens, before Whisper reaches
// its full generation limit on repetitive non-speech.
function loopingTail(ids) {
  for (let size=1;size<=16;size++) {
    const length=Math.max(24,size*9);
    if (ids.length<length) break;
    let i=ids.length-1;
    for (;i>=ids.length-length+size;i--) if (ids[i]!==ids[i-size]) break;
    if (i<ids.length-length+size) return true;
  }
  return false;
}

function repetitive(text) {
  const clean=String(text).toLowerCase().replace(/[\s\p{P}]/gu,'');
  return /(.{1,16})\1{11,}/u.test(clean) && clean.length>=24;
}
module.exports={loopingTail,repetitive};
