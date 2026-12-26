'use strict';
const { supportsDesktopUpdates } = require('../lib/desktop-update');
const assert=require('node:assert/strict'),{EventEmitter}=require('node:events'),{UpdateController}=require('../lib/update-controller');
const { flushRendererDrafts } = require('../lib/renderer-flush');
(async()=>{
 const engine=new EventEmitter();let checks=0,downloads=0,installs=0,saves=0;
 engine.checkForUpdates=async()=>{checks++;engine.emit('update-available',{version:'9.0.0',releaseNotes:'<ul><li>剪贴板</li><li>速记</li></ul>'});};
 engine.downloadUpdate=async()=>{downloads++;engine.emit('download-progress',{percent:45});engine.emit('update-downloaded',{version:'9.0.0'});};
 engine.quitAndInstall=(silent,restart)=>{assert.ok(silent&&restart);assert.equal(saves,1);installs++;};
 const controller=new UpdateController({version:'0.2.12',supported:()=>true,factory:()=>engine,beforeInstall:async()=>{saves++;}});
 await controller.install();assert.equal(installs,0);await controller.check();assert.equal(controller.snapshot().phase,'available');assert.equal(downloads,0);assert.equal(engine.autoInstallOnAppQuit,false);
 await controller.download();assert.equal(controller.snapshot().phase,'ready');assert.equal(controller.snapshot().notes,'• 剪贴板\n• 速记');await controller.install();assert.equal(installs,1);assert.equal(checks,1);
 const failed=new UpdateController({version:'1',supported:()=>true,factory:()=>engine,beforeInstall:async()=>{throw Error('save failed');}});failed.set({phase:'ready'});await failed.install();assert.equal(failed.snapshot().phase,'ready');assert.equal(installs,1);
 const stalled = { webContents: { executeJavaScript: () => new Promise(() => {}) } };
 const timedOut = new UpdateController({
   version: '1', supported: () => true, factory: () => engine,
   beforeInstall: () => flushRendererDrafts(stalled, 20)
 });
 timedOut.set({ phase: 'ready' });
 assert.match((await timedOut.install()).message, /草稿未能保存/);
 assert.equal(timedOut.snapshot().phase, 'ready');
 assert.equal(installs, 1);
 const pending=new UpdateController({version:'1',supported:()=>true,factory:()=>engine,beforeInstall:async()=>{throw Object.assign(Error('请先处理日历中未保存的日程，再重启更新。'),{code:'CALENDAR_DRAFT_PENDING'});}});pending.set({phase:'ready'});await pending.install();assert.equal(pending.snapshot().phase,'ready');assert.match(pending.snapshot().message,/日历/);assert.equal(installs,1);
 engine.checkForUpdates=async()=>{const e=Error('not published');e.code='ERR_UPDATER_NO_PUBLISHED_VERSIONS';throw e;};controller.set({phase:'idle'});await controller.check();assert.ok(controller.snapshot().message.includes('尚未发布'));assert.equal(controller.snapshot().phase,'error');
 const win = {platform:'win32',arch:'x64',env:{}};
 const packaged = {isPackaged:true};
 assert.equal(supportsDesktopUpdates(packaged,win),true);
 assert.equal(supportsDesktopUpdates({isPackaged:false},win),false);
 assert.equal(supportsDesktopUpdates(packaged,{...win,defaultApp:true}),false,'branded source runner');
 assert.equal(supportsDesktopUpdates(packaged,{...win,env:{PORTABLE_EXECUTABLE_DIR:'portable'}}),false);
 const dev=new UpdateController({version:'1',supported:()=>false,factory:()=>{throw Error('must not load');}});await dev.check();assert.equal(dev.snapshot().phase,'unsupported');
 console.log('PASS updater explicit download, progress/ready lifecycle, save-before-install, failure protection, unpublished feed and unsupported mode');
})().catch(e=>{console.error(e);process.exitCode=1;});
