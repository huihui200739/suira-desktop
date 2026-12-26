'use strict';
const {UpdateController}=require('./update-controller');

// The branded development mirror is named suira-dev.exe. Electron can report
// isPackaged=true for that executable even though default_app loaded the source.
function supportsDesktopUpdates(app, runtime = process) {
  return app.isPackaged && !runtime.defaultApp && runtime.platform === 'win32' &&
    runtime.arch === 'x64' && !runtime.env.PORTABLE_EXECUTABLE_DIR;
}

function createDesktopUpdate({app,workspaces,windows,busy,flush,flushNotes,calendarPending,
  recovery,setPrepared,broadcast,report,factory=()=>require('./update-routes').createUpdater()}) {
  let saved;
  function rollback(){
    if(!saved)return;
    for(const [win,allowClose] of saved) if(!win.isDestroyed())win.__allowClose=allowClose;
    saved=null;
    setPrepared(false);
    try {recovery.cancelUpdate();}catch(error){report('warn','update-marker',error);}
  }
  const controller=new UpdateController({
    version:app.getVersion(),factory,
    supported:()=>supportsDesktopUpdates(app),
    beforeInstall:async()=>{
      if(busy())throw Error('请先完成截图');
      const active=windows().filter(win=>win&&!win.isDestroyed());
      await Promise.all(active.map(win=>flush(win)));
      await flushNotes();
      if(await calendarPending())throw Object.assign(Error('请先处理日历中未保存的日程，再重启更新。'),{code:'CALENDAR_DRAFT_PENDING'});
      try {await recovery.beforeUpdate();}
      catch(error){report('error','upgrade-backup',error);throw Object.assign(Error('升级前备份校验失败，已取消安装。'),{code:'BACKUP_FAILED'});}
      if(busy() || controller.snapshot().phase!=='preparing'){
        recovery.cancelUpdate();
        throw Error('安装已中断');
      }
      saved=new Map([...workspaces.values()].map(win=>[win,win.__allowClose]));
      for(const win of saved.keys())win.__allowClose=true;
      setPrepared(true);
    }
  });
  controller.on('state',state=>{
    if(state.phase==='error' || state.phase==='ready')rollback();
    if(state.phase==='error')report('warn','update-failed');
    broadcast('updates:state',state);
  });
  controller.rollback=rollback;
  return controller;
}
module.exports={createDesktopUpdate,supportsDesktopUpdates};
