'use strict';
(()=>{
  const browser=window.suira?.collection?.browser;
  const tool=document.documentElement.dataset.tool;
  if(!browser||(tool&&tool!=='settings'))return;
  const by=id=>document.getElementById(id);
  const guide=by('web-guide'),info=by('web-info');
  let timer,busy=false,help=false,feedback='',lastCode;
  function render({connected,code}){
    if(lastCode!==code){feedback='';lastCode=code;}
    by('collect-pair-status').textContent=connected?'已授权本机浏览器，下次自动连接。':code?
      '在扩展内输入 '+code+' · 5 分钟内有效':'在扩展中输入配对码，授权后下次自动连接。';
    by('collect-stop').hidden=!connected&&!code;
    by('collect-pair').hidden=connected;
    by('collect-pair').textContent=code?'重新生成':'生成配对码';
    by('web-code').hidden=!code;
    by('web-code').textContent=code||'';
    by('web-pair').textContent=code?'重新生成':'生成配对码';
    by('web-stop').textContent=code?'取消配对':'断开授权';
    by('web-stop').hidden=!connected&&!code;
    by('web-help').hidden=!connected;
    by('web-help').textContent=help?'使用说明':'更新扩展';
    guide.querySelector('ol').hidden=connected&&!help;
    by('web-pair').closest('li').hidden=connected;
    guide.querySelector('.web-ready').hidden=!connected||help;
    info.textContent=feedback||(connected?'已授权 · 下次自动连接':code?'配对码 5 分钟内有效，仅在随序扩展中输入':'支持电脑端 Chrome 和 Edge');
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
