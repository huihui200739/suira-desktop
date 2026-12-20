'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const PROVIDERS = [
  { id: 'claude', name: 'Claude', tone: 'amber' },
  { id: 'antigravity', name: '反重力', tone: 'violet' },
  { id: 'gpt', name: 'GPT', tone: 'teal' }
];
const STATUSES = ['waiting', 'running', 'background', 'result', 'done_today', 'stopped_today', 'stale'];
const STATUS_ORDER = new Map(STATUSES.map((status, index) => [status, index]));
const BADGE_TONES = ['amber', 'blue', 'teal', 'violet', 'pink', 'green', 'indigo', 'coral'];
const parsedFileCache = new Map();
const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = 64 * 1024;
const ANTIGRAVITY_RUNNING_WINDOW_MS = 6 * 60000;
const ANTIGRAVITY_ASYNC_BG_WINDOW_MS = 6 * 3600000;
const MAX_FILES_PER_PROVIDER = 60;
const MAX_TODAY_FILES_PER_PROVIDER = 500;
const MAX_POLLED_FILES_PER_PROVIDER = 16;

function numericNow(value) {
  const result = typeof value === 'function' ? value() : value;
  return Number.isFinite(Number(result)) ? Number(result) : Date.now();
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 && value < 1e12 ? value * 1000 : value;
  if (typeof value !== 'string' || !value.trim()) return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function stripUnsafeText(value, maxLength = 500) {
  let text = String(value ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  text = text
    .replace(/<(t3_code_instructions|runtime_info|workspace_folders|system|instructions?|SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/?(?:USER_REQUEST|user_request)\b[^>]*>/gi, ' ')
    .replace(/\[(?:Image|Attached image)[^\]]*\]/gi, ' ')
    .replace(/The following is a\s*(?:<SYSTEM_MESSAGE>)?\s*not actually sent by the user[\s\S]*$/i, ' ')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{12,})\b/gi, '[redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/<[^>]{1,200}>/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
  const lines = text.split('\n').filter(line => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    return !/^(?:[a-z]:\\|\\\\|\/)(?:[^\s]*[\\/])?[^\s]*$/i.test(trimmed);
  });
  return lines.join(' ').replace(/\s+/g, ' ').slice(0, maxLength).trim();
}

function extractText(value, depth = 0) {
  if (depth > 5 || value == null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(item => extractText(item, depth + 1)).filter(Boolean).join(' ');
  if (typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text;
  if (typeof value.content === 'string' || Array.isArray(value.content)) return extractText(value.content, depth + 1);
  if (typeof value.message === 'string' || Array.isArray(value.message)) return extractText(value.message, depth + 1);
  if (typeof value.prompt === 'string') return value.prompt;
  return '';
}

function cleanTitle(value) {
  const text = stripUnsafeText(value, 140).split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  if (!text || /^(?:user|assistant|untitled|new chat|chat|session|conversation)$/i.test(text)) return '';
  return text;
}

function extractBadge(title) {
  const text = String(title || '').trim();
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u);
  if (cjk) return cjk[0];
  const ascii = text.match(/[A-Za-z0-9]/);
  return ascii ? ascii[0].toUpperCase() : 'A';
}

function hashTone(value) {
  let hash = 0;
  for (const char of String(value || '')) hash = (hash * 31 + char.codePointAt(0)) | 0;
  return BADGE_TONES[Math.abs(hash) % BADGE_TONES.length];
}

function formatDurationZh(durationMs) {
  const minutes = Math.max(0, Math.floor((Number(durationMs) || 0) / 60000));
  if (minutes < 1) return '不到 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

function buildGreeting(nowMs, greetingName = '', summary = {}) {
  const hour = new Date(nowMs).getHours();
  const period = hour < 6 ? 'dawn' : hour < 11 ? 'morning' : hour < 13 ? 'noon'
    : hour < 18 ? 'afternoon' : hour < 22 ? 'evening' : 'night';
  const salutations = {
    dawn: '夜深了', morning: '上午好', noon: '中午好', afternoon: '下午好',
    evening: '晚上好', night: '夜深了'
  };
  const rawName = cleanTitle(greetingName) || String(greetingName || '').trim().slice(0, 24);
  let fallbackName = '';
  if (!rawName) {
    try { fallbackName = String(os.userInfo().username || '').trim().slice(0, 24); } catch {}
  }
  const name = rawName || fallbackName;
  let subline = '暂未发现本地 AI 会话';
  if (summary.waiting) subline = `${summary.waiting} 个窗口停下来在等你回话`;
  else if (summary.running || summary.background) subline = '各条线都在自己往前走';
  else if (summary.result) subline = `${summary.result} 个窗口刚有新结果`;
  else if (summary.totalSessions) subline = '今天的会话都已收好';
  return { period, headline: name ? `${salutations[period]}，${name}` : salutations[period], subline };
}

function isSameLocalDay(timestamp, nowMs) {
  if (!timestamp) return false;
  const left = new Date(timestamp);
  const right = new Date(nowMs);
  return left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate();
}

function formatClock(timestamp) {
  return timestamp ? new Date(timestamp).toLocaleTimeString([], {
    hour: '2-digit', minute: '2-digit', hour12: false
  }) : '--:--';
}

function statusLabel(status, updatedAt, durationMs) {
  if (status === 'waiting') return `等你 · ${formatClock(updatedAt)}`;
  if (status === 'running') return `正在干 ${formatDurationZh(durationMs)}`;
  if (status === 'background') return '后台在跑';
  if (status === 'result') return '有结果';
  if (status === 'done_today') return '今天办完';
  if (status === 'stopped_today') return '今日已停';
  return '一天以上没动';
}

function classifySession(input = {}, nowValue = Date.now()) {
  const nowMs = numericNow(nowValue);
  const updatedAt = parseTimestamp(input.updatedAt) || nowMs;
  const age = Math.max(0, nowMs - updatedAt);
  if (input.waiting && age <= 86400000) return 'waiting';
  if (input.background && age <= (input.backgroundWindowMs || 720000)) return 'background';
  if (input.active && age <= (input.runningWindowMs || 180000)) return 'running';
  if (input.active && age <= (input.backgroundWindowMs || 720000)) return 'background';
  if (input.stopped && isSameLocalDay(updatedAt, nowMs)) return 'stopped_today';
  if (input.finished && age <= 7200000) return 'result';
  if (isSameLocalDay(updatedAt, nowMs)) return 'done_today';
  if (age > 86400000) return 'stale';
  return 'stale';
}

function compareItems(a, b) {
  return (STATUS_ORDER.get(a.status) - STATUS_ORDER.get(b.status)) || (b.updatedAt - a.updatedAt);
}

function safeJsonLines(text, dropPartialStart = false, dropPartialEnd = false) {
  let source = String(text || '');
  if (dropPartialStart) {
    const newline = source.indexOf('\n');
    source = newline < 0 ? '' : source.slice(newline + 1);
  }
  if (dropPartialEnd) {
    const newline = source.lastIndexOf('\n');
    source = newline < 0 ? '' : source.slice(0, newline);
  }
  return source.split(/\r?\n/).filter(Boolean).flatMap(line => {
    try {
      const parsed = JSON.parse(line);
      return parsed && typeof parsed === 'object' ? [parsed] : [];
    } catch { return []; }
  });
}

async function readParsedFile(filePath, stat, cache) {
  const memo = cache || parsedFileCache;
  const previous = memo.get(filePath);
  if (previous && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size) return previous.parsed;
  let parsed = [];
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    if (path.extname(filePath).toLowerCase() === '.json') {
      const size = Math.min(stat.size, HEAD_BYTES);
      const buffer = Buffer.alloc(size);
      if (size) await handle.read(buffer, 0, size, 0);
      const value = JSON.parse(buffer.toString('utf8'));
      parsed = Array.isArray(value) ? value : [value];
    } else if (stat.size <= HEAD_BYTES + TAIL_BYTES) {
      const buffer = Buffer.alloc(stat.size);
      if (stat.size) await handle.read(buffer, 0, stat.size, 0);
      parsed = safeJsonLines(buffer.toString('utf8'));
    } else {
      const head = Buffer.alloc(HEAD_BYTES);
      const tail = Buffer.alloc(TAIL_BYTES);
      await handle.read(head, 0, HEAD_BYTES, 0);
      await handle.read(tail, 0, TAIL_BYTES, Math.max(0, stat.size - TAIL_BYTES));
      const headEvents = safeJsonLines(head.toString('utf8'), false, true);
      const tailEvents = safeJsonLines(tail.toString('utf8'), true, false);
      parsed = headEvents.concat(tailEvents);
      Object.defineProperty(parsed, 'tailStartIndex', { value: headEvents.length, enumerable: false });
    }
  } catch {
    parsed = [];
  } finally {
    await handle?.close().catch(() => {});
  }
  memo.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
  while (memo.size > 1000) memo.delete(memo.keys().next().value);
  return parsed;
}

function normalizeRoots(value, fallback) {
  if (value == null) return fallback;
  return (Array.isArray(value) ? value : [value]).filter(item => typeof item === 'string' && item);
}

async function collectFiles(roots, extensions, maxDepth = 8, fileFilter = null) {
  const files = [];
  const seen = new Set();
  async function visit(target, depth) {
    if (files.length > 10000) return;
    let stat;
    try { stat = await fsp.stat(target); } catch { return; }
    if (stat.isFile()) {
      if (extensions.has(path.extname(target).toLowerCase()) && (!fileFilter || fileFilter(target))) {
        const canonical = path.resolve(target);
        if (!seen.has(canonical)) {
          seen.add(canonical);
          files.push({ path: canonical, mtimeMs: stat.mtimeMs, size: stat.size });
        }
      }
      return;
    }
    if (!stat.isDirectory() || depth >= maxDepth) return;
    let entries;
    try { entries = await fsp.readdir(target, { withFileTypes: true }); } catch { return; }
    // Reject irrelevant files before allocating full paths and stat requests.
    // Limit the number of concurrent jobs even in very large log directories.
    const jobs = [];
    for (const entry of entries) {
      if (entry.name === 'subagents' || entry.name === 'node_modules') continue;
      if (entry.isFile() && (!extensions.has(path.extname(entry.name).toLowerCase()) ||
          (fileFilter && !fileFilter(entry.name)))) continue;
      jobs.push(visit(path.join(target, entry.name), depth + 1));
      if (jobs.length >= 24) {
        await Promise.all(jobs);
        jobs.length = 0;
      }
    }
    await Promise.all(jobs);
  }
  await Promise.all(roots.map(root => visit(root, 0)));
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

async function collectIndexedFiles(roots, extensions, maxDepth, indexCache, nowMs, fileFilter = null, filterTag = '') {
  const memo = indexCache || parsedFileCache;
  const key = JSON.stringify([roots, [...extensions].sort(), maxDepth, filterTag]);
  const previous = memo.get(`index:${key}`);
  if (previous && previous.discovered > 0 && nowMs - previous.fullScanAt < 15000) {
    const recent = previous.files.slice(0, MAX_POLLED_FILES_PER_PROVIDER);
    const fresh = await Promise.all(recent.map(async file => {
      try {
        const stat = await fsp.stat(file.path);
        return { path: file.path, mtimeMs: stat.mtimeMs, size: stat.size };
      } catch { return null; }
    }));
    const byPath = new Map(previous.files.map(file => [file.path, file]));
    for (let index = 0; index < recent.length; index += 1) {
      const file = fresh[index];
      if (file) byPath.set(file.path, file);
      else byPath.delete(recent[index].path);
    }
    previous.files = [...byPath.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
    previous.discovered = Math.max(previous.files.length, previous.discovered - (recent.length - fresh.filter(Boolean).length));
    return { files: previous.files, discovered: previous.discovered };
  }
  const files = await collectFiles(roots, extensions, maxDepth, fileFilter);
  memo.set(`index:${key}`, { files, discovered: files.length, fullScanAt: nowMs });
  return { files, discovered: files.length };
}

function getEntryTime(entry) {
  return parseTimestamp(entry.timestamp || entry.created_at || entry.createdAt || entry.time);
}

function contentFromClaude(event) {
  return extractText(event?.message?.content ?? event?.content ?? event?.text ?? '');
}

function getClaudeToolCalls(event) {
  const content = event?.message?.content;
  return Array.isArray(content) ? content.filter(part => part?.type === 'tool_use') : [];
}

function askPromptFromTool(tool) {
  const input = tool?.input || tool?.args || {};
  const options = Array.isArray(input.questions) ? input.questions.map(question => {
    const choices = Array.isArray(question?.options)
      ? question.options.map(option => option.label || option).join(' / ') : '';
    return `${question?.question || question?.prompt || ''} ${choices}`;
  }).join(' ') : '';
  return stripUnsafeText(input.question || input.prompt || input.message || options, 300);
}

function findFirstUserText(events, userTypes) {
  for (const event of events) {
    const type = String(event.type || event.source || '').toLowerCase();
    if (userTypes.some(candidate => type.includes(candidate))) {
      const text = cleanTitle(event.content ?? event.message?.content ?? event.prompt ?? event.text);
      if (text) return text;
    }
  }
  return '';
}

function getIndexTitle(indexMap, sessionId) {
  const entry = indexMap.get(sessionId);
  return entry ? cleanTitle(entry.thread_name || entry.threadName || entry.title) : '';
}

function timestampList(events) {
  return events.map(getEntryTime).filter(Boolean);
}

function eventMarkers(event) {
  const payload = eventPayload(event) || {};
  const calls = [payload.tool_calls, payload.tools, payload.content, payload.message?.content]
    .filter(Array.isArray).flat();
  const values = [event.type, event.subtype, event.source, event.status,
    payload.type, payload.status, payload.name, payload.command];
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue;
    const args = call.args || call.input || {};
    values.push(call.name, call.tool_name, call.type, args.name, args.description,
      args.command, args.reason, args.status);
  }
  return values.filter(value => typeof value === 'string').join(' ').slice(0, 1200);
}

function hasWaitingTool(event) {
  const calls = Array.isArray(event?.tool_calls) ? event.tool_calls : [];
  return calls.some(call => {
    const args = call?.args || call?.input || {};
    const prompt = [call?.name, args.status, args.reason, args.prompt,
      args.question, args.message].filter(value => typeof value === 'string').join(' ');
    return /ask_question|notify_user|BlockedOnUser|waiting for user/i.test(prompt);
  });
}

function makeSession(providerId, fields, nowMs, dismissedMap) {
  const provider = PROVIDERS.find(entry => entry.id === providerId);
  const updatedAt = parseTimestamp(fields.updatedAt) || nowMs;
  const startedAt = parseTimestamp(fields.startedAt) || updatedAt;
  const durationMs = Math.max(0, updatedAt - startedAt);
  const status = classifySession({ ...fields, updatedAt }, nowMs);
  const id = `${providerId}:${String(fields.sessionId || fields.fallbackId || 'unknown')}`;
  const dismissedAt = Number(dismissedMap?.[id]) || 0;
  const title = cleanTitle(fields.title) || `${provider.name} 会话`;
  const summary = stripUnsafeText(fields.summary || '', 320);
  const cwd = String(fields.cwd || '').slice(0, 4096);
  return {
    id, provider: providerId, providerName: provider.name, title, summary,
    badgeChar: extractBadge(title), badgeTone: hashTone(id), status,
    statusLabel: statusLabel(status, updatedAt, durationMs),
    waitingPrompt: status === 'waiting' ? stripUnsafeText(fields.waitingPrompt || summary, 300) : '',
    startedAt, updatedAt, durationMs, cwd,
    projectName: cleanTitle(fields.projectName || path.basename(cwd)) || '本地会话',
    model: stripUnsafeText(fields.model || '', 80),
    sourcePath: String(fields.sourcePath || ''), dismissed: dismissedAt >= updatedAt && dismissedAt > 0
  };
}

function decodeClaude(events, file, nowMs, dismissedMap, hint) {
  const idEvent = [...events].reverse().find(event => event.sessionId || event.session_id);
  const sessionId = idEvent?.sessionId || idEvent?.session_id || path.basename(file.path, '.jsonl');
  const titleEvent = [...events].reverse().find(event => event.type === 'custom-title' && (event.customTitle || event.title));
  const cwdEvent = [...events].reverse().find(event => event.cwd);
  const userText = findFirstUserText(events, ['user']);
  const title = cleanTitle(titleEvent?.customTitle || titleEvent?.title) || userText;
  const assistantEvents = events.filter(event => event.type === 'assistant' || event.message?.role === 'assistant');
  const lastAssistant = assistantEvents.at(-1);
  const summary = stripUnsafeText(contentFromClaude(lastAssistant)
    || events.filter(event => event.type === 'summary').at(-1)?.summary || '', 320);
  const lastUserAt = Math.max(0, ...events.filter(event => event.type === 'user').map(getEntryTime));
  const questions = assistantEvents.flatMap(event => getClaudeToolCalls(event)
    .filter(tool => /AskUserQuestion/i.test(tool.name || ''))
    .map(tool => ({ at: getEntryTime(event), text: askPromptFromTool(tool) })));
  const plainQuestion = [...assistantEvents].reverse().map(event => ({
    at: getEntryTime(event), text: stripUnsafeText(contentFromClaude(event), 300)
  })).find(entry => /[?\uff1f]\s*$/.test(entry.text));
  const lastQuestion = questions.at(-1) || plainQuestion;
  const waiting = Boolean(hint?.waiting || (lastQuestion && nowMs - lastQuestion.at <= 86400000
    && (!lastUserAt || lastQuestion.at >= lastUserAt)));
  const last = events.at(-1) || {};
  const lastAssistantIndex = lastAssistant ? events.lastIndexOf(lastAssistant) : -1;
  const latestToolCalls = getClaudeToolCalls(lastAssistant || {});
  const laterToolResults = events.slice(lastAssistantIndex + 1).flatMap(event => {
    const content = event?.message?.content;
    return Array.isArray(content) ? content.filter(part => part?.type === 'tool_result') : [];
  });
  const toolPending = latestToolCalls.some(call => !call.id
    || !laterToolResults.some(result => result.tool_use_id === call.id));
  const active = Boolean(last.type === 'progress' || /enqueue/i.test(last.type || '')
    || last.type === 'user' || toolPending || hint?.running);
  const background = Boolean(active && (events.slice(-24).some(event =>
    /subagent|background/i.test(eventMarkers(event))) || hint?.background));
  const stopped = /aborted|stopped|interrupt/i.test(`${last.type || ''} ${last.subtype || ''}`);
  const lastAssistantAt = getEntryTime(lastAssistant || {});
  const finished = Boolean(assistantEvents.length && lastAssistantAt >= lastUserAt && !toolPending && !waiting);
  const times = timestampList(events);
  return makeSession('claude', {
    sessionId, title, summary, cwd: cwdEvent?.cwd, model: lastAssistant?.message?.model,
    startedAt: Math.min(...times, file.mtimeMs),
    updatedAt: Math.max(file.mtimeMs, ...times, hint?.updatedAt || 0, hint?.running ? nowMs : 0),
    waiting, waitingPrompt: lastQuestion?.text || '', active, background, stopped, finished,
    sourcePath: file.path, fallbackId: file.path
  }, nowMs, dismissedMap);
}

function getAntigravityTitle(events) {
  const artifact = [...events].reverse().find(event => event.artifact_title || event.artifact?.title);
  const title = cleanTitle(artifact?.artifact_title || artifact?.artifact?.title);
  if (title) return title;
  for (const event of events) {
    const type = `${event.type || ''} ${event.source || ''}`.toLowerCase();
    if (!/user_input|user_explicit/.test(type)) continue;
    const raw = extractText(event.content ?? event.message?.content ?? event.prompt ?? event.text);
    const cleaned = cleanTitle(raw);
    if (!cleaned || /^Delegated task\s+node:/i.test(cleaned)) continue;
    return cleaned;
  }
  return findFirstUserText(events, ['user_input', 'user_explicit']);
}

function getAntigravitySummary(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    const text = stripUnsafeText(extractText(ev?.content || ev?.text || ev?.thinking || ''), 320);
    if (!text) continue;
    if (/^(?:Created At:|Delegated task\s+node:)/i.test(text)) continue;
    return text;
  }
  const last = events.at(-1) || {};
  return stripUnsafeText(extractText(last.content || last.text), 320);
}

function isAntigravityLowPriorityNotice(event) {
  const type = String(event?.type || '').toUpperCase();
  if (type === 'USER_SETTINGS_CHANGE') return true;
  if (type !== 'SYSTEM_MESSAGE') return false;
  const text = extractText(event?.content ?? event?.text ?? '');
  return /priority=MESSAGE_PRIORITY_LOW/i.test(text) && !/finished with result:/i.test(text);
}

function tryParseToolOutputJson(raw) {
  const body = String(raw || '').replace(/^(?:(?:Created|Completed) At:[^\r\n]*\r?\n)*/i, '').trim();
  if (!body.startsWith('{') || !body.endsWith('}')) return { body, json: null };
  try {
    const parsed = JSON.parse(body);
    return { body, json: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null };
  } catch {
    return { body, json: null };
  }
}

function findPendingAntigravityTasks(events) {
  const startIndex = Number.isInteger(events?.tailStartIndex) ? events.tailStartIndex : 0;
  const pendingDelegates = new Set();
  const pendingLocalTasks = new Set();
  const terminalStatuses = new Set([
    'completed', 'failed', 'cancelled', 'canceled', 'cancel_requested',
    'error', 'aborted', 'stopped', 'result_available'
  ]);
  const activeStatuses = new Set(['starting', 'running', 'queued', 'pending', 'in_progress', 'launched']);
  const activeWorkStates = new Set(['working', 'waiting_for_children']);

  for (let i = startIndex; i < events.length; i += 1) {
    const event = events[i];
    if (!event || typeof event !== 'object') continue;
    const type = String(event.type || '').toUpperCase();
    const source = String(event.source || '').toUpperCase();
    const raw = extractText(event.content ?? event.message?.content ?? event.prompt ?? event.text ?? '');
    if (!raw) continue;

    if (type === 'GENERIC' && source === 'MODEL') {
      const { body, json } = tryParseToolOutputJson(raw);
      if (json && typeof json.taskId === 'string' && json.taskId) {
        const st = String(json.status || '').toLowerCase();
        const ws = String(json.workState || '').toLowerCase();
        if (terminalStatuses.has(st) || terminalStatuses.has(ws)) {
          pendingDelegates.delete(json.taskId);
        } else if (activeStatuses.has(st) || activeWorkStates.has(ws)) {
          pendingDelegates.add(json.taskId);
        }
        continue;
      }
      if (json && typeof json.conversationId === 'string' && json.conversationId) {
        const st = String(json.status || '').toLowerCase();
        if (terminalStatuses.has(st)) pendingLocalTasks.delete(json.conversationId);
        else if (!st || activeStatuses.has(st)) pendingLocalTasks.add(json.conversationId);
        continue;
      }
      const bgStart = String(event.status || '').toUpperCase() === 'RUNNING'
        ? body.match(/^Tool is running as a background task with task id:\s*([^\s]+)/i)
        : null;
      if (bgStart) {
        pendingLocalTasks.add(bgStart[1]);
        continue;
      }
      if (!/^(?:Showing lines|Command exited)/i.test(body)) {
        const subStart = body.match(/^(?:Subagent|Launched subagent|Invoked subagent)[^\n]{0,120}\bconversationId\s*[:=]\s*["']?([A-Za-z0-9_-]{8,})/i);
        if (subStart) pendingLocalTasks.add(subStart[1]);
        const killed = body.match(/^(?:Killed|Cancelled|Canceled|Stopped)\s+(?:background\s+)?task\s*["']?([^\s"']+)/i);
        if (killed) pendingLocalTasks.delete(killed[1]);
      }
      continue;
    }

    if (/USER_INPUT|USER_EXPLICIT/i.test(`${type} ${source}`)) {
      const delegateDoneRe = /^\s*Delegated task\s+(\S+)[^\n]*?\[(completed|failed|cancelled|canceled|aborted|stopped|error|timed_out|timeout)\]/gim;
      for (const match of raw.matchAll(delegateDoneRe)) pendingDelegates.delete(match[1]);
      const subDoneRe = /^\s*(?:Subagent|Agent)\s+([A-Za-z0-9_-]{8,})[^\n]*?\[(completed|failed|cancelled|canceled|aborted|stopped|error)\]/gim;
      for (const match of raw.matchAll(subDoneRe)) pendingLocalTasks.delete(match[1]);
      continue;
    }

    if (type === 'SYSTEM_MESSAGE') {
      if (/All your subagents and background tasks have been stopped/i.test(raw)) {
        pendingLocalTasks.clear();
      }
      const bgDoneRe = /Task id\s+"([^"]+)"\s+(?:finished|completed|failed|cancelled|canceled|exited|stopped)/gi;
      for (const match of raw.matchAll(bgDoneRe)) pendingLocalTasks.delete(match[1]);
      const senderMatch = raw.match(/\bsender=([^\s]+)/i);
      if (senderMatch && pendingLocalTasks.has(senderMatch[1])) {
        pendingLocalTasks.delete(senderMatch[1]);
      }
    }
  }
  return { pendingDelegates, pendingLocalTasks };
}

function hasAntigravityAsyncToolCall(event) {
  const calls = Array.isArray(event?.tool_calls) ? event.tool_calls : [];
  return calls.some(call => /(?:delegate_task|invoke_subagent|run_workflow)/i.test(String(call?.name || call?.tool_name || '')));
}

function decodeAntigravity(events, file, nowMs, dismissedMap) {
  const last = [...events].reverse().find(event => !isAntigravityLowPriorityNotice(event)) || events.at(-1) || {};
  const sessionId = last.session_id || last.sessionId || events.find(event => event.session_id || event.sessionId)?.session_id
    || path.basename(path.dirname(path.dirname(path.dirname(file.path))));
  const userEvents = events.filter(event => /USER_INPUT|USER_EXPLICIT/i.test(`${event.type || ''} ${event.source || ''}`));
  const askEvent = [...events].reverse().find(event => hasWaitingTool(event)
    || String(event.status || '').toUpperCase() === 'WAITING');
  const askCalls = askEvent?.tool_calls || [];
  const waitingPrompt = askCalls.map(call => {
    const args = call.args || call.input || {};
    return extractText(args.question || args.prompt || args.message || args.content || call.name);
  }).map(value => stripUnsafeText(value, 200)).filter(Boolean).join(' ');
  const askIndex = askEvent ? events.lastIndexOf(askEvent) : -1;
  const lastUserIndex = userEvents.length ? events.lastIndexOf(userEvents.at(-1)) : -1;
  const waiting = Boolean(askEvent && askIndex > lastUserIndex);
  const lastStatus = String(last.status || '').toUpperCase();
  const lastType = String(last.type || '').toUpperCase();
  const lastSource = String(last.source || '').toUpperCase();
  const pendingTools = Array.isArray(last.tool_calls) && last.tool_calls.length > 0;
  const isGenericToolReturn = lastType === 'GENERIC' && !hasWaitingTool(last) && lastStatus !== 'WAITING';
  const isHighPriorityWake = lastType === 'SYSTEM_MESSAGE' && !isAntigravityLowPriorityNotice(last);
  const isCheckpoint = lastType === 'CHECKPOINT';
  const { pendingDelegates, pendingLocalTasks } = findPendingAntigravityTasks(events);
  const hasPendingAsync = pendingDelegates.size > 0 || pendingLocalTasks.size > 0;
  const stopped = /CANCEL|ABORT|STOP/i.test(`${lastStatus} ${lastType}`);
  const active = !stopped && !waiting && (lastStatus === 'RUNNING' || pendingTools
    || /USER_INPUT/i.test(lastType) || isGenericToolReturn || isHighPriorityWake || isCheckpoint);
  const background = !stopped && !waiting && (hasPendingAsync
    || Boolean(active && hasAntigravityAsyncToolCall(last)));
  const finished = !stopped && !waiting && !active && !background && !isGenericToolReturn
    && ['DONE', 'COMPLETED'].includes(lastStatus)
    && (lastType === 'PLANNER_RESPONSE' || (lastSource === 'MODEL' && lastType !== 'GENERIC'));
  const times = timestampList(events);
  const cwdEvent = [...events].reverse().find(event => event.cwd || event.workspace);
  const sessionKey = String(sessionId || path.dirname(file.path));
  return makeSession('antigravity', {
    sessionId: sessionKey, title: getAntigravityTitle(events),
    summary: getAntigravitySummary(events),
    cwd: cwdEvent?.cwd || cwdEvent?.workspace, model: last.model || events.find(event => event.model)?.model,
    startedAt: Math.min(...times, file.mtimeMs), updatedAt: Math.max(file.mtimeMs, ...times),
    waiting, waitingPrompt, active, background, stopped, finished,
    runningWindowMs: ANTIGRAVITY_RUNNING_WINDOW_MS,
    backgroundWindowMs: hasPendingAsync ? ANTIGRAVITY_ASYNC_BG_WINDOW_MS : undefined,
    sourcePath: file.path
  }, nowMs, dismissedMap);
}

function eventType(event) {
  return String(event?.payload?.type || event?.type || '').toLowerCase();
}

function eventPayload(event) {
  return event?.payload && typeof event.payload === 'object' ? event.payload : event;
}

function codexText(event) {
  if (!event) return '';
  const payload = eventPayload(event);
  return extractText(payload.content ?? payload.message ?? payload.text ?? payload.prompt);
}

function decodeGpt(events, file, nowMs, dismissedMap, indexMap) {
  const meta = events.find(event => event.type === 'session_meta')?.payload || {};
  const sessionId = meta.id || meta.session_id || path.basename(file.path, '.jsonl');
  const turns = events.filter(event => event.type === 'event_msg' || event.type === 'response_item');
  const last = turns.at(-1) || {};
  const lastType = eventType(last);
  const userEvents = turns.filter(event => /user_message|user_input/i.test(eventType(event))
    || eventPayload(event).role === 'user');
  const lastUser = userEvents.at(-1);
  const waitEvent = [...turns].reverse().find(event => /request_user_input|approval|question/i.test(eventType(event)));
  const waiting = Boolean(waitEvent && turns.indexOf(waitEvent) > turns.lastIndexOf(lastUser));
  const lastStarted = turns.map((event, index) => ({ event, index }))
    .filter(entry => eventType(entry.event) === 'task_started').at(-1);
  const lastComplete = turns.map((event, index) => ({ event, index }))
    .filter(entry => ['task_complete', 'turn_aborted'].includes(eventType(entry.event))).at(-1);
  const completed = Boolean(lastComplete && (!lastStarted || lastComplete.index > lastStarted.index));
  const active = Boolean((lastStarted && !completed) || /task_started|agent_message/i.test(lastType));
  const background = active && turns.slice(-20).some(event => /subagent|background|workflow/i.test(eventMarkers(event)));
  const stopped = Boolean(lastComplete && eventType(lastComplete.event) === 'turn_aborted' && !waiting);
  const assistant = [...turns].reverse().find(event => /agent_message/i.test(eventType(event))
    || eventPayload(event).role === 'assistant');
  const textSummary = stripUnsafeText(codexText(assistant), 320);
  const firstUserPrompt = userEvents.map(event => cleanTitle(codexText(event))).find(Boolean) || '';
  const title = getIndexTitle(indexMap, String(sessionId)) || firstUserPrompt
    || findFirstUserText(turns.map(event => ({ ...eventPayload(event), type: eventType(event) })), ['user_message', 'user_input']);
  const times = timestampList(events);
  const roots = Array.isArray(meta.runtime_workspace_roots) ? meta.runtime_workspace_roots : [];
  return makeSession('gpt', {
    sessionId: String(sessionId), title,
    summary: textSummary || stripUnsafeText(codexText(last), 320),
    cwd: meta.cwd || roots[0], model: last.model || meta.model,
    startedAt: Math.min(...times, file.mtimeMs), updatedAt: Math.max(file.mtimeMs, ...times),
    waiting, waitingPrompt: codexText(waitEvent) || textSummary,
    active, background, stopped, finished: completed || Boolean(assistant), sourcePath: file.path
  }, nowMs, dismissedMap);
}

async function readIndex(indexPaths, cache) {
  const result = new Map();
  const files = await collectFiles(indexPaths, new Set(['.jsonl']), 0);
  for (const file of files.slice(0, 4)) {
    const events = await readParsedFile(file.path, file, cache);
    for (const event of events) {
      const payload = event.payload || event;
      const id = payload.id || payload.session_id;
      if (!id) continue;
      const previous = result.get(String(id));
      if (!previous || parseTimestamp(payload.updated_at) >= parseTimestamp(previous.updated_at)) {
        result.set(String(id), payload);
      }
    }
  }
  return result;
}

async function readClaudeHints(roots, cache) {
  const files = await collectFiles(roots, new Set(['.json']), 2);
  const hints = new Map();
  for (const file of files.slice(0, 60)) {
    const parsed = await readParsedFile(file.path, file, cache);
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const sessionId = entry.sessionId || entry.session_id || entry.id;
      if (!sessionId) continue;
      const pid = Number(entry.pid || entry.processId || 0);
      let running = Boolean(entry.running || String(entry.status || '').toLowerCase() === 'running');
      if (!running && pid > 0 && pid !== process.pid) {
        try { process.kill(pid, 0); running = true; }
        catch (error) { if (error.code === 'EPERM') running = true; }
      }
      hints.set(String(sessionId), {
        waiting: Boolean(entry.waiting || String(entry.status || '').toLowerCase() === 'waiting'), running,
        background: Boolean(entry.background), updatedAt: parseTimestamp(entry.updatedAt || entry.updated_at) || file.mtimeMs,
        startedAt: parseTimestamp(entry.startedAt || entry.started_at), title: entry.customTitle || entry.title || entry.name,
        summary: entry.summary || '', cwd: entry.cwd || '', sourcePath: file.path
      });
    }
  }
  return hints;
}

function rootsFor(homeDir, scanRoots = {}) {
  const root = path.resolve(homeDir);
  const claudeConfig = scanRoots.claude && !Array.isArray(scanRoots.claude)
    && typeof scanRoots.claude === 'object' ? scanRoots.claude : {};
  const gptConfig = scanRoots.gpt && !Array.isArray(scanRoots.gpt)
    && typeof scanRoots.gpt === 'object' ? scanRoots.gpt : {};
  const claudeProjects = normalizeRoots(scanRoots.claudeProjects ?? claudeConfig.projects
    ?? (typeof scanRoots.claude === 'string' || Array.isArray(scanRoots.claude) ? scanRoots.claude : null),
  [path.join(root, '.claude', 'projects')]);
  const claudeSessions = normalizeRoots(scanRoots.claudeSessions ?? claudeConfig.sessions,
    [path.join(root, '.claude', 'sessions')]);
  const antigravityDefault = [
    path.join(root, '.gemini', 'antigravity', 'brain'),
    path.join(root, '.t3', 'userdata', 'providers', 'antigravity')
  ];
  const antigravityConfig = scanRoots.antigravity && !Array.isArray(scanRoots.antigravity)
    && typeof scanRoots.antigravity === 'object' ? scanRoots.antigravity : {};
  const antigravityRoots = scanRoots.antigravityBrain || scanRoots.antigravityT3
    ? [scanRoots.antigravityBrain, scanRoots.antigravityT3].filter(Boolean)
    : antigravityConfig.brain || antigravityConfig.t3
      ? [antigravityConfig.brain, antigravityConfig.t3].filter(Boolean) : scanRoots.antigravity;
  const antigravity = normalizeRoots(antigravityRoots, antigravityDefault);
  const gpt = normalizeRoots(scanRoots.gptSessions ?? gptConfig.sessions ?? scanRoots.gpt,
    [path.join(root, '.codex', 'sessions')]);
  const gptIndex = normalizeRoots(scanRoots.gptIndex ?? scanRoots.sessionIndex ?? gptConfig.index,
    [path.join(root, '.codex', 'session_index.jsonl')]);
  const claude = normalizeRoots(scanRoots.claude, [...claudeProjects, ...claudeSessions]);
  return { claude, claudeProjects, claudeSessions, antigravity, gpt, gptIndex };
}

function buildProvider(provider, items, discovered, sources = [], detected = false) {
  const sorted = items.sort(compareItems);
  const counts = Object.fromEntries(STATUSES.map(status => [status, 0]));
  for (const item of sorted) {
    if (!item.dismissed || item.status !== 'waiting') counts[item.status] += 1;
  }
  const total = Math.max(sorted.length, discovered);
  const active = counts.waiting + counts.running + counts.background;
  const segments = [
    counts.waiting && `${counts.waiting} 等你`, counts.running && `${counts.running} 在干`,
    counts.background && `${counts.background} 后台`, counts.result && `${counts.result} 有结果`
  ].filter(Boolean);
  const visibleActive = sorted.filter(item => ['waiting', 'running', 'background'].includes(item.status));
  const recentResults = sorted.filter(item => item.status === 'result');
  let visibleItems = [...visibleActive, ...recentResults].slice(0, 7);
  if (!visibleItems.length && sorted.length) {
    visibleItems = [...sorted].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3);
  }
  const visibleIds = new Set(visibleItems.map(item => item.id));
  const hiddenCounts = Object.fromEntries(STATUSES.map(status => [status, 0]));
  for (const item of sorted) {
    if (!visibleIds.has(item.id) && !(item.status === 'waiting' && item.dismissed)) {
      hiddenCounts[item.status] += 1;
    }
  }
  const hiddenLabels = {
    waiting: '\u7b49\u4f60', running: '\u5728\u5e72', background: '\u540e\u53f0',
    result: '\u6709\u7ed3\u679c', done_today: '\u4eca\u65e5\u5df2\u529e',
    stopped_today: '\u4eca\u65e5\u5df2\u505c', stale: '\u4e00\u5929\u4ee5\u4e0a\u6ca1\u52a8'
  };
  const hidden = STATUSES.filter(status => hiddenCounts[status])
    .map(status => `${hiddenCounts[status]} \u6761${hiddenLabels[status]}`);
  const loadedCount = sorted.length;
  const truncatedCount = Math.max(0, total - loadedCount);
  if (truncatedCount > 0) {
    hidden.push(`\u53e6\u6709 ${truncatedCount} \u6761\u66f4\u65e9\u8bb0\u5f55\u672a\u8f7d\u5165`);
  }
  return {
    id: provider.id, name: provider.name,
    counts: {
      waiting: counts.waiting, running: counts.running, background: counts.background,
      result: counts.result, stoppedToday: counts.stopped_today, stale: counts.stale, total, active
    },
    loadedCount, truncatedCount, isTruncated: truncatedCount > 0,
    summaryLine: segments.join(' · ') || (sorted.length ? '暂无活跃会话' : '暂无会话'),
    footerLine: hidden.join(' · '), visibleItems, allItems: sorted,
    detected: Boolean(detected), sources
  };
}

async function scanAgentSessions(options = {}) {
  const nowMs = numericNow(options.now);
  const homeDir = options.homeDir || os.homedir();
  const roots = rootsFor(homeDir, options.scanRoots || {});
  const cache = options.fileCache || parsedFileCache;
  const fileIndexCache = options.fileIndexCache || parsedFileCache;
  const dismissedMap = options.dismissedMap && typeof options.dismissedMap === 'object' ? options.dismissedMap : {};
  const indexMap = await readIndex(roots.gptIndex, cache);
  const claudeHints = await readClaudeHints(roots.claudeSessions, cache);
  const extensions = new Set(['.jsonl']);
  const isTranscriptFile = (filePath) => path.basename(filePath).toLowerCase() === 'transcript.jsonl';
  const [claudeResult, antigravityResult, gptResult] = await Promise.all([
    collectIndexedFiles(roots.claudeProjects, extensions, 3, fileIndexCache, nowMs),
    collectIndexedFiles(roots.antigravity, extensions, 10, fileIndexCache, nowMs, isTranscriptFile, 'transcript-only'),
    collectIndexedFiles(roots.gpt, extensions, 6, fileIndexCache, nowMs)
  ]);
  const claudeFiles = claudeResult.files;
  const antigravityFiles = antigravityResult.files;
  const gptFiles = gptResult.files;
  const datasets = [
    { provider: PROVIDERS[0], files: claudeFiles, decode: (events, file) => {
      const id = events.find(event => event.sessionId)?.sessionId || path.basename(file.path, '.jsonl');
      return decodeClaude(events, file, nowMs, dismissedMap, claudeHints.get(String(id)));
    } },
    { provider: PROVIDERS[1], files: antigravityFiles, decode: (events, file) =>
      decodeAntigravity(events, file, nowMs, dismissedMap) },
    { provider: PROVIDERS[2], files: gptFiles, decode: (events, file) =>
      decodeGpt(events, file, nowMs, dismissedMap, indexMap) }
  ];
  const startOfToday = new Date(nowMs);
  startOfToday.setHours(0, 0, 0, 0);
  const todayFloorMs = startOfToday.getTime();
  const providerItems = new Map();
  const discoveredCounts = new Map();
  for (const dataset of datasets) {
    const todayFileCount = dataset.files.filter(file => file.mtimeMs >= todayFloorMs).length;
    const parseLimit = Math.min(MAX_TODAY_FILES_PER_PROVIDER, Math.max(MAX_FILES_PER_PROVIDER, todayFileCount));
    const chosen = dataset.files.slice(0, parseLimit);
    const scanResult = dataset.provider.id === 'claude' ? claudeResult
      : dataset.provider.id === 'antigravity' ? antigravityResult : gptResult;
    discoveredCounts.set(dataset.provider.id, scanResult.discovered);
    const decoded = await Promise.all(chosen.map(async file => {
      const events = await readParsedFile(file.path, file, cache);
      if (!events.length) return null;
      try { return dataset.decode(events, file); } catch { return null; }
    }));
    const byId = new Map();
    for (const item of decoded.filter(Boolean)) {
      const previous = byId.get(item.id);
      if (!previous || item.updatedAt > previous.updatedAt) byId.set(item.id, item);
    }
    if (dataset.provider.id === 'claude') {
      for (const [sessionId, hint] of claudeHints) {
        const id = `claude:${sessionId}`;
        if (byId.has(id) || (!hint.waiting && !hint.running && !hint.background)) continue;
        byId.set(id, makeSession('claude', {
          sessionId, title: hint.title || 'Claude \u4f1a\u8bdd', summary: hint.summary,
          cwd: hint.cwd, startedAt: hint.startedAt || hint.updatedAt, updatedAt: hint.updatedAt,
          waiting: hint.waiting, active: hint.running, background: hint.background,
          sourcePath: hint.sourcePath
        }, nowMs, dismissedMap));
      }
    }
    providerItems.set(dataset.provider.id, [...byId.values()]);
  }
  const sourceRoots = {
    claude: [...roots.claudeProjects, ...roots.claudeSessions],
    antigravity: roots.antigravity,
    gpt: [...roots.gpt, ...roots.gptIndex]
  };
  const detectedRoots = new Map();
  for (const provider of PROVIDERS) {
    const existing = await Promise.all(sourceRoots[provider.id].map(async source => {
      try { await fsp.stat(source); return source; } catch { return ''; }
    }));
    const sources = existing.filter(Boolean);
    detectedRoots.set(provider.id, { sources, detected: sources.length > 0 });
  }
  const providers = PROVIDERS.map(provider => {
    const detected = detectedRoots.get(provider.id);
    return buildProvider(provider, providerItems.get(provider.id) || [],
      discoveredCounts.get(provider.id) || 0, detected.sources, detected.detected);
  });
  const allItems = providers.flatMap(provider => provider.allItems);
  const waitingItems = allItems.filter(item => item.status === 'waiting' && !item.dismissed)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const completedToday = allItems.filter(item => item.status === 'done_today')
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const doneTodayItems = completedToday.slice(0, 12);
  const dismissedWaitingCount = allItems.filter(item => item.status === 'waiting' && item.dismissed).length;
  const summary = {
    waiting: waitingItems.length,
    runningDirect: providers.reduce((sum, provider) => sum + provider.counts.running, 0),
    background: providers.reduce((sum, provider) => sum + provider.counts.background, 0),
    result: providers.reduce((sum, provider) => sum + provider.counts.result, 0),
    doneToday: completedToday.length,
    totalSessions: providers.reduce((sum, provider) => sum + provider.counts.total, 0)
  };
  summary.running = summary.runningDirect + summary.background;
  summary.activeTotal = summary.waiting + summary.running + summary.result;
  const latestDone = doneTodayItems[0] || null;
  const settings = {
    greetingName: options.greetingName, notifyWaiting: options.notifyWaiting, ...(options.settings || {})
  };
  const greeting = buildGreeting(nowMs, settings.greetingName, { ...summary, totalSessions: summary.totalSessions });
  return {
    ok: true, scannedAt: nowMs, updatedLabel: formatClock(nowMs), greeting, summary,
    doneTodayHighlight: {
      count: completedToday.length, latestTitle: latestDone?.title || '',
      latestSummary: latestDone?.summary || '', latestProvider: latestDone?.provider || '', items: doneTodayItems
    },
    waitingItems, dismissedWaitingCount, providers,
    settings: {
      greetingName: String(settings.greetingName || '').slice(0, 24),
      notifyWaiting: Boolean(settings.notifyWaiting)
    }
  };
}

function cleanDismissedMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([key, stamp]) => key && key.length <= 512 && Number.isFinite(Number(stamp)) && Number(stamp) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 200)
    .map(([key, stamp]) => [key, Number(stamp)]));
}

function createAgentRadarService({
  store, getHomeDir = () => os.homedir(), onUpdated = () => {}, notifyWaitingFn = () => {},
  pollIntervalMs = 5000, canWatch = () => true, scanRoots
} = {}) {
  const fileCache = new Map();
  const fileIndexCache = new Map();
  const knownSessions = new Map();
  let timer = null;
  let watching = false;
  let disposed = false;
  let snapshot = null;
  let scannedAt = 0;
  let scanPromise = null;
  let previousWaiting = new Set();

  function currentSettings() {
    const settings = store?.getSettings?.() || {};
    return {
      greetingName: String(settings.agentRadarName || '').trim().slice(0, 24),
      notifyWaiting: Boolean(settings.agentRadarNotifyWaiting),
      dismissedMap: cleanDismissedMap(settings.agentRadarDismissed)
    };
  }

  async function getSnapshot(options = {}) {
    const force = Boolean(options.force);
    const nowMs = Date.now();
    if (!force && snapshot && nowMs - scannedAt < 750) return snapshot;
    if (scanPromise) return scanPromise;
    scanPromise = (async () => {
      const settings = currentSettings();
      const next = await scanAgentSessions({
        homeDir: getHomeDir(), now: Date.now, dismissedMap: settings.dismissedMap,
        settings, greetingName: settings.greetingName, notifyWaiting: settings.notifyWaiting,
        scanRoots, fileCache, fileIndexCache
      });
      knownSessions.clear();
      for (const provider of next.providers) {
        for (const item of provider.allItems) knownSessions.set(item.id, item);
      }
      snapshot = next;
      scannedAt = Date.now();
      return next;
    })().finally(() => { scanPromise = null; });
    return scanPromise;
  }

  async function refreshFromPoll() {
    if (!watching || disposed || !canWatch()) return;
    try {
      const next = await getSnapshot({ force: true });
      if (!watching || disposed || !canWatch()) return;
      const waiting = new Set(next.waitingItems.map(item => item.id));
      const newlyWaiting = next.waitingItems.filter(item => !previousWaiting.has(item.id));
      previousWaiting = waiting;
      if (next.settings.notifyWaiting && newlyWaiting.length) {
        for (const item of newlyWaiting) {
          try { await notifyWaitingFn(item); } catch {}
        }
      }
      try { onUpdated(next); } catch {}
    } catch {}
  }

  function stopTimer() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function releaseParsedFiles() {
    if (watching) return;
    fileCache.clear();
    fileIndexCache.clear();
  }

  function setWatching(active) {
    watching = Boolean(active) && !disposed && Boolean(canWatch());
    stopTimer();
    if (watching) {
      previousWaiting = new Set(snapshot?.waitingItems?.map(item => item.id) || []);
      void refreshFromPoll();
      timer = setInterval(refreshFromPoll, Math.max(1000, Number(pollIntervalMs) || 5000));
      timer.unref?.();
    } else {
      releaseParsedFiles();
      scanPromise?.then(releaseParsedFiles, releaseParsedFiles);
    }
    return watching;
  }

  async function updateSettings(patch = {}) {
    if (!store?.updateSettings) throw new Error('设置存储不可用');
    const allowed = {};
    if (Object.hasOwn(patch, 'greetingName')) {
      if (typeof patch.greetingName !== 'string') throw new Error('称呼必须是文本');
      allowed.agentRadarName = patch.greetingName.trim().slice(0, 24);
    }
    if (Object.hasOwn(patch, 'notifyWaiting')) {
      if (typeof patch.notifyWaiting !== 'boolean') throw new Error('通知选项必须是布尔值');
      allowed.agentRadarNotifyWaiting = patch.notifyWaiting;
    }
    if (!Object.keys(allowed).length) throw new Error('没有有效的看板设置');
    await store.updateSettings(allowed);
    snapshot = null;
    const next = await getSnapshot({ force: true });
    if (watching) try { onUpdated(next); } catch {}
    return { ok: true, snapshot: next };
  }

  async function performAction(payload = {}, deps = {}) {
    const type = payload.type;
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const settings = currentSettings();
    if (type === 'restore-waiting') {
      const dismissed = { ...settings.dismissedMap };
      if (sessionId) delete dismissed[sessionId];
      else for (const id of Object.keys(dismissed)) delete dismissed[id];
      await store.updateSettings({ agentRadarDismissed: dismissed });
      snapshot = null;
      const next = await getSnapshot({ force: true });
      if (watching) try { onUpdated(next); } catch {}
      return { ok: true, snapshot: next };
    }
    const session = knownSessions.get(sessionId);
    if (!session) throw new Error('未知的会话');
    if (type === 'dismiss-waiting') {
      if (session.status !== 'waiting') throw new Error('该会话当前不在等待');
      await store.updateSettings({
        agentRadarDismissed: cleanDismissedMap({ ...settings.dismissedMap, [session.id]: session.updatedAt })
      });
      snapshot = null;
      const next = await getSnapshot({ force: true });
      if (watching) try { onUpdated(next); } catch {}
      return { ok: true, snapshot: next };
    }
    if (type === 'open-dir' || type === 'reveal-log') {
      const target = type === 'open-dir' ? session.cwd : session.sourcePath;
      if (!target) throw new Error('该会话没有可用路径');
      const stat = await fsp.stat(target).catch(() => null);
      if (!stat || (type === 'open-dir' ? !stat.isDirectory() : !stat.isFile())) {
        throw new Error('路径不存在或类型不匹配');
      }
      if (type === 'open-dir') {
        const error = await deps.openPath?.(target);
        if (error) throw new Error(String(error));
      } else deps.showItemInFolder?.(target);
      return { ok: true };
    }
    if (type === 'copy-summary') {
      const text = [stripUnsafeText(session.title, 140), session.statusLabel,
        stripUnsafeText(session.summary, 320), session.projectName, session.cwd]
        .filter(Boolean).join('\n');
      if (!deps.copyText) throw new Error('剪贴板不可用');
      await deps.copyText(text.slice(0, 1200));
      return { ok: true };
    }
    if (type === 'to-shelf') {
      if (!deps.addToShelf) throw new Error('任务功能不可用');
      const added = await deps.addToShelf(session);
      return added?.canceled ? added : { ok:true, message:added?.message };
    }
    throw new Error('不支持的会话操作');
  }

  function dispose() {
    disposed = true;
    watching = false;
    stopTimer();
    fileCache.clear();
    fileIndexCache.clear();
    knownSessions.clear();
  }

  return { getSnapshot, setWatching, performAction, updateSettings, dispose };
}

module.exports = {
  scanAgentSessions, createAgentRadarService, classifySession, extractBadge,
  formatDurationZh, buildGreeting, stripUnsafeText, cleanTitle, statusLabel, parseTimestamp
};
