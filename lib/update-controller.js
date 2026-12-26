'use strict';
const {EventEmitter}=require('node:events');
const emptyTransfer = {transferred:0,total:0,bytesPerSecond:0,remainingSeconds:null};

// Use recent network progress, excluding local block copies and probe traffic.
class TransferMeter {
  constructor(){this.samples=[];}
  read(transferred,total,now=performance.now()){
    const points=this.samples;
    if ((this.total && this.total!==total) || transferred<points.at(-1)?.bytes) points.length=0;
    this.total=total;
    if (!points.length || now-points.at(-1).time>=250) points.push({time:now,bytes:transferred});
    while(points.length>1 && points[1].time<=now-4000) points.shift();
    const elapsed=now-points[0].time;
    const rate=elapsed>=400 ? Math.round((transferred-points[0].bytes)*1000/elapsed) : 0;
    return {transferred,total,bytesPerSecond:rate,
      remainingSeconds:rate>0 && transferred<total ? Math.ceil((total-transferred)/rate) : null};
  }
}
function updateNotes(info) {
  const raw = Array.isArray(info.releaseNotes)
    ? info.releaseNotes.find(entry => entry?.version === info.version)?.note : info.releaseNotes;
  if (typeof raw !== 'string') return '';
  return raw.slice(0, 16000).replace(/<(br|\/p|\/li|\/h\d)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ').replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/^#+\s*/gm, '').replace(/^- /gm, '• ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
}
class UpdateController extends EventEmitter{
  constructor({version,supported,factory,beforeInstall=async()=>{}}){super();this.factory=factory;this.beforeInstall=beforeInstall;this.supported=supported;this.state={phase:'idle',current:version,version:'',percent:0,message:''};}
  snapshot(){return {...this.state};}
  set(patch){
    if(patch.phase && patch.phase!=='downloading'){
      clearInterval(this.tick);
      this.tick=null;
      Object.assign(this.state,emptyTransfer,{host:'',mode:'',testing:false,switched:false});
    }
    Object.assign(this.state,patch);this.emit('state',this.snapshot());return this.snapshot();
  }
  route({host,mode,testing,switched,restart}){
    if(this.state.phase!=='downloading')return;
    const change={};
    if(testing!=null)change.testing=testing;
    if(host)change.host=host;
    if(switched)change.switched=true;
    if(mode)change.mode=mode;
    if(restart || (mode && mode!==this.state.mode)){
      this.meter=new TransferMeter();
      this.meter.read(0,0);
      Object.assign(change,emptyTransfer,{percent:0});
    }
    if(Object.keys(change).some(k=>this.state[k]!==change[k]))this.set(change);
  }
  progress(progress){
    if(this.state.phase!=='downloading')return;
    const total=Math.max(0,Number(progress.total)||0);
    const transferred=Math.min(total,Math.max(0,Number(progress.transferred)||0));
    const percent=Math.max(0,Math.min(100,Number(progress.percent)||0));
    const reading=this.meter.read(transferred,total);
    if(percent>=100){reading.bytesPerSecond=0;reading.remainingSeconds=null;}
    this.set({...reading,percent});
  }
  fail(error){const missing=/ERR_UPDATER_(NO_PUBLISHED_VERSIONS|LATEST_VERSION_NOT_FOUND|CHANNEL_FILE_NOT_FOUND)/.test(String(error?.code||error));return this.set({phase:'error',message:missing?'尚未发布可更新版本，请等待正式发布。':'更新失败，请检查网络后重试。',percent:0});}
  engine(){if(this.updater)return this.updater;const u=this.factory();this.updater=u;u.autoDownload=false;u.autoInstallOnAppQuit=false;u.allowDowngrade=false;u.allowPrerelease=false;
    u.on('update-available',info=>this.set({phase:'available',notes:updateNotes(info),version:String(info.version),message:'发现新版本，可下载后重启安装。'}));
    u.on('update-not-available',()=>this.set({phase:'current',message:'当前已是最新正式版本。'}));
    u.on('installer-route',state=>this.route(state));
    u.on('download-progress',progress=>this.progress(progress));
    u.on('update-downloaded',info=>this.set({phase:'ready',version:String(info.version),percent:100,message:'下载与校验完成，保存草稿后即可重启更新。'}));
    u.on('error',error=>this.fail(error));return u;
  }
  async check(){if(['checking','downloading','preparing','installing','ready'].includes(this.state.phase))return this.snapshot();if(!this.supported())return this.set({phase:'unsupported',message:'在线更新适用于 Windows 安装版；开发与便携模式请使用安装包。'});
    this.set({phase:'checking',message:'正在检查正式版本…',percent:0,notes:'',version:''});try{await this.engine().checkForUpdates();}catch(error){this.fail(error);}return this.snapshot();}
  async download(){
    if(this.state.phase!=='available')return this.snapshot();
    this.meter=new TransferMeter();
    this.set({...emptyTransfer,phase:'downloading',message:'正在连接更新服务器…',percent:0});
    this.tick=setInterval(()=>{
      const {transferred,total,percent}=this.state;
      if(total && percent<100)this.progress({transferred,total,percent});
    },1000);
    this.tick.unref();
    try{await this.engine().downloadUpdate();}catch(error){this.fail(error);}
    return this.snapshot();
  }
  async install(){
    if(this.state.phase!=='ready')return this.snapshot();
    this.set({phase:'preparing',calendarPending:false,message:'正在保存草稿并校验恢复点…'});
    try {
      await this.beforeInstall();
      if(this.state.phase!=='preparing')return this.snapshot();
      this.set({phase:'installing',message:'正在退出并安装更新…'});
      await this.engine().quitAndInstall(true,true);
    } catch(error) {
      const calendarPending=error?.code==='CALENDAR_DRAFT_PENDING';
      const message=this.state.phase==='installing'?'安装程序启动失败，已恢复当前会话。请稍后重试。':
        calendarPending||error?.code==='BACKUP_FAILED'?error.message:'草稿未能保存，已取消安装。请先保存文档后重试。';
      this.set({phase:'ready',calendarPending,message});
    }
    return this.snapshot();
  }
}
module.exports={UpdateController,TransferMeter};
