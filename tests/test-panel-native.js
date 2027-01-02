'use strict';
const assert=require('node:assert/strict'),{createPanelNative}=require('../lib/panel-native');
let closed=0,attribute,allowed,windowClass='';
const native={AllowSetForegroundWindow:pid=>{allowed=pid;return 1;},GetForegroundWindow:()=>321n,GetWindowThreadProcessId:(_h,out)=>{assert.ok(Buffer.isBuffer(out));out.writeUInt32LE(47);return 1;},OpenProcess:(access,inherit,pid)=>{assert.equal(access,0x1000);assert.equal(pid,47);return 99n;},GetProcessTimes:(_h,created)=>{assert.ok(Buffer.isBuffer(created));created.writeBigUInt64LE(116444736000000000n+123450000n);return 1;},CloseHandle:()=>{closed++;return 1;},DwmSetWindowAttribute:(...args)=>{attribute=args;return 0;}};
native.GetGUIThreadInfo=(thread,out)=>{assert.equal(thread,1);assert.equal(out.size,72);out.focus=456n;return 1;};
native.GetClassNameW=(_hwnd,out)=>{out.write(windowClass,'utf16le');return windowClass.length;};
const ffi={struct:()=>'gui',pointer:v=>v,inout:v=>v,sizeof:()=>72,load:()=>({func:(_calling,name)=>native[name]})},panel=createPanelNative({platform:'win32',load:()=>ffi});
assert.equal(panel.allowForeground(47),true);assert.equal(allowed,47);
for(const pid of [undefined,0,-1,0xffffffff,1.2])assert.equal(panel.allowForeground(pid),false);
assert.deepEqual(panel.foreground(),{hwnd:'321',pid:47,processStartedAt:12345,processName:'',title:'',className:'',isDesktop:false});assert.equal(closed,1);
assert.equal(panel.foreground({withFocus:true}).focusHwnd,'456');
windowClass='Progman';assert.equal(panel.isDesktopForeground(),true);
windowClass='Notepad';assert.equal(panel.isDesktopForeground(),false);
const handle=Buffer.alloc(8);handle.writeBigUInt64LE(321n);assert.equal(panel.disableTransitions({getNativeWindowHandle:()=>handle}),true);assert.deepEqual(attribute,[321n,3,[1],4]);
let extendedStyle = 0;
const levelChanges = [];
native.GetWindowLongW = (hwnd, index) => {
  assert.equal(hwnd, 321n);
  assert.equal(index, -20);
  return extendedStyle;
};
native.SetWindowPos = (hwnd, level, ...rest) => {
  assert.equal(hwnd, 321n);
  assert.deepEqual(rest, [0, 0, 0, 0, 0x0213]);
  levelChanges.push(level);
  extendedStyle = level === BigInt.asUintN(64, -1n) ? 8 : 0;
  return 1;
};
const windows = createPanelNative({platform:'win32',load:()=>ffi});
const pin = {getNativeWindowHandle:()=>handle};
for (const enabled of [true, true, false, false]) assert.equal(windows.syncTopmost(pin, enabled), true);
assert.deepEqual(levelChanges, [BigInt.asUintN(64, -1n), BigInt.asUintN(64, -2n)]);
assert.equal(createPanelNative({platform:'linux'}).syncTopmost(pin, true), false);
const compactCalls=[];
native.SetWindowPos=(...args)=>{compactCalls.push(args);return 1;};
const compact=createPanelNative({platform:'win32',load:()=>ffi});
const bounds={x:-120,y:32,width:88,height:32};
const screen={
  dipToScreenPoint:point=>({x:point.x*1.5,y:point.y*1.5}),
  getDisplayMatching:()=>({scaleFactor:1.5})
};
assert.equal(compact.setCompactBounds(pin,screen,bounds),true);
assert.equal(compact.setCompactBounds(pin,{},bounds),false);
assert.equal(compact.setCompactBounds(pin,screen,{...bounds,height:0}),false);
assert.deepEqual(compactCalls,[[321n,0,-180,48,132,48,0x0614]]);
native.GetProcessTimes=()=>0;const failed=createPanelNative({platform:'win32',load:()=>ffi});assert.equal(failed.foreground(),null);assert.equal(closed,3,'Process handles close on failed snapshots');
assert.equal(createPanelNative({platform:'linux'}).foreground(),null);assert.equal(createPanelNative({platform:'win32',load:()=>{throw Error('missing');}}).foreground(),null);
console.log('PASS fast foreground identity, native output buffers, handle lifetime and DWM transition control');
