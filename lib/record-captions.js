'use strict';
const RATE=16000;
function stamp(index) {
  const ms=Math.round(index*1000/RATE);
  return new Date(ms).toISOString().slice(11,23).replace('.',',');
}

// Find sentence breaks in 20 ms blocks. Keep all times relative to the
// exported clip. Short silent gaps inside a word are not segment boundaries.
function* utterances(samples) {
  const frame=320;
  let start=-1,end=0,active=0;
  for (let i=0;i<samples.length;i+=frame) {
    const next=Math.min(samples.length,i+frame);
    let power=0;
    for (let j=i;j<next;j++) power+=samples[j]*samples[j];
    if (power>(next-i)*260*260) {
      if (start<0) start=i;
      active+=next-i;
      end=next;
    }
    if (start>=0 && (next-end>=RATE*.5 || next-start>=RATE*12 || next===samples.length)) {
      if (active>=RATE*.12) yield {start,end};
      start=-1; active=0;
    }
  }
}
async function captions(buffer,transcribe,language) {
  if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength || buffer.byteLength%2 || buffer.byteLength>600*RATE*2) throw Error('录音长度无效');
  const samples=new Int16Array(buffer);
  const lines=[];
  try {
    for (const {start,end} of utterances(samples)) {
      const result=await transcribe({pcm:samples.slice(start,end).buffer,language});
      if (!result.ok) throw Error(result.error);
      lines.push([lines.length+1,stamp(start)+' --> '+stamp(end),result.text.trim().replace(/\s+/g,' ')].join('\r\n'));
    }
    return lines.join('\r\n\r\n');
  } finally {samples.fill(0);}
}
module.exports={captions,utterances};
