'use strict';

function observeFailures({app,process,report}) {
  process.on('uncaughtExceptionMonitor',(error,origin)=>{
    report('fatal',origin==='unhandledRejection'?'main-rejection':'main-exception',error);
  });
  for(const type of ['render','child']) {
    app.on(type+'-process-gone',(_event,...args)=>{
      const details=args.at(-1);
      if(details?.reason!=='clean-exit') report('error',type+'-process-gone');
    });
  }
}

// Display hot-plug and DPI changes frequently arrive together on wake.
function watchEnvironment({screen,powerMonitor,positionPanel,positionIsland,positionPins,save,resume,report,delay=150}) {
  let timer;
  const clean=[];
  const listen=(target,name,fn)=>{
    target.on(name,fn);
    clean.push(()=>target.removeListener(name,fn));
  };
  function attempt(event,fn){
    try {Promise.resolve(fn()).catch(error=>report('warn',event,error));}
    catch(error){report('warn',event,error);}
  }
  function layout(){
    clearTimeout(timer);
    timer=setTimeout(()=>{
      attempt('display-panel',positionPanel);
      attempt('display-island',positionIsland);
      if (positionPins) attempt('display-pins',positionPins);
    },delay);
    timer.unref?.();
  }
  for(const name of ['display-added','display-removed','display-metrics-changed'])listen(screen,name,layout);
  listen(powerMonitor,'suspend',()=>attempt('suspend-save',save));
  listen(powerMonitor,'resume',()=>{layout();attempt('resume-backup',resume);});
  return ()=>{clearTimeout(timer);for(const remove of clean)remove();};
}

// After silent login or first full window teardown return cold pages once. Never trim
// an interactive process periodically or touch other processes' working sets.
let released = false;
function releaseStartupPages(idle,report) {
  if(process.platform!=='win32') return;
  setTimeout(()=>{
    if(released || !idle() || process.memoryUsage.rss()<100*1024*1024)return;
    released = true;
    try {
      const kernel=require('koffi').load('kernel32.dll');
      const current=kernel.func('void* GetCurrentProcess()');
      const trim=kernel.func('int K32EmptyWorkingSet(void*)');
      if(!trim(current()))report('warn','startup-pages');
    }catch(error){report('warn','startup-pages',error);}
  },8000).unref();
}

module.exports={observeFailures,watchEnvironment,releaseStartupPages};
