'use strict';
/**
 * Captures polished dark-glass panel (with dark acrylic backing),
 * rendered-preview Markdown dark mode, and privacy-safe demo AI 看板 (Agent Radar).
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-promo-polish-'));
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
    await main.evaluate('window.suira.settings.update({ theme: "dark" })');
    await until(() => main.evaluate('matchMedia("(prefers-color-scheme: dark)").matches === true'));
    await wait(300);

    // 1. Panel Dark with realistic deep dark Windows 11 Acrylic backing
    await main.evaluate('window.suira.quick.show()');
    const panel = await openPage(t => t.url.endsWith('/quickpanel.html'));
    await until(() => panel.evaluate('document.querySelectorAll(".key").length === 38'));
    await panel.evaluate(`const g = document.getElementById('guide-close'); if (g) g.click(); true;`);
    await panel.evaluate(`(() => {
      const style = document.createElement('style');
      style.textContent = \`
        html, body { background: #0e131e !important; }
        #panel, .panel, .panel-shell, .glass-scene {
          background: radial-gradient(circle at 22% 16%, rgba(34, 48, 78, 0.94) 0%, rgba(20, 26, 38, 0.96) 52%, rgba(14, 18, 28, 0.98) 100%) !important;
        }
        .key:not(.is-bound):not(.has-action) {
          background: rgba(255, 255, 255, 0.04) !important;
          border-color: rgba(255, 255, 255, 0.08) !important;
        }
        .key-letter, .key-cap { color: rgba(255, 255, 255, 0.34) !important; }
      \`;
      document.head.appendChild(style);
      document.querySelectorAll('button, span, div').forEach(el => {
        if (el.childNodes.length === 1 && el.textContent && el.textContent.includes('全局热键未开启')) {
          el.textContent = '全局 Alt 快捷键已就绪';
        }
      });
      return true;
    })()`);
    await wait(350);
    await panel.evaluate('document.fonts.ready');
    let shot = await panel.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, 'panel-dark.png'), Buffer.from(shot.data, 'base64'));
    console.log('[Shot] panel-dark.png (dark acrylic)');

    // Toolbox Dark with same rich dark acrylic backing
    await panel.evaluate(`const tb = document.getElementById('toolbox'); if (tb) tb.click(); true;`);
    await wait(350);
    shot = await panel.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, 'toolbox-dark.png'), Buffer.from(shot.data, 'base64'));
    console.log('[Shot] toolbox-dark.png (dark acrylic)');
    await panel.evaluate('window.suira.quick.hide()');

    // 2. Privacy-safe Demo AI 看板 (Agent Radar) in dark mode
    await main.evaluate(`document.querySelector('[data-page="agents"]').click(); true;`);
    await wait(600);
    await main.evaluate(`(() => {
      const greeting = document.querySelector('#page-agents h1, #page-agents .radar-greeting, #page-agents [class*="greet"]');
      if (greeting) greeting.textContent = greeting.textContent.replace(/huihui/gi, 'Suira Studio');
      // Replace any text node containing personal info or local session titles with clean product-demo titles
      const demoSessions = [
        ['设计系统令牌与玻璃材质规范', 'suira-desktop · 正在校验深浅色对比度与高光反射层'],
        ['DXGI 区域截图与实时取色放大镜', 'suira-native · SIMD 拼接流水线延迟降至 4.2ms'],
        ['剪贴板自定义分组与多选发图', 'suira-ui · 支持 5 套配色、8 个图标与原图直贴'],
        ['WinRT 离线识字与原地覆盖翻译', 'suira-ocr · 中英混排自动还原列表与标点'],
        ['Markdown 双栏预览与大纲跳转', 'suira-docs · 已完成 148 项回归用例验证']
      ];
      let idx = 0;
      document.querySelectorAll('#page-agents .agent-session, #page-agents [class*="session-card"], #page-agents [class*="session-row"], #page-agents li').forEach(el => {
        const titleEl = el.querySelector('strong, .title, [class*="title"]');
        const subEl = el.querySelector('p, .sub, .summary, [class*="summary"], [class*="meta"]');
        if (titleEl && subEl && idx < demoSessions.length) {
          titleEl.textContent = demoSessions[idx][0];
          subEl.textContent = demoSessions[idx][1];
          idx++;
        }
      });
      // Walk text nodes for any remaining personal string
      const walker = document.createTreeWalker(document.getElementById('page-agents'), NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        if (/huihui|鹦鹉|鹈鹕|自行车|HarmonyOS|宣传视频|appcreat|recursing|sprat/i.test(n.nodeValue)) {
          n.nodeValue = n.nodeValue
            .replace(/huihui/gi, 'Suira')
            .replace(/做一个html.*|做一个鹦鹉.*|做一个鹈鹕.*/g, 'v0.2.91 跨窗口动效与视觉规范验收完成')
            .replace(/Review HarmonyOS.*/g, 'Suira 玻璃材质与圆角视觉规范检查')
            .replace(/给我们这个产品.*/g, 'v0.2.91 跨窗口动效与高帧率渲染优化')
            .replace(/Use only the public.*/g, '离线 OCR 段落还原与图标识别增强')
            .replace(/生成 Git 分支名/g, '发布前自检与安装包完整性校验')
            .replace(/appcreat|recursing-banach-\w+|sprat/g, 'suira-desktop');
        }
      }
      return true;
    })()`);
    await wait(250);
    shot = await main.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, 'agents-dark.png'), Buffer.from(shot.data, 'base64'));
    console.log('[Shot] agents-dark.png (sanitized demo)');

    // 3. Markdown Dark in Rendered Preview Mode
    await main.evaluate(`window.suira.workspace.save('markdown', ${JSON.stringify({
      title: '山间拍摄手记',
      text: '# 山间拍摄手记\n\n在山里把一个周末放慢。带上相机，也给想法留点空间。\n\n## 出发之前\n\n- [x] 检查相机与备用电池\n- [x] 收集晨雾取景与路线参考\n- [ ] 确认日落黄金时段\n\n> 比赶路更重要的，是看见沿途的光。\n\n## 装备清单\n\n| 物品 | 数量 | 备注 |\n| --- | --- | --- |\n| 相机 | 1 | 24-70mm f/2.8 |\n| 电池 | 2 | 充满电 |\n| 三脚架 | 1 | 碳纤维轻便款 |\n'
    })})`);
    await main.evaluate(`window.suira.workspace.open('markdown')`);
    const md = await openPage(t => t.url.includes('tool=markdown'));
    await until(() => md.evaluate('Boolean(document.querySelector("#md-preview h1"))'));
    // Click preview mode button (eye icon)
    await md.evaluate(`(() => {
      const btn = document.querySelector('[data-mode="preview"], button[title*="预览"], button[aria-label*="预览"]');
      if (btn) btn.click();
      return true;
    })()`);
    await wait(350);
    shot = await md.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, 'markdown-dark.png'), Buffer.from(shot.data, 'base64'));
    console.log('[Shot] markdown-dark.png (preview mode)');
  } finally {
    for (const ws of sockets) { try { ws.close(); } catch {} }
    if (child && child.exitCode === null) {
      const done = new Promise(r => child.once('exit', r));
      child.kill();
      await done;
    }
    await wait(300);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }); } catch {}
  }
}

run().catch(err => { console.error(err); process.exit(1); });
