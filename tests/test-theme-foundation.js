'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),vm=require('node:vm');
const os=require('node:os');
const {violations,lint}=require('../tools/token-lint');
for(const value of ['#fff','#12345678','rgba(1,2,3,.5)','hsl(230 20% 40%)','color(display-p3 1 0 0)','white','aliceblue','var(--missing, blue)'])assert.ok(violations(`.x { color:${value}; }`,'fixture.css').length,value);
for(const source of ['#face { color:var(--ink); }','/* color:#fff */ .x{color:currentColor}','.x{color:color-mix(in srgb,var(--accent) 20%,transparent)}'])assert.equal(violations(source,'fixture.css').length,0,source);
assert.equal(violations(`const escape = '&#039;';`,'fixture.js').length,0);
assert.ok(violations('<div style="background:#fff">','fixture.html').length);
assert.ok(violations('<svg><path fill="#fff"/></svg>','fixture.html').length);
assert.equal(lint().length,0);
const lintFixture=fs.mkdtempSync(path.join(os.tmpdir(),'suira-token-lint-'));
try{
  fs.writeFileSync(path.join(lintFixture,'__fx_overlay-probe.js'),'const color = "#ffffff";');
  fs.writeFileSync(path.join(lintFixture,'authored.js'),'const color = "#ffffff";');
  assert.deepEqual(lint(lintFixture).map(error=>error.file),['authored.js']);
}finally{fs.rmSync(lintFixture,{recursive:true,force:true});}
const root=path.resolve(__dirname,'..'),source=require('../src/vendor/foundation-sources.json');
for(const [name,hash] of [['MiSansVF.ttf',source.misans.sha256],['MiSans-LICENSE.pdf',source.misans.licenseSha256]])assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'assets/fonts',name))).digest('hex'),hash);
const themeTool=require('../tools/theme-css'),themeSource=fs.readFileSync(path.join(root,'src/theme.css'),'utf8');
assert.ok(themeTool.isCurrent(themeSource),'Generated theme scales match the checked-in stylesheet');
const crlfThemeSource=themeSource.replace(/\r\n?/g,'\n').replace(/\n/g,'\r\n');
assert.ok(themeTool.isCurrent(crlfThemeSource),'Generated theme scales remain valid after Windows CRLF checkout');
const requested=new Set();for(const file of ['index.html','pin.html','workspace.js','app.js','overlay.html','image-editor.js','image-notes.js',
 'clipboard-preview.html','ocr-window.html','clipboardbar.html','quickpanel.html','quickpanel.js','panel-icons.js','recorder.html','text-tools.html','notes.html','toast-overlay.html','lan-share.html']){
 const text=fs.readFileSync(path.join(root,'src',file),'utf8');for(const match of text.matchAll(/data-icon="([^"]+)"|suiraIcons\.svg\('([^']+)'\)/g))requested.add(match[1]||match[2]);
}
let exported;const sandbox={window:{},document:{readyState:'loading',addEventListener(){}}};vm.runInNewContext(fs.readFileSync(path.join(root,'src/icons.js'),'utf8'),sandbox);exported=sandbox.window.suiraIcons;
assert.deepEqual([...requested].sort(),[...exported.names].sort(),'Icon bundle must include only used icons');
for(const name of Object.keys(source.fluent.icons))assert.ok(requested.has(name),name);
const stroke=themeSource.match(/--icon-stroke:\s*([\d.]+);/)[1];
for(const name of requested){
  const svg=exported.svg(name);
  assert.match(svg,/stroke-linejoin="round" stroke-linecap="round"/);
  assert.match(svg,/viewBox="0 0 24 24"/);
  assert.ok(svg.includes(`stroke-width="${stroke}"`),name);
  assert.match(svg,/aria-hidden="true"/);
}
const readUI = file => fs.readFileSync(path.join(root,'src',file),'utf8');
const iconButton = (file, attr, name) => {
  const button = readUI(file).match(new RegExp('<button [^>]*'+attr+'[^>]*>[\\s\\S]*?</button>'))?.[0];
  assert.ok(button?.includes('data-icon="'+name+'"'),file+' '+attr+' expected '+name);
};
for (const [id, name] of Object.entries({'zoom-in':'zoom_in','zoom-out':'zoom_out','opacity-down':'opacity_down','opacity-up':'opacity_up',collapse:'collapse'})) {
  iconButton('pin.html', 'id="'+id+'"', name);
  iconButton('pin.html', (id==='collapse'?'data-command':'data-adjust')+'="'+id+'"', name);
}
const controls=['zoom_in','zoom_out','collapse','opacity_down','opacity_up','subtract','copy','check','task_add','folder','source_select','reset','retry'];
assert.equal(new Set(controls.map(name=>exported.svg(name))).size, controls.length);
iconButton('overlay.html','data-action="copy"','copy');
for(const mode of ['ocr','translate']) iconButton('overlay.html','data-ocr-dock="copy-text" data-dock-only="'+mode+'"','copy');
iconButton('overlay.html','data-action="shelf"','task_add');
iconButton('overlay.html','id="ocr-result-retry"','retry');
iconButton('recorder.html','id="rec-refresh"','source_select');
for(const id of ['ocr-shelf-btn','ocr-trans-shelf-btn']) iconButton('ocr-window.html','id="'+id+'"','task_add');
for(const [file, ids] of Object.entries({
  'index.html':['ar-detail-close','modal-close','license-close','web-close','station-dismiss'],
  'quickpanel.html':['ocr-close','quick-table-close','translate-close','update-close','quicklink-cancel','license-close'],
  'ocr-window.html':['ocr-table-preview-close']
})){
  for(const id of ids){
    iconButton(file,'id="'+id+'"','dismiss');
    assert.match(readUI(file).match(new RegExp('<button [^>]*id="'+id+'"[^>]*>'))[0], /aria-label="[^"]+"/);
  }
}
for(const file of ['index.html','quickpanel.html','ocr-window.html','overlay.html','island.js','app.js','workspace.js','calendar-desk.js',
  'task-station.js','station.css','components/action-toast.js','components/live-text-layer.js']){
  assert.doesNotMatch(readUI(file),/>\s*[×↻↺]\s*<\/button>|['"](?:×|↻|↺)['"]/,file);
}
const exportedStyle=fs.readFileSync(path.join(root,'src/export.js'),'utf8');assert.ok(exportedStyle.includes('${exportedTheme}'),'Portable HTML must carry the computed palette');
console.log('PASS token lint rejection/acceptance, original font hashes, used-only rounded line icons and portable export palette');
