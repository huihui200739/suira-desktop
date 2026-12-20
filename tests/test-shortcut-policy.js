'use strict';
const assert = require('node:assert/strict');
const { shortcutAdapter, shortcutReport } = require('../lib/shortcut-policy');
const { validateAccelerator, normalizeAccelerator, ShortcutManager } = require('../lib/shortcuts');
const live = new Set(['Alt+Z']), calls = [];
const system = { register(key) { calls.push(['register', key]); if (live.has(key)) return false; live.add(key); return true; }, unregister(key) { calls.push(['unregister', key]); live.delete(key); }, isRegistered(key) { return key === 'Alt+S'; } };
const local = shortcutAdapter(system, false);
local.register('Alt+A', () => {}); local.unregister('Alt+A'); assert.equal(calls.length, 0);
const report = shortcutReport(system, { mine:'Alt+S', busy:'Alt+Z', free:'Alt+J', protected:'Ctrl+A' });
assert.deepEqual(report.map(r => r.state), ['registered', 'conflict', 'available', 'protected']);
assert.deepEqual([...live], ['Alt+Z']);
assert.ok(!calls.some(([action,key]) => action === 'unregister' && ['Alt+Z','Alt+S'].includes(key)));
assert.equal(normalizeAccelerator('Ctrl+J'), normalizeAccelerator('CommandOrControl+J'));
for (const key of ['Ctrl+A', 'Control+C', 'CommandOrControl+V', 'Alt+Tab', 'Super+A', 'Alt+A+B']) assert.equal(validateAccelerator(key).ok, false, key);
const manager = new ShortcutManager({ globalShortcut:shortcutAdapter(system, true), legacyBindings:false, bindings:{quick:'Alt+Z'}, handlers:{quick(){}} });
assert.equal(manager.registerAll().quick.ok, false); assert.equal(manager.status.quick.fallback, undefined);
assert.equal(manager.status.legacy, undefined);
console.log('PASS shortcut consent, real conflicts, probe ownership and cleanup, protected editing keys, aliases, no hidden legacy binding');

const {watchVoiceTap}=require('../lib/voice-tap');
let time=0, starts=0, stops=0, events, toggles=0;
const watched=shortcutAdapter(system,true,assert.fail,(key,cb,fail)=>watchVoiceTap(key,cb,fail,{
  now:()=>time, create(options) {
    events=options;
    return {async start(){starts++}, async stop(){stops++}};
  }
}));
for(const key of ['RightCtrl','LeftCtrl','F13','F24']) {
  assert.ok(validateAccelerator(key,'voice').ok);
  assert.ok(!validateAccelerator(key,'quick').ok);
}
for(const key of ['Alt+,','Alt+.']) assert.ok(validateAccelerator(key,'quick').ok);
const fire=()=>toggles++;
assert.ok(local.register('LeftCtrl',fire));
assert.equal(starts,0);
const beforeTap=calls.length;
assert.ok(watched.register('RightCtrl',fire));
assert.equal(starts,1);
assert.equal(events.tap,true);
assert.deepEqual(events.vkCodes,[163]);
assert.ok([1,2,65,162,18].every(k=>events.excludeVkCodes.includes(k)));
assert.ok([17,163].every(k=>!events.excludeVkCodes.includes(k)));
assert.equal(shortcutReport(system,{voice:'RightCtrl'},watched)[0].state,'registered');
assert.equal(calls.length,beforeTap);
events.onUp();
events.onDown(); time+=30; events.onUp({tainted:true}); events.onUp();
events.onDown(); time+=700; events.onDown(); events.onUp();
assert.equal(toggles,0);
for(let i=0;i<2;i++){events.onDown();time+=80;events.onUp();}
assert.equal(toggles,2);
// Queued key edges keep their OS timestamps, including across DWORD rollover.
events.onDown(1);events.onUp({tick:999});
assert.equal(toggles,2);
events.onDown(0xfffffff0);events.onUp({tick:0x10});
assert.equal(toggles,3);
watched.unregister('RightCtrl');
events.onDown();events.onUp();
assert.equal(toggles,3);
assert.equal(stops,1);
assert.ok(!watched.isRegistered('RightCtrl'));
