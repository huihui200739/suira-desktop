'use strict';
// Run each path in a fresh Node process so importing the dictionary is charged once.
const assert = require('node:assert/strict');
const {performance} = require('node:perf_hooks');
const {searchCandidates,libraryPinyinMatches} = require('../lib/search');
const {metrics} = require('../lib/job-process');
const legacy = process.argv.includes('--sync');
const items = Array.from({length:1055}, (_,i) => ({
  id:String(i),title:'本周交付文档第'+i+'份',text:'完成当前任务后需要复核的本地资料和项目说明 '+i
}));

async function sample(query) {
  const start = performance.now();
  let previous = start, longest = 0, ticks = 0;
  const record = () => {
    const now = performance.now();
    longest = Math.max(longest, now - previous);
    previous = now;
  };
  const timer = setInterval(() => { record(); ticks++; }, 2);
  try {
    const result = legacy ? searchCandidates(query,items.map(row=>({
      id:row.id,kind:'content',title:row.title,subtitle:row.text.slice(0,80)
    })),{limit:500}).map(({id,kind})=>({id,kind})) : await libraryPinyinMatches(query,items);
    record();
    assert.equal(result.length,500);
    assert.deepEqual(result[0],{id:'0',kind:'content'});
    assert.equal(metrics().active,0);
    console.log({query, totalMs:+(previous-start).toFixed(1), longestGapMs:+longest.toFixed(1), ticks, jobs:metrics().recent.length});
  } finally {
    clearInterval(timer);
  }
}
sample('bzjf').then(()=>sample('bzjfw')).catch(error=>{console.error(error);process.exitCode=1;});
