'use strict';

const { execFile } = require('node:child_process');
const { normalizeAccelerator } = require('./shortcuts');
const { acceleratorKey } = require('./panel-shortcuts');

const DEDICATED_LABELS = Object.freeze({
  quick: '唤起随手工作台',
  launchpad: '应用启动台',
  panelCycle: '切换工作台视图',
  capture: '截图',
  longCapture: '长截图',
  collect: '随手收集',
  collectCapture: '框选收集',
  clipboardBar: '剪贴板历史',
  pinnedToggle: '钉图显隐',
  voice: '语音输入',
  momentary: '按住型唤起'
});

const KNOWN_HOTKEY_APPS = Object.freeze([
  {
    name: '联想 Legion Zone',
    processes: ['legionzone.exe', 'lztray.exe', 'lzservice.exe'],
    hotkeys: {
      'alt+g': '游戏工具栏 / 浮层',
      'alt+r': '性能监控浮层',
      'alt+q': '切换性能模式',
      'alt+f1': '截屏'
    }
  },
  {
    name: '联想电脑管家 / Lenovo Vantage',
    processes: ['lenovopcmanagerservice.exe', 'lenovotray.exe', 'lenovovantage.exe', 'lenovosmartservice.exe'],
    hotkeys: {
      'alt+a': '截图',
      'alt+g': '快捷浮层 / 游戏工具',
      'alt+s': '快捷工具'
    }
  },
  {
    name: 'NVIDIA Overlay / GeForce Experience',
    processes: ['nvidia overlay.exe', 'nvidia share.exe', 'nvsphelper64.exe', 'nvcontainer.exe'],
    hotkeys: {
      'alt+z': '游戏内浮层',
      'alt+r': '性能统计浮层',
      'alt+f1': '截图',
      'alt+f2': '照片模式',
      'alt+f9': '开始 / 停止录屏',
      'alt+f10': '即时重放保存',
      'alt+f12': '帧率显示'
    }
  },
  {
    name: 'AMD Software (Adrenalin)',
    processes: ['radeonsoftware.exe', 'amdrsserv.exe'],
    hotkeys: {
      'alt+r': '打开控制台浮层',
      'alt+z': '打开侧边栏',
      'ctrl+shift+o': '性能监控浮层',
      'ctrl+shift+e': '录屏'
    }
  },
  {
    name: '微信',
    processes: ['weixin.exe', 'wechat.exe'],
    hotkeys: {
      'alt+a': '微信截图',
      'ctrl+alt+w': '显示 / 隐藏微信',
      'alt+s': '发送消息'
    }
  },
  {
    name: 'QQ / TIM',
    processes: ['qq.exe', 'tim.exe'],
    hotkeys: {
      'ctrl+alt+a': 'QQ 截图',
      'ctrl+alt+z': '提取消息',
      'ctrl+alt+s': 'QQ 录屏',
      'alt+s': '发送消息'
    }
  },
  {
    name: '飞书',
    processes: ['feishu.exe', 'lark.exe'],
    hotkeys: {
      'ctrl+shift+a': '飞书截图',
      'alt+a': '飞书截图',
      'alt+g': '全局快捷动作',
      'ctrl+shift+f': '全局搜索'
    }
  },
  {
    name: '钉钉',
    processes: ['dingtalk.exe'],
    hotkeys: {
      'ctrl+shift+a': '钉钉截图',
      'alt+a': '钉钉截图'
    }
  },
  {
    name: '豆包',
    processes: ['doubao.exe'],
    hotkeys: {
      'alt+space': '唤起豆包',
      'alt+a': '划词 / 截图提问',
      'alt+s': '快捷助手',
      'alt+g': 'AI 助手快捷键',
      'alt+q': '快速提问',
      'alt+k': '快捷命令'
    }
  },
  {
    name: '通义千问',
    processes: ['qianwen.exe', 'tongyi.exe'],
    hotkeys: {
      'alt+space': '唤起千问',
      'alt+q': '快速提问',
      'alt+a': '截图提问'
    }
  },
  {
    name: 'ChatGPT 桌面端',
    processes: ['chatgpt.exe'],
    hotkeys: {
      'alt+space': '唤起伴随窗'
    }
  },
  {
    name: 'Xbox Game Bar',
    processes: ['gamebar.exe', 'gamebarpresencewriter.exe'],
    hotkeys: {
      'alt+g': '游戏栏快捷操作',
      'win+g': '打开 Game Bar'
    }
  },
  {
    name: '微信输入法',
    processes: ['wetype_server.exe', 'wetype_service.exe', 'wetype_renderer.exe'],
    hotkeys: {
      'ctrl+shift+f': '简繁切换',
      'ctrl+shift+s': '符号 / 快捷菜单',
      'alt+g': '输入法扩展快捷'
    }
  },
  {
    name: '搜狗输入法',
    processes: ['sogoucloud.exe', 'sgtool.exe'],
    hotkeys: {
      'ctrl+shift+f': '简繁切换',
      'ctrl+shift+s': '皮肤 / 工具箱',
      'alt+g': '搜索候选'
    }
  },
  {
    name: 'Snipaste',
    processes: ['snipaste.exe'],
    hotkeys: {
      'f1': '截屏',
      'f3': '贴图',
      'alt+a': '截屏',
      'alt+s': '贴图'
    }
  },
  {
    name: 'PixPin',
    processes: ['pixpin.exe'],
    hotkeys: {
      'ctrl+1': '截屏',
      'ctrl+2': '贴图',
      'alt+a': '截屏',
      'alt+s': '贴图',
      'alt+g': '长截图'
    }
  },
  {
    name: 'ShareX',
    processes: ['sharex.exe'],
    hotkeys: {
      'ctrl+shift+a': '区域截图',
      'alt+printscreen': '窗口截图',
      'ctrl+printscreen': '区域截图'
    }
  },
  {
    name: 'PowerToys',
    processes: ['powertoys.exe', 'powertoys.powerlauncher.exe'],
    hotkeys: {
      'alt+space': 'PowerToys Run',
      'win+shift+c': '取色器',
      'win+shift+t': '文本提取器'
    }
  },
  {
    name: 'uTools / Listary / Everything',
    processes: ['utools.exe', 'listary.exe', 'everything.exe'],
    hotkeys: {
      'alt+space': '呼出搜索框',
      'alt+d': '快捷命令',
      'alt+g': '快捷跳转',
      'alt+s': '超级面板'
    }
  },
  {
    name: '词典 / 翻译工具（有道 / 欧路 / Pot）',
    processes: ['youdaodict.exe', 'eudic.exe', 'pot.exe', 'deepl.exe'],
    hotkeys: {
      'alt+d': '划词翻译',
      'alt+q': '取词查询',
      'alt+t': '快捷翻译',
      'alt+w': '查词窗口',
      'alt+g': '截图翻译',
      'ctrl+alt+d': '查词'
    }
  },
  {
    name: '网易云音乐 / QQ音乐',
    processes: ['cloudmusic.exe', 'qqmusic.exe'],
    hotkeys: {
      'ctrl+alt+p': '播放 / 暂停',
      'ctrl+alt+left': '上一首',
      'ctrl+alt+right': '下一首',
      'ctrl+alt+f5': '播放 / 暂停'
    }
  },
  {
    name: '夸克 / 百度网盘 / 剪映',
    processes: ['quark.exe', 'baidunetdisk.exe', 'jianyingpro.exe'],
    hotkeys: {
      'alt+a': '快捷截图 / 工具',
      'alt+q': '快速搜索',
      'alt+s': '快捷保存'
    }
  }
]);

function parseTasklistCsv(output) {
  const names = new Set();
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^"([^"]+)"/.exec(line);
    if (match && match[1]) {
      names.add(match[1].trim().toLowerCase());
    }
  }
  return names;
}

function listRunningProcessesWindows() {
  if (process.platform !== 'win32') return Promise.resolve(new Set());
  return new Promise((resolve) => {
    execFile('tasklist.exe', ['/FO', 'CSV', '/NH'], { timeout: 2500, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        resolve(new Set());
        return;
      }
      resolve(parseTasklistCsv(stdout));
    });
  });
}

function normalizeRunningSet(raw) {
  const set = new Set();
  if (!raw) return set;
  for (const entry of raw) {
    const val = String(entry || '').trim().toLowerCase();
    if (!val) continue;
    set.add(val.endsWith('.exe') ? val : `${val}.exe`);
  }
  return set;
}

const NORMALIZED_HOTKEY_APPS = Object.freeze(KNOWN_HOTKEY_APPS.map((app) => {
  const normalizedHotkeys = new Map();
  for (const [accel, feature] of Object.entries(app.hotkeys || {})) {
    const key = normalizeAccelerator(accel);
    if (key) normalizedHotkeys.set(key, feature);
  }
  return {
    name: app.name,
    processes: app.processes,
    normalizedHotkeys
  };
}));

function matchConflictingApps(accelerator, runningSet) {
  const norm = normalizeAccelerator(accelerator);
  const suspectedApps = [];
  const runningHotkeyApps = [];
  const seenSuspected = new Set();
  const seenRunning = new Set();

  for (const app of NORMALIZED_HOTKEY_APPS) {
    const matchedProc = app.processes.find((p) => runningSet.has(p));
    if (!matchedProc) continue;
    const feature = norm ? app.normalizedHotkeys.get(norm) : '';
    if (feature && !seenSuspected.has(app.name)) {
      seenSuspected.add(app.name);
      suspectedApps.push({
        name: app.name,
        process: matchedProc,
        detail: feature,
        confidence: 'likely'
      });
    } else if (!seenRunning.has(app.name)) {
      seenRunning.add(app.name);
      runningHotkeyApps.push(app.name);
    }
  }

  return { suspectedApps, runningHotkeyApps: runningHotkeyApps.slice(0, 6) };
}

async function diagnoseShortcutConflicts({
  panelKeys = [],
  shortcutBindings = {},
  shortcutStatus = {},
  globalEnabled = true,
  listProcesses = listRunningProcessesWindows
} = {}) {
  if (!globalEnabled) return { ok: true, conflicts: [], runningHotkeyApps: [] };

  const runningSet = normalizeRunningSet(await listProcesses());
  const unboundKeys = panelKeys
    .filter((k) => k.state === 'unbound')
    .map((k) => k.key);

  const keyByShortcutName = new Map();
  for (const k of panelKeys) {
    if (k.state !== 'bound' && k.state !== 'custom') continue;
    if (k.shortcutName) keyByShortcutName.set(k.shortcutName, k);
  }

  // Index normalized accelerators to detect internal Suira duplicates
  const ownersByAccel = new Map();
  for (const [name, accel] of Object.entries(shortcutBindings || {})) {
    const norm = normalizeAccelerator(accel);
    if (!norm) continue;
    if (!ownersByAccel.has(norm)) ownersByAccel.set(norm, []);
    ownersByAccel.get(norm).push(name);
  }

  const labelForShortcut = (name) => {
    const mapped = keyByShortcutName.get(name);
    if (mapped?.label) return mapped.label;
    if (DEDICATED_LABELS[name]) return DEDICATED_LABELS[name];
    if (name.startsWith('panelKey:')) return `按键 ${name.slice('panelKey:'.length)}`;
    return name;
  };

  const conflicts = [];
  const seenNames = new Set();

  for (const [name, status] of Object.entries(shortcutStatus || {})) {
    if (!status || status.ok !== false) continue;
    const accel = String(status.accelerator || shortcutBindings[name] || '').trim();
    if (!accel || seenNames.has(name)) continue;
    seenNames.add(name);

    // Moving a panel slot cannot repair a standalone Ctrl tap or function key.
    const mappedKey = acceleratorKey(accel) ? keyByShortcutName.get(name) : null;
    const norm = normalizeAccelerator(accel);
    const siblings = (ownersByAccel.get(norm) || []).filter((other) => other !== name);
    const internalConflictWith = siblings.length
      ? { name: siblings[0], label: labelForShortcut(siblings[0]) }
      : null;

    const { suspectedApps, runningHotkeyApps } = internalConflictWith
      ? { suspectedApps: [], runningHotkeyApps: [] }
      : matchConflictingApps(accel, runningSet);

    conflicts.push({
      name,
      key: mappedKey?.key || '',
      scope: mappedKey ? 'panel' : 'global',
      label: labelForShortcut(name),
      accelerator: accel,
      priorityEligible: Boolean(mappedKey && !internalConflictWith && require('./shortcut-recovery').panelVk(name, accel)),
      reason: status.error || '已被其他程序或系统占用',
      internalConflictWith,
      suspectedApps,
      runningHotkeyApps,
      suggestedKeys: mappedKey ? unboundKeys.slice(0, 4) : []
    });
  }

  // Sort panel-bound conflicts first so the user sees actionable QuickPanel keys at the top
  conflicts.sort((a, b) => {
    if (Boolean(a.key) !== Boolean(b.key)) return a.key ? -1 : 1;
    return a.accelerator.localeCompare(b.accelerator);
  });

  const autoMovePlan = [];
  const usedTargets = new Set();
  for (const item of conflicts) {
    if (!item.key) continue;
    const candidate = unboundKeys.find((freeKey) => !usedTargets.has(freeKey));
    if (!candidate) break;
    usedTargets.add(candidate);
    autoMovePlan.push({ fromKey: item.key, toKey: candidate, label: item.label });
  }

  const allRunningApps = KNOWN_HOTKEY_APPS
    .filter((app) => app.processes.some((p) => runningSet.has(p)))
    .map((app) => app.name)
    .slice(0, 8);

  return { ok: true, conflicts, autoMovePlan, runningHotkeyApps: allRunningApps };
}

module.exports = {
  DEDICATED_LABELS,
  KNOWN_HOTKEY_APPS,
  parseTasklistCsv,
  listRunningProcessesWindows,
  matchConflictingApps,
  diagnoseShortcutConflicts
};
