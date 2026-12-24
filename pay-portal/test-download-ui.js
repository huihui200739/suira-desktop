'use strict';
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {createAppServer}=require('./server');
const {openPageSession}=require('../tools/cdp-browser');

async function test(){
  const data=Buffer.from('MZ1234567890123');
  const sha=b=>createHash('sha256').update(b).digest('hex').toUpperCase();
  const blocks=[0,4,8,12].map(i=>data.subarray(i,i+4));
  const meta={version:'0.0.0',artifact:'Suira-0.0.0-x64.exe',bytes:data.length,
    blockSize:4,sha256:sha(data),blocks:blocks.map(sha)};
  const counts=[0,0,0,0];
  let stalled=true;
  const server=createAppServer();
  const [serve]=server.listeners('request');
  server.removeListener('request',serve);
  server.on('request',(req,res)=>{
    if(req.url==='/installer.json') return res.end(JSON.stringify(meta));
    if(req.url==='/download/'+meta.artifact){
      assert.equal(req.headers.range,'bytes=0-3');
      counts[0]++;
      res.writeHead(206,{'Content-Range':'bytes 0-3/'+data.length});
      return res.end(blocks[0]);
    }
    if(!req.url.startsWith('/_installer/')) return serve(req,res);
    const i=meta.blocks.indexOf(req.url.slice('/_installer/'.length,-4));
    counts[i]++;
    if(i===3 && stalled) return;
    if(i===2 && counts[i]===1) return res.end('oops');
    res.end(blocks[i]);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try {
    browser=await openPageSession({width:390,height:844,deviceScaleFactor:1});
    const {send}=browser;
    const evaluate=async expression=>{
      const {result,exceptionDetails}=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if(exceptionDetails) throw Error(exceptionDetails.exception.description);
      return result.value;
    };
    const until=async exp=>{
      for(let i=0;i<150;i++){
        if(await evaluate(exp)) return;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      throw Error(exp);
    };
    await send('Page.addScriptToEvaluateOnNewDocument',{source:`
      HTMLAnchorElement.prototype.click=async function(){
        window.saved=[this.download,await (await fetch(this.href)).text()];
      };
    `});
    await send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/download-fast.html#start'});
    await until("document.querySelector('#action') && document.querySelector('#action').textContent==='暂停'");
    await until("caches.open('suira-installer-v1').then(async c=>(await c.keys()).length===3)");
    await evaluate("document.querySelector('#action').click()");
    await until("document.querySelector('#action').textContent==='继续下载'");
    assert.equal(await evaluate('!!window.saved'),false);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
    stalled=false;
    await send('Page.reload',{ignoreCache:true});
    await until('!!window.saved');
    assert.deepEqual(await evaluate('window.saved'),[meta.artifact,data.toString()]);
    assert.deepEqual(counts,[1,1,2,2]);
    console.log('PASS accelerated download, corrupt block retry, pause, reload resume, final data, mobile layout');
  } finally {
    if(browser) await browser.close();
    server.close();
    server.closeAllConnections();
  }
}
test().catch(e=>{console.error(e);process.exitCode=1;});
