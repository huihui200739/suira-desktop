'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { connect } = require('./runtime-client');

module.exports = async function check({ page, port, sockets, until, wait, click, task }) {
  async function shot(target, name) {
    const directory = name.startsWith('detail-') ? process.env.SUIRA_DETAIL_SHOTS || process.env.SUIRA_STATION_SHOTS : process.env.SUIRA_STATION_SHOTS;
    if (!directory) return;
    await wait(450);
    const {data} = await target.send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(directory,name+'.png'),Buffer.from(data,'base64'));
  }
  async function checkBrandPosition() {
    const offset = await page.evaluate(`(() => {
      const bar = document.querySelector('.titlebar');
      const icon = bar.querySelector('.brand img').getBoundingClientRect();
      return icon.left - bar.getBoundingClientRect().left - parseFloat(getComputedStyle(bar).paddingLeft);
    })()`);
    assert.ok(Math.abs(offset) <= 1, 'Brand should align with the left titlebar inset');
  }
  async function windowFor(url) {
    const child = await until(() => connect(port, t => t.url.includes(url)), url);
    sockets.push(child.ws);
    return child;
  }
  await page.evaluate('window.suira.settings.update({theme:"light",themePreset:"mist"})');
  await until(() => page.evaluate('document.querySelectorAll("#station .tray").length === 3'), 'recent tasks');
  async function checkPaper(target, selector, white = false) {
    const styles = await target.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}), el => {
      const style = getComputedStyle(el);
      return [style.backgroundImage, style.backgroundColor];
    })`);
    assert.ok(styles.length > 0, selector);
    for (const [image, color] of styles) {
      assert.equal(image, 'none', selector);
      if (white) assert.equal(color, 'rgb(255, 255, 255)', selector);
    }
  }
  const checkDock = async () => {
    const pos = await page.evaluate(`(() => {
      const r=document.querySelector('.win-tabs').getBoundingClientRect();
      return [innerHeight-r.bottom, r.left+r.width/2-innerWidth/2, r.top-document.querySelector('.main-scroll').getBoundingClientRect().bottom];
    })()`);
    assert.ok(Math.abs(pos[0]-20)<2 && Math.abs(pos[1])<2 && pos[2]>=0, 'Bottom navigation has reserved space '+pos);
  };
  await checkDock();
  await shot(page,'home');
  if (process.env.SUIRA_TEST_APP_SHORTCUT) {
    await page.evaluate('window.suira.quick.show()');
    const panel = await windowFor('quickpanel.html');
    await until(()=>panel.evaluate('document.querySelector(".key-app-icon img")?.naturalWidth>0'), 'bound app icon');
    await shot(panel,'bound-app');
    await panel.evaluate('window.suira.quick.hide()');
  }
  for (const id of ['library','agents','shelf']) {
    await click('.win-tab[data-page="'+id+'"]');
    await until(()=>page.evaluate('document.querySelector("#page-'+id+'").classList.contains("is-active")'),id);
    await checkDock();
    if (id === 'library') {
      await click('#library-filters [data-filter=text]');
      await click('.collection-views [data-view=captures]');
      const heights = () => page.evaluate('Array.from(document.querySelectorAll(".library-card"),c=>c.offsetHeight)');
      await until(()=>page.evaluate('document.querySelectorAll(".library-card[data-kind=image]").length===2 && document.querySelectorAll(".library-card").length===2'), 'history excludes clipboard images');
      assert.ok(await page.evaluate('document.querySelector("#library-clear").hidden && document.querySelector("#library-filters").hidden'));
      assert.equal(new Set(await heights()).size,2,'Waterfall preserves different thumbnail ratios');
      await shot(page,'capture-history');
      const tileWidth=()=>page.evaluate('document.querySelector(".library-card").offsetWidth');
      const originalWidth=await tileWidth();
      await click('.gallery-size [data-size="1"]');
      assert.ok(await tileWidth()>originalWidth,'Larger history previews');
      await click('.gallery-size [data-size="0"]');
      assert.equal(await tileWidth(),originalWidth);
      assert.ok(await page.evaluate('!!document.querySelector(".shelf-card-actions > button[data-edit-image]")'),'Edit original without opening a menu');
      const preview = async () => {
        await click('.library-card .lib-media');
        await until(()=>page.evaluate('document.querySelector(".in-sheet img")?.naturalWidth > 0'), 'image preview');
        await wait(260);
      };
      await preview();
      assert.ok(await page.evaluate('!document.querySelector("#preview-trail,#content-trail") && document.querySelector(".in-sidebar").hidden'));
      await shot(page,'detail-view');
      const initial = await page.evaluate('state.previewId');
      await click('#preview-next');
      assert.notEqual(await page.evaluate('state.previewId'),initial);
      await page.send('Input.dispatchKeyEvent',{type:'keyDown',code:'ArrowLeft',key:'ArrowLeft'});
      await page.send('Input.dispatchKeyEvent',{type:'keyUp',code:'ArrowLeft',key:'ArrowLeft'});
      await until(()=>page.evaluate(`state.previewId===${JSON.stringify(initial)} && document.querySelector(".in-sheet img")?.naturalWidth>0`),'previous screenshot');
      await click('.in-plus');
      assert.ok(await page.evaluate('document.querySelector(".in-sheet img").width > document.querySelector(".in-viewport").clientWidth'));
      await click('.in-fit');
      await click('.in-add');
      assert.ok(await page.evaluate('document.querySelector(".in-viewport.is-placing") && document.querySelector(".in-composer").hidden'));
      const hover = async selector => {
        const pos = await page.evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
        await page.send('Input.dispatchMouseEvent', { type:'mouseMoved', ...pos });
      };
      const locate = (x,y) => page.evaluate(`(()=>{
        const r=document.querySelector('.in-sheet').getBoundingClientRect();
        return {x:r.left+r.width*${x},y:r.top+r.height*${y}};
      })()`);
      async function writeNote(text, count) {
        await page.send('Input.insertText',{text});
        await click('.in-save');
        await until(()=>page.evaluate(`document.querySelectorAll('.in-read').length===${count}`),'save note');
      }
      await click('.in-sheet');
      await click('.in-composer [data-intent=key]');
      await writeNote('留意这里的文字层级。',1);
      const start = await locate(.1,.12), end = await locate(.37,.36);
      for (const [type,position] of [['mousePressed',start],['mouseMoved',end],['mouseReleased',end]]) {
        await page.send('Input.dispatchMouseEvent',{type,...position,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
      }
      await click('.in-composer [data-intent=todo]');
      await page.send('Input.insertText',{text:'标题上方再留一点空白，让它和工具栏分开。'});
      await shot(page,'detail-writing');
      for (const type of ['keyDown','keyUp']) await page.send('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
      await until(()=>page.evaluate('document.querySelectorAll(".in-read").length===2'),'save region by keyboard');
      await click('#preview-close');
      await preview();
      await hover('.in-list .in-read:nth-child(2)');
      assert.ok(await page.evaluate('document.querySelector(".in-mark.is-area.is-linked") && !!document.querySelector(".in-link path").getAttribute("d")'));
      assert.ok(await page.evaluate('document.querySelector(".in-read:nth-child(2)").dataset.intent==="todo"'));
      await shot(page,'detail-linked');
      await click('.in-visibility');
      assert.ok(await page.evaluate('document.querySelector(".in-marks").hidden && !document.querySelector(".in-link path").hasAttribute("d")'));
      await click('.in-visibility');
      await click('#preview-pixels');
      assert.ok(await page.evaluate('document.querySelector("#preview-body").classList.contains("is-pixel-mode")'));
      await page.send('Emulation.setDeviceMetricsOverride',{width:760,height:620,deviceScaleFactor:1,mobile:false});
      await page.evaluate('window.suira.settings.update({theme:"dark"})');
      await wait(300);
      await hover('.in-list .in-read:nth-child(2)');
      assert.ok(await page.evaluate(`(()=>{
        const image=document.querySelector('.in-sheet img').getBoundingClientRect();
        const area=document.querySelector('.in-mark.is-area').getBoundingClientRect();
        const view=document.querySelector('.in-viewport').getBoundingClientRect();
        const tools=document.querySelector('.in-tools').getBoundingClientRect();
        return Math.abs(area.width/image.width-.27)<.01 && Math.abs((area.top-image.top)/image.height-.12)<.01 &&
          area.left>=view.left && area.top>=view.top && area.bottom<=view.bottom && view.bottom<=tools.top;
      })()`));
      await shot(page,'detail-dark');
      await page.evaluate('window.suira.settings.update({theme:"light"})');
      await click('#preview-pixels');
      await page.send('Emulation.setDeviceMetricsOverride',{width:1360,height:900,deviceScaleFactor:1,mobile:false});
      await wait(250);
      await hover('.in-mark button');
      assert.ok(await page.evaluate('document.querySelector(".in-list .in-read").classList.contains("is-linked")'));
      await click('.in-mark button');
      assert.ok(await page.evaluate('document.activeElement.matches(".in-composer textarea")'));
      await writeNote('对齐',2);
      assert.ok(await page.evaluate('document.querySelector(".in-text").textContent.endsWith("对齐")'));
      await click('.in-read');
      await click('.in-remove');
      await click('.in-remove.confirm');
      await until(()=>page.evaluate('document.querySelectorAll(".in-read").length===1'),'delete single note');
      await click('#preview-edit');
      const editor = await windowFor('mode=image-editor');
      await until(()=>editor.evaluate('document.body.classList.contains("editor-has-image")'),'edit original from detail');
      await until(()=>page.evaluate('!document.querySelector("#preview-edit").disabled'),'editor window loaded');
      await editor.evaluate('document.querySelector("[data-tool=pen]").click()');
      await shot(editor,'edit-from-history');
      await editor.send('Emulation.setDeviceMetricsOverride',{width:720,height:540,deviceScaleFactor:1,mobile:false});
      await wait(180);
      const toolbarFit=await editor.evaluate(`(() => {
        const bar=document.querySelector('.tool-capsule');
        return [innerWidth,bar.scrollWidth,bar.clientWidth,Boolean(document.querySelector('#tool-menu [data-tool=line]'))];
      })()`);
      assert.ok(toolbarFit[1]<=toolbarFit[2]+1 && toolbarFit[3], 'Keep copy visible while secondary tools move to More '+JSON.stringify(toolbarFit));
      await editor.evaluate('document.querySelector("#tool-more").click();true');
      await shot(editor,'editor-tools');
      await editor.evaluate('document.querySelector("#tool-menu [data-tool=line]").click();true');
      assert.ok(await editor.evaluate('state.tool==="line" && toolMenu.hidden'));
      await editor.evaluate('window.suira.imageEditor.window("close")').catch(()=>{});
      await click('#preview-close');
      await hover('.library-card .lib-media');
      assert.ok(await page.evaluate(`(() => {
        const badge = document.querySelector('.library-card .lib-noted');
        if (!badge) return false;
        const r=badge.getBoundingClientRect();
        return badge.contains(document.elementFromPoint(r.left+12,r.top+12));
      })()`),'History badge visible after saving an annotation');
      await shot(page,'history-quick');
      // A shallow text capture at 150% scaling must not leave a tall, empty viewer.
      await page.send('Emulation.setDeviceMetricsOverride',{width:1706,height:1035,deviceScaleFactor:1.5,mobile:false});
      await page.evaluate(`(() => {
        const canvas=document.createElement('canvas');
        canvas.width=903;canvas.height=259;
        const ctx=canvas.getContext('2d');
        ctx.fillStyle='white'; ctx.fillRect(0,0,903,259); ctx.fillStyle='#252833';
        ctx.font='600 25px "MiSans",sans-serif';
        ctx.fillText('周六的山间拍摄计划',36,48);
        ctx.font='22px "MiSans",sans-serif';
        ctx.fillText('清晨六点从北门出发，沿着溪流往上走。',36,111);
        ctx.fillText('日出后先拍林间的薄雾，等光线穿过枝叶，再拍一组逆光。',36,166);
        ctx.fillText('返程前核对器材，把当天的照片备份到移动硬盘。',36,221);
        return openPreview('wide',{item:{id:'wide',kind:'image',title:'屏幕截图',createdAt:Date.now(),thumbnail:canvas.toDataURL(),
          meta:{width:903,height:259},
          imageNotes:JSON.stringify([{x:.035,y:.3,w:.245,h:.18,text:'北门集合，提前十分钟到。'},
            {x:.297,y:.52,w:.375,h:.17,text:'这里要等太阳升到树梢上方。'}])}});
      })()`);
      await until(()=>page.evaluate('document.querySelector(".in-sheet img")?.naturalWidth===903 && document.querySelector(".preview-card").offsetHeight < 540'),'wide screenshot height');
      await wait(220);
      assert.ok(!await page.evaluate('document.querySelector("#global-toast").textContent.includes("ERR_FAILED")'));
      await shot(page,'detail-wide');
      await hover('.in-read:nth-child(2)');
      await shot(page,'detail-wide-focus');
      await click('#preview-close');
      await page.send('Emulation.setDeviceMetricsOverride',{width:1360,height:900,deviceScaleFactor:1,mobile:false});
      await click('.gallery-layout [data-arrange=grid]');
      assert.equal(new Set(await heights()).size,1,'Grid uses equal heights');
      await click('#library-select');
      await click('.library-card .collection-check');
      assert.equal(await page.evaluate('document.querySelectorAll(".library-card.chosen").length'),1);
      await page.evaluate('document.querySelectorAll(".collection-check")[1].dispatchEvent(new MouseEvent("click",{bubbles:true,shiftKey:true}))');
      assert.equal(await page.evaluate('document.querySelectorAll(".library-card.chosen").length'),2);
      await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
      await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
      assert.ok(await page.evaluate('document.querySelector("#collection-batch").hidden && !document.querySelector(".library-card.chosen")'));
      await click('.gallery-layout [data-arrange=flow]');
      await click('#dates-custom');
      assert.ok(await page.evaluate('document.querySelector("#dates-from").offsetWidth>0 && document.querySelector(".collection-strip").scrollWidth<=document.querySelector(".collection-strip").clientWidth'));
      await click('#dates-clear');
      await click('.collection-views [data-view=recent]');
      await until(()=>page.evaluate('document.querySelectorAll(".library-card[data-kind=image]").length===3 && !document.querySelector("#library-filters").hidden'),'all materials restored');
    }
  }
  await click('#station .glass-select-trigger');
  assert.ok(await page.evaluate('document.querySelector("[data-menu=task].glass-select-menu .glass-select-option[data-paint]").checkVisibility()'));
  await shot(page,'destination');
  await click('#station .glass-select-trigger');
  await checkPaper(page, '.titlebar, #page-shelf', true);
  await click('#open-settings-btn');
  const settings = await windowFor('tool=settings');
  await until(() => settings.evaluate('document.documentElement.classList.contains("settings-painted") && !document.hidden'), 'settings ready');
  await checkPaper(settings, '#page-settings', true);
  await checkPaper(settings, '.sw-top, #scene-tools, #startup-settings');
  assert.ok(await settings.evaluate(`(() => {
    const button = document.querySelector('#tour-replay');
    return button.offsetHeight > 0 && button.querySelector('svg').getBoundingClientRect().width <= 18 && button.offsetHeight <= 40;
  })()`), 'Compact onboarding action');
  await shot(settings,'settings');
  await until(()=>settings.evaluate('document.querySelectorAll("#settings-sections button").length>2'),'settings outline');
  await settings.evaluate('document.querySelectorAll("#settings-sections button")[1].click();true');
  await until(()=>settings.evaluate('document.querySelector("#settings-sections [aria-current]")?.textContent==="悬浮面板"'),'outline tracks current section');
  assert.equal(await settings.evaluate('document.querySelector(".main-scroll").scrollTop'),0);
  await settings.evaluate('document.querySelector("#settings-sections button").click();true');
  async function checkVoiceSelects(width,height,deviceScaleFactor){
    await settings.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor,mobile:false});
    await settings.evaluate("document.querySelector('[data-setting-tab=ai]').click();true");
    await until(()=>settings.evaluate('document.querySelector("#setting-voice-language + .glass-select").offsetHeight>0'),'voice settings');
    if(width<740) assert.equal(await settings.evaluate('document.querySelector("#settings-sections").offsetHeight'),0);
    // A deep search result must scroll the pane, never the entire settings window.
    assert.ok(await settings.evaluate(`(() => {
      document.getElementById('settings-find').click();
      const results = [...document.querySelectorAll('#settings-results button')];
      const names = results.map(button => button.querySelector('span').textContent);
      const index = names.indexOf('检测 Fn');
      if (index < 0 || names.includes('?') || !names.includes('全局听写键')) return false;
      results[index].click();
      return document.activeElement.id === 'voice-test-fn';
    })()`), 'Search names and focus for voice controls');
    assert.equal(await settings.evaluate('document.querySelector(".main-scroll").scrollTop'),0);
    await settings.evaluate('document.querySelector(".setting-help-inline:has([aria-label*=语音]) summary").click();true');
    await wait(150);
    assert.ok(await settings.evaluate(`(() => {
      const tip = document.querySelector('.setting-help-inline[open] p').getBoundingClientRect();
      const pane = document.querySelector('.settings-layout');
      return tip.width > 0 && tip.left >= pane.getBoundingClientRect().left && tip.right <= innerWidth &&
        tip.bottom <= innerHeight && pane.scrollWidth === pane.clientWidth;
    })()`),'Voice privacy help fits the settings pane');
    await shot(settings,'voice-help-'+width);
    await settings.evaluate('document.querySelector(".setting-help-inline[open] summary").click();true');
    await wait(300);
    const press=async({x,y})=>{
      for(const type of ['mousePressed','mouseReleased'])await settings.send('Input.dispatchMouseEvent',
        {type,x,y,button:'left',clickCount:1});
    };
    for(const [id,key] of [['setting-voice-language','voiceLanguage'],['setting-voice-mic','voiceMic']]){
      const measure=()=>settings.evaluate(`(()=>{
        const select=document.getElementById('${id}'), row=select.closest('label');
        const rect=row.getBoundingClientRect(), trigger=row.querySelector('.glass-select-trigger');
        const menu=document.getElementById(trigger.getAttribute('aria-controls'));
        const layout=document.querySelector('.settings-layout');
        const point=el=>{const r=el.getBoundingClientRect();return {x:r.left+14,y:r.top+r.height/2};};
        return {title:point(row.querySelector('b')),space:{x:rect.left+5,y:rect.top+rect.height/2},trigger:point(trigger),
          nav:document.querySelector('.sw-top').getBoundingClientRect().top,scroll:layout.scrollTop,
          value:select.value,expanded:!menu.hidden,focus:document.activeElement===trigger,
          other:menu.hidden?null:point(menu.querySelector('[aria-selected=false]'))};
      })()`);
      const before=await measure();
      for(const part of ['title','space','trigger']){
        await press(before[part]);
        await wait(150);
        const after=await measure();
        assert.equal(after.nav,before.nav,id+' keeps settings header in place');
        assert.equal(after.scroll,before.scroll,id+' keeps scrolled pane in place');
        assert.deepEqual(after.trigger,before.trigger);
        assert.ok(after.expanded&&after.focus,id+' opens via '+part);
        if(part==='title'){
          await shot(settings,id+'-'+width);
          for(const type of ['keyDown','keyUp'])await settings.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        }else{
          await press(after.other);
          await until(()=>settings.evaluate(`window.suira.settings.get().then(s=>s.${key}===document.getElementById('${id}').value)`),key+' saved');
          assert.notEqual((await measure()).value,after.value);
        }
        assert.equal((await measure()).expanded,false);
      }
      assert.equal((await measure()).value,before.value);
    }
    await settings.send('Emulation.clearDeviceMetricsOverride');
    console.log('PASS voice settings labels, row space, dropdown, Escape and save at',width,height,deviceScaleFactor);
  }
  await checkVoiceSelects(885,733,1.5);
  for (const category of ['ai','shortcuts','data','general']) {
    await settings.evaluate(`document.querySelector('[data-setting-tab="${category}"]').click();true`);
    await until(() => settings.evaluate(`document.querySelector('[data-setting-tab="${category}"]').ariaPressed === 'true'`), category);
    if (category !== 'general') await shot(settings,'settings-' + category);
  }
  await settings.send('Emulation.setDeviceMetricsOverride',{width:550,height:700,deviceScaleFactor:1,mobile:false});
  await shot(settings,'settings-small');
  assert.ok(await settings.evaluate(`(() => {
    const layout = document.querySelector('.settings-layout');
    const tabs = document.querySelector('.sw-tabs');
    return layout.scrollWidth <= layout.clientWidth &&
      tabs.getBoundingClientRect().right <= document.querySelector('.sw-close').getBoundingClientRect().left;
  })()`), 'Narrow settings content and tabs fit');
  await settings.send('Emulation.clearDeviceMetricsOverride');
  for (const mode of ['system','dark']) {
    await settings.evaluate(`document.querySelector('.mode-choices [data-mode="${mode}"]').click();true`);
    await until(()=>settings.evaluate(`window.suira.settings.get().then(s=>s.theme==='${mode}' &&
      document.querySelector('.mode-choices [aria-pressed=true]')?.dataset.mode===s.theme)`),'mode saved and selected: '+mode);
  }
  await until(() => settings.evaluate('getComputedStyle(document.getElementById("page-settings")).backgroundColor === "rgb(24, 25, 27)"'), 'settings dark paper');
  await shot(settings,'settings-dark');
  await checkVoiceSelects(550,700,1);
  await settings.evaluate('window.suira.settings.update({theme:"light"})');
  await until(() => settings.evaluate('getComputedStyle(document.getElementById("page-settings")).backgroundColor === "rgb(255, 255, 255)"'), 'settings light paper');
  await settings.evaluate('document.getElementById("settings-close-btn").click();true');
  await checkBrandPosition();
  await click('#station-input');
  const chooserKey = async (key, modifiers) => {
    for (const type of ['keyDown', 'keyUp']) {
      await page.send('Input.dispatchKeyEvent', {type, key, code:key, modifiers, windowsVirtualKeyCode:{Escape:27, ArrowDown:40, Enter:13}[key]});
    }
  };
  const chooserOpen = () => page.evaluate('!!document.querySelector("#station [role=combobox][aria-expanded=true]")');
  await chooserKey('ArrowDown', 1);
  assert.equal(await chooserOpen(), false);
  await chooserKey('ArrowDown', 2);
  await until(chooserOpen, 'Ctrl+Down opens the task chooser');
  await chooserKey('Escape', 0);
  assert.equal(await chooserOpen(), false);
  assert.ok(await page.evaluate('document.activeElement.id === "station-input"'), 'return to composing after closing the chooser');
  await chooserKey('ArrowDown', 2);
  await chooserKey('ArrowDown', 0);
  await chooserKey('Enter', 0);
  assert.ok(await page.evaluate('document.activeElement.id === "station-input" && document.querySelector("#station-target").selectedIndex === 1'));
  const bounds = await page.evaluate('document.querySelector(".station-line").getBoundingClientRect().toJSON()');
  assert.equal(await page.evaluate('document.querySelector(".station-line > svg") === null'), true);
  assert.ok(bounds.width <= 526 && bounds.height <= 56, JSON.stringify(bounds));
  const edit = '#station .tray[data-task="' + task.id + '"] + .folder-edit';
  await click(edit);
  await until(() => page.evaluate('document.querySelectorAll("#folder-stickers img").length === 30 && Array.from(document.querySelectorAll("#folder-stickers img")).every(img => img.naturalWidth > 0)'), 'sticker sheet');
  await click('#folder-tones [data-tone="mint"]');
  await click('#folder-stickers [data-sticker="photo"]');
  await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowDown',code:'ArrowDown'});
  await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowDown',code:'ArrowDown'});
  assert.ok(await page.evaluate('document.querySelector("#folder-stickers [data-sticker=rocket]").getAttribute("aria-pressed")==="true"'));
  await click('#folder-finishes [data-finish="glass"]');
  await checkPaper(page, '#folder-preview');
  await shot(page, 'decorate');
  await click('#folder-save');
  await until(() => page.evaluate('!!document.querySelector("#station [data-paint=mint] [data-finish=glass] img[src*=rocket]")'), 'styled folder');
  await page.evaluate('document.querySelector(' + JSON.stringify(edit) + ').previousElementSibling.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))');
  await click('#folder-bare');
  assert.equal(await page.evaluate('!!document.querySelector("#folder-preview .badge")'),false);
  await click('#folder-cancel');
  assert.ok(await page.evaluate('!!document.querySelector("#station [data-paint=mint] [data-finish=glass]")'));
  await shot(page,'custom');
  await click('#station-all');
  assert.ok(await page.evaluate('!!document.querySelector(".task-card[data-paint=mint] .file-pocket img[src*=rocket]")'));
  await checkDock();
  await shot(page,'manager');
  await click('.task-card[data-paint="mint"] .folder-edit');
  assert.ok(await page.evaluate('!!document.querySelector("#folder-preview[data-paint=mint] [data-finish=glass]")'));
  await click('#folder-cancel');
  await click('#station-return');
  await page.evaluate(`(() => {
    document.getElementById("station-target").value = "${task.id}";
    const el = document.getElementById("station-input");
    el.value="第一屏只放最近在做的几件事。"; el.dispatchEvent(new Event('input'));
  })()`);
  assert.ok(await page.evaluate('document.querySelector("#station .glass-select").dataset.paint === document.querySelector("#station-target").selectedOptions[0].dataset.paint'), 'Destination color follows the selected folder');
  await click('#station-send');
  await until(() => page.evaluate('!document.getElementById("station-input").value'),'collected');
  await click('#station [data-task="'+task.id+'"]');
  await until(() => page.evaluate('!!document.querySelector(".entry-kind.note")'),'note in task');

  await checkDock();
  assert.ok(await page.evaluate('!document.querySelector("#task-timeline, [data-row-action=paste]") && !document.getElementById("task-items").innerText.includes("已自动整理")'));
  for (const width of [1700, 940, 800, 1360]) {
    await page.send('Emulation.setDeviceMetricsOverride',{width,height:width < 1000 ? 680 : 900,deviceScaleFactor:1,mobile:false});
    await wait(130);
    await shot(page,'task-corners-'+width);
    const geometry = await page.evaluate(`(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const left = box('.reader-jumps'), right = box('.detail-foot-btns'), count = box('#task-content-count');
      const dock = box('.win-tabs'), frame = box('.reader-frame');
      const reachable = [...document.querySelectorAll('.detail-foot button:enabled,.win-tabs button')].every(button => {
        const r = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
      });
      return { reachable, inset:left.left, end:innerWidth-right.right, gap:right.left-count.right,
        clears:frame.bottom<=left.top+1 && frame.bottom<=right.top+1,
        aligned:Math.abs(left.top+left.height/2-dock.top-dock.height/2)<2 &&
          count.right<dock.left && right.left>dock.right,
        stacked:left.bottom<=dock.top && right.bottom<=dock.top };
    })()`);
    assert.ok(geometry.inset>=12 && geometry.inset<=30 && geometry.end>=12 && geometry.end<=30 &&
      geometry.reachable && geometry.gap>=0 && geometry.clears && (width>=900 ? geometry.aligned : geometry.stacked),
      'Task corners '+width+' '+JSON.stringify(geometry));
  }
  const row = '#task-items .shelf-row';
  const actionsOpacity = () => page.evaluate('getComputedStyle(document.querySelector("#task-items .shelf-row .entry-ops")).opacity');
  if (await page.evaluate('matchMedia("(hover:hover) and (pointer:fine)").matches')) {
    const away = () => page.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:15, y:80});
    await away();
    await until(async () => await actionsOpacity() === '0', 'idle actions hidden');
    const point = await page.evaluate('(() => {const r=document.querySelector("#task-items .shelf-row").getBoundingClientRect();return {x:r.left+20,y:r.top+20};})()');
    await page.send('Input.dispatchMouseEvent',{type:'mouseMoved', ...point});
    await until(async () => await actionsOpacity() === '1', 'hover reveals actions');
    await click(row);
    await away();
    await until(async () => await actionsOpacity() === '0', 'no persistent actions after click');
    assert.equal(await page.evaluate('getComputedStyle(document.querySelector("#task-items .shelf-row")).backgroundColor'), 'rgba(0, 0, 0, 0)');
  }
  await click('#task-more-toggle');
  await click('#task-decorate');
  await click('#folder-cancel');
  await click('[data-shelf-filter="note"]');
  await page.evaluate(`Array.from(document.querySelectorAll('.shelf-row')).find(r=>r.innerText.includes("第一屏")).querySelector('[data-row-action=write]').click();true`);
  const note = await windowFor('notes.html');
  await until(() => note.evaluate('document.querySelector(".tiptap")?.innerText.includes("第一屏")'),'note opened');
  await note.send('Emulation.setDeviceMetricsOverride',{width:820,height:580,deviceScaleFactor:1,mobile:false});
  assert.equal(await note.evaluate('window.NoteUI.toMarkdown({title:"灵感",text:"灵感"})'), '# 灵感');
  await note.evaluate(`(() => {
    const title = document.querySelector('#note-page-title');
    title.value = '任务首页的留白';
    title.dispatchEvent(new Event('input'));
    document.querySelector('#note-promote-md').click();
  })()`);
  await until(() => page.evaluate('Array.from(document.querySelectorAll(".shelf-row")).some(r => r.innerText.includes("任务首页的留白"))'), 'live note change');
  const md = await windowFor('tool=markdown');
  await until(() => md.evaluate('document.getElementById("md-editor")?.value.includes("第一屏")'),'promoted');
  await md.send('Emulation.setDeviceMetricsOverride',{width:1280,height:810,deviceScaleFactor:1,mobile:false});
  await until(() => note.evaluate('!!document.querySelector("#note-related")?.checkVisibility()'), 'linked document');
  assert.ok(await md.evaluate('document.querySelector("#md-source-note").checkVisibility()'));
  const documentId = await page.evaluate("window.suira.workspace.list('markdown').then(items => items.find(item => item.meta.sourceNoteIds?.length)?.id)");
  assert.ok(documentId);
  const related = await md.evaluate('window.suira.workspace.related(' + JSON.stringify(documentId) + ',false)');
  assert.equal(related.count,1);
  await checkPaper(note, '#note .note-page', true);
  await shot(note,'note');
  await shot(md,'markdown');
  await md.evaluate('document.getElementById("md-home").click();true');
  await until(() => md.evaluate('document.getElementById("welcome-open").checkVisibility()'),'md landing');
  await shot(md,'writing');
  await checkPaper(md, '#md-empty');
  await checkPaper(page, '#task-detail');
  await click('[data-shelf-filter="all"]');
  await shot(page,'task');
  await until(() => page.evaluate('!!document.querySelector(".entry-kind.markdown")'),'doc in task');
  await click('#station-link');
  await until(() => page.evaluate('!!document.querySelector("#station-matches button:disabled")'),'already linked note');
  const counts = () => page.evaluate('Array.from(document.querySelectorAll("#station-kinds small"),s=>Number(s.textContent))');
  const [notes, docs] = await counts();
  assert.ok(notes && docs);
  const visibleMatches = () => page.evaluate('document.querySelectorAll("#station-matches button").length');
  assert.equal(await visibleMatches(),notes);
  await shot(page,'link-notes');
  await click('#station-kinds button:last-child');
  assert.equal(await visibleMatches(),docs);
  await shot(page,'link-docs');
  await page.evaluate('const input=document.getElementById("station-find");input.value="第一屏";input.dispatchEvent(new Event("input"));true');
  await click('#station-kinds button:first-child');
  assert.equal(await page.evaluate('document.getElementById("station-find").value'),'第一屏');
  assert.equal(await visibleMatches(),(await counts())[0]);
  await click('#station-dismiss');
  await click('#shelf-select-toggle');
  await page.evaluate('document.querySelectorAll(".shelf-row-check").forEach(c=>c.click());true');
  await click('[data-batch-action="batch-compose"]');
  await until(() => md.evaluate('document.getElementById("md-editor").value.includes("产品体验打磨")'),'composed');
  await click('#shelf-back');
  await click('#station-all');
  await click('#station-return');
  await click('[data-page="library"]');
  await until(() => page.evaluate('document.querySelector("#page-library").classList.contains("is-active")'), 'library active');
  await checkPaper(page, '#page-library', true);
  await shot(page,'library');
  await click('#library-writing');
  await until(async () => (await counts()).reduce((a,b)=>a+b,0) >= 5,'library writing picker');
  assert.equal(await visibleMatches(),(await counts())[0]);
  await click('#station-dismiss');
  await click('[data-page="agents"]');
  await until(() => page.evaluate('document.querySelector("#page-agents").classList.contains("is-active")'), 'agents active');
  await checkPaper(page, '#page-agents', true);
  await shot(page,'agents');
  await click('[data-page="shelf"]');
  await page.evaluate('window.suira.settings.update({theme:"dark"})');
  await page.send('Emulation.setDeviceMetricsOverride',{width:800,height:600,deviceScaleFactor:1,mobile:false});
  await shot(page,'compact');
  await checkBrandPosition();
  assert.equal(await page.evaluate('document.getElementById("station").scrollWidth > innerWidth'),false);
  await click(edit);
  await click('#folder-tones [data-tone="lilac"]');
  await click('#folder-finishes [data-finish="stamp"]');
  await click('#folder-stickers [data-sticker="planet"]');
  await shot(page,'compact-style');
  assert.ok(await page.evaluate(`(() => {
    const box = document.getElementById('folder-style');
    return box.scrollWidth <= box.clientWidth && box.scrollHeight <= box.clientHeight;
  })()`),'compact controls fit');
  await click('#folder-reset');
  await click('#folder-save');
  await until(() => page.evaluate('!document.querySelector("#station [data-paint=mint]") && !document.getElementById("folder-style").open'), 'reset applied');
  const imageResult = await page.evaluate(`(async () => {
    const file = await new Promise(resolve => document.createElement('canvas').toBlob(resolve));
    const transfer = new DataTransfer();
    transfer.items.add(new File([file],'demo.png',{type:'image/png'}));
    const input = document.getElementById('station-file');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
    return true;
  })()`);
  assert.ok(imageResult);
  await until(() => page.evaluate('!document.getElementById("station-preview").hidden'),'image preview');
  await click('#station-send');
  await until(() => page.evaluate('window.suira.tasks.list().then(tasks => tasks.some(t => t.items.some(i => i.title === "任务图片" && i.kind === "image")))'),'image submission');
  const { imageId, destination } = await page.evaluate(`(async () => {
    const tasks = await window.suira.tasks.list();
    const photo = tasks.flatMap(t => t.items).find(i => i.title === '任务图片' && i.kind === 'image');
    return { imageId: photo.id, destination: tasks.find(t => !t.itemIds.includes(photo.id)).id };
  })()`);
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await page.send('Page.bringToFront');
  await until(() => page.evaluate('document.hasFocus()'), 'workbench focused for clipboard relay');
  await click('#station-input');
  await page.evaluate(`document.getElementById('station-target').value = ${JSON.stringify(destination)}`);
  await page.send('Input.insertText', { text: '保留这句说明' });
  await page.evaluate('window.suira.clipboardBar.show()');
  const bar = await windowFor('clipboardbar.html');
  const card = '.bar-card[data-id="' + imageId + '"]';
  await until(() => bar.evaluate(`document.querySelector('${card}')?.checkVisibility()`), 'history image');
  await until(() => bar.evaluate('document.hasFocus()'), 'clipboard bar focused');
  const copied = await bar.evaluate(`window.suira.returnTo.commit({itemId:"${imageId}", intent:"copy-only"})`);
  assert.ok(copied.copied && !copied.pasted);
  assert.ok(await page.evaluate('document.getElementById("station-preview").hidden'));
  const point = await bar.evaluate(`(() => {
    const box = document.querySelector('${card}').getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await bar.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
  await until(() => page.evaluate('document.querySelector("#station-preview:not([hidden]) img")?.naturalWidth > 0 && document.hasFocus()'), 'history image attached');
  assert.ok(await page.evaluate('document.activeElement.id === "station-input" && document.activeElement.value === "保留这句说明"'));
  const linked = () => page.evaluate(`window.suira.tasks.list().then(tasks => tasks.find(t => t.id === "${destination}").itemIds.includes("${imageId}"))`);
  assert.equal(await linked(), false, 'preview does not save before submission');
  await click('#station-send');
  await until(linked, 'history image linked by original ID');
  assert.ok(await page.evaluate('window.suira.tasks.list().then(tasks => tasks.find(t => t.id === "' + destination + '").items.some(i => i.id === "' + imageId + '" && i.caption === "保留这句说明"))'));
  const multi = await page.evaluate(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1200;
    const ctx = canvas.getContext('2d');
    const pixels = ctx.createImageData(1200,1200);
    for (let i=0; i<pixels.data.length; i+=65536) crypto.getRandomValues(pixels.data.subarray(i,i+65536));
    ctx.putImageData(pixels,0,0);
    const files = new DataTransfer();
    const large = await new Promise(resolve => canvas.toBlob(resolve));
    files.items.add(new File([large],'large.png',{type:'image/png'}));
    canvas.width = 42;
    const small = await new Promise(resolve => canvas.toBlob(resolve));
    files.items.add(new File([small],'small.png',{type:'image/png'}));
    const input = document.getElementById('station-input');
    input.focus();
    input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:files,bubbles:true,cancelable:true}));
    input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:files,bubbles:true,cancelable:true}));
    const previews = document.getElementById('station-preview');
    const count = previews.childElementCount;
    previews.lastChild.click();
    previews.lastChild.click();
    input.value = '共同说明 <测试>';
    input.dispatchEvent(new Event('input'));
    return large.size > 3145728 && count === 4 && previews.childElementCount === 2;
  })()`);
  assert.ok(multi);
  await click('#station-send');
  await until(() => page.evaluate('window.suira.tasks.list().then(tasks => tasks.some(t => t.items.filter(i => i.kind==="image" && i.caption==="共同说明 <测试>").length===2 && !t.items.some(i=>i.kind!=="image" && i.text==="共同说明 <测试>")))'), 'multi-image captions');
  const album = await page.evaluate('window.suira.tasks.list().then(tasks=>tasks.find(t=>t.items.some(i=>i.caption==="共同说明 <测试>")).id)');
  await click('#station .tray[data-task="' + album + '"]');
  await until(() => page.evaluate('Array.from(document.querySelectorAll("#task-items .entry-caption")).filter(p => p.textContent === "共同说明 <测试>" && p.closest(".shelf-row").querySelector(".entry-thumb-btn")).length === 2'), 'captions visible on the corresponding image rows');
  console.log('PASS multiple pasted images, removal, >3 MB and task-scoped captions');
  const invalid = await page.evaluate(`window.suira.tasks.collect({taskId:"${destination}", imageId:"missing", text:"保留草稿"})`);
  assert.equal(invalid.ok, false, 'reject a history image removed before submission');
  console.log('PASS station: clipboard history click returns focus, keeps caption and links original image on submit');
  console.log('PASS station: solid workspace, responsive settings, real task collection, note, Markdown promotion, linked draft and compact layout');
};
