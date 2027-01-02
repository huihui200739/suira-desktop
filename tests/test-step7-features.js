'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { PNG } = require('pngjs');
const { packFilesToZip, stitchPngsVertically, summarizeBundleToNote } = require('../lib/island-bundle');
const { detectVoiceCommand, runVoiceAction } = require('../lib/voice-action');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed += 1;
  console.log('  PASS ', name);
}

function makePng(filePath, w, h, rgb) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = rgb[0];
    png.data[i + 1] = rgb[1];
    png.data[i + 2] = rgb[2];
    png.data[i + 3] = 255;
  }
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-step7-'));
  try {
    console.log('\n== 浮引岛多模态 Context Bundle ==');
    await t('竖向拼接多张 PNG 为一张长图并保持正确尺寸', async () => {
      const a = path.join(tmpDir, 'a.png');
      const b = path.join(tmpDir, 'b.png');
      const out = path.join(tmpDir, 'stitched.png');
      makePng(a, 60, 40, [200, 60, 60]);
      makePng(b, 80, 50, [60, 120, 220]);
      const res = await stitchPngsVertically([a, b], out, { gap: 10, padding: 10 });
      assert.equal(res.ok, true);
      assert.equal(res.width, 100);
      assert.equal(res.height, 120);
      assert.ok(fs.existsSync(out));
    });

    await t('将多个暂存文件安全打包为 ZIP 压缩包', async () => {
      const f1 = path.join(tmpDir, 'note 1.txt');
      const f2 = path.join(tmpDir, '中文文件.txt');
      fs.writeFileSync(f1, 'hello', 'utf8');
      fs.writeFileSync(f2, 'world', 'utf8');
      const zipPath = path.join(tmpDir, 'bundle.zip');
      const res = await packFilesToZip([f1, f2], zipPath);
      assert.equal(res.ok, true);
      assert.equal(res.count, 2);
      assert.ok(fs.statSync(zipPath).size > 20);
    });

    await t('生成结构化速记汇总清单', () => {
      const text = summarizeBundleToNote([
        { name: 'report.pdf', kind: 'doc', path: 'C:\\report.pdf' },
        { name: 'shot.png', kind: 'image', path: 'C:\\shot.png' }
      ], new Date(2026, 11, 1, 19, 0, 0));
      assert.match(text, /共 2 项/);
      assert.match(text, /report\.pdf/);
      assert.match(text, /shot\.png/);
    });

    console.log('\n== Voice-to-Action 语音指令联动 ==');
    await t('严格区分普通听写与明确语音动作指令（防止误读剪贴板）', () => {
      assert.equal(detectVoiceCommand('今天下午两点开会').isCommand, false);
      assert.equal(detectVoiceCommand('翻译工作今天结束').isCommand, false, '普通句子包含翻译不得误触指令');
      assert.equal(detectVoiceCommand('总结一下今天的收获').isCommand, false, '普通句子不得误触');
      assert.equal(detectVoiceCommand('把这段翻译成英文').mode, 'translate');
      assert.equal(detectVoiceCommand('把这段翻译成法语').mode, 'translate');
      assert.equal(detectVoiceCommand('帮我总结一下这段').mode, 'summarize');
      assert.equal(detectVoiceCommand('把这段改得更正式一点').mode, 'rewrite');
    });

    await t('语音指令命中时正确映射目标语种并调用翻译或 AI', async () => {
      const tr = await runVoiceAction({
        transcript: '把这段翻译成法语',
        contextText: '随手工作台',
        runTranslate: async (txt, lang) => ({ text: `[${lang}] ${txt}` })
      });
      assert.equal(tr.handled, true);
      assert.equal(tr.text, '[fr] 随手工作台');

      const trFail = await runVoiceAction({
        transcript: '把这段翻译成英文',
        contextText: '随手工作台',
        runTranslate: async () => ({ ok: false, error: '额度不足' }),
        runAi: async () => { throw new Error('翻译失败绝不能回落到 AI 改写'); }
      });
      assert.equal(trFail.handled, true);
      assert.equal(trFail.ok, false);
      assert.match(trFail.error, /额度不足/);

      const ai = await runVoiceAction({
        transcript: '帮我润色一下这段',
        contextText: '这东西挺好用',
        runAi: async (mode, input) => ({ text: `${mode}: 优化完成 (${input.length})` })
      });
      assert.equal(ai.handled, true);
      assert.match(ai.text, /^rewrite:/);
    });

    console.log('\n== Mini Screen Studio GIF 编码与 WebCal 远程订阅 ==');
    await t('纯 JS GIF89a 编码器与 Worker 异步编码输出有效动图、校验规范 Base64 与各视频容器头', async () => {
      const { encodeGif, encodeGifAsync, validateGifFrames, computeGifFrameLimit, validateRecordingBuffer } = require('../lib/recorder-export');
      const w = 32, h = 24;
      const frame1 = Buffer.alloc(w * h * 4, 200);
      const frame2 = Buffer.alloc(w * h * 4, 80);
      const gif = encodeGif({ width: w, height: h, frames: [frame1, frame2], delayCs: 10 });
      assert.equal(validateRecordingBuffer(gif, 'gif').ok, true);
      assert.equal(gif[gif.length - 1], 0x3b, 'GIF trailer');
      const asyncGif = await encodeGifAsync({
        width: w, height: h, delayCs: 10,
        framesBase64: [frame1.toString('base64'), frame2.toString('base64')]
      });
      assert.equal(validateRecordingBuffer(asyncGif, 'gif').ok, true);
      // 640x360 raw RGBA = 921,600 bytes/frame -> 64 MiB limit = 72 frames
      assert.equal(computeGifFrameLimit(640, 360), 72);
      // Non-canonical trailing padding bits / extra '=' must be rejected before Worker starts
      const b64Valid = frame1.toString('base64');
      assert.equal(validateGifFrames({ width: w, height: h, framesBase64: [b64Valid] }).ok, true);
      const badEq = b64Valid.slice(0, -1) + '=';
      assert.equal(validateGifFrames({ width: w, height: h, framesBase64: [badEq] }).ok, false);
      await assert.rejects(() => encodeGifAsync({ width: w, height: h, framesBase64: [badEq] }));
      // Valid WebM EBML header with DocType 'webm' passes (1-byte & 2-byte VINT);
      // Matroska, empty EBML header, truncated/overflowing header, unknown-size VINT, trailing malformed sub-element,
      // uppercase WEBM, and high-bit DocType bytes are ALL rejected.
      const webmBuf = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
      const webm2ByteVint = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x40, 0x08, 0x42, 0x82, 0x40, 0x04, 0x77, 0x65, 0x62, 0x6d]);
      const mkvBuf = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x82, 0x88, ...Buffer.from('matroska')]);
      const emptyHdrFakeWebm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
      const overflowHdr = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
      // Unknown-size VINT (0xff -> if misread as 127 bytes, 7-byte DocType + 120-byte Void element = exact 127 bytes!)
      const unknownSizeHdr = Buffer.concat([
        Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0xff, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0xec, 0x40, 0x75]),
        Buffer.alloc(117, 0x00)
      ]);
      const trailingMalformed = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x89, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x42, 0x87]);
      const upperWebm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, 0x57, 0x45, 0x42, 0x4d]);
      const highBitWebm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, 0xf7, 0x65, 0x62, 0x6d]);
      assert.equal(validateRecordingBuffer(webmBuf, 'webm').ok, true);
      assert.equal(validateRecordingBuffer(webm2ByteVint, 'webm').ok, true, '合法 2 字节 VINT 长度编码应通过');
      assert.equal(validateRecordingBuffer(mkvBuf, 'webm').ok, false, 'Matroska 容器不得冒充 WebM');
      assert.equal(validateRecordingBuffer(emptyHdrFakeWebm, 'webm').ok, false, '空 EBML 头后拼接 webm 字节必须拒绝');
      assert.equal(validateRecordingBuffer(overflowHdr, 'webm').ok, false, '声明长度超出缓冲区的 EBML 头必须拒绝');
      assert.equal(validateRecordingBuffer(unknownSizeHdr, 'webm').ok, false, '未知长度 EBML VINT 必须拒绝');
      assert.equal(validateRecordingBuffer(trailingMalformed, 'webm').ok, false, 'DocType 后含畸形子元素必须拒绝');
      assert.equal(validateRecordingBuffer(upperWebm, 'webm').ok, false, '大写 WEBM DocType 必须拒绝');
      assert.equal(validateRecordingBuffer(highBitWebm, 'webm').ok, false, '高位字节冒充 ASCII webm 必须拒绝');
      assert.equal(validateRecordingBuffer(Buffer.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), 'mp4').ok, true);
      assert.equal(validateRecordingBuffer(Buffer.from('not-a-video-data'), 'webm').ok, false);
    });

    await t('高清 GIF 调色、增量帧、静止帧与越界保护', async () => {
      const {encodeGifAsync,validateGifFrames}=require('../lib/recorder-export');
      const {desktopPalette,expand,packChanges,applyChanges,quantizeRgbaToIndices}=require('../src/gif-palette');
      const width=160,height=100,count=width*height;
      const original=new Uint8Array(4*count);
      for (let p=0;p<count;p++) original.set([23+p%120,18+p%56,46+p%150,255],p*4);
      const colors=desktopPalette(original);
      const first=colors.quantize(original);
      function error(indices,table) {
        const rgb=new Uint8Array(original.length);
        expand(indices,rgb,table);
        return rgb.reduce((s,v,i)=>s+Math.abs(original[i]-v),0)/(count*3);
      }
      assert.ok(error(first,colors.table)<error(quantizeRgbaToIndices(original,count))*0.65);
      const next=first.slice();
      next.fill(0,100,140);next.fill(31,15985);
      const scratch=new Uint8Array(count);
      const update=packChanges(first,next,scratch), hold=packChanges(next,next,scratch);
      assert.equal(hold.length,1);
      const result=first.slice();
      applyChanges(result,update);applyChanges(result,hold);
      assert.deepEqual(result,next);
      const framesBase64=[first,update,hold].map(x=>Buffer.from(x).toString('base64'));
      const options={width,height,framesBase64,indexed:true,changes:true,delayCs:2,paletteBase64:Buffer.from(colors.table).toString('base64')};
      const gif=await encodeGifAsync(options);
      const decoded=await require('sharp')(gif,{animated:true}).removeAlpha().raw().toBuffer();
      assert.equal(decoded.length,count*3*3);
      for (const [i,frame] of [first,next,next].entries()) {
        const rgb=new Uint8Array(count*4);
        expand(frame,rgb,colors.table);
        assert.deepEqual(decoded.subarray(i*count*3,(i+1)*count*3),Buffer.from(rgb.filter((_,j)=>j%4!==3)));
      }
      assert.equal(validateGifFrames({...options,paletteBase64:'bad'}).ok,false);
      assert.equal(validateGifFrames({...options,framesBase64:framesBase64.slice(1)}).ok,false);
      assert.equal(validateGifFrames({...options,width:1281}).ok,false);
      const invalid=Buffer.alloc(9,255);
      assert.throws(()=>applyChanges(result,invalid),/区域无效/);
      await assert.rejects(()=>encodeGifAsync({...options,framesBase64:[framesBase64[0],invalid.toString('base64')]}));
    });

    await t('WebCal 远程订阅拦截 IPv4/IPv6 保留段、去重长 UID 并保留本地分类/优先级', () => {
      const { normalizeSubscriptionUrl, mergeSyncedEvents, applySyncedEventsToWorkspace, isPrivateIp, normalizeIcsUidKey } = require('../lib/calendar-sync');
      assert.equal(normalizeSubscriptionUrl('webcal://calendar.example.com/team.ics').url, 'https://calendar.example.com/team.ics');
      assert.equal(normalizeSubscriptionUrl('http://127.0.0.1/a.ics').ok, false);
      assert.equal(normalizeSubscriptionUrl('http://192.168.1.2/a.ics').ok, false);
      assert.equal(isPrivateIp('100.64.0.1'), true);
      assert.equal(isPrivateIp('198.18.0.1'), true);
      assert.equal(isPrivateIp('fe90::1'), true);
      assert.equal(isPrivateIp('fec0::1'), true, 'IPv6 废弃站点本地地址必须拦截');
      assert.equal(isPrivateIp('2001:db8::1'), true, 'IPv6 文档地址必须拦截');
      assert.equal(isPrivateIp('::ffff:10.0.0.1'), true, 'IPv4 映射私网地址必须拦截');
      assert.equal(isPrivateIp('2606:4700:4700::1111'), false, '公网 IPv6 允许');
      const longUid = 'uid-' + 'x'.repeat(200);
      const normKey = normalizeIcsUidKey(longUid);
      assert.ok(normKey.length <= 160);
      const merged = mergeSyncedEvents(
        [{ id: 'ev-1', meta: { sourceSubId: 'sub-1', icsUid: normKey, done: true, category: 'study', priority: 'high' } }],
        'sub-1',
        [
          { uid: longUid, title: '周会', date: '2026-12-02', time: '10:00', notes: '带议程', location: '3F' },
          { uid: longUid, title: '周会（更新）', date: '2026-12-02', time: '10:30', notes: '带议程2', location: '4F' }
        ]
      );
      assert.equal(merged.length, 1, '同源重复 UID 必须合并去重');
      assert.equal(merged[0].id, 'ev-1');
      assert.equal(merged[0].done, true);
      assert.equal(merged[0].category, 'study');
      assert.equal(merged[0].priority, 'high');
      assert.equal(merged[0].text, '带议程2');
      assert.equal(merged[0].location, '4F');
      const { SuiraStore } = require('../lib/store');
      const { createWorkspace } = require('../lib/workspace');
      const dupStore = new SuiraStore(path.join(tmpDir, 'dup-clean.json'));
      const ws = createWorkspace(dupStore);
      const firstRec = ws.save('calendar', { title: '旧周会', date: '2026-12-02', time: '10:00', done: true, category: 'study', priority: 'high', sourceSubId: 'sub-1', icsUid: longUid });
      const secondRec = ws.save('calendar', { title: '重复周会', date: '2026-12-02', time: '10:00', sourceSubId: 'sub-1', icsUid: longUid });
      assert.equal(ws.list('calendar').length, 2);
      const syncOut = applySyncedEventsToWorkspace(ws, 'sub-1', [{ uid: longUid, title: '周会更新', date: '2026-12-02', time: '10:30' }]);
      assert.equal(syncOut.removedDuplicates, 1);
      assert.equal(syncOut.synced, 1);
      const afterSync = ws.list('calendar');
      assert.equal(afterSync.length, 1, '生产同步函数清理后应只保留一条同源同 UID 日程');
      assert.equal(afterSync[0].title, '周会更新');
      assert.ok([firstRec.id, secondRec.id].includes(afterSync[0].id));
    });

    await t('Store 日历订阅上限拒绝第 21 条且引导写盘失败时并发设置写盘不落入脏预设', async () => {
      const { SuiraStore } = require('../lib/store');
      const dataFile = path.join(tmpDir, 'store-cap.json');
      const store = new SuiraStore(dataFile);
      for (let i = 1; i <= 20; i++) {
        const res = await store.saveCalendarSub({ name: `S${i}`, url: `https://example.com/cal-${i}.ics` });
        assert.equal(res.ok, true);
      }
      const over = await store.saveCalendarSub({ name: 'S21', url: 'https://example.com/cal-21.ics' });
      assert.equal(over.ok, false, '超过 20 个订阅必须显式拒绝而非静默删除旧订阅');
      assert.equal(store.getCalendarSubs().length, 20);

      // Inject a single save failure for setPanelConfiguration and race updateSettings behind it
      const origWrite = store._writeSnapshot.bind(store);
      let failOnce = true;
      store._writeSnapshot = async (...args) => {
        if (failOnce) { failOnce = false; throw new Error('disk-full'); }
        return origWrite(...args);
      };
      const pGuide = store.setPanelConfiguration({}, {}, 2, null, { onboardingPreset: 'developer', panelGuideSeen: true }).catch(() => 'failed');
      const pRetention = store.updateSettings({ retentionDays: 45 });
      assert.equal(await pGuide, 'failed');
      await pRetention;
      const persisted = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      assert.equal(persisted.settings.retentionDays, 45);
      assert.equal(persisted.settings.onboardingPreset, '', '失败的引导预设不得被并发写盘持久化');
      assert.equal(persisted.settings.panelGuideSeen, false);
    });

    await t('统一公共组件 CommandDrawer 与 SmartCard（含 files 生产数据结构）正常工作', () => {
      const drawer = require('../src/components/command-drawer');
      const card = require('../src/components/smart-card');
      assert.match(drawer.highlightMatch('截图取色', '取色'), /<mark class="cmd-hit">取色<\/mark>/);
      const col = card.parseColorSwatch('#3B82F6');
      assert.equal(col.hex, '#3B82F6');
      assert.equal(col.rgb, 'rgb(59, 130, 246)');
      const filesDesc = card.describeItem({ kind: 'files', meta: { paths: ['C:\\a\\report.pdf', 'C:\\a\\slide.pptx'] } });
      assert.equal(filesDesc.type, 'file');
      assert.equal(filesDesc.badge, '2 文件');
      assert.match(filesDesc.summary, /report\.pdf/);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
})().catch((err) => { console.error(err); process.exit(1); });
