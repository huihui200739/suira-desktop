'use strict';
// Exercise the real renderer documents without a user profile, external translator or clipboard.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {openPageSession} = require('./cdp-browser');

function fixture() {
  const source = ['速记改版，新增待办筛选、搜索和快捷新建。','任务支持卡片与列表视图。','优化截图、OCR 和 Markdown 导航。','录屏支持光标跟随与点击缩放。','优化启动面板和 AI 看板。'];
  const translated = ['Quick notes redesign, with filters, search, and quick creation.', 'Tasks support card and list views.', 'Improved screenshots, OCR, and Markdown navigation.', 'Screen recording follows the pointer and zooms on click.', 'Improved the launcher and AI dashboard.'];
  window.example = mode => {
    const canvas = document.createElement('canvas');
    canvas.width = 700;
    canvas.height = 210;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0,0,700,210);
    ctx.fillStyle = 'black';
    ctx.textBaseline = 'top';
    ctx.font = '18px sans-serif';
    const boxes = source.map((text,i)=>{
      const y = 15 + 40*i;
      ctx.fillText(text,40,y);
      return {x:40/700,y:y/210,w:ctx.measureText(text).width/700,h:21/210,text,
        colors:{bgCss:'white', inkCss:'black'}};
    });
    return {mode,boxes,dataUrl:canvas.toDataURL(),text:source.join('\n'),targetLang:'en'};
  };
  window.suira = {
    ocrWindow:{onData(fn){window.showExample=fn;},copyText:async text=>{window.copied=text;return {ok:true};}},
    textTools:{initial:async()=>({mode:'convert'}),onInput(){},transform:async text=>({ok:true,text:text.trim()})},
    translate:{status:async()=>({configured:true}),run:async({text})=>({ok:true,text:!text.includes("⟪") ? "Sample translation" : translated.map((t,i)=>i===2?'《§３》 '+t:'⟪§'+(i+1)+'⟫ '+t).join(' ')})},
    actions:{list:async()=>['复制','翻译','追加到速记','加入任务'].map((label,i)=>({label,id:['output.copy','text.translate','note.append','task.add'][i]}))}
  };
}
const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
async function run(){
  const page=await openPageSession({width:980,height:640,deviceScaleFactor:1,colorScheme:'light'});
  const {send,evaluate}=page;
  const until=async expr=>{
    for(let i=0;i<80;i++){if(await evaluate(expr))return;await wait(50);}
    throw new Error('Timed out: '+expr);
  };
  const open=async name=>{
    const url=pathToFileURL(path.resolve(__dirname,'../src/'+name+'.html')).href;
    await send('Page.navigate',{url});
    await until('location.href.split("?")[0]==='+JSON.stringify(url)+' && document.readyState==="complete"');
  };
  const resize=async(width,height,dark=false)=>{
    await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:dark?'dark':'light'}]});
    await wait(200);
  };
  const capture=async name=>{
    if(!process.env.SUIRA_REVIEW_SHOTS)return;
    const dir=process.env.SUIRA_REVIEW_SHOTS;
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,name+'.png'),Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
  };
  const inspect=async()=>{
    const errors=await evaluate(`(() => {
      const errors=[];
      for(const el of document.querySelectorAll('button,summary,.ocr-lang-wrap,.ocr-right-head,.text-toolbar,.text-tool-split header,#quick-convert,.ocr-right-tools,.text-tool-foot,.live-text-box.is-translated')){
        if(!el.getClientRects().length||el.closest('[popover]'))continue;
        const r=el.getBoundingClientRect();
        if(r.right>innerWidth+1||r.bottom>innerHeight+1||r.left<-1||el.scrollWidth>el.clientWidth+2||el.scrollHeight>el.clientHeight+2)
          errors.push([el.id||el.className,el.scrollWidth,el.clientWidth,el.scrollHeight,el.clientHeight]);
      }
      for(const control of document.querySelectorAll('.ocr-tab,.ocr-lang-arrow,.ocr-pill-btn span,#quick-convert button')){
        if(!control.getClientRects().length)continue;
        const range=document.createRange();
        range.selectNodeContents(control);
        if(range.getClientRects().length>1)errors.push('wrapped label: '+control.textContent);
      }
      const patches=Array.from(document.querySelectorAll('.is-translated'),e=>e.getBoundingClientRect());
      if(patches.some((r,i)=>i&&r.top<patches[i-1].bottom-.1))errors.push('patch overlap');
      return errors;
    })()`);
    assert.deepEqual(errors,[]);
  };
  try{
    await send('Page.addScriptToEvaluateOnNewDocument',{source:'('+fixture.toString()+')()'});
    await open('ocr-window');
    await evaluate('showExample(example("translate"));true');
    await until('document.querySelectorAll(".live-text-box.is-translated").length===5');
    assert.ok(await evaluate('!document.querySelector("#ocr-edit-toggle").checkVisibility()'));
    assert.ok(await evaluate('document.querySelector("#ocr-win-editor").value.split("\\n")[2].startsWith("Improved screenshots")'));
    await evaluate('document.querySelector("#ocr-select-all").click();true');
    assert.ok(await evaluate('document.activeElement.id==="ocr-win-editor" && document.activeElement.selectionEnd===document.activeElement.value.length'));
    await evaluate('document.querySelector("#ocr-copy-all").click();true');
    assert.ok(await evaluate('window.copied===document.querySelector("#ocr-win-editor").value'));
    for (const [w,h,dark] of [[980,640,false],[680,420,false],[820,520,true]]){
      await resize(w,h,dark);await inspect();await capture('translation-'+w);
      assert.ok(await evaluate('document.querySelector("#ocr-select-all").getBoundingClientRect().top>=document.querySelector("#ocr-win-viewport").getBoundingClientRect().bottom'));
    }
    assert.ok(await evaluate('Array.from(document.querySelectorAll(".is-translated")).every(el=>!el.textContent.includes("…"))'));
    await evaluate('document.querySelector("[data-tab=bilingual]").click();true');
    await inspect();await capture('compare');
    await evaluate('document.querySelector("#ocr-view-mode").click();true');
    assert.equal(await evaluate('document.querySelectorAll(".live-text-box").length'),0);
    await evaluate('showExample(example("ocr"));true');
    await resize(980,640);await inspect();await capture('ocr');
    assert.ok(await evaluate('document.querySelector("#ocr-edit-toggle").checkVisibility()'));
    await resize(680,420);await inspect();
    await open('text-tools');
    await until('document.querySelector("#tool-content").dataset.ready==="false"');
    for (const [w,h] of [[960,680],[640,440]]){
      await resize(w,h);await inspect();await capture('convert-'+w);
    }
    await evaluate('let src=document.querySelector("#tool-source");src.value="  测试文字  ";src.dispatchEvent(new Event("input"));true');
    await until('document.querySelector("#tool-result").value==="测试文字"');
    await wait(250);await inspect();await capture('converted');
    await evaluate('document.querySelector(".text-source-menu").open=true;document.getElementById("tool-clear").click();true');
    await inspect();
    await evaluate('document.getElementById("tool-restore").click();true');
    await resize(960,680);
    await evaluate(`src.value='夏日旅行清单\\n相机和备用电池\\n遮阳帽与防晒霜\\n相机和备用电池';
      window.suira.textTools.transform=async text=>({ok:true,text:[...new Set(text.split('\\n'))].join('\\n')});
      document.querySelector('[data-op="lines.unique"]').click();true`);
    await until('document.getElementById("tool-result").value.includes("夏日旅行清单")');
    await wait(240);await inspect();await capture('convert-result');
    await evaluate('document.querySelector("#tab-translate").click();true');
    await resize(640,440,true);await inspect();await capture('text-translate');
    console.log('PASS OCR, translation and text tools at minimum and default sizes');
  }finally{await page.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1});
