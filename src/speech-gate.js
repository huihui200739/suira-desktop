'use strict';

// A short moving window prevents isolated peaks from adding up over minutes.
// Keep the original samples, including the onset, for the recognizer.
function speechGate(soft=false) {
  let floor=.002, voiced=0, elapsed=0, detected=false, peak=0;
  return (rms,ms) => {
    elapsed+=ms;
    peak=Math.max(rms,peak*Math.exp(-ms/400));
    if (rms<floor || rms<.014) floor+=(rms-floor)*(1-Math.exp(-ms/(rms<floor?100:1200)));
    const active=soft ? rms>=.004 : rms>=Math.max(.007,Math.min(.018,floor*2.6));
    voiced=active ? Math.min(300,voiced+ms) : Math.max(0,voiced-ms*.7);
    if (voiced>=115 && peak>=(soft ? .006 : Math.max(.018,Math.min(.03,floor*3))) && elapsed>=120) detected=true;
    return {active,detected};
  };
}
if (typeof module!=='undefined') module.exports=speechGate;
else window.speechGate=speechGate;
