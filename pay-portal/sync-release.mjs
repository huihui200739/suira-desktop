// Invoked by the website build after verifying the published installer bytes.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';

const read=file=>readFile(new URL(file,import.meta.url),'utf8');
const write=(file,data)=>writeFile(new URL(file,import.meta.url),data);
const escape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
export async function syncRelease({version,artifact,bytes,sha256,signature,published}) {
  assert.ok(published && /^\d+\.\d+\.\d+$/.test(version) && artifact==='Suira-'+version+'-x64.exe');
  const homepage=await read('public/index.html');
  const previous=homepage.match(/"softwareVersion":"([\d.]+)"/)?.[1];
  assert.ok(previous);
  const downloads=JSON.parse(await read('downloads.json'));
  if (downloads[version]) assert.equal(downloads[version],bytes,'Never replace an existing installer');
  downloads[version]=bytes;
  const host='https://download.suira.me/';
  const primary=host+'Suira-Setup.exe';
  const auto='href="/download/'+artifact+'" data-auto-download';
  const github='https://github.com/huihui200739/suira-updates/releases/download/v'+version+'/'+artifact;
  let log=await read('public/releases.html');
  if(!log.includes('<article id="v'+version+'">')){
    const prior=log.match(/      <article id="v[\d.]+">[\s\S]*?<\/article>/)?.[0];
    assert.ok(prior && prior.includes('id="v'+previous+'"'));
    const notes=(await read('../docs/distribution/'+version+'.md')).split(/\r?\n/)
      .filter(line=>line.startsWith('- ')).map(line=>'          <li>'+escape(line.slice(2))+'</li>');
    assert.ok(notes.length);
    const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
    const sign=signature==='valid'?'已通过 Windows 代码签名验证':'尚未进行 Windows 代码签名';
    notes.push('          <li>安装包 '+(bytes/1e6).toFixed(1)+' MB，'+sign+'。SHA-256 <code style="overflow-wrap:anywhere">'+sha256+'</code></li>');
    const entry=prior.replaceAll(previous,version)
      .replace(/<time [^>]+>[^<]+<\/time>/,'<time datetime="'+date+'">'+date+'</time>')
      .replace(/href="[^"]*Suira-[\d.]+-x64.exe"(?: data-auto-download)?/,auto)
      .replace(/<ol>[\s\S]*?<\/ol>/,()=>'<ol>\n'+notes.join('\n')+'\n        </ol>');
    log=log.replace(/        <a href="#v[\d.]+">v[\d.]+<\/a>/,row=>row.replaceAll(previous,version)+'\n'+row)
      .replace(prior,()=>entry+'\n'+prior.replace(' data-auto-download','').replace('下载最新版','下载此版本'));
  }
  assert.ok(log.includes(sha256));
  for(const file of ['index.html','feedback.html','feedback.js','privacy.html','download-fast.html']){
    const html=await read('public/'+file);
    // Screenshots are versioned independently. Keep both their URLs and capture labels intact.
    const next=html.replaceAll(previous,(match,offset)=>{
      if (html.slice(0,offset).endsWith('/shots/') || html.startsWith(' 实机截图',offset+match.length)) return match;
      return version;
    })
      .replace(/"downloadUrl":"[^"]+"/,'"downloadUrl":"'+primary+'"')
      .replace(/href="[^"]*" data-github-download/g,'href="'+github+'" data-github-download');
    if(html!==next) await write('public/'+file,next);
  }
  await write('public/releases.html',log);
  for(const file of ['index.html','feedback.html','privacy.html','releases.html']){
    const html=await read('public/'+file);
    const next=html.replace(/href="[^"]+" data-auto-download/g,auto);
    assert.ok(next.includes(auto),'Missing installer routing in '+file);
    if(next!==html)await write('public/'+file,next);
  }
  await write('downloads.json',JSON.stringify(downloads,null,2)+'\n');
}
