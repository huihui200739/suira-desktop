'use strict';
// Measure only the synchronous production IPC handler, without a profile, disk IO or a renderer.
const assert = require('node:assert/strict');
const { SuiraStore } = require('../lib/store');
const { registerTaskIpc } = require('../lib/task-ipc');

for (const [count, linked] of [[1055, 8], [1055, 300], [3000, 2000]]) {
  const store = new SuiraStore('unused');
  const items = Array.from({length:count}, (_, i) => ({
    id:'i' + i, kind:'text', title:'交付 ' + i, text:'周四确认交付清单。' + i, createdAt:i,
    parentIds:i % 10 === 9 ? ['i' + (i - 1)] : [],
    meta:i % 10 === 9 ? {derivedBy:'text.clean'} : {}
  }));
  store.data.items = items;
  store.data.tasks = [{id:'t', title:'交付', itemIds:items.slice(0, linked).map(item => item.id)}];
  const handlers = new Map();
  registerTaskIpc({store, handle:(channel, fn) => handlers.set(channel, fn)});
  const list = handlers.get('tasks:list');
  const times = [];
  for (let n = 0; n < 12; n++) {
    const start = performance.now();
    const [task] = list();
    const elapsed = performance.now() - start;
    assert.equal(task.items.length, linked);
    if (linked >= 10) assert.equal(task.items[8].shelfView.displayItemId, 'i9');
    if (n >= 2) times.push(elapsed);
  }
  times.sort((a,b) => a - b);
  console.log({count, linked, medianMs:+((times[4] + times[5]) / 2).toFixed(2), maxMs:+times.at(-1).toFixed(2)});
}
