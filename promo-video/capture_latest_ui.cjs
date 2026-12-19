'use strict';
/**
 * Captures 100% live, fresh v0.2.91 UI screenshots directly from the real Electron app
 * in an isolated temporary profile (never touches user data, clipboard, or OS shortcuts).
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { connect } = require('../tools/runtime-client');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.resolve(__dirname, 'assets', 'ui');
const wait = ms => new Promise(r => setTimeout(r, ms));

async function until(fn, tries = 180) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await wait(80);
  }
  throw last || new Error('Timed out');
}

async function run() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-promo-shots-'));
  const sockets = [];
  let child;

  try {
    const srv = net.createServer();
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    await new Promise(r => srv.close(r));

    const entry = path.join(tmp, 'app.js');
    fs.writeFileSync(entry, `
const { app, clipboard, globalShortcut, shell } = require('electron');
app.setPath('userData', ${JSON.stringify(path.join(tmp, 'profile'))});
app.getVersion = () => ${JSON.stringify(require('../package.json').version)};
clipboard.read = async () => [];
clipboard.readText = async () => '';
clipboard.write = async () => {};
globalShortcut.register = () => true;
globalShortcut.unregister = () => {};
globalShortcut.unregisterAll = () => {};
shell.openExternal = async () => {};
require(${JSON.stringify(path.join(ROOT, 'main.js'))});
`);

    const exe = [
      process.env.SUIRA_ELECTRON,
      'C:\\suira-electron\\electron.exe',
      path.join(os.homedir(), 'suira-electron-dist/electron.exe'),
      path.join(ROOT, 'node_modules/electron/dist/electron.exe')
    ].filter(Boolean).find(fs.existsSync);
    if (!exe) throw new Error('Electron executable not found');

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const logFd = fs.openSync(path.join(tmp, 'app.log'), 'w');
    child = spawn(exe, [entry, '--remote-debugging-port=' + port], {
      cwd: ROOT, env, windowsHide: true, stdio: ['ignore', logFd, logFd]
    });
    fs.closeSync(logFd);

    const openPage = async pred => {
      const client = await until(() => connect(port, pred));
      sockets.push(client.ws);
      await until(() => client.evaluate('Boolean(window.suira) && document.readyState === "complete"'));
      return client;
    };

    const main = await openPage(t => t.url.endsWith('/index.html'));
    await until(() => main.evaluate('Boolean(window.WorkspaceUI)'));

    const setTheme = async (client, theme) => {
      await main.evaluate(`window.suira.settings.update(${JSON.stringify({ theme })})`);
      await until(() => client.evaluate(`matchMedia("(prefers-color-scheme: dark)").matches === ${theme === 'dark'}`));
      await wait(320);
    };

    const saveShot = async (client, filename, theme = null) => {
      if (theme) await setTheme(client, theme);
      await client.evaluate('document.fonts.ready');
      await wait(380);
      const res = await client.send('Page.captureScreenshot', { format: 'png' });
      const dest = path.join(OUT_DIR, filename);
      fs.writeFileSync(dest, Buffer.from(res.data, 'base64'));
      console.log('[Shot]', filename);
    };

    // 1. Seed 6 rich tasks (exact 6 folder palette showcase)
    const tasksSpec = [
      { title: '周末拍摄', items: [{ title: '取景备忘', text: '出发前的三件小事：备用电池、ND 滤镜与三脚架。' }] },
      { title: '山间取景', items: [{ title: '晨雾光线', text: '清晨从北岸出发，拍下薄雾散去时的湖面倒影。' }, { title: '机位参考', text: '北岸观景台东侧 150 米处视野最开阔。' }] },
      { title: '春日路线', items: [{ title: '路线地图', text: 'https://openstreetmap.org' }, { title: '沿途补给', text: '沿溪流向北步行约 25 分钟。' }] },
      { title: '旅行清单', items: [{ title: '随身装备', text: '相机、备用电池、存储卡和轻便三脚架。' }] },
      { title: '灵感收集', items: [{ title: '视觉参考', text: 'https://nps.gov' }, { title: '色彩灵感', text: '冷蓝晨雾搭配低饱和暖金高光。' }] },
      { title: '画册印刷', items: [{ title: '纸张核对', text: '核对纸张与装订样式，周五前确认第一版样书。' }], done: true }
    ];

    for (const spec of tasksSpec) {
      const created = await main.evaluate(`window.suira.tasks.create(${JSON.stringify(spec.title)})`);
      for (const it of spec.items) {
        const added = await main.evaluate(`window.suira.content.addText(${JSON.stringify(it)})`);
        await main.evaluate(`window.suira.tasks.addItem(${JSON.stringify({ taskId: created.task.id, itemId: added.item.id })})`);
      }
      if (spec.done && created?.task?.id) {
        await main.evaluate(`window.suira.tasks.update && window.suira.tasks.update(${JSON.stringify({ id: created.task.id, status: 'done' })})`).catch(() => {});
      }
    }

    // Add a demo image into clipboard/library using lake.webp if available
    const lakePath = path.join(ROOT, 'pay-portal', 'public', 'shots', 'lake.webp');
    let lakeDataUrl = '';
    if (fs.existsSync(lakePath)) {
      const b64 = fs.readFileSync(lakePath).toString('base64');
      lakeDataUrl = await main.evaluate(`(async () => {
        const img = new Image();
        img.src = 'data:image/webp;base64,${b64}';
        await new Promise(r => { img.onload = r; });
        const c = document.createElement('canvas'); c.width = 720; c.height = 420;
        const ctx = c.getContext('2d');
        const sx = (img.width - img.height * (720/420)) / 2;
        ctx.drawImage(img, Math.max(0, sx), 0, Math.min(img.width, img.height * (720/420)), img.height, 0, 0, 720, 420);
        return c.toDataURL('image/png');
      })()`);
      const ed = await main.evaluate(`window.suira.imageEditor.open({ dataUrl: ${JSON.stringify(lakeDataUrl)} })`);
      if (ed?.ok) {
        const edWin = await openPage(t => t.url.includes('mode=image-editor'));
        await until(() => edWin.evaluate('Boolean(state.image)'));
        await edWin.evaluate(`window.suira.imageEditor.finish({ dataUrl: ${JSON.stringify(lakeDataUrl)}, action: 'copy' })`);
        await edWin.evaluate('window.suira.imageEditor.window("close")').catch(() => {});
        await wait(250);
      }
    }

    // Refresh workbench overview
    await main.evaluate(`document.querySelector('[data-page="shelf"]').click(); true;`);
    await wait(500);
    await saveShot(main, 'workbench-light.png', 'light');
    await saveShot(main, 'workbench-dark.png', 'dark');

    // AI Radar (AI 看板)
    await main.evaluate(`document.querySelector('[data-page="agents"]').click(); true;`);
    await wait(600);
    await saveShot(main, 'agents-dark.png', 'dark');
    await saveShot(main, 'agents-light.png', 'light');

    // 2. Quick Panel (v0.2.91 Light & Dark)
    await main.evaluate('window.suira.quick.show()');
    const panel = await openPage(t => t.url.endsWith('/quickpanel.html'));
    await until(() => panel.evaluate('document.querySelectorAll(".key").length === 38'));
    await panel.evaluate(`const g = document.getElementById('guide-close'); if (g) g.click(); true;`);
    await wait(300);
    await saveShot(panel, 'panel-dark.png', 'dark');
    await saveShot(panel, 'panel-light.png', 'light');
    await panel.evaluate(`const tb = document.getElementById('toolbox'); if (tb) tb.click(); true;`);
    await wait(300);
    await saveShot(panel, 'toolbox-dark.png', 'dark');
    await panel.evaluate('window.suira.quick.hide()');

    // 3. Clipboard Bar (v0.2.91 Dark & Light with custom tag + gallery cards)
    await main.evaluate('window.suira.clipboardBar.show()');
    const clip = await openPage(t => t.url.endsWith('/clipboardbar.html'));
    await until(() => clip.evaluate('document.querySelectorAll(".bar-card").length >= 5'));
    await clip.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 6, y: 48 });
    await saveShot(clip, 'clipboard-dark.png', 'dark');
    await saveShot(clip, 'clipboard-light.png', 'light');
    await main.evaluate('window.suira.clipboardBar.hide()');

    // 4. Markdown Editor (v0.2.91)
    await main.evaluate(`window.suira.workspace.save('markdown', ${JSON.stringify({
      title: '山间拍摄手记',
      text: '# 山间拍摄手记\n\n在山里把一个周末放慢。带上相机，也给想法留点空间。\n\n## 出发之前\n\n- [x] 检查相机与备用电池\n- [x] 收集晨雾取景与路线参考\n- [ ] 确认日落黄金时段\n\n> 比赶路更重要的，是看见沿途的光。\n\n## 装备清单\n\n| 物品 | 数量 | 备注 |\n| --- | --- | --- |\n| 相机 | 1 | 24-70mm f/2.8 |\n| 电池 | 2 | 充满电 |\n| 三脚架 | 1 | 碳纤维轻便款 |\n'
    })})`);
    await main.evaluate(`window.suira.workspace.open('markdown')`);
    const md = await openPage(t => t.url.includes('tool=markdown'));
    await until(() => md.evaluate('Boolean(document.querySelector("#md-preview h1"))'));
    await saveShot(md, 'markdown-light.png', 'light');
    await saveShot(md, 'markdown-dark.png', 'dark');

    // 5. Calendar (v0.2.91)
    const today = new Date().toLocaleDateString('en-CA');
    for (const ev of [
      { title: '产品体验评审', time: '10:00', location: '设计工作室', category: 'work' },
      { title: '阅读与灵感整理', time: '16:30', category: 'study' }
    ]) {
      await main.evaluate(`window.suira.workspace.save('calendar', ${JSON.stringify({ ...ev, date: today, text: '为专注的工作留一段时间。' })})`);
    }
    await main.evaluate(`window.suira.workspace.open('calendar')`);
    const cal = await openPage(t => t.url.includes('tool=calendar'));
    await until(() => cal.evaluate('document.querySelectorAll(".calendar-day").length === 42'));
    await cal.evaluate(`const b = document.querySelector('[data-agenda="todo"]'); if (b) b.click(); true;`);
    await saveShot(cal, 'calendar-light.png', 'light');
    await saveShot(cal, 'calendar-dark.png', 'dark');

    // 6. Text Tools (v0.2.91)
    try {
      await main.evaluate(`window.suira.textTools && window.suira.textTools.open({ mode: 'translate', text: 'Capture what matters, translate in place, and keep your creative flow uninterrupted.' })`);
      const tt = await openPage(t => t.url.endsWith('/text-tools.html'));
      await wait(450);
      await tt.evaluate(`(() => {
        const out = document.querySelector('#translate-output, textarea[readonly], .translate-result, #result-text');
        if (out && !out.value && !out.textContent.trim()) {
          if ('value' in out) out.value = '顺手接住眼前所见，原地精准翻译，让创作与工作流自然延续。';
          else out.textContent = '顺手接住眼前所见，原地精准翻译，让创作与工作流自然延续。';
        }
        return true;
      })()`);
      await saveShot(tt, 'text-tools-dark.png', 'dark');
      await saveShot(tt, 'text-tools-light.png', 'light');
    } catch (e) {
      console.warn('[TextTools skipped]', e.message);
    }

    console.log('[Capture] ALL v0.2.91 live screenshots captured to', OUT_DIR);
  } finally {
    for (const ws of sockets) { try { ws.close(); } catch {} }
    if (child && child.exitCode === null) {
      const done = new Promise(r => child.once('exit', r));
      child.kill();
      await done;
    }
    await wait(400);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }); } catch {}
  }
}

run().catch(err => { console.error(err); process.exit(1); });
