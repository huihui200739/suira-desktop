'use strict';
// Exercise the actual offline document editor with disposable encrypted data.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const {connect,electronForTests}=require('./runtime-client'),{SuiraStore}=require('../lib/store'),{createWorkspace}=require('../lib/workspace');
const root=path.resolve(__dirname,'..'),version=require('../package.json').version,tmp=fs.mkdtempSync(path.join(os.tmpdir(),'suira-workspace-')),sockets=[];
const wait=ms=>new Promise(r=>setTimeout(r,ms));let child;
async function until(fn){let last;for(let i=0;i<160;i++){try{const v=await fn();if(v)return v;}catch(e){last=e;}await wait(80);}throw last||Error('Document editor did not become ready');}
const article='# 山间拍摄手记\n\n在山里把一个周末放慢。带上相机，也给想法留点空间。\n\n## 出发之前\n\n- [x] 检查相机与备用电池\n- [ ] 确认日落时间\n\n### 路线安排\n\n沿溪流向北，午后抵达观景台。\n\n#### 一个小提醒\n\n> 比赶路更重要的，是看见沿途的光。\n\n## 装备清单\n\n| 物品 | 数量 |\n| --- | --- |\n| 相机 | 1 |\n| 电池 | 2 |\n\n```js\n// # 代码里的假标题\nconst light = "golden hour";\n```\n\n收尾\n----\n\n把今天看到的颜色，留给明天的作品。\n';
(async()=>{
 const profile=path.join(tmp,'profile'),store=new SuiraStore(path.join(profile,'suira-data.json'));await store.updateSettings({recordClipboard:false,globalShortcutsEnabled:false,panelGuideSeen:true});
 store.data.settings.markdownFolders=['C:/笔记/摄影','C:/笔记/写作'];
 const libraryDocs = [
   ['山间路线', '北线沿溪流，南线经过观景台。', 'C:/笔记/摄影/山间路线.md'],
   ['日落备忘', '查看日落前后的光线。', 'C:/笔记/摄影/日落备忘.md'],
   ['取景笔记', '练习在画面中保留留白。', 'C:/笔记/写作/取景笔记.md'],
   ['相机设置', '山间拍摄前的相机参数。', ''],
   ['本周构思', '给周末的摄影计划留一点时间。', ''],
   ['拍摄备份', '为旅行照片准备存储卡。', '']
 ];
 for (const [index,[title,text,externalPath]] of libraryDocs.entries()) {
   store.addItem({ kind:'text', title, text, pinned:true, source:{type:'user'}, meta:{workspace:'markdown',externalPath,recentHidden:index===2} });
 }
 const workspace=createWorkspace(store),doc=workspace.save('markdown',{title:'山间拍摄手记',text:article});
 const localMarkdown='# 本地图像\n\n![照片](assets/photo.png)\n\n- [x] 已完成\n  - [ ] 子项\n\n- [ ] 待处理';
 const localPath=path.join(tmp,'本地图像.md');
 fs.writeFileSync(localPath,localMarkdown.replaceAll('\n','\r\n'));
 fs.mkdirSync(path.join(tmp,'assets'));
 fs.writeFileSync(path.join(tmp,'assets/photo.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxL0AAAAASUVORK5CYII=', 'base64'));
 const external=(await require('../lib/markdown-files').createMarkdownFiles(store,workspace).open(localPath)).item;
 external.updatedAt=1;
 const item=store.addItem({kind:'text',title:'出发前的三件小事',text:'检查电池\n整理路线\n预留时间',source:{type:'user'}}),task=store.createTask('周末拍摄');store.addItemToTask(task.id,item.id);await store.save();
 const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
 const entry=path.join(tmp,'app.js');fs.writeFileSync(entry,`const path=require('node:path');const {app,clipboard,globalShortcut,dialog}=require('electron');app.setPath('documents',${JSON.stringify(tmp)});app.setPath('userData',${JSON.stringify(profile)});app.getVersion=()=>${JSON.stringify(version)};clipboard.read=async()=>[];clipboard.readText=async()=>'';globalShortcut.register=()=>true;globalShortcut.unregister=()=>{};globalShortcut.unregisterAll=()=>{};dialog.showSaveDialog=async(_w,o)=>({canceled:false,filePath:path.join(${JSON.stringify(tmp)},path.basename(o.defaultPath))});require(${JSON.stringify(path.join(root,'main.js'))});`);
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;const log=fs.openSync(path.join(tmp,'app.log'),'w');child=spawn(electronForTests(),[entry,'--remote-debugging-port='+port],{cwd:root,env,windowsHide:true,stdio:['ignore',log,log]});fs.closeSync(log);
 const page=async suffix=>{const c=await until(()=>connect(port,t=>t.url.includes(suffix)));sockets.push(c.ws);await until(()=>c.evaluate('Boolean(window.WorkspaceUI)'));return c;};
 const main=await page('/index.html');
 const shot=async(c,name)=>{if(process.argv.includes('--no-shots'))return;const r=await c.send('Page.captureScreenshot',{format:'png'});const out=process.env.SUIRA_REVIEW_SHOTS;fs.writeFileSync(path.join(out||path.join(root,'docs/product'),out?`markdown-${name}.png`:`document-${version}-${name}.png`),Buffer.from(r.data,'base64'));};
 await main.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
 await until(()=>main.evaluate('Boolean(document.querySelector(".glass-scene") && document.querySelector("#task-list .task-row"))'));
 assert.equal(await main.evaluate('Boolean(document.querySelector(".titlebar-center,#show-quick,#title-capture"))'),false,'Shortcut hints are removed');
 assert.equal(await main.evaluate('getComputedStyle(document.querySelector(".glass-scene")).backgroundColor'),'rgb(255, 255, 255)','Workbench has the opaque Mist reading canvas');
 assert.equal(await main.evaluate('getComputedStyle(document.querySelector(".win-tabs")).backdropFilter'),'none','Workbench navigation is stable matte');
 await main.evaluate('window.suira.workspace.open("markdown")');
 const md=await page('tool=markdown');
 await until(()=>md.evaluate('Boolean(window.WorkspaceUI && document.querySelector(".md-recent-card"))'));
 assert.equal(await md.evaluate('document.getElementById("md-body").hidden && document.querySelector(".mia-library").offsetWidth===0 && document.querySelector(".mia-notes").offsetWidth===0'),true,'Home occupies the whole window');
 const checkHome = async () => {
   assert.equal(await md.evaluate('!document.querySelector(".md-window-tools #md-empty-notes") && !document.getElementById("md-start").checkVisibility() && !document.getElementById("md-format-bar").checkVisibility()'),true,'Home has no sidebar or editor controls');
   await md.evaluate('document.getElementById("md-empty-more").click();true');
   assert.ok(await md.evaluate('document.getElementById("md-empty-notes").checkVisibility() && !document.getElementById("md-save").checkVisibility()'),'Library remains reachable in the home menu');
   await md.evaluate('document.getElementById("md-empty-more").click();true');
 };
 await checkHome();
 await shot(md,'home');
 const checkMarkdownArt = async (selector, minSize) => {
   const marks = await md.evaluate(`(() => {
     const template = document.createElement('template');
     template.innerHTML = window.SuiraToolArt.render('markdown');
     const signature = node => node.outerHTML.replace(/(sa-[a-z]+-)\\d+/g, '$1');
     const reference = signature(template.content.firstElementChild);
     return [...document.querySelectorAll('${selector}')].map(host => {
       const art = host.querySelector('.suira-art[data-art-id="markdown"]');
       const svg = art?.querySelector('svg.art-svg');
       return Boolean(svg && signature(art) === reference && svg.getBoundingClientRect().width >= ${minSize} &&
         getComputedStyle(svg.querySelector('.art-base')).fill.startsWith('url(') && !host.classList.contains('suira-seal'));
     });
   })()`);
   assert.ok(marks.length && marks.every(Boolean),'Use the floating panel Markdown icon in '+selector);
 };
 await checkMarkdownArt('.tool-kind', 22);
 const checkLandingPalette = async () => {
   assert.ok(await md.evaluate(`(() => {
     const style = selector => getComputedStyle(document.querySelector(selector));
     const primary = style('#welcome-open');
     return !document.querySelector('.md-landing .suira-art') &&
       style('.md-landing').backgroundImage === 'none' &&
       primary.backgroundImage === 'none' && primary.boxShadow !== 'none' &&
       primary.backgroundColor === style('#md-folder-submit').backgroundColor &&
       primary.color === style('#md-folder-submit').color &&
       primary.backgroundColor !== primary.color && style('#welcome-new').backgroundColor !== primary.backgroundColor;
   })()`), 'Only the title bar carries the panel mark and the primary action matches the product palette');
   assert.ok(await md.evaluate(`(() => {
     const cards = [...document.querySelectorAll('#md-recent-cards .md-recent-card')];
     const brand = getComputedStyle(document.getElementById('welcome-open')).backgroundColor;
     return cards.length > 0 && cards.every(card => {
       const path = card.querySelector('.md-recent-file path');
       return path && getComputedStyle(path).stroke === brand;
     });
   })()`), 'Every recent document icon uses the primary action colour');
 };
 await checkLandingPalette();
 await until(()=>md.evaluate('Boolean(document.documentElement.dataset.mdBackdrop)'));
 const startMaterial = await md.evaluate('document.documentElement.dataset.mdBackdrop');
 await md.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-transparency',value:'reduce'}]});
 await until(()=>md.evaluate('getComputedStyle(document.querySelector("#md-empty")).backgroundColor==="rgb(255, 255, 255)"'));
 await shot(md,'home-solid');
 await md.evaluate('window.suira.settings.update({theme:"dark"})');
 await until(()=>md.evaluate('getComputedStyle(document.querySelector("#md-empty")).backgroundColor==="rgb(24, 25, 27)"'));
 await checkLandingPalette();
 await shot(md,'home-dark');
 await md.evaluate('window.suira.settings.update({theme:"light"})');
 await until(()=>md.evaluate('getComputedStyle(document.querySelector("#md-empty")).backgroundColor==="rgb(255, 255, 255)"'));
 await md.send('Emulation.setDeviceMetricsOverride',{width:480,height:760,deviceScaleFactor:1,mobile:false});
 assert.ok(await md.evaluate(`(() => {
   const home = document.getElementById('md-empty');
   const [first, second] = home.querySelectorAll('.md-recent-card');
   return home.scrollWidth <= home.clientWidth && second.offsetTop > first.offsetTop;
 })()`),'Recent documents reflow to one column in a narrow window');
 await shot(md,'home-compact');
 await md.send('Emulation.clearDeviceMetricsOverride');
 await md.send('Emulation.setEmulatedMedia',{features:[]});
 assert.ok(await md.evaluate('document.getElementById("welcome-open").offsetWidth && document.getElementById("welcome-new").offsetWidth'));
 await md.evaluate(`Array.from(document.querySelectorAll(".md-recent-card")).find(el=>el.querySelector('b').textContent==="山间拍摄手记").click();true`);
 await until(()=>md.evaluate('Boolean(document.querySelector("#md-preview h1"))'));
 await md.send('Emulation.setDeviceMetricsOverride',{width:1440,height:960,deviceScaleFactor:1,mobile:false});
 assert.ok(await md.evaluate('!document.documentElement.dataset.mdBackdrop && getComputedStyle(document.querySelector(".document-main")).backgroundColor==="rgb(255, 255, 255)"'),'Editing has an opaque reading surface');
 assert.ok(!(await md.evaluate('window.suira.material.preferences()')).nativeBlur,'Native blur stops while editing');
 const controller='window.WorkspaceUI.documentEditor';
 await md.send('Emulation.setFocusEmulationEnabled',{enabled:true});
 assert.equal(await md.evaluate('document.getElementById("md-split").dataset.view'),'edit');
 assert.equal(await md.evaluate('document.getElementById("md-list").hidden'),false,'Documents stay reachable while editing');
 assert.equal(await md.evaluate('document.querySelector("#md-list .is-active b").textContent'),'山间拍摄手记');
 const checkSource = async () => {
   assert.ok(await md.evaluate(`(() => {
     const ed = document.getElementById('md-editor');
     return !document.querySelector('#md-source-highlight') && getComputedStyle(ed).color === getComputedStyle(document.getElementById('md-title')).color;
   })()`),'A single visible textarea paints the source in the theme text colour');
 };
 await checkSource();
 await checkMarkdownArt('.tool-kind', 22);
 assert.equal(await md.evaluate('document.getElementById("md-editor").value'),article,'Source preserves every character');
 assert.equal(await md.evaluate('document.querySelector("#md-outline [aria-current=location]").dataset.heading'),'0','Opening a document starts at the first heading');
 const checkCaption = async () => {
   let reference;
   for(const id of ['maximize','close']){
     const [x,y] = await md.evaluate(`(()=>{const r=document.getElementById("${id}").getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
     await md.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
     await until(()=>md.evaluate(`document.getElementById("${id}").matches(":hover")`));
     const colors = await md.evaluate(`(() => {
       const button = document.getElementById("${id}");
       button.getAnimations().filter(a => a instanceof CSSTransition).forEach(a => a.finish());
       const style = getComputedStyle(button);
       return [style.backgroundColor,style.color];
     })()`);
     if(id==='maximize')reference=colors;
     else assert.deepEqual(colors,reference,'Close uses the same neutral hover as maximize');
   }
   await md.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:10,y:10});
 };
 const checkLayout = async (width, height, scale) => {
   await md.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:scale,mobile:false});
   await md.evaluate(`document.fonts.ready.then(() => Promise.all(document.getAnimations()
     .filter(a => a instanceof CSSTransition).map(a=>a.finished.catch(()=>{})))).then(()=>true)`);
   const geometry = await md.evaluate(`(() => {
     const rect = selector => document.querySelector(selector).getBoundingClientRect();
     const library = rect('.mia-library'), notes = rect('.mia-notes'), main = rect('.mia-main');
     const title = rect(document.getElementById('md-title').hidden ? '#md-rename' : '#md-title'), source = rect('#md-editor'), actions = rect('.mia-actions');
     return {library:library.toJSON(), notes:notes.toJSON(), main:main.toJSON(), title:title.toJSON(), source:source.toJSON(), actions:actions.toJSON(), pad:parseFloat(getComputedStyle(document.getElementById('md-editor')).paddingLeft), scroll:document.documentElement.scrollWidth, window:innerWidth, tools:[...document.querySelectorAll('.mia-actions button,#md-format-bar button')].filter(b=>b.checkVisibility()).map(b=>b.getBoundingClientRect().toJSON())};
   })()`);
   const {library,notes,main:paper,title,source,actions,pad,scroll,window:viewport,tools} = geometry;
   assert.ok(tools.length===(paper.width<=655 ? 23 : 29) && tools.every(r=>r.left>=paper.left && r.right<=paper.right && r.bottom<=source.top+1 && r.width>=22), 'Visible writing tools stay inside the header at '+width+'px '+JSON.stringify(geometry));
   assert.ok(library.width > 0 && Math.abs(library.right-notes.left)<1 && Math.abs(library.top-notes.top)<1 && Math.abs(library.bottom-notes.bottom)<1 && notes.width>0 && library.width<=290 && Math.abs(notes.right-paper.left)<1 && Math.abs(title.left-source.left-pad)<1 && (title.right <= actions.left || title.bottom <= actions.top) && actions.right <= paper.right && scroll <= viewport, `Three columns, writing alignment and quiet toolbar at ${width}px / ${scale}×: ${JSON.stringify(geometry)}`);
 };
 await checkLayout(1300,820,1);
 await checkCaption();
 await md.evaluate('document.getElementById("md-outline-toggle").click();true');
 await until(()=>md.evaluate('document.querySelector(".mia-notes").getBoundingClientRect().left < 4'));
 assert.ok(await md.evaluate('document.querySelector(".mia-library").inert && !document.querySelector(".mia-library").checkVisibility() && !document.querySelector(".mia-notes").inert && document.getElementById("md-outline").checkVisibility()'),'Outline fully replaces the library');
 await shot(md,'outline');
 await md.evaluate('document.getElementById("md-outline-toggle").click();true');
 assert.ok(await md.evaluate('document.querySelector(".mia-library").inert && document.querySelector(".mia-notes").inert && document.getElementById("md-outline").hidden && document.getElementById("md-panes").ariaPressed==="false"'),'Second outline click closes both panes');
 await md.evaluate('document.getElementById("md-outline-toggle").click();true');
 await md.evaluate('document.getElementById("md-sidebar-collapse").click();true');
 await until(()=>md.evaluate('document.querySelector(".mia-library").getBoundingClientRect().left >= 0 && document.activeElement.id==="md-search"'));
 await checkLayout(1300,820,1);
 await md.evaluate(`Array.from(document.querySelectorAll('.mia-location')).find(button=>button.querySelector('span').textContent==='摄影').click();true`);
 assert.deepEqual(await md.evaluate(`Array.from(document.querySelectorAll('#md-list b'), title=>title.textContent).sort()`),['山间路线','日落备忘']);
 await md.evaluate(`document.getElementById('md-search').value='溪流';document.getElementById('md-search').dispatchEvent(new Event('input'));true`);
 assert.equal(await md.evaluate(`document.querySelector('#md-list b').textContent`),'山间路线');
 assert.match(await md.evaluate(`document.querySelector('#md-list .md-excerpt').textContent`), /溪流/);
 const markdownShortcut = key => md.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'${key}',ctrlKey:true,shiftKey:true,bubbles:true,cancelable:true}))`);
 await markdownShortcut('F');
 assert.equal(await md.evaluate('document.getElementById("md-focus-toggle").getAttribute("aria-pressed")'),'true');
 await markdownShortcut('K');
 assert.equal(await md.evaluate('document.activeElement.id'),'md-search');
 await md.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));true`);
 assert.equal(await md.evaluate('document.querySelectorAll("#md-list b").length'),2);
 await md.evaluate(`document.getElementById('md-search').value='';document.querySelector('.mia-location').click();true`);
 assert.equal(await md.evaluate(`['minimize','maximize','close'].every((id,index,ids)=>{
   const r=document.getElementById(id).getBoundingClientRect();
   return r.width>=24 && r.left>innerWidth-180 && r.right<=innerWidth && (!index || document.getElementById(ids[index-1]).getBoundingClientRect().right<=r.left)
     && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')?.id===id;
 })`),true,'Windows caption buttons are reachable at top right');
 await md.evaluate('document.activeElement.blur();true');
 await shot(md,'source');
 await md.evaluate('document.getElementById("md-more").click();true');
 assert.ok(await md.evaluate('(()=>{const menu=document.getElementById("md-file-menu"),r=menu.getBoundingClientRect();return !menu.hidden&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&menu.querySelectorAll("kbd").length>=3})()'));
 await shot(md,'menu');
 const buttonPosition=()=>md.evaluate('(()=>{const r=document.getElementById("md-panes").getBoundingClientRect();return [r.x,r.y]})()');
 const openPosition=await buttonPosition();
 await md.evaluate('document.getElementById("md-more").click();document.getElementById("md-panes").click();true');
 await until(()=>md.evaluate('document.querySelector(".mia-main").getBoundingClientRect().x<3'));
 assert.ok(await md.evaluate('(()=>{const ed=document.getElementById("md-editor"),r=ed.getBoundingClientRect(),p=getComputedStyle(ed);return r.width>innerWidth-10&&parseFloat(p.paddingLeft)>100&&p.paddingLeft===p.paddingRight})()'));
 assert.deepEqual(await buttonPosition(),openPosition,'Folding the library keeps the toolbar anchored');
 await shot(md,'folded');
 await md.evaluate('document.querySelector("[data-md-view=preview]").click();true');
 await until(()=>md.evaluate('document.getElementById("md-preview").offsetWidth>0'));
 await md.evaluate('document.getElementById("md-preview").scrollTop=0;document.activeElement.blur();true');
 await wait(250);
 assert.deepEqual(await md.evaluate('["#md-preview pre","#md-preview .md-code-head","#md-preview th"].map(s=>getComputedStyle(document.querySelector(s)).backgroundColor)'), ['rgb(247, 248, 250)','rgb(241, 243, 246)','rgb(241, 243, 246)'], 'Code blocks and table headers use a neutral palette');
 await shot(md,'reading');
 await md.evaluate('document.querySelector("[data-md-view=edit]").click();true');
 await md.evaluate('document.getElementById("md-panes").click();true');
 for(const width of [480,560,680]) {
   await md.send('Emulation.setDeviceMetricsOverride',{width,height:640,deviceScaleFactor:1,mobile:false});
   await until(()=>md.evaluate('document.querySelector(".mia-notes").inert && document.querySelector(".mia-main").offsetWidth>innerWidth-8'));
   if(width===560) await shot(md,'narrow');
   await md.evaluate('document.getElementById("md-outline-toggle").click();true');
   assert.ok(await md.evaluate('document.getElementById("md-outline").offsetWidth>innerWidth-24 && !document.querySelector(".mia-library").checkVisibility() && !document.querySelector(".mia-main").checkVisibility()'), 'Only the outline occupies the narrow window');
   await md.evaluate(`document.querySelector('#md-outline [data-heading="5"]').click();true`);
   assert.ok(await md.evaluate('document.querySelector(".mia-notes").inert && document.getElementById("md-editor").scrollTop>0 && document.getElementById("md-outline-toggle").getAttribute("aria-expanded")==="false"'), 'Jump scrolls the restored narrow viewport');
   await md.evaluate('document.getElementById("md-outline-toggle").click();document.getElementById("md-sidebar-collapse").click();true');
   assert.ok(await md.evaluate('!document.querySelector(".mia-library").inert && document.activeElement.id==="md-search"'),'Returning to the list restores the folder column and search');
   await md.evaluate('document.getElementById("md-notes-back").click();document.getElementById("md-editor").scrollTop=0;true');
 }
 await checkLayout(700,640,1);
 await checkLayout(800,640,1.25);
 await shot(md,'source-compact');
 await checkLayout(1440,960,1);
 await md.evaluate(`document.querySelector('[data-document="${external.id}"]').click();true`);
 await until(()=>md.evaluate('document.getElementById("md-title").value === "本地图像"'));
 await until(()=>md.evaluate('document.getElementById("md-status").textContent==="本地文件 · 已同步"'));
 await md.evaluate('document.querySelector("[data-md-view=split]").click();true');
 await until(()=>md.evaluate('document.querySelector("#md-preview img")?.naturalWidth===1'));
 assert.ok(await md.evaluate('Array.from(document.querySelectorAll("#md-preview input[type=checkbox]")).every(b=>getComputedStyle(b.closest("li")).listStyleType==="none")'),'Task checkboxes replace bullet markers');
 assert.equal(await md.evaluate('document.querySelector("#md-preview li > p > input[type=checkbox]")?.nextSibling.textContent.trim()'),'已完成', await md.evaluate('document.querySelector("#md-preview").innerHTML'));
 assert.equal(await md.evaluate('document.querySelector("#md-preview li li > input[type=checkbox]")?.nextSibling.textContent.trim()'),'子项');
 assert.equal((await md.evaluate(`window.suira.workspace.export(${JSON.stringify(external.id)},'html')`)).ok,true);
 const exportedTasks = fs.readFileSync(path.join(tmp,'本地图像.html'),'utf8');
 assert.match(exportedTasks, /<li><p><input type="checkbox" disabled="" checked=""> 已完成<\/p>/);
 assert.doesNotMatch(exportedTasks, /<img|assets\/photo\.png/);
 const originalBytes=fs.readFileSync(localPath);
 await md.evaluate('document.getElementById("md-editor").value+="本地草稿";document.getElementById("md-editor").dispatchEvent(new Event("input"));window.WorkspaceUI.flush()');
 await md.evaluate(`document.querySelector('[data-document="${doc.id}"]').click();true`);
 await until(()=>md.evaluate('document.getElementById("md-title").value==="山间拍摄手记"'));
 await md.evaluate(`document.querySelector('[data-document="${external.id}"]').click();true`);
 await until(()=>md.evaluate('document.getElementById("md-status").textContent.includes("写回原文件")'));
 assert.deepEqual(fs.readFileSync(localPath),originalBytes,'Reopening a local draft never writes to the original');
 await md.evaluate(`document.querySelector('[data-document="${doc.id}"]').click();true`);
 await until(()=>md.evaluate('document.getElementById("md-title").value === "山间拍摄手记"'));
 assert.equal(await md.evaluate('document.querySelector("#md-preview img")===null'),true);
 await md.evaluate('document.querySelector("[data-md-view=edit]").click();true');
 await md.evaluate('document.getElementById("md-outline-toggle").click();true');
 await md.evaluate('document.querySelector("[data-md-view=write]").click();true');
 await until(()=>md.evaluate('Boolean(window.WorkspaceUI.documentEditor && document.querySelector("#md-rich h1"))'));
 assert.equal(await md.evaluate(`window.suira.workspace.list('markdown').then(a=>a.find(d=>d.id===${JSON.stringify(doc.id)}).text)`),article,'Opening visual mode must not rewrite Markdown');
 assert.equal(await md.evaluate('document.getElementById("md-list").hidden'),true,'Opened document shows its structure, not recent files');
 assert.equal(await md.evaluate('document.querySelectorAll("#md-outline [data-heading]").length'),6,'ATX, deep and setext headings appear; fenced code is excluded');
 assert.equal(await md.evaluate('getComputedStyle(document.querySelector(".document-main")).backgroundColor'),'rgb(255, 255, 255)','Mist uses a white reading surface');
 assert.equal(await md.evaluate('(()=>{const r=document.querySelector(".document-main").getBoundingClientRect(),h=document.querySelector(".titlebar").getBoundingClientRect();return Math.abs(r.right-(innerWidth-1))<=1&&Math.abs(r.bottom-(innerHeight-1))<=1&&Math.abs(r.top-h.bottom)<=1;})()'),true,'Reading surface aligns with the Windows title bar, bottom and right edge');
 assert.equal(await md.evaluate('document.getElementById("md-rich").clientHeight>400'),true,'Visual editing has a real scroll viewport');
 await md.evaluate('document.querySelector("#md-outline [data-fold]:not(:disabled)").click();true');assert.equal(await md.evaluate('document.querySelector(".md-toc-children").hidden'),true);await md.evaluate('document.querySelector("#md-outline [data-fold]:not(:disabled)").click();true');
 await md.evaluate('document.getElementById("md-sidebar-collapse").click();true');assert.equal(await md.evaluate('document.getElementById("md-list").hidden'),false,'Closing outline restores documents');await md.evaluate('document.getElementById("md-outline-toggle").click();true');

 const selectText=async needle=>md.evaluate(`(()=>{const find=(node,pos=0)=>{if(node.type==='text'){const i=node.text.indexOf(${JSON.stringify(needle)});if(i>=0)return {from:pos+i,to:pos+i+${needle.length}};}let at=pos+(node.type==='doc'?0:1);for(const child of node.content||[]){const hit=find(child,at);if(hit)return hit;const size=n=>n.type==='text'?n.text.length:(n.content?2+n.content.reduce((s,c)=>s+size(c),0):1);at+=size(child);}};const range=find(${controller}.getJSON());if(!range)throw Error('Selection not found');${controller}.focus();${controller}.setSelection(range.from,range.to);return range;})()`);
 await selectText('在山里把一个周末放慢');
 await until(()=>md.evaluate('Boolean(document.querySelector(".md-selection-tools:not([hidden])"))'));
 await md.evaluate('document.querySelector("#md-rich .md-write-content").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:innerWidth-4,clientY:innerHeight-4}));true');
 assert.equal(await md.evaluate('(()=>{const r=document.querySelector(".md-context-menu").getBoundingClientRect();return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight;})()'),true,'Right-click menu fits the viewport');
 await md.evaluate(`document.querySelector('[data-submenu="color"]').click();document.querySelector('[data-command="color"][data-value="#b93836"]').click();true`);
 await selectText('在山里把一个周末放慢');await md.evaluate(`${controller}.openMenu('size',document.querySelector('[data-document-menu=size]'));document.querySelector('[data-command=size][data-value="18px"]').click();true`);
 await selectText('在山里把一个周末放慢');await md.evaluate(`${controller}.apply('highlight','#fff0ad');true`);
 await md.evaluate('window.WorkspaceUI.flush()');
 const formatted=await md.evaluate('document.getElementById("md-editor").value');assert.ok(formatted.includes('color:#b93836')||formatted.includes('color:rgb(185, 56, 54)'),'Text color persists in Markdown');assert.ok(formatted.includes('18px'));assert.ok(formatted.includes('background-color:'));
 await md.evaluate('document.querySelector("[data-md-view=split]").click();true');await until(()=>md.evaluate('Boolean(document.querySelector("#md-preview span[style]"))'));
 assert.equal(await md.evaluate('getComputedStyle(document.querySelector("#md-preview span[style]")).fontSize'),'18px');
 await md.evaluate('document.querySelector("[data-md-view=write]").click();true');assert.equal(await md.evaluate('getComputedStyle(document.querySelector("#md-rich span[style]")).fontSize'),'18px','Formatting survives source/visual switching');
 await selectText('在山里把一个周末放慢');await md.evaluate(`${controller}.openMenu('main',document.querySelector('[data-document-menu=style]'));true`);
 await md.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});await md.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
 const focusEnd=async()=>{await md.evaluate(`(()=>{const size=n=>n.type==='text'?n.text.length:(n.content?2+n.content.reduce((s,c)=>s+size(c),0):1);const end=${controller}.getJSON().content.reduce((s,n)=>s+size(n),0)-1;${controller}.focus();${controller}.setSelection(end);return end;})()`);await until(()=>md.evaluate('Boolean(document.activeElement?.closest("#md-rich"))'));};
 await focusEnd();await md.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});await md.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});await md.send('Input.insertText',{text:'/table'});
 await until(()=>md.evaluate('Boolean(document.querySelector(".md-context-menu [data-command=table]"))'));await md.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter'});await md.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter'});assert.equal(await md.evaluate('document.querySelectorAll("#md-rich table").length'),2,'Slash insert creates a real table');
 await md.evaluate('window.WorkspaceUI.flush()');
 assert.ok((await md.evaluate('document.getElementById("md-editor").value')).includes('在山里把一个周末放慢'),'Table insertion must preserve earlier content');
 const result=await md.evaluate(`window.suira.workspace.export(${JSON.stringify(doc.id)},'html')`);assert.ok(result.ok);const exported=fs.readFileSync(path.join(tmp,'山间拍摄手记.html'),'utf8');assert.ok(/font-size:\s*18px/.test(exported),'Exported presentation: '+JSON.stringify(exported.match(/<span[^>]*>/g)));assert.ok(!exported.includes('<script'));
 const safe=await md.evaluate('window.SuiraMarkdown.safeHTML(\'<span style="color:#b93836;font-size:18px;position:fixed;background:url(https://invalid.test/x)" onmouseover="window.__unsafe=true">安全内容</span><script>window.__unsafe=true</script><img src=x onerror="window.__unsafe=true">\')');assert.ok(safe.includes('font-size:18px'));assert.ok(!/position:|url\(|onmouseover|onerror|<script|<img/.test(safe),'Paste/export keeps only safe presentation styles');
 const advanced='---\ntitle: 扩展文章\n---\n\n# 保留原文\n\n<!-- 私有批注 -->\n\n正文内容。';const added=await main.evaluate(`window.suira.workspace.save('markdown',{title:'扩展文章',text:${JSON.stringify(advanced)}})`);assert.ok(added.ok);
 await md.evaluate('document.getElementById("md-home").click();true');await until(()=>md.evaluate('!document.getElementById("md-empty").hidden'));await checkHome();
 await until(()=>md.evaluate(`document.documentElement.dataset.mdBackdrop==="${startMaterial}"`));
 await md.evaluate('document.getElementById("md-empty-more").click();document.getElementById("md-empty-notes").click();true');await until(()=>md.evaluate(`Boolean(document.querySelector('[data-document="${added.item.id}"]'))`));await md.evaluate(`document.querySelector('[data-document="${added.item.id}"]').click();true`);await until(()=>md.evaluate('document.getElementById("md-title").value==="扩展文章"'));assert.equal(await md.evaluate('document.getElementById("md-split").dataset.view'),'edit','Unsupported extensions retain the complete source');await md.evaluate('window.WorkspaceUI.flush()');assert.equal((await main.evaluate('window.suira.workspace.list("markdown")')).find(x=>x.id===added.item.id).text,advanced);
 await md.evaluate('document.getElementById("md-new").click();true');await until(()=>md.evaluate('document.getElementById("md-title").value==="未命名文档"'));const beforeUndo=await md.evaluate('document.getElementById("md-editor").value');await md.evaluate(`${controller}.apply('undo');true`);assert.equal(await md.evaluate('document.getElementById("md-editor").value'),beforeUndo,'Undo cannot restore another document or remove the initial imported document');
 await focusEnd();await md.send('Input.imeSetComposition',{text:'中文输入',selectionStart:4,selectionEnd:4});await md.send('Input.insertText',{text:'中文输入完成'});await until(()=>md.evaluate('document.getElementById("md-editor").value.includes("中文输入完成")'));await md.evaluate('window.WorkspaceUI.flush()');assert.equal(await md.evaluate('document.getElementById("md-title").value'),'未命名文档','Body composition leaves the document title unchanged');assert.equal((await main.evaluate('window.suira.workspace.list("markdown")')).find(d=>d.title==='未命名文档')?.text.includes('中文输入完成'),true,'Committed IME text is saved');
 await md.evaluate('document.getElementById("md-home").click();true');await until(()=>md.evaluate(`Boolean(document.querySelector('[data-document="${doc.id}"]'))`));await md.evaluate(`document.querySelector('[data-document="${doc.id}"]').click();true`);await until(()=>md.evaluate('Boolean(document.querySelector("#md-rich span[style]"))'));assert.equal(await md.evaluate('getComputedStyle(document.querySelector("#md-rich span[style]")).fontSize'),'18px','Reopening from saved Markdown restores formatted content');assert.equal(await md.evaluate('document.querySelectorAll("#md-rich table").length'),2,'Reopening retains inserted tables');
 await md.send('Emulation.setDeviceMetricsOverride',{width:900,height:700,deviceScaleFactor:1,mobile:false});assert.equal(await md.evaluate('document.documentElement.scrollWidth<=innerWidth && document.querySelector(".window-actions").getBoundingClientRect().right<=innerWidth'),true,'Compact window keeps its controls reachable');
 await md.evaluate('window.suira.settings.update({theme:"dark"})');await until(()=>md.evaluate('getComputedStyle(document.querySelector(".document-main")).backgroundColor==="rgb(33, 34, 37)"'),'Dark Mist keeps an opaque reading plane');
 await checkCaption();
 await checkMarkdownArt('.tool-kind', 22);
 await shot(md,'dark');
 // An isolated Documents directory exercises both the settings bridge and real filesystem writes.
 await main.evaluate('window.suira.settings.update({theme:"light",accentSource:"preset"})');
 await main.evaluate('document.getElementById("open-settings-btn").click();true');
 const appearance=await page('tool=settings');
 await until(()=>appearance.evaluate('document.readyState==="complete" && !!document.getElementById("theme-status").textContent'));
 const selectPreset=async (preset,bg,action)=>{
   await appearance.evaluate(`document.querySelector('#theme-presets [data-preset="${preset}"]').click();true`);
   await until(()=>appearance.evaluate(`document.querySelector('#theme-presets [data-preset="${preset}"]').getAttribute("aria-pressed")==="true"`));
   await until(()=>md.evaluate(`document.documentElement.dataset.theme==="${preset}" && getComputedStyle(document.querySelector(".document-main")).backgroundColor==="${bg}"`));
   await checkLandingPalette();
   assert.equal(await md.evaluate('getComputedStyle(document.querySelector("#welcome-open")).backgroundColor'),action);
   assert.equal(await appearance.evaluate(`getComputedStyle(document.querySelector('.theme-swatch[data-theme="${preset}"]'),"::after").backgroundColor`),action);
 };
 await selectPreset('xuan','rgb(253, 253, 251)','rgb(173, 66, 45)');
 await selectPreset('mist','rgb(255, 255, 255)','rgb(37, 99, 235)');
 await appearance.evaluate('window.close();true');
 await md.evaluate('document.getElementById("md-create-folder").click();document.getElementById("md-folder-name").value="写作手记";document.getElementById("md-folder-submit").click();true');
 await until(()=>md.evaluate('!document.getElementById("md-folder-dialog").open && !!document.querySelector(".md-folder-new")'),'New folder shows empty list');
 assert.ok(await md.evaluate('document.querySelector(".mia-location[aria-current=true]").textContent.includes("写作手记")'));
 await md.evaluate('document.querySelector(".md-folder-new").click();true');
 const newPath=path.join(tmp,'随序','Markdown','写作手记','未命名文档.md');
 await until(()=>fs.existsSync(newPath),'Creating a document writes to the selected local folder');
 await until(()=>md.evaluate('!document.getElementById("md-body").hidden && document.querySelectorAll(".document-row").length===1'));
 assert.equal(fs.readFileSync(newPath,'utf8'),'# 未命名文档\n\n');
 await md.evaluate('document.querySelector(".mia-location[aria-current=true]").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}));true');
 assert.ok(await md.evaluate('document.getElementById("md-folder-remove").checkVisibility()'));
 await md.evaluate('document.getElementById("md-folder-remove").click();true');
 await until(()=>md.evaluate('!Array.from(document.querySelectorAll(".mia-location")).some(el=>el.textContent.includes("写作手记"))'));
 assert.ok(fs.existsSync(newPath),'Unmount keeps the local document');
 assert.ok(await md.evaluate('window.suira.workspace.folders().then(dirs=>dirs.every(d=>!d.includes("写作手记")))'));
 const proof={version,isolatedEncryptedData:true,openingPreservesSource:true,defaultSourceEditor:true,mistAndXuan:true,localFolderCreation:true,collapsibleOutline:true,deepAndSetextHeadings:true,codeHeadingsExcluded:true,selectionToolbar:true,rightClickMenu:true,viewportClamping:true,colorSizeHighlightPersist:true,visualSourceRoundtrip:true,reopenedFormattingPreserved:true,slashTableInsertion:true,safeHtmlExport:true,unsafeStylesRemoved:true,advancedSourcePreserved:true,perDocumentUndo:true,chineseCompositionSaved:true,compactWindow:true,opaqueDarkReadingPlane:true,matteWorkbench:true,topShortcutHintsRemoved:true};if (!process.env.SUIRA_REVIEW_SHOTS && !process.argv.includes('--no-shots')) fs.writeFileSync(path.join(root,'docs',`document-editor-${version}.json`),JSON.stringify(proof,null,2)+'\n');console.log('PASS actual document editor and workbench',JSON.stringify(proof));
})().catch(error=>{console.error(error);if(fs.existsSync(path.join(tmp,'app.log')))console.error(fs.readFileSync(path.join(tmp,'app.log'),'utf8').slice(-1800));process.exitCode=1;}).finally(async()=>{sockets.forEach(s=>s.close());if(child&&child.exitCode===null){const done=new Promise(r=>child.once('exit',r));child.kill();await done;}await wait(300);if(path.dirname(path.resolve(tmp))!==path.resolve(os.tmpdir()))throw Error('Unsafe cleanup');fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:200});});
