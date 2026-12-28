'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DEFAULT_BINDINGS, ShortcutManager } = require('../lib/shortcuts');
const { SuiraStore } = require('../lib/store');
const { assignPanelBinding, movePanelBinding } = require('../lib/panel-bindings');
const { upgradeCollectionKeys, acceleratorKey, actionKey, alignPanelShortcuts, shortcutPatchForPanel, clearShortcutPanelAction, migrateLegacyPanelBindings, panelGlobalBindings, panelShortcutName } = require('../lib/panel-shortcuts');
const {KEY_ROWS,PANEL_ACTIONS}=require('../lib/keybindings');
let count=0;
function check(name,fn){fn();count++;console.log('PASS '+name);}

check('新默认与全局组合键主键一致，迁移 Z/X/V 时文本转换不丢失',()=>{
  const old=migrateLegacyPanelBindings({});
  assert.equal(actionKey(old,'capture'),'Z');assert.equal(actionKey(old,'clipboard'),'X');
  const result=alignPanelShortcuts(old,DEFAULT_BINDINGS);
  assert.equal(result.ok,true);
  assert.equal(actionKey(result.bindings,'capture'),'C');
  assert.equal(actionKey(result.bindings,'clipboard'),'V');
  assert.equal(actionKey(result.bindings,'text-clean'),'X');
});
check('迁移保留用户文件绑定和自定义动作，设置中的主键优先',()=>{
  const custom={type:'file',target:'C:\\Demo\\sample.txt',name:'示例'};
  const result=alignPanelShortcuts(migrateLegacyPanelBindings({C:custom,R:{type:'action',id:'capture'},Z:{type:'none'}}),DEFAULT_BINDINGS);
  assert.equal(result.ok,true);assert.equal(actionKey(result.bindings,'capture'),'C');
  assert.deepEqual(result.bindings.R,custom);
});
check('设置中的自定义剪贴板键也会对齐，重复主键不会悄悄覆盖',()=>{
  const result=alignPanelShortcuts({}, {...DEFAULT_BINDINGS,clipboardBar:'Control+Shift+K'});
  assert.equal(actionKey(result.bindings,'clipboard'),'K');
  assert.equal(alignPanelShortcuts({}, {capture:'Alt+C',clipboardBar:'Ctrl+C'}).ok,false);
});
check('清除专用快捷键会同步从悬浮板移除对应动作',()=>{
  for(const [name,action,key] of [['capture','capture','C'],['longCapture','long-capture','G'],['clipboardBar','clipboard','V']]) {
    const result=clearShortcutPanelAction({},name);
    assert.equal(result.ok,true);assert.deepEqual(result.bindings[key],{type:'none'});
    assert.equal(actionKey(result.bindings,action),'');
    assert.equal(panelGlobalBindings(result.bindings,DEFAULT_BINDINGS)[`panelKey:${key}`],'');
  }
  assert.equal(clearShortcutPanelAction({},'quick').changed,false);
});
check('拖动保留修饰键，两项交换时同时生成两个新组合键',()=>{
  const moved=movePanelBinding({},'C','Q');
  assert.deepEqual(shortcutPatchForPanel({},moved.bindings,{capture:'Control+Shift+C',clipboardBar:'Alt+V'}),{capture:'Control+Shift+Q'});
  const swapped=assignPanelBinding({},'V',{type:'action',id:'capture'});
  assert.deepEqual(shortcutPatchForPanel({},swapped.bindings,DEFAULT_BINDINGS),{capture:'Alt+V',clipboardBar:'Alt+C'});
});
check('禁用的全局组合键不被拖动重新启用，清除面板动作时同步解绑',()=>{
  assert.deepEqual(shortcutPatchForPanel({},movePanelBinding({},'C','Q').bindings,{capture:''}),{});
  assert.deepEqual(shortcutPatchForPanel({},assignPanelBinding({},'C',null).bindings,DEFAULT_BINDINGS),{capture:''});
  assert.equal(acceleratorKey('Control+F8'),'');assert.equal(acceleratorKey('Alt+Minus'),'-');
});
check('创建钉图与钉图显隐、唤起面板与布局轮换不会错误地互相改键',()=>{
  const moved=movePanelBinding({},'P','Q');
  assert.deepEqual(shortcutPatchForPanel({},moved.bindings,DEFAULT_BINDINGS),{});
});

check('独立听写键不再注册原位置 Alt 键，移动和清除听写键不丢失本地入口',()=>{
  const slots=movePanelBinding({},'U','H').bindings;
  for (const voice of ['LeftCtrl','RightCtrl','F8','Control+Shift+F10']) {
    const keys=panelGlobalBindings(slots,{...DEFAULT_BINDINGS,pinnedToggle:'Alt+F8',voice});
    assert.equal(keys.voice,voice);
    assert.equal(keys['panelKey:H'],'');
    assert.equal(keys['panelKey:U'],'');
    assert.deepEqual(shortcutPatchForPanel(slots,movePanelBinding(slots,'H','Q').bindings,keys),{});
  }
  const local=clearShortcutPanelAction(slots,'voice');
  assert.equal(actionKey(local.bindings,'voice'),'H');
  assert.equal(panelGlobalBindings(local.bindings,{...DEFAULT_BINDINGS,voice:''})['panelKey:H'],'');
});
check('单键听写释放旧键位，其他快捷键可复用该位置',()=>{
  const slots = movePanelBinding({},'U','H').bindings;
  for (const voice of ['RightCtrl','LeftCtrl','F8']) {
    const free = alignPanelShortcuts(slots,{voice}).bindings;
    assert.equal(actionKey(free,'voice'),'');
    assert.equal(free.H.type,'none');
    const next = alignPanelShortcuts(free,{voice,capture:'Alt+H'}).bindings;
    assert.equal(actionKey(next,'capture'),'H');
    assert.equal(panelGlobalBindings(next,{voice,capture:'Alt+H'}).voice,voice);
    assert.equal(actionKey(alignPanelShortcuts(next,{voice:'Alt+Q'}).bindings,'voice'),'Q');
  }
});

const active=new Map(), blocked=new Set();
const api={register:(key,fn)=>{if(blocked.has(key)||active.has(key))return false;active.set(key,fn);return true;},unregister:key=>active.delete(key)};
check('紧凑键盘迁移只填空位，保留自定义与主动清空的键位',()=>{
  const old={...DEFAULT_BINDINGS,collect:'Alt+F3',collectCapture:'Alt+F7'};
  const fresh=upgradeCollectionKeys({},old,2);
  assert.deepEqual(fresh.settings,{shortcutCollect:'Alt+Q',shortcutCollectCapture:'Alt+A'});
  assert.deepEqual(['Q','A','Z'].map(k=>fresh.bindings[k].id),['collect','collect-capture','collect-session']);
  const custom={Q:{type:'url',target:'https://example.org'},J:{type:'action',id:'desktop-icons'}};
  const migrated=upgradeCollectionKeys(custom,old,2,'Alt+R');
  assert.deepEqual(migrated.bindings.Q,custom.Q);
  assert.deepEqual(migrated.bindings.J,custom.J);
  assert.equal(migrated.settings.shortcutCollect,'Alt+W');
  assert.equal(migrated.bindings.Z.id,'collect-session');
  const cleared=assignPanelBinding(fresh.bindings,'Z',null).bindings;
  assert.deepEqual(upgradeCollectionKeys(cleared,DEFAULT_BINDINGS,3),{bindings:cleared,settings:{}});
  const kept=upgradeCollectionKeys(custom,{...old,collect:'Alt+J',collectCapture:''},2);
  assert.deepEqual(kept.settings,{});
  assert.deepEqual(kept.bindings.J,custom.J);
  assert.equal(actionKey(kept.bindings,'collect-capture'),'');
  assert.equal(panelGlobalBindings(fresh.bindings,DEFAULT_BINDINGS,'Alt+Z')['panelKey:Z'],'');
  const swapped=assignPanelBinding(fresh.bindings,'A',{type:'action',id:'collect'});
  assert.deepEqual(shortcutPatchForPanel(fresh.bindings,swapped.bindings,DEFAULT_BINDINGS),{collect:'Alt+A',collectCapture:'Alt+Q'});
});
check('38 个位置均可在全局键被占用时保留面板绑定，重新注册后可恢复',()=>{
  const handlers=Object.fromEntries([...Object.keys(DEFAULT_BINDINGS),...KEY_ROWS.flat().map(panelShortcutName)].map(n=>[n,()=>n]));
  const matrix=Object.fromEntries(KEY_ROWS.flat().map(k=>[k,{type:'url',target:'https://example.org'}]));
  const empty=Object.fromEntries(Object.keys(DEFAULT_BINDINGS).map(k=>[k,'']));
  const desired=panelGlobalBindings(matrix,empty);
  const m=new ShortcutManager({globalShortcut:api,handlers,legacyBindings:false,bindings:empty});
  for (const key of KEY_ROWS.flat()) blocked.add(desired[panelShortcutName(key)]);
  assert.equal(blocked.size,38);
  const result=m.rebindMany(desired,{allowLocal:true});
  assert.equal(result.ok,true);
  assert.equal(result.unavailable.length,38);
  assert.equal(active.size,0);
  assert.equal(m.status['panelKey:Z'].ok,false);
  assert.equal(m.bindings['panelKey:Z'],'Alt+Z');
  blocked.clear();m.registerAll();
  assert.equal(active.size,38);
  assert.equal(active.get('Alt+Z')(),'panelKey:Z');
  m.dispose();active.clear();
});
check('所有已实现键位与自定义内容都派生 Alt 直达，未绑定和未实现不抢键',()=>{
  const bindings=panelGlobalBindings({R:{type:'url',target:'https://example.com',name:'测试'}},DEFAULT_BINDINGS);
  for(const action of Object.values(PANEL_ACTIONS).filter(a=>a.implemented&&a.key))assert.ok(Object.values(bindings).includes('Alt+'+action.key),action.label);
  assert.equal(bindings['panelKey:R'],'Alt+R');assert.equal(bindings['panelKey:W'],'');assert.equal(bindings['panelKey:M'],'Alt+M');
  assert.equal(new Set(Object.values(bindings).filter(Boolean)).size,Object.values(bindings).filter(Boolean).length);
  assert.equal(PANEL_ACTIONS.voice.key,'U');
  assert.equal(panelGlobalBindings({}, DEFAULT_BINDINGS).voice, 'Alt+U');
  assert.equal(panelGlobalBindings({}, DEFAULT_BINDINGS)['panelKey:U'], '');
  const equals=assignPanelBinding({},'=',{type:'action',id:'capture'}).bindings;
  assert.equal(panelGlobalBindings(equals,{...DEFAULT_BINDINGS,capture:'Alt+='})['panelKey:='],'');
  assert.equal(acceleratorKey('Alt+Plus'),'=');
});
check('移动长截图后 Alt+旧键释放，Alt+新键生效；专用唤起键优先且不静默改键',()=>{
  const moved=movePanelBinding({},'G','R').bindings;
  const bindings=panelGlobalBindings({...moved,S:{type:'file',target:'C:\\demo.txt'},E:{type:'url',target:'https://example.com'},H:{type:'folder',target:'C:\\Demo'}},DEFAULT_BINDINGS);
  assert.equal(bindings['panelKey:G'],'');assert.equal(bindings['panelKey:R'],'Alt+R');
  assert.equal(bindings.quick,'Alt+F1');assert.equal(bindings.panelCycle,'Alt+F9');assert.equal(bindings.pinnedToggle,'Alt+H');
  assert.equal(bindings['panelKey:S'],'Alt+S');assert.equal(bindings['panelKey:E'],'Alt+E');assert.equal(bindings['panelKey:H'],'');
});
check('全局键回调执行当前绑定；新键被抢占/磁盘失败时恢复全部原注册',()=>{
  const callbacks=Object.fromEntries([...Object.keys(DEFAULT_BINDINGS),'legacy',...KEY_ROWS.flat().map(panelShortcutName)].map(name=>[name,()=>name]));
  const m=new ShortcutManager({globalShortcut:api,handlers:callbacks,bindings:panelGlobalBindings({},DEFAULT_BINDINGS)});m.registerAll();
  assert.equal(active.get('Alt+G')(),'longCapture');const before=m.snapshot();
  const after=movePanelBinding({},'G','R').bindings;
  const desired=panelGlobalBindings(after,{...before.bindings,...shortcutPatchForPanel({},after,before.bindings)});
  const patch=Object.fromEntries(Object.entries(desired).filter(([name,value])=>value!==(before.bindings[name]||'')));
  blocked.add('Alt+R');assert.equal(m.rebindMany(patch).ok,false);assert.equal(active.get('Alt+G')(),'longCapture');blocked.clear();
  assert.equal(m.rebindMany(patch).ok,true);assert.equal(active.has('Alt+G'),false);assert.equal(active.get('Alt+R')(),'longCapture');m.restoreSnapshot(before);
  assert.equal(active.has('Alt+R'),false);assert.equal(active.get('Alt+G')(),'longCapture');
  const custom=panelGlobalBindings({F:{type:'file',target:'C:\\demo.txt'}},m.snapshot().bindings);
  assert.equal(m.rebindMany(Object.fromEntries(Object.entries(custom).filter(([n,v])=>v!==(m.bindings[n]||'')))).ok,true);
  assert.equal(active.get('Alt+F')(),'panelKey:F');m.dispose();active.clear();
});
const manager=new ShortcutManager({globalShortcut:api,handlers:Object.fromEntries([...Object.keys(DEFAULT_BINDINGS),'legacy'].map(name=>[name,()=>{}]))});
manager.registerAll();
check('批量交换 C/V 不被中间状态的重复键阻止',()=>{
  const result=manager.rebindMany({capture:'Alt+V',clipboardBar:'Alt+C'});
  assert.equal(result.ok,true);assert.equal(manager.snapshot().bindings.capture,'Alt+V');
  assert.equal(active.has('Alt+C'),true);assert.equal(active.has('Alt+V'),true);
});
check('新组合键被占用时恢复旧注册，不更新任何绑定',()=>{
  const before=manager.snapshot();blocked.add('Alt+R');
  assert.equal(manager.rebindMany({capture:'Alt+R',clipboardBar:'Alt+K'}).ok,false);
  assert.deepEqual(manager.snapshot(),before);
  assert.equal(active.has('Alt+V'),true);assert.equal(active.has('Alt+C'),true);assert.equal(active.has('Alt+K'),false);
  blocked.clear();
});
check('与唤起等其他组合键撞键会整批拒绝',()=>{
  assert.equal(manager.rebindMany({capture:'Alt+F1'}).ok,false);
  assert.equal(manager.snapshot().bindings.quick,'Alt+F1');
});
check('磁盘失败时恢复快照；原键被外部抢占时状态如实报告失败',()=>{
  const before=manager.snapshot();
  assert.equal(manager.rebindMany({capture:'Alt+R'}).ok,true);
  blocked.add(before.bindings.capture);
  const restored=manager.restoreSnapshot(before);
  assert.deepEqual(restored.bindings,before.bindings);assert.equal(restored.status.capture.ok,false);assert.equal(active.has('Alt+R'),false);
  blocked.clear();manager.restoreSnapshot(before);
});
check('显式 Alt+F 不会被兼容唤起键覆盖，重启注册与移走后恢复都正确',()=>{
  assert.equal(manager.rebindMany({capture:'Alt+F'}).ok,true);
  assert.equal(active.get('Alt+F'),manager.handlers.capture);
  manager.restoreSnapshot(manager.snapshot());
  assert.equal(active.get('Alt+F'),manager.handlers.capture);
  assert.equal(manager.rebindMany({capture:'Alt+R'}).ok,true);
  assert.equal(active.get('Alt+F'),manager.handlers.legacy);
});
manager.dispose();

(async()=>{
  const {panelVk} = require('../lib/shortcut-recovery');
  const {panelAccelerator} = require('../lib/panel-shortcuts');
  const all = KEY_ROWS.flat().map(key => panelVk('panelKey:'+key,panelAccelerator(key)));
  assert.equal(new Set(all).size,38);
  assert.ok(!all.includes(0) && !all.includes(0xbc));
  for (const chord of ['Alt+,','Alt+Tab','Ctrl+Alt+Z','Alt+F4','Ctrl+Z']) assert.equal(panelVk('collect',chord),0);
  const watches = new Map(), actions = [], blocked = new Set(['Alt+A','Alt+Q','Alt+Z','Alt+,']);
  const entries = {collect:'Alt+Q',collectCapture:'Alt+A','panelKey:Z':'Alt+Z',quick:'Alt+,'};
  const manager = new ShortcutManager({
    bindings:entries, autoRetry:true, legacyBindings:false,
    globalShortcut:{register:key=>!blocked.has(key),unregister(){}},
    handlers:Object.fromEntries(Object.keys(entries).map(name=>[name,()=>actions.push(name)])),
    priorityWatch:options=>{
      assert.equal(options.altShortcut,true);
      const key=String.fromCharCode(options.vkCodes[0]);
      watches.set(key,options);
      return {start:async()=>({ok:true}), stop:()=>watches.delete(key)};
    }
  });
  manager.registerAll();
  await Promise.resolve();
  assert.equal(manager.status.quick.ok,false);
  assert.equal(watches.size,3);
  for (const key of ['Q','A','Z']) watches.get(key).onDown();
  assert.deepEqual(actions,['collect','collectCapture','panelKey:Z']);
  const old=watches.get('Z');
  blocked.delete('Alt+Z');
  manager.recovery.sync(true);
  assert.equal(manager.status['panelKey:Z'].ok,true);
  assert.ok(!manager.status['panelKey:Z'].priority && !watches.has('Z'));
  old.onDown();
  assert.equal(actions.length,3);
  manager.rebindMany({collect:''});
  assert.ok(!watches.has('Q'));
  watches.get('A').onError('test');
  assert.equal(manager.status.collectCapture.ok,false);
  manager.dispose();
  assert.equal(watches.size,0);
  console.log('PASS 38-key priority scope, dispatch, stale events, interruption and release');

  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'suira-bindings-'));
  try{
    const file=path.join(tmp,'data.json'),store=new SuiraStore(file);
    const next=movePanelBinding(store.getPanelBindings(),'C','R').bindings;
    await store.setPanelConfiguration(next,{shortcutCapture:'Alt+R',shortcutClipboardBar:'Alt+2'});
    const reopened=new SuiraStore(file);
    assert.equal(actionKey(reopened.getPanelBindings(),'capture'),'R');
    assert.equal(reopened.getSettings().shortcutCapture,'Alt+R');assert.equal(reopened.getSettings().shortcutClipboardBar,'Alt+2');
    const before=reopened.getPanelBindings(),settings=reopened.getSettings();
    reopened.save=async()=>{throw Error('disk error');};
    await assert.rejects(reopened.setPanelConfiguration({}, {shortcutCapture:'Alt+C'}),/disk error/);
    assert.deepEqual(reopened.getPanelBindings(),before);assert.deepEqual(reopened.getSettings(),settings);
    console.log('PASS  面板绑定和两项组合键一次落盘，失败时一起回退');count++;
    active.clear();
    const disabled=new ShortcutManager({globalShortcut:api,handlers:{capture:()=>{},clipboardBar:()=>{}},bindings:{capture:'',clipboardBar:''}});
    disabled.registerAll();assert.equal(active.has('Alt+C'),false);assert.equal(active.has('Alt+V'),false);
    assert.equal(disabled.snapshot().status.clipboardBar.cleared,true);disabled.dispose();
    console.log('PASS  清除过的快捷键启动时不会被默认值重新注册');count++;
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
  console.log(`${count} passed`);
})().catch(error=>{console.error(error);process.exitCode=1;});
