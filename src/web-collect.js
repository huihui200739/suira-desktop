'use strict';
(()=>{
  const browser=window.suira?.collection?.browser;
  const tool=document.documentElement.dataset.tool;
  if(!browser||(tool&&tool!=='settings'))return;
  const by=id=>document.getElementById(id);
  const guide=by('web-guide'),info=by('web-info');
  let timer,busy=false,help=false,feedback='',lastCode;
  function render({connected,code,extensionVersion,extensionError}){
    if(lastCode!==code){feedback='';lastCode=code;}
    const status=extensionError||(connected ? (extensionVersion ?
      '已授权 · 本机扩展文件 '+extensionVersion : '未找到原扩展目录，请打开「安装与修复」') : '');
    by('collect-pair-status').textContent=code?
      '在扩展内输入 '+code+' · 5 分钟内有效':status||'在扩展中输入配对码，授权后下次自动连接。';
    by('collect-stop').hidden=!connected&&!code;
    by('collect-pair').hidden=connected;
    by('collect-pair').textContent=code?'重新生成':'生成配对码';
    by('web-code').hidden=!code;
    by('web-code').textContent=code||'';
    by('web-pair').textContent=code?'重新生成':'生成配对码';
    by('web-stop').textContent=code?'取消配对':'断开授权';
    by('web-stop').hidden=!connected&&!code;
    by('web-help').hidden=!connected;
    by('web-help').textContent=help?'使用说明':'安装与修复';
    guide.querySelector('ol').hidden=connected&&!help;
    by('web-pair').closest('li').hidden=connected;
    guide.querySelector('.web-ready').hidden=!connected||help;
    info.textContent=feedback||(code?'配对码 5 分钟内有效，仅在随序扩展中输入':status||'支持电脑端 Chrome 和 Edge');
  }
  async function run(action='status'){
    if(busy)return;
    busy=true;
    clearTimeout(timer);
    let result;
    try{
      result=await browser(action);
      if(!result.ok)throw Error(result.error);
      if(action==='chrome'||action==='edge'){
        feedback='地址已复制，粘贴到浏览器地址栏并回车';
        result=await browser('status');
      }else if(action!=='status')feedback='';
      render(result);
    }catch(e){
      info.textContent=by('collect-pair-status').textContent=e.message||'连接不可用，请重试';
    }finally{
      busy=false;
      if(!document.hidden&&(guide.open||tool==='settings'&&result?.code))timer=setTimeout(()=>run(),2000);
    }
  }
  function show(){
    help=false;feedback='';
    guide.showModal();
    run();
  }
  by('web-guide-open').onclick=by('web-guide-settings').onclick=show;
  by('web-close').onclick=()=>guide.close();
  by('web-help').onclick=()=>{help=!help;feedback='';run();};
  for(const action of ['folder','pair','stop']){
    by('web-'+action).onclick=by('collect-'+action).onclick=()=>run(action);
  }
  guide.querySelectorAll('[data-browser]').forEach(b=>b.onclick=()=>run(b.dataset.browser));
  guide.onclose=()=>{clearTimeout(timer);if(tool==='settings')run();};
  document.addEventListener('visibilitychange',()=>{
    clearTimeout(timer);
    if(!document.hidden&&(guide.open||tool==='settings'))run();
  });
  if(tool==='settings')run();
})();
