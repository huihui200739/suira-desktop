'use strict';
// node tools/workbench-check.js --station --portal
// Capture current Electron windows, using only the disposable station profile.
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { connect } = require('./runtime-client');
const version = require('../package.json').version;
const shots = path.resolve(__dirname, '../pay-portal/public/shots');
const output = path.join(shots, version);

exports.write = function write(png, name, scheme) {
  fs.mkdirSync(output, {recursive:true});
  return sharp(png).webp({quality:93,effort:5}).toFile(path.join(output,name+'-'+scheme+'.webp'));
};

exports.seed = function seed(store, task) {
  const add = (target, input) => {
    const item = store.addItem({source:{type:'user'}, ...input});
    if (target) store.addItemToTask(target.id, item.id);
    return item.id;
  };
  const other = store.createTask('设计灵感');
  const book = store.createTask('阅读笔记');
  for (const [target, title, text] of [
    [book, '六月书单', '读完《江南三部曲》，整理水乡生活的细节。'],
    [other, '海报配色', '湖蓝、松绿、米白，留一点朱红给标题。'],
    [other, '参考资料', 'https://suira.me/'],
    [null, '集合时间', '周六 05:40，渡口见。'],
    [null, '片尾字幕', '风从江上来，吹散了一夜的雾。']
  ]) add(target, {kind:text.startsWith('https:')?'link':'text', title, text});
  const photo = add(null, {kind:'image', title:'江面晨雾',
    thumbnail:'data:image/webp;base64,'+fs.readFileSync(path.join(shots,'lake.webp')).toString('base64')});
  add(task, {kind:'text', title:'山野手记', text:'清晨六点一刻，第一艘船穿过薄雾。\n远山还没醒，江面上先有了光。',
    meta:{collectionPost:true, collectionAuthor:'山野手记', collectionUrl:'https://x.com/fieldnotes/status/1',collectionPhotos:[photo]}});
  store.createNote({text:'开场镜头\n保留两秒水声，再切到船尾的波纹。'}, {taskId:task.id});
  store.createNote({text:'转场思路\n从波纹过渡到窗棂上的光。'});
  store.createNote({text:'录音清单\n水声、橹声、远处的鸟鸣。'});
  add(task, {kind:'text', title:'取景路线', text:'从码头出发，沿江走到石桥，再到茶馆拍一组近景。'});
  add(task, {kind:'text', title:'随身器材', text:'相机、定焦镜头、三脚架、备用电池。'});
};

exports.capture = async function capture({page, port, sockets, until, wait, click, task}) {
  async function windowFor(url) {
    const child = await until(() => connect(port, t => t.url.includes(url)), url);
    sockets.push(child.ws);
    await until(() => child.evaluate('!!window.suira && document.readyState === "complete"'), url);
    return child;
  }
  const theme = value => page.evaluate('window.suira.settings.update('+JSON.stringify({theme:value,themePreset:'mist'})+')');
  async function pair(client, name, width, height) {
    if (width) await client.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1.5,mobile:false});
    await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:2,y:2});
    for (const scheme of ['light','dark']) {
      await theme(scheme);
      await client.evaluate('document.fonts.ready.then(()=>true)');
      await wait(1250);
      const {data} = await client.send('Page.captureScreenshot',{format:'png'});
      const info = await exports.write(Buffer.from(data,'base64'), name, scheme);
      console.log(name,scheme,info.width,info.height,info.size);
    }
    await theme('light');
    await wait(320);
  }
  await theme('light');
  const doc = { title:'江南短片 · 拍摄计划', text:'# 江南短片 · 拍摄计划\n\n> 第一艘船穿过薄雾，江面上先有了光。\n\n## 镜头顺序\n\n| 时间 | 地点 | 画面 |\n| --- | --- | --- |\n| 06:15 | 渡口 | 远山与小船 |\n| 07:00 | 石桥 | 晨光与倒影 |\n| 08:30 | 茶馆 | 热茶与窗影 |\n\n## 出发之前\n\n- [x] 确认日出时间\n- [x] 备份素材，清空存储卡\n- [ ] 试录环境音\n\n## 剪辑笔记\n\n开场留两秒水声，再切到船尾的波纹。'};
  await page.evaluate("window.suira.workspace.save('markdown',"+JSON.stringify(doc)+")");
  await page.evaluate("window.suira.collection.control('target',"+JSON.stringify(task.id)+")");
  await until(()=>page.evaluate('document.querySelectorAll("#station .tray").length===3'),'folders');
  await pair(page,'home',1160,740);
  await click('#station [data-task="'+task.id+'"]');
  await until(()=>page.evaluate('!!document.querySelector(".entry-kind.note")'),'task');
  await pair(page,'task',1536,920);
  await click('#station-link');
  await until(()=>page.evaluate('!!document.querySelector("#station-matches button")'),'notes');
  await pair(page,'link',1100,740);
  await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await wait(400);
  await click('.win-tab[data-page="library"]');
  await wait(700);
  await pair(page,'library',1280,800);
  await page.evaluate('window.suira.quick.show()');
  const panel = await windowFor('quickpanel.html');
  await until(()=>panel.evaluate('document.querySelectorAll(".key").length===38'),'keys');
  await pair(panel,'panel');
  await panel.evaluate('document.getElementById("toolbox").click();true');
  await pair(panel,'toolbox');
  await panel.evaluate('window.suira.quick.hide()');
  await page.evaluate('window.suira.clipboardBar.show()');
  const bar = await windowFor('clipboardbar.html');
  await pair(bar,'clipboard');
  await bar.evaluate('window.suira.clipboardBar.hide()');
  await page.evaluate('window.suira.workspace.open("markdown")');
  const md = await windowFor('tool=markdown');
  await until(()=>md.evaluate('!!document.querySelector(".md-recent-card")'),'document');
  await md.evaluate('document.querySelector(".md-recent-card").click();true');
  await until(()=>md.evaluate('!!document.querySelector("#md-preview h1")'),'preview');
  await md.evaluate('if(document.getElementById("md-split").dataset.view!=="split")document.querySelector("[data-md-view=split]").click();true');
  await pair(md,'markdown',1250,790);
  await click('#open-settings-btn');
  const settings = await windowFor('tool=settings');
  await settings.evaluate('document.querySelector("[data-setting-tab=ai]").click();true');
  await until(()=>settings.evaluate('document.getElementById("setting-voice-language").nextElementSibling.offsetHeight>0'),'voice');
  await settings.evaluate('document.getElementById("setting-voice-language").nextElementSibling.scrollIntoView({block:"center"});true');
  await pair(settings,'voice',1000,720);
  await page.evaluate('window.suira.collection.session('+JSON.stringify(task.id)+',10)');
  const strip = await windowFor('collection-bar.html');
  await until(()=>strip.evaluate('!!document.querySelector("#switch img")?.naturalWidth'),'task icon');
  await pair(strip,'session');
  await strip.evaluate('document.getElementById("switch").click();true');
  await pair(await windowFor('task-picker.html'),'picker');
};
