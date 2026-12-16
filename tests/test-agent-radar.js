'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { SuiraStore } = require('../lib/store');
const {
  scanAgentSessions, createAgentRadarService, classifySession,
  extractBadge, formatDurationZh, stripUnsafeText
} = require('../lib/agent-radar');
const { registerAgentRadarIpc } = require('../lib/agent-radar-ipc');

async function makeRoot(prefix = 'agent-radar-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeLog(filePath, events, mtime = Date.now()) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, events.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8');
  await fs.utimes(filePath, mtime / 1000, mtime / 1000);
  return filePath;
}

function iso(time) {
  return new Date(time).toISOString();
}

function tempStore() {
  const state = {
    agentRadarName: '', agentRadarNotifyWaiting: false, agentRadarDismissed: {}
  };
  return {
    getSettings: () => ({ ...state }),
    updateSettings: async patch => Object.assign(state, patch),
    state
  };
}

function claudeUser(sessionId, time, cwd = '') {
  return {
    type: 'user', timestamp: iso(time), sessionId, cwd,
    message: { role: 'user', content: '帮我整理这个项目的实现计划' }
  };
}

function claudeQuestion(sessionId, time, cwd = '') {
  return {
    type: 'assistant', timestamp: iso(time), sessionId, cwd,
    message: {
      role: 'assistant', model: 'claude-test', content: [{
        type: 'tool_use', name: 'AskUserQuestion', input: {
          question: '要使用哪种方案？', options: [{ label: '方案一' }, { label: '方案二' }]
        }
      }]
    }
  };
}

async function makeFixture(prefix = 'agent-radar-fixture-', now = Date.now()) {
  const homeDir = await makeRoot(prefix);
  const root = {
    homeDir, now,
    claude: path.join(homeDir, '.claude', 'projects', 'demo'),
    antigravity: path.join(homeDir, '.gemini', 'antigravity', 'brain'),
    gpt: path.join(homeDir, '.codex', 'sessions', '2026', '12', '16')
  };
  return root;
}

test('helper formatting, badge, sanitizer, and all seven classifications', () => {
  const now = new Date(2026, 11, 16, 12, 0, 0).getTime();
  assert.equal(extractBadge('项目 migration'), '项');
  assert.equal(extractBadge('claude work'), 'C');
  assert.equal(extractBadge('***'), 'A');
  assert.equal(formatDurationZh(75 * 60000), '1 小时 15 分');
  assert.doesNotMatch(stripUnsafeText('<t3_code_instructions>private</t3_code_instructions> sk-abcdefghijklmnopqrstuvwxyz'), /private|sk-/i);
  const timestamp = offset => now - offset;
  assert.equal(classifySession({ waiting: true, updatedAt: timestamp(60000) }, now), 'waiting');
  assert.equal(classifySession({ active: true, updatedAt: timestamp(60000) }, now), 'running');
  assert.equal(classifySession({ background: true, updatedAt: timestamp(5 * 60000) }, now), 'background');
  assert.equal(classifySession({ active: true, background: true, updatedAt: timestamp(60000) }, now), 'background');
  assert.equal(classifySession({ finished: true, updatedAt: timestamp(30 * 60000) }, now), 'result');
  assert.equal(classifySession({ finished: true, updatedAt: timestamp(4 * 3600000) }, now), 'done_today');
  assert.equal(classifySession({ stopped: true, updatedAt: timestamp(4 * 3600000) }, now), 'stopped_today');
  assert.equal(classifySession({ updatedAt: timestamp(48 * 3600000) }, now), 'stale');
});

test('scan parses Claude, Antigravity, and GPT formats into the exact provider set', async t => {
  const fixture = await makeFixture('agent-radar-fixture-', new Date(2026, 11, 16, 12, 0, 0).getTime());
  t.after(() => fs.rm(fixture.homeDir, { recursive: true, force: true }));
  const { now, claude, antigravity, gpt, homeDir } = fixture;
  await writeLog(path.join(claude, 'wait.jsonl'), [
    claudeUser('wait', now - 2 * 60000), claudeQuestion('wait', now - 60000)
  ], now - 60000);
  await writeLog(path.join(claude, 'run.jsonl'), [claudeUser('run', now - 30000)], now - 30000);
  await writeLog(path.join(claude, 'background.jsonl'), [
    claudeUser('background', now - 5 * 60000),
    { type: 'assistant', timestamp: iso(now - 5 * 60000), sessionId: 'background',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Task', input: { description: 'subagent active' } }] } }
  ], now - 5 * 60000);
  await writeLog(path.join(claude, 'stale.jsonl'), [
    { ...claudeUser('stale', now - 48 * 3600000), type: 'summary', summary: 'old' }
  ], now - 48 * 3600000);
  await writeLog(path.join(antigravity, 'ag-wait', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(now - 60000),
      content: '生成一个发布清单' },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'WAITING', created_at: iso(now - 30000),
      tool_calls: [{ name: 'ask_question', args: { question: '是否继续？' } }] }
  ], now - 30000);
  await writeLog(path.join(antigravity, 'ag-done', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(now - 4 * 3600000),
      content: '发布清单已经完成' }
  ], now - 4 * 3600000);
  await writeLog(path.join(gpt, 'gpt-run.jsonl'), [
    { type: 'session_meta', payload: { id: 'gpt-run', timestamp: iso(now - 60000), cwd: homeDir } },
    { type: 'event_msg', payload: { type: 'task_started', timestamp: iso(now - 30000) } }
  ], now - 30000);
  await writeLog(path.join(gpt, 'gpt-result.jsonl'), [
    { type: 'session_meta', payload: { id: 'gpt-result', timestamp: iso(now - 3600000), cwd: homeDir } },
    { type: 'event_msg', payload: { type: 'task_complete', timestamp: iso(now - 25 * 60000) } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: '整理好了' } }
  ], now - 25 * 60000);
  await fs.writeFile(path.join(homeDir, '.codex', 'session_index.jsonl'), JSON.stringify({
    id: 'gpt-result', thread_name: 'GPT 索引标题', updated_at: iso(now - 25 * 60000)
  }) + '\n', 'utf8');

  const fileCache = new Map();
  const fileIndexCache = new Map();
  const scanOptions = { homeDir, now, settings: { greetingName: 'huihui', notifyWaiting: true }, fileCache, fileIndexCache };
  const snapshot = await scanAgentSessions(scanOptions);
  assert.deepEqual(snapshot.providers.map(provider => provider.id), ['claude', 'antigravity', 'gpt']);
  const all = snapshot.providers.flatMap(provider => provider.allItems);
  const statusById = Object.fromEntries(all.map(item => [item.id, item.status]));
  assert.equal(statusById['claude:wait'], 'waiting');
  assert.equal(statusById['claude:run'], 'running');
  assert.equal(statusById['claude:background'], 'background');
  assert.equal(statusById['claude:stale'], 'stale');
  assert.equal(statusById['antigravity:ag-wait'], 'waiting');
  assert.equal(statusById['antigravity:ag-done'], 'done_today');
  assert.equal(statusById['gpt:gpt-run'], 'running', JSON.stringify(all.map(item => [item.id, item.status, item.sourcePath])));
  assert.equal(statusById['gpt:gpt-result'], 'result');
  assert.equal(all.find(item => item.id === 'gpt:gpt-result').title, 'GPT 索引标题');
  assert.equal(snapshot.waitingItems.length, 2);
  assert.equal(snapshot.summary.runningDirect, 2);
  assert.equal(snapshot.greeting.headline, '中午好，huihui');
});

test('dismissed sessions reappear when their source mtime advances', async t => {
  const fixture = await makeFixture('agent-radar-dismiss-');
  t.after(() => fs.rm(fixture.homeDir, { recursive: true, force: true }));
  const sessionPath = path.join(fixture.claude, 'waiting.jsonl');
  await writeLog(sessionPath, [
    claudeUser('dismiss-me', fixture.now - 120000), claudeQuestion('dismiss-me', fixture.now - 60000)
  ], fixture.now - 60000);
  const store = tempStore();
  const service = createAgentRadarService({ store, getHomeDir: () => fixture.homeDir });
  t.after(() => service.dispose());
  let snapshot = await service.getSnapshot({ force: true });
  assert.equal(snapshot.waitingItems.length, 1);
  const waiting = snapshot.waitingItems[0];
  await service.performAction({ type: 'dismiss-waiting', sessionId: waiting.id });
  snapshot = await service.getSnapshot({ force: true });
  assert.equal(snapshot.waitingItems.length, 0);
  assert.equal(snapshot.dismissedWaitingCount, 1);
  await fs.utimes(sessionPath, (waiting.updatedAt + 2000) / 1000, (waiting.updatedAt + 2000) / 1000);
  snapshot = await service.getSnapshot({ force: true });
  assert.equal(snapshot.waitingItems.length, 1);
  assert.equal(snapshot.dismissedWaitingCount, 0);
});

test('session actions reject unknown IDs and unsafe/non-directory targets', async t => {
  const fixture = await makeFixture('agent-radar-security-');
  t.after(() => fs.rm(fixture.homeDir, { recursive: true, force: true }));
  const asFile = path.join(fixture.homeDir, 'not-a-directory.txt');
  await fs.writeFile(asFile, 'plain file');
  await writeLog(path.join(fixture.claude, 'file-cwd.jsonl'), [
    claudeUser('file-cwd', fixture.now - 60000, asFile)
  ], fixture.now - 60000);
  await writeLog(path.join(fixture.claude, 'missing-cwd.jsonl'), [
    claudeUser('missing-cwd', fixture.now - 60000, path.join(fixture.homeDir, 'missing'))
  ], fixture.now - 60000);
  const service = createAgentRadarService({ store: tempStore(), getHomeDir: () => fixture.homeDir });
  t.after(() => service.dispose());
  await service.getSnapshot({ force: true });
  await assert.rejects(service.performAction({ type: 'open-dir', sessionId: 'claude:forged' }), /未知/);
  await assert.rejects(service.performAction({ type: 'open-dir', sessionId: 'claude:file-cwd' }), /路径不存在/);
  await assert.rejects(service.performAction({ type: 'open-dir', sessionId: 'claude:missing-cwd' }), /路径不存在/);
  await fs.rm(path.join(fixture.claude, 'missing-cwd.jsonl'));
  await assert.rejects(service.performAction({
    type: 'reveal-log', sessionId: 'claude:missing-cwd'
  }, { showItemInFolder() {} }), /路径不存在/);
});

test('IPC validates actions/settings and store caps persisted dashboard values', async t => {
  const root = await makeRoot('agent-radar-store-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new SuiraStore(path.join(root, 'suira-data.json'));
  const service = createAgentRadarService({ store, getHomeDir: () => root });
  t.after(() => service.dispose());
  const handlers = new Map();
  registerAgentRadarIpc({ handle: (channel, handler) => handlers.set(channel, handler), service });
  const update = handlers.get('agents:settings:update');
  const result = await update({}, { greetingName: '  '.padEnd(4, ' ') + 'n'.repeat(30), notifyWaiting: true });
  assert.equal(result.snapshot.settings.greetingName.length, 24);
  assert.equal(result.snapshot.settings.notifyWaiting, true);
  await assert.rejects(update({}, { notifyWaiting: 'yes' }), /布尔/);
  await assert.rejects(update({}, { path: 'C:\\raw-path' }), /设置/);
  await assert.rejects(handlers.get('agents:action')({}, { type: 'open-dir', sessionId: 'fake' }), /未知/);
  await assert.rejects(handlers.get('agents:action')({}, { type: 'delete', sessionId: 'fake' }), /操作/);

  const dismissed = Object.fromEntries(Array.from({ length: 205 }, (_, index) => [`session-${index}`, index + 1]));
  await store.updateSettings({
    agentRadarName: '  ' + 'x'.repeat(40) + '  ',
    agentRadarNotifyWaiting: true,
    agentRadarDismissed: { ...dismissed, invalid: 'nope', zero: 0, negative: -1 }
  });
  const settings = store.getSettings();
  assert.equal(settings.agentRadarName.length, 24);
  assert.equal(settings.agentRadarNotifyWaiting, true);
  assert.equal(Object.keys(settings.agentRadarDismissed).length, 200);
  assert.equal(Object.hasOwn(settings.agentRadarDismissed, 'invalid'), false);
  await store.dispose();
});

test('live read-only home scan returns the public contract promptly', async () => {
  const started = Date.now();
  const snapshot = await scanAgentSessions({ homeDir: os.homedir() });
  const elapsed = Date.now() - started;
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.providers.length, 3);
  assert.deepEqual(snapshot.providers.map(provider => provider.id), ['claude', 'antigravity', 'gpt']);
  assert.ok(Number.isFinite(snapshot.scannedAt));
  assert.ok(snapshot.updatedLabel);
  assert.ok(snapshot.summary && Number.isFinite(snapshot.summary.totalSessions));
  assert.ok(elapsed < 10000, `home scan took ${elapsed}ms`);
});


test('watching notifies newly waiting sessions and refuses to poll while hidden', async t => {
  const fixture = await makeFixture('agent-radar-watch-');
  t.after(() => fs.rm(fixture.homeDir, { recursive: true, force: true }));
  const store = tempStore();
  store.state.agentRadarNotifyWaiting = true;
  let visible = false;
  const notifications = [];
  const service = createAgentRadarService({
    store, getHomeDir: () => fixture.homeDir, canWatch: () => visible,
    pollIntervalMs: 1000, notifyWaitingFn: item => notifications.push(item.id)
  });
  t.after(() => service.dispose());
  await service.getSnapshot({ force: true });
  assert.equal(service.setWatching(true), false);
  await writeLog(path.join(fixture.claude, 'new-waiting.jsonl'), [
    claudeUser('new-waiting', fixture.now - 30000), claudeQuestion('new-waiting', fixture.now - 10000)
  ], fixture.now - 10000);
  visible = true;
  assert.equal(service.setWatching(true), true);
  const deadline = Date.now() + 1500;
  while (!notifications.length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual(notifications, ['claude:new-waiting']);
  visible = false;
  service.setWatching(false);
});

test('parses all today sessions beyond 60 and reports truncation accurately for older archives', async t => {
  const fixedNow = new Date(2026, 11, 16, 16, 0, 0).getTime();
  const fixture = await makeFixture('agent-radar-cap-', fixedNow);
  t.after(() => fs.rm(fixture.homeDir, { recursive: true, force: true }));
  // 65 sessions completed earlier today (>2h ago) for Claude: none should be dropped from doneToday.
  for (let i = 0; i < 65; i += 1) {
    const ts = fixture.now - (3 * 60 + i) * 60000;
    await writeLog(path.join(fixture.claude, `today-${i}.jsonl`), [
      claudeUser(`today-${i}`, ts - 60000),
      { type: 'assistant', sessionId: `today-${i}`, timestamp: new Date(ts).toISOString(),
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `完成 ${i}` }] } }
    ], ts);
  }
  // 65 stale sessions from 3 days ago for GPT: capped at 60 loaded with truncatedCount === 5.
  const staleBase = fixture.now - 3 * 24 * 3600_000;
  for (let i = 0; i < 65; i += 1) {
    const ts = staleBase - i * 60000;
    await writeLog(path.join(fixture.gpt, `old-${i}.jsonl`), [
      { type: 'session_meta', timestamp: new Date(ts - 60000).toISOString(), payload: { id: `old-${i}`, cwd: fixture.projectDir } },
      { type: 'event_msg', timestamp: new Date(ts - 30000).toISOString(), payload: { type: 'user_message', text: `旧会话 ${i}` } },
      { type: 'event_msg', timestamp: new Date(ts).toISOString(), payload: { type: 'task_complete', text: `已结束 ${i}` } }
    ], ts);
  }
  const snapshot = await scanAgentSessions({
    homeDir: fixture.homeDir, now: fixture.now, fileCache: new Map(), fileIndexCache: new Map()
  });
  const claude = snapshot.providers.find(p => p.id === 'claude');
  const gpt = snapshot.providers.find(p => p.id === 'gpt');
  assert.equal(claude.loadedCount, 65);
  assert.equal(claude.truncatedCount, 0);
  assert.equal(claude.isTruncated, false);
  assert.equal(snapshot.summary.doneToday, 65);

  assert.equal(gpt.counts.total, 65);
  assert.equal(gpt.loadedCount, 60);
  assert.equal(gpt.truncatedCount, 5);
  assert.equal(gpt.isTruncated, true);
  assert.match(gpt.footerLine, /另有 5 条更早记录未载入/);
});

test('Antigravity tracks pending async delegates/subagents, trailing GENERIC tool turns, and ignores stale head delegates', async t => {
  const fixedNow = new Date(2026, 11, 16, 18, 0, 0).getTime();
  const fixture = await makeFixture('agent-radar-ag-live-', fixedNow);
  t.after(() => fs.rm(fixture.homeDir, { recursive: true, force: true }));
  const { now, antigravity, homeDir } = fixture;

  // 1) Pending async delegate_task launched 1 hour ago + PLANNER_RESPONSE (DONE) + low-priority restart notice -> background
  const pendingTaskId = 'node:delegated-task:cmd:pending-1';
  await writeLog(path.join(antigravity, 'ag-delegate-bg', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(now - 70 * 60000), content: '帮我审查今天的改动' },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(now - 65 * 60000),
      tool_calls: [{ name: 'mcp_t3-code_delegate_task', args: { role: 'review' } }] },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(now - 64 * 60000),
      content: `Created At: ${iso(now - 64 * 60000)}\nCompleted At: ${iso(now - 64 * 60000)}\n${JSON.stringify({ taskId: pendingTaskId, status: 'starting', workState: 'working' })}` },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(now - 63 * 60000), content: '已交给评审，等待返回。' },
    { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(now - 60 * 60000),
      content: 'The following is a <SYSTEM_MESSAGE>\n[Message] sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.' }
  ], now - 60 * 60000);

  // 2) Async delegate_task that subsequently completed via callback -> result (NOT background)
  const doneTaskId = 'node:delegated-task:cmd:done-2';
  await writeLog(path.join(antigravity, 'ag-delegate-done', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(now - 40 * 60000), content: '提交评审' },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(now - 39 * 60000),
      content: JSON.stringify({ taskId: doneTaskId, status: 'starting', workState: 'working' }) },
    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(now - 20 * 60000),
      content: `<USER_REQUEST>\nDelegated task ${doneTaskId} (Review) in child thread thread:1 [completed]:\nVERDICT: APPROVED` },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(now - 18 * 60000), content: '评审已通过。' }
  ], now - 18 * 60000);

  // 3) Cancelled delegate_task (cancel_requested) followed by PLANNER_RESPONSE (DONE) -> result
  const cancelTaskId = 'node:delegated-task:cmd:cancel-3';
  await writeLog(path.join(antigravity, 'ag-delegate-cancel', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(now - 35 * 60000), content: '取消超时评审' },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(now - 34 * 60000),
      content: JSON.stringify({ taskId: cancelTaskId, status: 'starting', workState: 'working' }) },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(now - 10 * 60000),
      content: JSON.stringify({ taskId: cancelTaskId, status: 'cancel_requested' }) },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(now - 9 * 60000), content: '已取消。' }
  ], now - 9 * 60000);

  // 4) Trailing MODEL GENERIC DONE (tool just returned, model thinking for 4 minutes) -> running
  // Even if stdout quotes background task text, a completed command must NOT falsely trigger background.
  await writeLog(path.join(antigravity, 'ag-thinking', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(now - 6 * 60000), content: '分析性能瓶颈' },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(now - 5 * 60000),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(now - 4 * 60000),
      content: 'Created At: 2026-12-16T17:56:00+08:00\nCompleted At: 2026-12-16T17:56:05+08:00\nCommand exited with code 0.\nTool is running as a background task with task id: fake/99' }
  ], now - 4 * 60000);

  // 5) Pending invoke_subagent after PLANNER_RESPONSE (DONE) 45m ago -> background
  await writeLog(path.join(antigravity, 'ag-subagent-bg', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(now - 50 * 60000), content: '派发调研子代理' },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(now - 46 * 60000),
      content: JSON.stringify({ conversationId: 'subagent-conv-001', status: 'running' }) },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(now - 45 * 60000), content: '子代理正在后台调研。' }
  ], now - 45 * 60000);

  // 6) Large (> 80KB) transcript with an old head delegate whose completion was truncated in middle -> result (NOT stuck in background)
  const filler = 'x'.repeat(1200);
  const largeEvents = [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(now - 120 * 60000), content: '长会话测试' },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(now - 119 * 60000),
      content: JSON.stringify({ taskId: 'node:delegated-task:old-head-only', status: 'starting', workState: 'working' }) }
  ];
  for (let i = 3; i <= 85; i += 1) {
    largeEvents.push({
      step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: iso(now - (115 - i) * 60000), content: `中间步骤 ${i} ${filler}`
    });
  }
  largeEvents.push({
    step_index: 86, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: iso(now - 15 * 60000), content: '全部完成。'
  });
  await writeLog(path.join(antigravity, 'ag-large-head-delegate', '.system_generated', 'logs', 'transcript.jsonl'), largeEvents, now - 15 * 60000);

  const snapshot = await scanAgentSessions({
    homeDir, now, fileCache: new Map(), fileIndexCache: new Map()
  });
  const ag = snapshot.providers.find(p => p.id === 'antigravity');
  const statusById = Object.fromEntries(ag.allItems.map(item => [item.id, item.status]));
  assert.equal(statusById['antigravity:ag-delegate-bg'], 'background');
  assert.equal(statusById['antigravity:ag-delegate-done'], 'result');
  assert.equal(statusById['antigravity:ag-delegate-cancel'], 'result');
  assert.equal(statusById['antigravity:ag-thinking'], 'running');
  assert.equal(statusById['antigravity:ag-subagent-bg'], 'background');
  assert.equal(statusById['antigravity:ag-large-head-delegate'], 'result');
  assert.equal(snapshot.summary.background, 2);
  assert.equal(snapshot.summary.runningDirect, 1);
  assert.equal(snapshot.summary.running, 3);
});
