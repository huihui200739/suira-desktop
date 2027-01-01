'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { openPageSession } = require('../tools/cdp-browser');
const tokenLint = require('../tools/token-lint');
const themeTool = require('../tools/theme-css');

const ROOT = path.resolve(__dirname, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ttf': 'font/ttf'
};

function buildMockSnapshot(overrides = {}) {
  const now = Date.now();
  const base = {
    ok: true,
    scannedAt: now,
    updatedLabel: '01:21',
    greeting: {
      period: 'night',
      headline: '夜深了，阿陈',
      subline: '1 个窗口停下来在等你回话'
    },
    summary: {
      waiting: 1,
      running: 18,
      runningDirect: 15,
      background: 3,
      result: 2,
      doneToday: 14,
      activeTotal: 21,
      totalSessions: 72
    },
    doneTodayHighlight: {
      count: 14,
      latestTitle: '看打仗样段第七版最后5秒的战术回放',
      latestSummary: '已完成最后 5 秒的战术回放剪辑与音频对齐',
      latestProvider: 'claude',
      items: [
        {
          id: 'claude:done-1',
          provider: 'claude',
          providerName: 'Claude',
          title: '看打仗样段第七版最后5秒的战术回放',
          summary: '已完成最后 5 秒的战术回放剪辑与音频对齐',
          badgeChar: '看',
          badgeTone: 'teal',
          status: 'done_today',
          statusLabel: '今天办完',
          waitingPrompt: '',
          startedAt: now - 7200000,
          updatedAt: now - 1800000,
          durationMs: 5400000,
          cwd: 'C:\\Users\\demo\\video-project',
          projectName: 'video-project',
          model: 'claude-opus-5-5',
          sourcePath: 'C:\\Users\\demo\\.claude\\projects\\done-1.jsonl',
          dismissed: false
        }
      ]
    },
    waitingItems: [
      {
        id: 'claude:wait-1',
        provider: 'claude',
        providerName: 'Claude',
        title: 'Higgsfield 商单制作',
        summary: '回复「行A」或「行B」',
        badgeChar: '商',
        badgeTone: 'amber',
        status: 'waiting',
        statusLabel: '等你 · 19:24',
        waitingPrompt: '回复「行A」或「行B」',
        startedAt: now - 3600000,
        updatedAt: now - 120000,
        durationMs: 3480000,
        cwd: 'C:\\Users\\demo\\higgsfield',
        projectName: 'higgsfield',
        model: 'claude-opus-5-5',
        sourcePath: 'C:\\Users\\demo\\.claude\\projects\\wait-1.jsonl',
        dismissed: false
      }
    ],
    dismissedWaitingCount: 0,
    providers: [
      {
        id: 'claude',
        name: 'Claude',
        counts: { waiting: 1, running: 3, background: 1, result: 1, stoppedToday: 9, stale: 13, total: 28, active: 5 },
        summaryLine: '1 等你 · 3 在干 · 1 后台 · 1 有结果',
        footerLine: '另有 1 条有结果/后台 · 9 条今日已停 · 13 条一天以上没动',
        detected: true,
        sources: ['~/.claude/projects'],
        visibleItems: [
          {
            id: 'claude:wait-1',
            provider: 'claude',
            providerName: 'Claude',
            title: 'Higgsfield 商单制作',
            summary: '回复「行A」或「行B」',
            badgeChar: '商',
            badgeTone: 'amber',
            status: 'waiting',
            statusLabel: '等你 · 19:24',
            waitingPrompt: '回复「行A」或「行B」',
            startedAt: now - 3600000,
            updatedAt: now - 120000,
            durationMs: 3480000,
            cwd: 'C:\\Users\\demo\\higgsfield',
            projectName: 'higgsfield',
            model: 'claude-opus-5-5',
            sourcePath: 'C:\\Users\\demo\\.claude\\projects\\wait-1.jsonl',
            dismissed: false
          },
          {
            id: 'claude:run-1',
            provider: 'claude',
            providerName: 'Claude',
            title: '原创AI造桥负责人',
            summary: '主批 38 段全部录好，没有对不上的。看一下声音和排队情况：',
            badgeChar: '原',
            badgeTone: 'amber',
            status: 'running',
            statusLabel: '正在干 1 小时 15 分',
            waitingPrompt: '',
            startedAt: now - 4500000,
            updatedAt: now - 15000,
            durationMs: 4500000,
            cwd: 'C:\\Users\\demo\\bridge',
            projectName: 'bridge',
            model: 'claude-sonnet-5-5',
            sourcePath: 'C:\\Users\\demo\\.claude\\projects\\run-1.jsonl',
            dismissed: false
          },
          {
            id: 'claude:bg-1',
            provider: 'claude',
            providerName: 'Claude',
            title: '工作流代码负责人',
            summary: '返工已派给 GPT，这是第一轮返工。要修四处：没有窗口时认不出正在出的...',
            badgeChar: '码',
            badgeTone: 'violet',
            status: 'background',
            statusLabel: '后台在跑',
            waitingPrompt: '',
            startedAt: now - 1800000,
            updatedAt: now - 180000,
            durationMs: 1800000,
            cwd: 'C:\\Users\\demo\\workflow',
            projectName: 'workflow',
            model: 'claude-sonnet-5-5',
            sourcePath: 'C:\\Users\\demo\\.claude\\projects\\bg-1.jsonl',
            dismissed: false
          }
        ],
        allItems: [
          {
            id: 'claude:wait-1',
            provider: 'claude',
            providerName: 'Claude',
            title: 'Higgsfield 商单制作',
            summary: '回复「行A」或「行B」',
            badgeChar: '商',
            badgeTone: 'amber',
            status: 'waiting',
            statusLabel: '等你 · 19:24',
            waitingPrompt: '回复「行A」或「行B」',
            startedAt: now - 3600000,
            updatedAt: now - 120000,
            durationMs: 3480000,
            cwd: 'C:\\Users\\demo\\higgsfield',
            projectName: 'higgsfield',
            model: 'claude-opus-5-5',
            sourcePath: 'C:\\Users\\demo\\.claude\\projects\\wait-1.jsonl',
            dismissed: false
          },
          {
            id: 'claude:run-1',
            provider: 'claude',
            providerName: 'Claude',
            title: '原创AI造桥负责人',
            summary: '主批 38 段全部录好，没有对不上的。看一下声音和排队情况：',
            badgeChar: '原',
            badgeTone: 'amber',
            status: 'running',
            statusLabel: '正在干 1 小时 15 分',
            waitingPrompt: '',
            startedAt: now - 4500000,
            updatedAt: now - 15000,
            durationMs: 4500000,
            cwd: 'C:\\Users\\demo\\bridge',
            projectName: 'bridge',
            model: 'claude-sonnet-5-5',
            sourcePath: 'C:\\Users\\demo\\.claude\\projects\\run-1.jsonl',
            dismissed: false
          },
          {
            id: 'claude:bg-1',
            provider: 'claude',
            providerName: 'Claude',
            title: '工作流代码负责人',
            summary: '返工已派给 GPT，这是第一轮返工。',
            badgeChar: '码',
            badgeTone: 'violet',
            status: 'background',
            statusLabel: '后台在跑',
            waitingPrompt: '',
            startedAt: now - 1800000,
            updatedAt: now - 180000,
            durationMs: 1800000,
            cwd: 'C:\\Users\\demo\\workflow',
            projectName: 'workflow',
            model: 'claude-sonnet-5-5',
            sourcePath: 'C:\\Users\\demo\\.claude\\projects\\bg-1.jsonl',
            dismissed: false
          },
          {
            id: 'claude:stale-1',
            provider: 'claude',
            providerName: 'Claude',
            title: '历史旧工程排查',
            summary: '已完成历史脚本归档',
            badgeChar: '历',
            badgeTone: 'indigo',
            status: 'stale',
            statusLabel: '一天以上没动',
            waitingPrompt: '',
            startedAt: now - 172800000,
            updatedAt: now - 172800000,
            durationMs: 600000,
            cwd: 'C:\\Users\\demo\\archive',
            projectName: 'archive',
            model: 'claude-sonnet-5-5',
            sourcePath: 'C:\\Users\\demo\\.claude\\projects\\stale-1.jsonl',
            dismissed: false
          }
        ]
      },
      {
        id: 'antigravity',
        name: '反重力',
        counts: { waiting: 0, running: 7, background: 2, result: 0, stoppedToday: 11, stale: 2, total: 22, active: 9 },
        summaryLine: '7 在干 · 2 后台',
        footerLine: '另有 2 条有结果/后台 · 11 条今日已停 · 2 条一天以上没动',
        detected: true,
        sources: ['~/.gemini/antigravity/brain'],
        visibleItems: [
          {
            id: 'antigravity:run-1',
            provider: 'antigravity',
            providerName: '反重力',
            title: '阿陈说 | AI吞噬电和内存',
            summary: '预演重配最后8句(实测验证版，覆盖全部10条听校剩余项)',
            badgeChar: '说',
            badgeTone: 'green',
            status: 'running',
            statusLabel: '正在干 5 小时 52 分',
            waitingPrompt: '',
            startedAt: now - 21120000,
            updatedAt: now - 20000,
            durationMs: 21120000,
            cwd: 'C:\\Users\\demo\\video-ai',
            projectName: 'video-ai',
            model: 'gemini-4-neon',
            sourcePath: 'C:\\Users\\demo\\.gemini\\antigravity\\brain\\run-1\\transcript.jsonl',
            dismissed: false
          }
        ],
        allItems: [
          {
            id: 'antigravity:run-1',
            provider: 'antigravity',
            providerName: '反重力',
            title: '阿陈说 | AI吞噬电和内存',
            summary: '预演重配最后8句(实测验证版，覆盖全部10条听校剩余项)',
            badgeChar: '说',
            badgeTone: 'green',
            status: 'running',
            statusLabel: '正在干 5 小时 52 分',
            waitingPrompt: '',
            startedAt: now - 21120000,
            updatedAt: now - 20000,
            durationMs: 21120000,
            cwd: 'C:\\Users\\demo\\video-ai',
            projectName: 'video-ai',
            model: 'gemini-4-neon',
            sourcePath: 'C:\\Users\\demo\\.gemini\\antigravity\\brain\\run-1\\transcript.jsonl',
            dismissed: false
          }
        ]
      },
      {
        id: 'gpt',
        name: 'GPT',
        counts: { waiting: 0, running: 5, background: 0, result: 1, stoppedToday: 6, stale: 10, total: 22, active: 5 },
        summaryLine: '5 在干 · 1 有结果',
        footerLine: '',
        detected: true,
        sources: ['~/.codex/sessions'],
        visibleItems: [
          {
            id: 'gpt:run-1',
            provider: 'gpt',
            providerName: 'GPT',
            title: '大扫除代码负责人',
            summary: '最费时间的一笔算清了。先前修两处画面、再接回成片，三次排...',
            badgeChar: '码',
            badgeTone: 'blue',
            status: 'running',
            statusLabel: '正在干 5 小时 58 分',
            waitingPrompt: '',
            startedAt: now - 21480000,
            updatedAt: now - 10000,
            durationMs: 21480000,
            cwd: 'C:\\Users\\demo\\cleanup',
            projectName: 'cleanup',
            model: 'gpt-6.3-astra',
            sourcePath: 'C:\\Users\\demo\\.codex\\sessions\\run-1.jsonl',
            dismissed: false
          }
        ],
        allItems: [
          {
            id: 'gpt:run-1',
            provider: 'gpt',
            providerName: 'GPT',
            title: '大扫除代码负责人',
            summary: '最费时间的一笔算清了。先前修两处画面、再接回成片，三次排...',
            badgeChar: '码',
            badgeTone: 'blue',
            status: 'running',
            statusLabel: '正在干 5 小时 58 分',
            waitingPrompt: '',
            startedAt: now - 21480000,
            updatedAt: now - 10000,
            durationMs: 21480000,
            cwd: 'C:\\Users\\demo\\cleanup',
            projectName: 'cleanup',
            model: 'gpt-6.3-astra',
            sourcePath: 'C:\\Users\\demo\\.codex\\sessions\\run-1.jsonl',
            dismissed: false
          }
        ]
      }
    ],
    settings: {
      greetingName: '阿陈',
      notifyWaiting: false
    }
  };
  return { ...base, ...overrides };
}

function startServer(mockScript) {
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (rel === '__mock.js') {
      res.writeHead(200, { 'Content-Type': MIME['.js'] });
      res.end(mockScript);
      return;
    }
    const candidates = [path.join(ROOT, 'src', rel), path.join(ROOT, rel)];
    const filePath = candidates.find((p) => p.startsWith(ROOT) && fs.existsSync(p) && fs.statSync(p).isFile());
    if (!filePath) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    if (ext === '.html') {
      const html = fs.readFileSync(filePath, 'utf8');
      res.end(html.replace('<head>', '<head><script src="/__mock.js"></script>'));
      return;
    }
    res.end(fs.readFileSync(filePath));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

(async () => {
  console.log('\n== AI 看板前端 UI 与交互专项验证 ==');
  assert.equal(tokenLint.lint().length, 0, 'token-lint must have 0 hardcoded color violations');
  assert.equal(themeTool.isCurrent(fs.readFileSync(path.join(ROOT, 'src/theme.css'), 'utf8')), true, 'theme scales must stay current');
  console.log('  PASS  令牌规范与主题色阶检查通过');

  const initialSnap = buildMockSnapshot();
  const mockScript = `
    window.__radarLog = { snapshots: 0, watch: [], actions: [], settings: [] };
    window.__radarSnap = ${JSON.stringify(initialSnap)};
    const noopUnsub = () => () => {};
    window.suira = {
      app: { info: async () => ({ version: '0.2.84' }), onNavigate: noopUnsub, onToast: noopUnsub },
      theme: { state: async () => ({ theme: 'light', themePreset: 'mist', resolved: 'light' }), onChanged: noopUnsub },
      material: { preferences: async () => ({ material: 'solid' }) },
      window: { minimize: async () => {}, maximize: async () => {}, close: async () => {}, isMaximized: async () => false },
      tasks: { list: async () => [], onChanged: noopUnsub },
      content: { list: async () => [], onChanged: noopUnsub },
      executions: { list: async () => [], onChanged: noopUnsub },
      shortcuts: { get: async () => ({}), onChanged: noopUnsub },
      ocr: { onProgress: noopUnsub },
      settings: { get: async () => ({}), update: async () => ({ ok: true }), onChanged: noopUnsub },
      workspace: { onFileOpened: noopUnsub, onClosing: noopUnsub, onCalendarDraft: noopUnsub },
      license: { status: async () => ({ licensed: true }), onUpdated: noopUnsub },
      agents: {
        snapshot: async () => { window.__radarLog.snapshots++; return window.__radarSnap; },
        watch: async (active) => { window.__radarLog.watch.push(Boolean(active)); return { ok: true }; },
        action: async (payload) => {
          window.__radarLog.actions.push(payload);
          if (payload.type === 'dismiss-waiting') {
            window.__radarSnap = {
              ...window.__radarSnap,
              waitingItems: [],
              dismissedWaitingCount: 1,
              summary: { ...window.__radarSnap.summary, waiting: 0 },
              greeting: { ...window.__radarSnap.greeting, subline: '各条线都在自己往前走' }
            };
          }
          return { ok: true, snapshot: window.__radarSnap };
        },
        updateSettings: async (patch) => {
          window.__radarLog.settings.push(patch);
          const name = patch.greetingName !== undefined ? patch.greetingName : window.__radarSnap.settings.greetingName;
          const notify = patch.notifyWaiting !== undefined ? patch.notifyWaiting : window.__radarSnap.settings.notifyWaiting;
          window.__radarSnap = {
            ...window.__radarSnap,
            settings: { greetingName: name, notifyWaiting: notify },
            greeting: { ...window.__radarSnap.greeting, headline: name ? '夜深了，' + name : '夜深了' }
          };
          return { ok: true, snapshot: window.__radarSnap };
        },
        onUpdated: noopUnsub
      }
    };
  `;

  const { server, port } = await startServer(mockScript);
  let session = null;
  try {
    const schemeIdx = process.argv.indexOf('--scheme');
    const colorScheme = schemeIdx >= 0 ? process.argv[schemeIdx + 1] : undefined;
    session = await openPageSession({
      width: 1280,
      height: 840,
      deviceScaleFactor: 2,
      colorScheme
    });
    const errors = [];
    session.on('Runtime.exceptionThrown', (ev) => errors.push(ev.exceptionDetails?.exception?.description || ev.exceptionDetails?.text || 'exception'));
    let loadDone;
    const loaded = new Promise((r) => { loadDone = r; });
    session.on('Page.loadEventFired', () => loadDone());
    await session.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
    await Promise.race([loaded, new Promise((r) => setTimeout(r, 5000))]);
    await session.evaluate(`new Promise((r) => setTimeout(r, 250))`);

    assert.equal(await session.evaluate('window.__radarLog.snapshots'), 0, 'startup must not scan session logs');
    assert.equal(await session.evaluate("document.getElementById('nav-agents-count').hidden"), true);

    // 1. Click AI 看板 tab
    const navRes = await session.evaluate(`(() => {
      const tab = document.querySelector('.nav-item[data-page="agents"]');
      if (!tab) return { ok: false, reason: 'missing tab' };
      tab.click();
      return { ok: true };
    })()`);
    assert.equal(navRes.ok, true, 'AI 看板 tab must exist and be clickable');
    await session.evaluate(`new Promise((r) => setTimeout(r, 200))`);

    const stateCheck = await session.evaluate(`(() => ({
      active: document.getElementById('page-agents').classList.contains('is-active'),
      headline: document.getElementById('ar-hero-title').textContent,
      waitingStat: document.getElementById('ar-stat-waiting').textContent,
      runningStat: document.getElementById('ar-stat-running').textContent,
      doneStat: document.getElementById('ar-stat-done').textContent,
      groupCount: document.querySelectorAll('#ar-groups .ar-group-card').length,
      waitingCards: document.querySelectorAll('#ar-inbox-card .ar-waiting-item').length,
      watchCalls: window.__radarLog.watch,
      navBadge: document.getElementById('nav-agents-count').textContent,
      navUrgent: document.getElementById('nav-agents-count').dataset.urgent,
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth
    }))()`);

    assert.equal(stateCheck.active, true);
    assert.equal(stateCheck.headline, '夜深了，阿陈');
    assert.equal(stateCheck.waitingStat, '1');
    assert.equal(stateCheck.runningStat, '18');
    assert.equal(stateCheck.doneStat, '14');
    assert.equal(stateCheck.groupCount, 3);
    assert.equal(stateCheck.waitingCards, 1);
    assert.equal(stateCheck.watchCalls[stateCheck.watchCalls.length - 1], true);
    assert.equal(stateCheck.navBadge, '1');
    assert.equal(await session.evaluate("document.getElementById('nav-agents-count').hidden"), false);
    assert.equal(stateCheck.navUrgent, 'true');
    assert.equal(stateCheck.overflowX, false, 'Must have zero horizontal overflow at 1280px');
    console.log('  PASS  主看板渲染、统计磁贴、三组供应商卡片与顶栏徽章正常');

    const shotIdx = process.argv.indexOf('--shot');
    if (shotIdx >= 0 && process.argv[shotIdx + 1]) {
      const shotPath = process.argv[shotIdx + 1];
      fs.mkdirSync(path.dirname(shotPath), { recursive: true });
      const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(shotPath, Buffer.from(data, 'base64'));
      console.log('  SHOT ', shotPath);
    }

    // Include an actual result row so this checks both inclusion and exclusion.
    const refreshing = await session.evaluate(`(async () => {
      const agents = window.suira.agents, snapshot = agents.snapshot;
      const button = document.getElementById('ar-refresh-btn');
      let done, calls = 0;
      try {
        agents.snapshot = () => { calls++; return new Promise(r => {done=r}); };
        button.click(); button.click();
        const busy = button.getAttribute('aria-busy')==='true' && button.getAttribute('aria-label')==='正在刷新';
        done({ok:false});
        await new Promise(resolve=>setTimeout(resolve,0));
        return { busy, calls, idle:button.getAttribute('aria-busy')==='false' && button.getAttribute('aria-label')==='立即刷新' };
      } finally { agents.snapshot = snapshot; }
    })()`);
    assert.deepEqual(refreshing, { busy:true, calls:1, idle:true });
    const stream = await session.evaluate(`(() => {
      const provider = window.__radarSnap.providers[0];
      const result = {...provider.allItems[0], id:'claude:result-test', status:'result', statusLabel:'有结果'};
      provider.allItems.push(result);
      const click = selector => document.querySelector(selector).click();
      click('[data-ar-view="recent"]');
      const list = () => [...document.querySelectorAll('.ar-recent .ar-session-row')];
      const input = document.getElementById('ar-search-input');
      const entries = window.__radarSnap.providers.flatMap(p => p.allItems).sort((a,b)=>b.updatedAt-a.updatedAt);
      const ids = list().map(r=>r.dataset.arOpenDetail);
      const color = selector => getComputedStyle(document.querySelector(selector)).color;
      const metrics = ['waiting','running','result'];
      const stats = metrics.map(key=>color('#ar-stat-'+key));
      const pills = metrics.map(key=>color('.ar-session-row[data-status="'+key+'"] .ar-status-pill'));
      const avatarFills = new Set(list().map(row=>getComputedStyle(row.querySelector('.ar-avatar')).backgroundColor));
      click('[data-ar-stat="result"]');
      const filtered = list().map(row=>row.dataset.status);
      input.value='no-such-session';
      input.dispatchEvent(new Event('input'));
      const empty = document.querySelectorAll('#ar-groups .ar-group-empty').length;
      click('#ar-clear');
      const reset = input.value === '' && list().length === ids.length;
      click('[data-ar-view="groups"]');
      provider.allItems.pop();
      return {ids,stats,pills,avatarFills:avatarFills.size,expected:entries.map(item=>item.id),filtered,empty,reset};
    })()`);
    assert.deepEqual(stream.ids,stream.expected);
    assert.deepEqual(stream.stats,stream.pills,'统计数字与行内状态颜色一致');
    assert.equal(new Set(stream.stats).size,3,'待回复、运行中和有结果各有独立颜色');
    assert.equal(stream.avatarFills,1,'头像底色不与状态色竞争');
    assert.deepEqual(stream.filtered, ['result']);
    assert.equal(stream.empty,1);
    assert.equal(stream.reset,true);
    // 2. Test provider filter + expand group + detail modal + Esc close
    const filterCheck = await session.evaluate(`(() => {
      const waitingTile = document.querySelector('.ar-stat-tile[data-metric="waiting"][data-has-value="true"]');
      const waitingPing = waitingTile ? getComputedStyle(waitingTile, '::after').content : 'none';
      document.querySelector('[data-ar-filter="claude"]').click();
      const onlyClaude = document.querySelectorAll('#ar-groups .ar-group-card').length;
      const beforeExpand = document.querySelectorAll('#ar-groups .ar-session-row').length;
      const totalLabelBefore = (document.querySelector('[data-ar-toggle-group="claude"]')?.textContent || '').trim();
      document.querySelector('[data-ar-toggle-group="claude"]').click();
      const afterExpand = document.querySelectorAll('#ar-groups .ar-session-row').length;
      const totalLabelAfter = (document.querySelector('[data-ar-toggle-group="claude"]')?.textContent || '').trim();
      document.querySelector('[data-ar-open-detail="claude:run-1"]').click();
      const detailOpen = !document.getElementById('ar-detail-backdrop').hidden;
      const detailTitle = document.getElementById('ar-detail-title').textContent;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const detailClosed = document.getElementById('ar-detail-backdrop').hidden;
      document.querySelector('[data-ar-filter="all"]').click();
      document.getElementById('ar-done-toggle').click();
      const doneDots = [...document.querySelectorAll('#ar-done-list .ar-done-row .ar-done-dot')].map((el) => el.dataset.provider);
      document.getElementById('ar-done-toggle').click();
      return { waitingPing, onlyClaude, beforeExpand, afterExpand, totalLabelBefore, totalLabelAfter, detailOpen, detailTitle, detailClosed, doneDots };
    })()`);
    assert.notEqual(filterCheck.waitingPing, 'none', 'R4: 等你 > 0 时应显示朱砂呼吸点伪元素');
    assert.equal(filterCheck.onlyClaude, 1);
    assert.equal(filterCheck.beforeExpand, 3);
    assert.equal(filterCheck.afterExpand, 4);
    assert.equal(filterCheck.totalLabelBefore, '显示 3 / 共 28 条 →');
    assert.equal(filterCheck.totalLabelAfter, '收起 · 最近 4 / 共 28 条 ↑');
    assert.ok(filterCheck.doneDots.length > 0 && filterCheck.doneDots.every(Boolean), 'R2: 今天办完每行应带来源色点');
    assert.equal(filterCheck.detailOpen, true);
    assert.equal(filterCheck.detailTitle, '原创AI造桥负责人');
    assert.equal(filterCheck.detailClosed, true);
    console.log('  PASS  供应商筛选、展开口径、完成列表来源点、等你呼吸点与详情弹窗正常');

    // 3. Test dismiss waiting -> switches left inbox to serene compact empty state ("现在没有事等你")
    await session.evaluate(`document.querySelector('[data-ar-act="dismiss-waiting"]').click()`);
    await session.evaluate(`new Promise((r) => setTimeout(r, 120))`);
    const calmState = await session.evaluate(`(() => {
      const emptyEl = document.querySelector('#ar-inbox-card .ar-inbox-empty');
      return {
        emptyTitle: emptyEl?.querySelector('b')?.textContent || '',
        emptyHeight: emptyEl ? Math.round(emptyEl.getBoundingClientRect().height) : 999,
        restoreVisible: !document.getElementById('ar-restore-dismissed').hidden,
        doneExpandedBefore: document.getElementById('ar-done-banner').dataset.expanded
      };
    })()`);
    assert.equal(calmState.emptyTitle, '现在没有事等你');
    assert.ok(calmState.emptyHeight > 0 && calmState.emptyHeight <= 110, `R1: 空态应压缩为单行紧凑条，实际高度 ${calmState.emptyHeight}px`);
    assert.equal(calmState.restoreVisible, true);
    console.log('  PASS  标记已处理后左栏切换为单行紧凑空闲态并支持一键恢复');

    // 4. Test leaving agents pauses watch
    await session.evaluate(`document.querySelector('.nav-item[data-page="shelf"]').click()`);
    await session.evaluate(`new Promise((r) => setTimeout(r, 80))`);
    const watchAfterLeave = await session.evaluate(`window.__radarLog.watch`);
    assert.equal(watchAfterLeave[watchAfterLeave.length - 1], false, 'Leaving AI 看板 must stop live watching');
    assert.equal(errors.length, 0, `Unexpected page errors: ${errors.join('; ')}`);
    console.log('  PASS  离开页面自动停止轮询，零控制台异常');
  } finally {
    if (session) await session.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
