'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { buildTools } = require('../tools/build-native.js');
const { implementedPanelActions, keyLayout } = require('../lib/keybindings');
const { SqliteSuiraStore } = require('../lib/sqlite-store');

const root = path.resolve(__dirname, '..');

function run(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, ...options
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function compile(directory) {
  const compiler = buildTools();
  assert.ok(compiler, '找不到 VS 2022 x64 MSVC 和 Windows SDK');

  fs.writeFileSync(path.join(directory, 'probe.cpp'), String.raw`
#include "suira_workspace_ipc.h"
#include "suira_store.h"
#include <exception>
#include <filesystem>
#include <iostream>

const wchar_t* ClassOf(HWND window, wchar_t (&name)[32]) {
    GetClassNameW(window, name, static_cast<int>(std::size(name)));
    return name;
}

BOOL CALLBACK CancelDialog(HWND window, LPARAM pointer) {
    wchar_t name[32]{};
    if (std::wstring_view(ClassOf(window, name)) != L"#32770" || !IsWindowVisible(window)) return TRUE;
    *reinterpret_cast<bool*>(pointer) = true;
    PostMessageW(window, WM_CLOSE, 0, 0);
    return FALSE;
}

bool dialogShown = false;
void CALLBACK OnTimer(HWND, UINT, UINT_PTR, DWORD) {
    EnumThreadWindows(GetCurrentThreadId(), CancelDialog, reinterpret_cast<LPARAM>(&dialogShown));
}

int wmain(int argc, wchar_t** argv) {
    if (argc < 3 || argc > 5) return 2;
    try {
        if (argc == 5 && std::wstring_view(argv[3]) == L"--seed-image") {
            const auto dir = std::filesystem::path(argv[1]);
            std::array<std::uint8_t, 32> key{};
            if (!suira::loadOrCreateDpapiKey((dir / L"suira-store.key").wstring(), key.data())) return 3;
            suira::NativeStore store;
            store.open((dir / L"suira.db").wstring(), key.data(), true);
            std::cout << store.addImageItem("OCR test", suira::Utf8(argv[4])) << '\n';
            return 0;
        }
        if (argc == 4 && std::wstring_view(argv[3]) == L"--isolated-clipboard") {
            const auto station = CreateWindowStationW(nullptr, 0, WINSTA_ALL_ACCESS, nullptr);
            if (!station || !SetProcessWindowStation(station)) return 4;
            const auto desktop = CreateDesktopW(L"SuiraIpcTest", nullptr, nullptr, 0,
                DESKTOP_CREATEWINDOW | DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS, nullptr);
            if (!desktop || !SetThreadDesktop(desktop)) return 5;
        }
        suira::WorkspaceIpcRouter router(argv[1], argv[2]);
        std::string channel;
        std::string role;
        std::string payload;
        while (std::getline(std::cin, channel) && std::getline(std::cin, role) && std::getline(std::cin, payload)) {
            const auto caller = static_cast<suira::IpcRole>(std::stoi(role));
            const bool dialog = channel == "dialog:pick-file" || channel == "dialog:pick-folder";
            dialogShown = false;
            const auto timer = dialog ? SetTimer(nullptr, 0, 75, OnTimer) : 0;
            const auto result = router.dispatch(channel, payload, caller);
            if (timer) KillTimer(nullptr, timer);
            std::cout << (router.handles(channel) ? "handled" : "unknown") << '\t'
                << result.errorCode << '\t' << result.errorMessage << '\t'
                << (dialogShown ? '1' : '0') << '\t' << result.json << '\n';
        }
    } catch (const std::exception& error) {
        std::cerr << error.what();
        return 1;
    }
}
`);
  const sources = ['host_workspace_ipc.cpp', 'native_store.cpp', 'app_index_native.cpp', 'host_ipc.cpp', 'host_tray.cpp', 'host_license.cpp', 'host_updater.cpp']
    .map(name => path.join(root, 'native', 'src', name));
  const args = ['/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/W4', '/WX', '/utf-8',
    '/DUNICODE', '/D_UNICODE', '/DNDEBUG', '/FC', '/Fe:probe.exe', '/Foprobe-obj/',
    '/I' + path.join(root, 'native', 'include'), 'probe.cpp', ...sources, '/link', '/MACHINE:X64', '/INCREMENTAL:NO',
    'winsqlite3.lib', 'shell32.lib', 'ole32.lib', 'user32.lib', 'shlwapi.lib', 'crypt32.lib', 'bcrypt.lib',
    'windowscodecs.lib', 'advapi32.lib', 'gdi32.lib', 'dwmapi.lib', 'uuid.lib', 'winhttp.lib'];
  fs.mkdirSync(path.join(directory, 'probe-obj'));
  const response = path.join(directory, 'compile.rsp');
  fs.writeFileSync(response, '\uFEFF' + args.map(value => /\s/.test(value) ? '"' + value + '"' : value).join('\r\n'), 'utf16le');
  const output = run(compiler.cl, ['@' + response], { cwd: directory, env: compiler.env });
  assert.doesNotMatch(output, /\bwarning\s+(?:C|LNK|D)\d+/i);
  console.log('原生探针通过 C++20 /O2 /MT /EHsc /W4 /WX /utf-8 编译');
  return path.join(directory, 'probe.exe');
}

const roles = { untrusted: 0, host: 1, main: 2, panel: 3, calendar: 4, markdown: 5, notes: 6, clipboard: 7, island: 9 };

function client(probe, profile, directory, switches = []) {
  function batch(calls) {
    const input = calls.map(([role, channel, args = []]) => [channel, roles[role],
      typeof args === 'string' ? args : JSON.stringify(args)].join('\n')).join('\n') + '\n';
    const lines = run(probe, [profile, root, ...switches], { cwd: directory, input }).trimEnd().split(/\r?\n/);
    assert.equal(lines.length, calls.length);
    return lines.map((line, i) => {
      const [handled, error, message, dialogShown, json] = line.split('\t');
      assert.equal(handled, calls[i][1] === 'workspace:unknown' ? 'unknown' : 'handled');
      return { error, message, dialogShown: dialogShown === '1', value: JSON.parse(json) };
    });
  }
  function call(role, channel, ...args) {
    const [reply] = batch([[role, channel, args]]);
    assert.equal(reply.error, '', channel + ' ' + reply.message);
    return reply.value;
  }
  function rejects(role, channel, expected, ...args) {
    const [reply] = batch([[role, channel, args]]);
    assert.equal(reply.error, expected, channel + ' ' + reply.message);
  }
  return { batch, call, rejects };
}

function exercise(directory, probe) {
  const profile = path.join(directory, '用户数据');
  const markdown = path.join(directory, 'Markdown 文档');
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(markdown);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(directory, 'secret.txt'), 'secret');
  fs.writeFileSync(path.join(outside, 'secret.md'), 'secret');
  fs.symlinkSync(outside, path.join(markdown, 'junction'), 'junction');
  fs.linkSync(path.join(outside, 'secret.md'), path.join(markdown, 'hardlink.md'));
  const { call, batch, rejects } = client(probe, profile, directory);
  const forbidden = 'IPC_FORBIDDEN';

  const createdNote = call('notes', 'notes:create', { text: '速记正文 🔖' });
  assert.equal(createdNote.ok, true);
  const noteId = createdNote.id;
  assert.equal(call('main', 'notes:list')[0].id, noteId);
  assert.equal(call('notes', 'notes:get', noteId).text, '速记正文 🔖');
  assert.equal(call('notes', 'notes:update', { id: noteId, title: '改名', text: '更新', richText: '<p>更新</p>' }).note.title, '改名');
  assert.equal(call('notes', 'notes:toggle-pin', noteId).windowPinned, true);
  assert.equal(call('main', 'notes:list')[0].richText, '<p>更新</p>');
  rejects('calendar', 'notes:list', forbidden);

  const calendar = call('calendar', 'workspace:save', 'calendar', {
    title: '例会', text: 'agenda', date: '2026-12-08', time: '14:30', category: 'study', priority: 'high'
  });
  assert.equal(calendar.ok, true);
  const { id: eventId, meta } = calendar.item;
  assert.deepEqual(meta, {
    workspace: 'calendar', date: '2026-12-08', time: '14:30', done: false, category: 'study', priority: 'high', location: ''
  });
  assert.equal(call('calendar', 'calendar:save', { id: eventId, title: '例会', date: '2026-12-09', done: true }).item.meta.done, true);
  assert.equal(call('calendar', 'workspace:list', 'calendar')[0].meta.date, '2026-12-09');
  assert.equal(call('main', 'calendar:list')[0].id, eventId);
  assert.equal(call('calendar', 'calendar:save', { title: 'invalid', date: '2026-02-30' }).ok, false);
  rejects('markdown', 'workspace:list', forbidden, 'calendar');
  rejects('notes', 'workspace:save', forbidden, 'calendar', {});
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const pad = n => String(n).padStart(2, '0');
  const localDate = date => [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
  const draft = call('notes', 'dates:parse', '明天 14:30 开会');
  assert.deepEqual([draft.date, draft.time, draft.title, draft.recognized], [localDate(tomorrow), '14:30', '开会', true]);
  const nextMonday = new Date();
  nextMonday.setDate(nextMonday.getDate() + 7 - ((nextMonday.getDay() + 6) % 7));
  assert.equal(call('main', 'dates:parse', '下周一').date, localDate(nextMonday));
  assert.equal(call('main', 'dates:parse', '下星期一，下午两点半 开会').time, '14:30');
  assert.equal(call('main', 'dates:parse', '2026-12-08').date, '2026-12-08');
  assert.equal(call('main', 'dates:parse', '2026年12月8日 复盘').date, '2026-12-08');
  const iso = call('main', 'dates:parse', '2026-12-08T17:05:00+08:00');
  assert.deepEqual([iso.date, iso.time], ['2026-12-08', '17:05']);
  assert.equal(call('main', 'dates:parse', '09:30').time, '09:30');
  assert.equal(call('main', 'dates:parse', '2026-02-29'), null);

  const task = call('main', 'tasks:create', '我的任务').task;
  assert.equal(call('main', 'tasks:rename', { id: task.id, title: '新任务' }).task.title, '新任务');
  assert.equal(call('main', 'tasks:status', { id: task.id, done: true }).ok, true);
  assert.equal(call('main', 'tasks:list', { query: '新' })[0].progress, 'done');
  assert.equal(call('main', 'tasks:update', { id: task.id, archived: true }).task.archived, true);
  assert.deepEqual(call('main', 'tasks:list'), []);
  assert.equal(call('main', 'tasks:list', { includeArchived: true })[0].id, task.id);
  rejects('panel', 'tasks:list', forbidden);
  const snippet = call('main', 'snippets:save', { trigger: ';hello', body: '你好，世界' }).snippet;
  assert.equal(call('panel', 'snippets:list')[0].id, snippet.id);
  assert.equal(call('main', 'snippets:save', { ...snippet, body: '已更新' }).snippets[0].body, '已更新');
  rejects('panel', 'snippets:remove', forbidden, snippet.id);

  const panel = call('panel', 'panel:bindings');
  assert.deepEqual({ rows: panel.rows, keys: panel.keys, count: panel.count }, keyLayout());
  assert.deepEqual(call('main', 'panel:actions'), implementedPanelActions());
  const set = call('panel', 'panel:binding:set', { key: 'o', binding: { type: 'action', id: 'capture' } });
  assert.equal(set.ok, true);
  const read = call('panel', 'panel:state');
  assert.equal(read.keys.find(key => key.key === 'O').actionId, 'capture');
  assert.equal(read.keys.find(key => key.key === 'C').actionId, 'ocr');
  const reset = call('main', 'panel:reset-bindings');
  assert.deepEqual(reset.keys, panel.keys);

  assert.deepEqual(call('host', 'settings:update', { markdownFolders: [markdown], theme: 'light' }).settings.markdownFolders, [markdown]);
  assert.deepEqual(call('markdown', 'workspace:folders'), [markdown]);
  const filename = '文档.md';
  const renamed = '替换名.markdown';
  assert.equal(call('markdown', 'markdown:create-file', filename, '# 内容 📝').ok, true);
  assert.equal(call('markdown', 'markdown:read-file', filename).text, '# 内容 📝');
  assert.equal(call('markdown', 'markdown:write-file', { path: filename, text: '短' }).ok, true);
  assert.equal(call('markdown', 'markdown:read-file', filename).text, '短');
  assert.equal(call('markdown', 'markdown:rename-file', filename, renamed).path, path.join(markdown, renamed));
  const entries = call('markdown', 'markdown:list-dir').entries;
  assert.ok(entries.some(entry => entry.name === renamed && !entry.isDirectory), JSON.stringify(entries));
  fs.mkdirSync(path.join(markdown, 'nested'));
  fs.writeFileSync(path.join(markdown, 'nested', 'bom.md'), '\uFEFF# BOM');
  const mounted = call('markdown', 'workspace:open-folder', { refresh: true, folder: markdown });
  const documentId = mounted.items.find(item => item.text === '短').id;
  const bom = mounted.items.find(item => item.text === '# BOM');
  assert.ok(bom);
  assert.notEqual(bom.meta.externalHash, bom.meta.externalTextHash);
  assert.equal(call('markdown', 'workspace:recent', 'open', documentId).ok, true);
  assert.equal(call('markdown', 'workspace:recent', 'clear').ok, true);
  assert.equal(call('markdown', 'workspace:list', 'markdown').find(item => item.id === documentId).meta.recentHidden, true);
  assert.equal(call('markdown', 'workspace:create-in-folder', { folder: path.join(markdown, 'nested'), title: '新文档' }).item.text, '# 新文档\n\n');
  assert.equal(call('markdown', 'workspace:save', 'markdown', { id: documentId, title: '本地文档', text: '# 新的正文' }).ok, true);
  assert.equal(call('markdown', 'workspace:save-file', documentId).ok, true);
  assert.equal(fs.readFileSync(path.join(markdown, renamed), 'utf8'), '# 新的正文');
  fs.writeFileSync(path.join(markdown, renamed), '外部修改');
  assert.equal(call('markdown', 'workspace:save-file', documentId).ok, false);
  assert.equal(call('markdown', 'markdown:delete-file', renamed).ok, true);
  assert.equal(fs.existsSync(path.join(markdown, renamed)), false);
  for (const target of ['../secret.txt', '..\\outside\\secret.md', 'junction/secret.md', 'hardlink.md', path.join(outside, 'secret.md')]) {
    rejects('markdown', 'markdown:read-file', forbidden, target);
  }
  rejects('markdown', 'markdown:create-file', forbidden, 'junction/new.md', 'test');
  rejects('markdown', 'markdown:write-file', forbidden, 'hardlink.md', 'test');
  rejects('markdown', 'settings:update', forbidden, { markdownFolders: [outside] });
  assert.equal(fs.readFileSync(path.join(outside, 'secret.md'), 'utf8'), 'secret');
  const internal = call('notes', 'workspace:save', 'markdown', { title: '内部', text: '正文' });
  assert.equal(internal.item.meta.workspace, 'markdown');

  const shellCalls = ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'ms-msdt:/id PCWDiagnostic',
    'cmd.exe /c echo x', 'https://example.com/" --flag', 'https://user@example.com/'];
  for (const target of shellCalls) rejects('main', 'shell:open-external', forbidden, target);
  rejects('main', 'shell:open-path', forbidden, '\\\\?\\C:\\Windows\\win.ini');
  rejects('main', 'shell:show-item', forbidden, 'missing-relative.md');
  rejects('untrusted', 'dialog:pick-folder', forbidden);
  for (const channel of ['dialog:pick-file', 'dialog:pick-folder']) {
    const [reply] = batch([['main', channel, [{ title: 'Suira 原生测试' }]]]);
    assert.equal(reply.error, '', reply.message);
    assert.equal(reply.dialogShown, true);
    assert.deepEqual(reply.value, { ok: false, canceled: true, path: null });
  }

  const stage = path.join(directory, '暂存.md');
  fs.writeFileSync(stage, 'stage');
  assert.equal(call('island', 'island:get-state').maxItems, 24);
  const added = call('island', 'island:add-paths', [stage, stage, markdown]);
  assert.equal(added.added, 2);
  assert.equal(added.items[0].kind, 'document');
  assert.equal(call('island', 'island:add-paths', [stage.toUpperCase()]).added, 0);
  assert.equal(call('island', 'island:add-text', '暂存文字').added, 1);
  assert.equal(call('island', 'island:add-text', '暂存文字').added, 0);
  assert.equal(call('island', 'island:remove-item', added.items[0].id).items.length, 2);
  const cleared = batch([['island', 'island:clear'], ['island', 'island:undo'], ['island', 'island:clear']]);
  assert.deepEqual(cleared.map(reply => reply.value.items.length), [0, 2, 0]);
  rejects('main', 'island:clear', forbidden);

  const notepad = path.join(process.env.SystemRoot, 'System32', 'notepad.exe');
  const icon = call('main', 'apps:icon', notepad);
  assert.match(icon, /^data:image\/png;base64,/);
  assert.equal(Buffer.from(icon.split(',')[1], 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.ok(Array.isArray(call('panel', 'apps:list')));
  assert.deepEqual(call('panel', 'apps:search', 'suira-nonexistent-probe-8bc11c'), []);
  assert.deepEqual(call('panel', 'apps:icons', []), {});
  rejects('panel', 'apps:open', forbidden, stage);
  rejects('untrusted', 'clipboard:read-text', forbidden);
  rejects('notes', 'clipboard:write-text', forbidden, 'none');
  const isolated = client(probe, profile, directory, ['--isolated-clipboard']);
  const clipboard = isolated.batch([
    ['main', 'clipboard:write-text', ['随序 IPC 📋']],
    ['main', 'clipboard:read-text'],
    ['markdown', 'workspace:clipboard'],
    ['clipboard', 'clipboard-bar:copy-text', [{ text: '剪贴板历史' }]],
    ['main', 'clipboard:read-text']
  ]);
  assert.ok(clipboard.every(reply => reply.error === ''), JSON.stringify(clipboard));
  assert.deepEqual(clipboard.map(reply => reply.value), [
    { ok: true }, '随序 IPC 📋', { ok: true, text: '随序 IPC 📋' }, { ok: true, copied: true }, '剪贴板历史'
  ]);
  assert.equal(typeof call('notes', 'material:preferences').highContrast, 'boolean');
  const themes = batch([['main', 'theme:state'], ['panel', 'settings:update', [{ theme: 'dark' }]], ['main', 'theme:state']]);
  assert.equal(themes[0].value.dark, false);
  assert.equal(themes[1].value.settings.theme, 'dark');
  assert.equal(themes[2].value.dark, true);
  assert.ok(themes[2].value.revision > themes[0].value.revision);
  assert.equal(call('panel', 'updates:state').phase, 'unsupported');
  const fakeKey = 'synthetic workspace probe test key';
  const protectedSettings = call('main', 'settings:update', { translateApiKey: fakeKey }).settings;
  assert.equal(protectedSettings.translateApiKeySet, true);
  assert.equal(Object.hasOwn(protectedSettings, 'translateApiKeyEnc'), false);
  assert.equal(Object.hasOwn(protectedSettings, 'translateApiKey'), false);
  const languages = call('host', 'ocr:languages');
  assert.ok(Array.isArray(languages));
  if (languages.length > 0) {
    const fixture = path.join(root, 'docs', 'product', 'relay-0.2.37-ocr-result.png');
    const image = path.join(directory, 'ocr-input.png');
    fs.copyFileSync(fixture, image);
    const imageId = JSON.parse(run(probe, [profile, root, '--seed-image', image], { cwd: directory })).id;
    const result = call('main', 'ocr:recognize-item', imageId);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.item.id, imageId);
    assert.ok(result.output.text.trim());
    console.log('Windows OCR 识别真实 PNG 并写回内容库');
  } else {
    console.log('Windows 没有可用的 OCR 语言，已验证无服务时的返回');
  }
  assert.equal(call('main', 'ocr:recognize-item', 'missing').ok, false);
  rejects('notes', 'ocr:recognize-item', forbidden, 'missing');
  rejects('main', 'workspace:unknown', 'IPC_UNKNOWN_CHANNEL');
  const [invalid, duplicate] = batch([
    ['main', 'notes:list', '{"bad":true}'], ['main', 'notes:create', '[{"text":"x","text":"y"}]']
  ]);
  assert.equal(invalid.error, 'IPC_INVALID_REQUEST');
  assert.equal(duplicate.error, 'IPC_INVALID_REQUEST');

  const db = new DatabaseSync(path.join(profile, 'suira.db'), { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    const stored = db.prepare('SELECT encrypted,text FROM notes WHERE id=?').get(noteId);
    assert.equal(stored.encrypted, 1);
    assert.equal(JSON.parse(stored.text).__enc, 1);
    assert.equal(db.prepare('SELECT encrypted FROM tasks WHERE id=?').get(task.id).encrypted, 1);
    assert.equal(db.prepare('SELECT encrypted FROM items WHERE id=?').get(eventId).encrypted, 1);
    const settingsJson = db.prepare("SELECT value_json FROM kv_config WHERE key='settings'").get().value_json;
    assert.ok(!settingsJson.includes(fakeKey));
    assert.equal(JSON.parse(settingsJson).translateApiKeyEnc.__enc, 1);
  } finally {
    db.close();
  }
  assert.equal(call('notes', 'notes:delete', noteId).ok, true);
  assert.equal(call('notes', 'notes:get', noteId), null);
  assert.equal(call('calendar', 'calendar:remove', eventId).ok, true);
  assert.deepEqual(call('calendar', 'calendar:list'), []);
  assert.equal(call('main', 'tasks:delete', task.id).ok, true);
  assert.deepEqual(call('main', 'tasks:list', { includeArchived: true }), []);
  assert.deepEqual(call('main', 'snippets:remove', snippet.id).snippets, []);
  assert.equal(call('markdown', 'workspace:remove', 'markdown', documentId).ok, true);
  assert.equal(call('markdown', 'workspace:remove', 'markdown', internal.item.id).ok, true);
  console.log('原生路由通过各域端到端测试，包括加密持久化与重开、Win32 对话框取消、越界拦截和 WIC PNG');
}

async function legacyProfile(directory, probe) {
  const profile = path.join(directory, '由旧版创建');
  const store = new SqliteSuiraStore(profile);
  let originalNote;
  let originalTask;
  let originalEvent;
  try {
    store.data.settings.encryptContent = false;
    originalNote = store.createNote({ text: '旧版速记' });
    originalTask = store.createTask('旧版任务');
    originalEvent = require('../lib/workspace').createWorkspace(store)
      .save('calendar', { title: '旧版日程', date: '2026-12-08' });
    await store.save();
  } finally {
    await store.dispose();
  }
  const { call } = client(probe, profile, directory);
  assert.equal(call('notes', 'notes:get', originalNote.id).text, '旧版速记');
  assert.equal(call('main', 'tasks:list')[0].id, originalTask.id);
  assert.equal(call('calendar', 'calendar:list')[0].id, originalEvent.id);
  assert.equal(call('notes', 'notes:update', { id: originalNote.id, text: '原生写回' }).ok, true);
  assert.equal(call('calendar', 'calendar:save', { id: originalEvent.id, date: '2026-12-08', title: '原生写回' }).ok, true);
  const reopened = new SqliteSuiraStore(profile);
  try {
    assert.equal(reopened.getNote(originalNote.id).text, '原生写回');
    assert.equal(reopened.getItem(originalEvent.id).title, '原生写回');
  } finally {
    await reopened.dispose();
  }
  console.log('Electron 版数据库与原生路由可双向读取同一份速记、任务和工作台记录');
}

function legacyJsonStartupGuard(directory, probe) {
  const profile = path.join(directory, '未迁移的旧版资料');
  fs.mkdirSync(profile);
  const legacyJson = path.join(profile, 'suira-data.json');
  const legacyKey = path.join(profile, 'suira-data.key');
  const legacyBytes = Buffer.from('{"version":1,"items":[],"tasks":[]}');
  fs.writeFileSync(legacyJson, legacyBytes);
  fs.writeFileSync(legacyKey, 'synthetic legacy DPAPI fixture');

  const { rejects } = client(probe, profile, directory);
  rejects('main', 'notes:create', 'IPC_OPERATION_FAILED', { text: 'must not initialize an empty library' });
  assert.deepEqual(fs.readFileSync(legacyJson), legacyBytes);
  assert.equal(fs.existsSync(path.join(profile, 'suira.db')), false);
  assert.equal(fs.existsSync(path.join(profile, 'suira-store.key')), false);
  assert.equal(fs.readFileSync(legacyKey, 'utf8'), 'synthetic legacy DPAPI fixture');
  console.log('Native workspace startup leaves unmigrated JSON and key untouched');
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('跳过原生工作台 IPC 测试，需要 Windows');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-workspace-ipc-'));
  try {
    const probe = compile(directory);
    exercise(directory, probe);
    legacyJsonStartupGuard(directory, probe);
    await legacyProfile(directory, probe);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
