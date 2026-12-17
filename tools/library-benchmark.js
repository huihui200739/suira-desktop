'use strict';
// Synthetic workload only. Compare reports from the same runtime and hardware.
const { performance } = require('node:perf_hooks');
const { searchCandidates } = require('../lib/search');
const { dueEvents } = require('../lib/calendar-reminders');
const { parseIcs } = require('../lib/ics-parser');
const fs = require('node:fs');
const path = require('node:path');
const args=process.argv.slice(2);
const cycles=Number(args.find(v=>v.startsWith('--cycles='))?.slice(9) || 100);
if (!Number.isSafeInteger(cycles) || cycles<1) throw Error('Invalid cycle count');
const candidates=Array.from({length:1000},(_,i)=>({kind:'content',id:'i'+i,title:'项目资料 '+i,subtitle:'本地文档'}));
const meetings=candidates.map(c=>({...c,date:'2026-12-17',time:'10:05'}));
const now=new Date(2026,11,17,10);
const sample='BEGIN:VEVENT\nSUMMARY:例会\nDTSTART:20261217T100000\nRRULE:FREQ=DAILY;COUNT=50\nEND:VEVENT';
const jobs={
  search:()=>searchCandidates('项目资料 88',candidates),
  pinyin:()=>searchCandidates('xmzl',candidates),
  reminders:()=>dueEvents(meetings,now,new Map()),
  calendar:()=>parseIcs(sample)
};
const baseline=args.find(a=>a.startsWith('--baseline='))?.slice(11);
const previous=baseline && JSON.parse(fs.readFileSync(baseline,'utf8'));
const report={version:require('../package.json').version,node:process.version,cycles,results:{}};
for (const [name,run] of Object.entries(jobs)) {
  const samples=[];
  for (let i=0; i<=cycles; i++) {
    const start=performance.now();
    if (!run().length) throw Error('No results from '+name);
    samples.push(performance.now()-start);
  }
  const cold=samples.shift();
  samples.sort((a,b)=>a-b);
  const p95=samples[Math.ceil(cycles*.95)-1];
  const base=previous?.results[name]?.p95;
  report.results[name]={cold,p95,deltaPercent:base?(p95/base-1)*100:undefined};
}
report.peakKiB=process.resourceUsage().maxRSS;
const text=JSON.stringify(report,null,2);
const out=args.find(v=>v.startsWith('--out='))?.slice(6);
if (out) fs.writeFileSync(path.resolve(out),text,{flag:'wx'});
console.log(text);
