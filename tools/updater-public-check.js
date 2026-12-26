'use strict';
// Anonymous production feed + real download, isolated profile. Never install.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const crypto=require('node:crypto');
const root=path.resolve(__dirname,'..'),pkg=require('../package.json'),manifest=require('../docs/release-'+pkg.version+'.json');
const previousArg=process.argv.find(arg=>arg.startsWith('--from='));
const previous=previousArg?previousArg.slice('--from='.length):'0.2.12';
assert.match(previous,/^\d+\.\d+\.\d+$/,'Use --from=<previous-version>');
assert.ok(require('semver').lt(previous,pkg.version),'The previous version must be older than the release');
const differential=process.argv.includes('--differential');
const prior=path.join(root,'dist','Suira-'+previous+'-x64.exe');
if(differential){
 const old=require('../docs/release-'+previous+'.json');
 assert.equal(crypto.createHash('sha512').update(fs.readFileSync(prior)).digest('base64'),old.sha512);
}
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'suira-workspace-'));let child;
(async()=>{
 const entry=path.join(tmp,'check.js');
 const packaged=path.join(root,'dist','win-unpacked','resources','app.asar');
 let transfer;
 fs.copyFileSync(path.join(root,'dist','win-unpacked','resources','app-update.yml'),path.join(tmp,'app-update.yml'));
 fs.writeFileSync(entry,`const {app}=require('electron'),fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto');
 const current=process.argv.includes('--current');app.getVersion=()=>current?${JSON.stringify(pkg.version)}:${JSON.stringify(previous)};app.setPath('userData',${JSON.stringify(path.join(tmp,'profile'))}+(current?'-current':''));
 if(process.env.HTTPS_PROXY)app.commandLine.appendSwitch('proxy-server',process.env.HTTPS_PROXY);
 app.whenReady().then(async()=>{const {createUpdater}=require(${JSON.stringify(path.join(packaged,'lib/update-routes'))});const {UpdateController}=require(${JSON.stringify(path.join(packaged,'lib/update-controller'))});
 const engine=createUpdater();engine.forceDevUpdateConfig=true;engine.disableDifferentialDownload=${!differential};engine.logger=null;engine.updateConfigPath=${JSON.stringify(path.join(tmp,'app-update.yml'))};
 let tested=false,mode='',total=0,host='';
 const controller=new UpdateController({version:app.getVersion(),supported:()=>true,factory:()=>engine});controller.on('state',value=>{
   if(value.phase!=='downloading')return;
   if(value.testing)tested=true;
   if(value.host && host!==value.host){host=value.host;console.log('Selected '+host);}
   if(value.mode)mode=value.mode;
   if(value.total)total=value.total;
   console.log('Download '+Math.round(value.percent)+'%');
 });
 await controller.check();assert.equal(controller.snapshot().phase,current?'current':'available',JSON.stringify(controller.snapshot()));
 if(!current){assert.ok(controller.snapshot().notes?.length>10,'Expected readable release notes');assert.equal(controller.snapshot().version,${JSON.stringify(pkg.version)});await controller.download();assert.equal(controller.snapshot().phase,'ready',JSON.stringify(controller.snapshot()));assert.equal(crypto.createHash('sha512').update(fs.readFileSync(engine.installerPath)).digest('base64'),${JSON.stringify(manifest.sha512)});}
 if(!current){
   assert.ok(tested && host, 'Route measurement did not run');
   assert.equal(mode,${JSON.stringify(differential?'delta':'full')});
   assert.ok(total>0 && (${differential}?total<${manifest.bytes}:total===${manifest.bytes}), 'Incorrect transfer total');
   console.log('Verified transfer '+mode+' '+total+' bytes via '+host);
 }
 console.log(current?'PASS current installed version reports latest':'PASS older version discovers public release and downloads matching installer anonymously');app.quit();}).catch(e=>{console.error(e.stack);app.exit(1);});`);
 const env={...process.env,APPDATA:path.join(tmp,'roaming'),LOCALAPPDATA:path.join(tmp,'local')};delete env.ELECTRON_RUN_AS_NODE;delete env.GH_TOKEN;delete env.GITHUB_TOKEN;delete env.UPDATE_RELEASE_TOKEN;fs.mkdirSync(env.APPDATA);fs.mkdirSync(env.LOCALAPPDATA);
 if(differential){
   const cache=path.join(env.LOCALAPPDATA,'suira-desktop-updater');
   fs.mkdirSync(cache);
   fs.copyFileSync(prior,path.join(cache,'installer.exe'));
   fs.copyFileSync(prior+'.blockmap',path.join(cache,'current.blockmap'));
 }
 const runtime=[process.env.SUIRA_ELECTRON,'C:\\suira-electron\\electron.exe',path.join(root,'node_modules/electron/dist/electron.exe')].filter(Boolean).find(fs.existsSync);assert.ok(runtime);
 // Slow links may take more than six minutes to transfer the full installer.
 // Keep the stall limit and only extend it when a higher percentage is observed.
 for(const current of [false,true]) await new Promise((resolve,reject)=>{
   child=spawn(runtime,[entry,...(current?['--current']:[])],{cwd:tmp,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
   let errors='', output='', progress=-1;
   const timer=setTimeout(()=>{child.kill();reject(Error('Public updater check stalled at '+progress+'%'));},360000);
   child.stdout.on('data',data=>{
     process.stdout.write(data);
     output+=data;
     const percent=Number(data.toString().match(/Download (\d+)%/)?.[1]);
     if(percent>progress){progress=percent;timer.refresh();}
   });
   child.stderr.on('data',data=>errors+=data);
   child.on('error',error=>{clearTimeout(timer);reject(error);});
   child.on('exit',code=>{
     clearTimeout(timer);
     if(code!==0)reject(Error('Public updater check failed: '+errors.slice(-1800)));
     else if(!current){
       const match=output.match(/Verified transfer (delta|full) (\d+) bytes via ([a-z.]+)/);
       if(!match)return reject(Error('Missing verified transfer'));
       transfer={mode:match[1],bytes:Number(match[2]),host:match[3]};
       resolve();
     }else resolve();
   });
 });
 const proof={version:pkg.version,previousVersion:previous,checkedAt:new Date().toISOString(),anonymous:true,productionFeed:true,olderVersionDiscoversRelease:true,releaseNotesAvailable:true,downloadSha512:manifest.sha512,currentVersionReportsLatest:true,isolatedDataAndCache:true,installationTriggered:false};
 if(!process.argv.includes('--check-only'))fs.writeFileSync(path.join(root,'docs',`updater-public-${pkg.version}-verification.json`),JSON.stringify({...proof,differential,automaticRoute:true,transfer},null,2)+'\n');
 console.log('PASS public updater verification from '+previous+' to '+pkg.version);
})().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(async()=>{if(child&&child.exitCode===null)child.kill();await new Promise(resolve=>setTimeout(resolve,400));const absolute=path.resolve(tmp);if(path.dirname(absolute)!==path.resolve(os.tmpdir())||!path.basename(absolute).startsWith('suira-workspace-'))throw Error('Unsafe cleanup');fs.rmSync(absolute,{recursive:true,force:true,maxRetries:4,retryDelay:300});});
