'use strict';
// Limits for a tray-only Electron process, isolated fixture, no clipboard or input capture.
const limits={mb:220,privateMB:320,processes:6,cpu:8,eventLoopMaxMs:500};
function checkSamples(rows) {
  const issues=[];
  if(rows.length<3) return ['insufficient samples'];
  for(const [field,limit] of Object.entries(limits)){
    const values=rows.slice(1).map(row=>row[field]).sort((a,b)=>a-b);
    if(values.some(value=>!Number.isFinite(value)||value<0))issues.push(field+' invalid');
    else if(values[Math.ceil(values.length*0.95)-1]>limit)issues.push(field+' exceeds '+limit);
  }
  if(rows.some(row=>row.gaps))issues.push('sampling gap');
  if(rows.length>=60){
    const mean=group=>group.reduce((sum,row)=>sum+row.privateMB,0)/group.length;
    if(mean(rows.slice(-10))-mean(rows.slice(1,11))>64)issues.push('private memory growth');
  }
  return issues;
}
module.exports={limits,checkSamples};
