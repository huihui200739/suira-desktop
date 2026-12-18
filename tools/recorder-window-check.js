'use strict';
// Run under Electron with a temporary profile. No live desktop pixels or user clipboard.
const {app, BrowserWindow, ipcMain} = require('electron');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const {registerRecorderIpc} = require('../lib/recorder-ipc');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'suira-recorder-check-'));
app.setPath('userData',root);
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
app.whenReady().then(async () => {
  const start = Date.now();
  let shown, sourceTypes, win, saved, settings = {};
  const controller = registerRecorderIpc({
    windowIpc:{
      create(role, options) {
        win = new BrowserWindow(options);
        win.once('show', () => { shown = Date.now() - start; });
        return win;
      },
      handle: (channel, handler) => ipcMain.handle(channel,handler)
    },
    app, srcDir:path.resolve(__dirname,'../src'),
    store:{getSettings:()=>settings, updateSettings:patch=>Object.assign(settings,patch)},
    shell:{showItemInFolder:file=>{ saved=file; }},
    dialog:{showOpenDialog:async()=>({filePaths:[root]})},
    addIslandPaths:async()=>{},
    desktopCapturer:{async getSources(options) {
      sourceTypes=options.types;
      await wait(500);
      return [{id:'screen:1:0',name:'显示器 1'}];
    }}
  });
  assert.ok((await controller.open()).ok);
  const run = code => win.webContents.executeJavaScript(code);
  async function until(check) {
    for(let n=0;n<120;n++){if(await check()) return; await wait(60);}
    throw Error('Timed out: '+check);
  }
  await until(()=>shown);
  assert.equal(await run('document.getElementById("rec-source").value'),'');
  await until(()=>run('document.getElementById("rec-source").value'));
  assert.deepEqual(sourceTypes,['screen']);
  await run('window.suira.recorder.directory(true)');
  assert.equal((await run('window.suira.recorder.directory()')).path,root);
  if(process.env.SUIRA_REVIEW_SHOTS) {
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(process.env.SUIRA_REVIEW_SHOTS,'recorder-setup.png'),image.toPNG());
  }
  await run(`(function(){
    const canvas=document.createElement('canvas');
    canvas.width=1280; canvas.height=720;
    const ctx=canvas.getContext('2d');
    setInterval(()=>{ctx.fillStyle='white';ctx.fillRect(0,0,1280,720);ctx.fillStyle='black';ctx.font='28px sans-serif';ctx.fillText(String(performance.now()),20,80);},30);
    navigator.mediaDevices.getUserMedia=async()=>canvas.captureStream(25);
    document.getElementById('rec-cursor-zoom').checked=false;
    document.querySelector('[data-profile=gif]').click();
    document.getElementById('rec-start').click();
    return true;
  })()`);
  await until(()=>run('document.getElementById("rec-shell").dataset.stage==="recording"'));
  await wait(1200);
  await run('document.getElementById("rec-stop").click();true');
  await until(()=>run('document.getElementById("rec-shell").dataset.stage==="review"'));
  await run('document.getElementById("rec-export").click();true');
  await until(()=>saved);
  assert.equal(path.dirname(saved),root);
  const data = fs.readFileSync(saved);
  assert.equal(data.toString('ascii',0,6),'GIF89a');
  assert.equal(data.readUInt16LE(6),640);
  assert.equal(data.at(-1),59);
  console.log('PASS recorder setup shown after',shown,'ms with delayed source, stored directory, simulated video, GIF worker and save',data.length);
  win.destroy();
}).catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>app.exit(process.exitCode||0));
app.on('quit',()=>{
  if(path.dirname(root)===path.resolve(os.tmpdir())) {
    try { fs.rmSync(root,{recursive:true,force:true}); } catch {}
  }
});
