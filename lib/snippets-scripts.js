'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ALLOWED_SCRIPT_EXTS = new Set(['.ps1', '.py', '.bat', '.cmd', '.js']);

/**
 * Single-pass template expansion so clipboard text containing `$&`, `{uuid}`, or `{cursor}`
 * is inserted verbatim and never re-interpreted as template tokens.
 */
function expandSnippetDetailed(body, { clipboard = '', now = new Date() } = {}) {
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const datetimeStr = `${dateStr} ${timeStr}`;
  const clipStr = String(clipboard || '');
  const src = String(body || '');
  const tokenRe = /\{(date|time|datetime|clipboard|uuid|cursor)\}/gi;
  let out = '';
  let cursorPos = -1;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(src)) !== null) {
    out += src.slice(lastIndex, match.index);
    const kind = match[1].toLowerCase();
    if (kind === 'date') out += dateStr;
    else if (kind === 'time') out += timeStr;
    else if (kind === 'datetime') out += datetimeStr;
    else if (kind === 'clipboard') out += clipStr;
    else if (kind === 'uuid') out += crypto.randomUUID();
    else if (kind === 'cursor' && cursorPos < 0) cursorPos = out.length;
    lastIndex = tokenRe.lastIndex;
  }
  out += src.slice(lastIndex);
  const cursorBack = cursorPos >= 0 ? Math.max(0, out.length - cursorPos) : 0;
  return { text: out, cursorBack };
}

function expandSnippet(body, opts = {}) {
  return expandSnippetDetailed(body, opts).text;
}

function cleanSnippet(input) {
  if (!input || typeof input !== 'object') return null;
  const trigger = String(input.trigger || '').trim().slice(0, 40);
  const title = String(input.title || trigger).trim().slice(0, 60);
  const body = String(input.body || '').slice(0, 20000);
  if (!trigger || !body.trim()) return null;
  const id = typeof input.id === 'string' && /^snip-[a-zA-Z0-9_-]{1,60}$/.test(input.id)
    ? input.id
    : `snip-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  return { id, trigger, title, body };
}

function buildScriptInvocation(scriptPath) {
  const ext = path.extname(String(scriptPath || '')).toLowerCase();
  if (!ALLOWED_SCRIPT_EXTS.has(ext)) return null;
  if (ext === '.ps1') return { command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath] };
  if (ext === '.py') return { command: 'python', args: [scriptPath] };
  if (ext === '.js') return { command: process.execPath, args: [scriptPath], env: { ELECTRON_RUN_AS_NODE: '1' } };
  return { command: 'cmd.exe', args: ['/c', scriptPath] };
}

function runScriptCommand(scriptPath, { clipboardText = '', timeoutMs = 10000 } = {}) {
  const inv = buildScriptInvocation(scriptPath);
  if (!inv) return Promise.resolve({ ok: false, error: '仅支持 .ps1 / .py / .bat / .cmd / .js 脚本' });
  return new Promise((resolve) => {
    const child = spawn(inv.command, inv.args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(inv.env || {}), SUIRA_CLIPBOARD: String(clipboardText || '').slice(0, 32000) }
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, error: '脚本执行超时（超过 10 秒）' });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { if (stdout.length < 200000) stdout += chunk; });
    child.stderr.on('data', chunk => { if (stderr.length < 20000) stderr += chunk; });
    child.on('error', err => finish({ ok: false, error: err.message || '无法启动脚本' }));
    child.on('close', code => {
      if (code === 0) finish({ ok: true, stdout: stdout.trimEnd(), stderr: stderr.trim() });
      else finish({ ok: false, error: stderr.trim() || `脚本退出码 ${code}` });
    });
    try { child.stdin.end(String(clipboardText || '')); } catch {}
  });
}

function snapForegroundWindow(mode, workArea = { x: 0, y: 0, width: 1920, height: 1040 }) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: '仅支持 Windows 窗口分屏' });
  const { x, y, width, height } = workArea;
  const targets = {
    left: { x, y, w: Math.round(width / 2), h: height },
    right: { x: x + Math.round(width / 2), y, w: Math.round(width / 2), h: height },
    center: { x: x + Math.round(width * 0.1), y: y + Math.round(height * 0.08), w: Math.round(width * 0.8), h: Math.round(height * 0.84) },
    maximize: { max: true }
  };
  const rect = targets[mode];
  if (!rect) return Promise.resolve({ ok: false, error: '未知窗口布局模式' });
  const ps = rect.max
    ? `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class WSnap{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);}';$h=[WSnap]::GetForegroundWindow();if($h -ne [IntPtr]::Zero){[WSnap]::ShowWindow($h,3)|Out-Null}`
    : `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class WSnap{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);[DllImport("user32.dll")]public static extern bool MoveWindow(IntPtr h,int X,int Y,int W,int H,bool r);}';$h=[WSnap]::GetForegroundWindow();if($h -ne [IntPtr]::Zero){[WSnap]::ShowWindow($h,9)|Out-Null;if(-not [WSnap]::MoveWindow($h,${rect.x},${rect.y},${rect.w},${rect.h},$true)){exit 1}}`;
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    child.on('error', err => resolve({ ok: false, error: err.message }));
    child.on('close', code => resolve(code === 0 ? { ok: true, mode } : { ok: false, error: '窗口分屏失败' }));
  });
}

const WORKSPACE_LAYOUTS = {
  'ide-browser-60-40': (wa) => {
    const leftW = Math.round(wa.width * 0.6);
    return [
      { x: wa.x, y: wa.y, w: leftW, h: wa.height },
      { x: wa.x + leftW, y: wa.y, w: wa.width - leftW, h: wa.height }
    ];
  },
  'split-50-50': (wa) => {
    const half = Math.round(wa.width / 2);
    return [
      { x: wa.x, y: wa.y, w: half, h: wa.height },
      { x: wa.x + half, y: wa.y, w: wa.width - half, h: wa.height }
    ];
  },
  'triple-studio': (wa) => {
    const leftW = Math.round(wa.width * 0.55);
    const rightW = wa.width - leftW;
    const halfH = Math.round(wa.height / 2);
    return [
      { x: wa.x, y: wa.y, w: leftW, h: wa.height },
      { x: wa.x + leftW, y: wa.y, w: rightW, h: halfH },
      { x: wa.x + leftW, y: wa.y + halfH, w: rightW, h: wa.height - halfH }
    ];
  }
};

function computeLayoutRects(layoutId, workArea = { x: 0, y: 0, width: 1920, height: 1040 }) {
  const fn = WORKSPACE_LAYOUTS[layoutId];
  return fn ? fn(workArea) : null;
}

let focusModeActive = false;
let focusMinimizedWindows = []; // Array<{ hwnd: string, pid: string }>
let focusBusy = false;

function applyWorkspaceLayout(layoutId, workArea = { x: 0, y: 0, width: 1920, height: 1040 }, { excludePid = process.pid } = {}) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: '仅支持 Windows 工作区排布' });
  const rects = computeLayoutRects(layoutId, workArea);
  if (!rects) return Promise.resolve({ ok: false, error: '未知工作区布局' });
  const rectLiteral = rects.map(r => `@(${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)})`).join(',');
  const ps = [
    `Add-Type -TypeDefinition 'using System;using System.Collections.Generic;using System.Runtime.InteropServices;public class WLayout{`,
    `public delegate bool EnumProc(IntPtr h, IntPtr l);`,
    `[DllImport("user32.dll")]public static extern bool EnumWindows(EnumProc p, IntPtr l);`,
    `[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);`,
    `[DllImport("user32.dll")]public static extern bool IsIconic(IntPtr h);`,
    `[DllImport("user32.dll")]public static extern int GetWindowTextLength(IntPtr h);`,
    `[DllImport("user32.dll")]public static extern int GetWindowLong(IntPtr h, int idx);`,
    `[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);`,
    `[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h, int cmd);`,
    `[DllImport("user32.dll")]public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int h2, bool r);`,
    `public static List<IntPtr> Top(uint skipPid){var list=new List<IntPtr>();EnumWindows((h,l)=>{if(!IsWindowVisible(h)||IsIconic(h))return true;if(GetWindowTextLength(h)==0)return true;int ex=GetWindowLong(h,-20);if((ex&0x80)!=0)return true;uint pid=0;GetWindowThreadProcessId(h,out pid);if(pid==skipPid)return true;list.Add(h);return list.Count<6;},IntPtr.Zero);return list;}}'`,
    `$wins=[WLayout]::Top(${Number(excludePid) || 0});`,
    `$rects=@(${rectLiteral});`,
    `$n=[Math]::Min($wins.Count,$rects.Count);`,
    `$moved=0;`,
    `for($i=0;$i -lt $n;$i++){[WLayout]::ShowWindow($wins[$i],9)|Out-Null;$r=$rects[$i];if([WLayout]::MoveWindow($wins[$i],$r[0],$r[1],$r[2],$r[3],$true)){$moved++}}`,
    `Write-Output $moved`
  ].join('\n');
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => { out += d; });
    child.on('error', err => resolve({ ok: false, error: err.message }));
    child.on('close', code => {
      const arranged = Number(out.trim()) || 0;
      if (code === 0 && arranged > 0) resolve({ ok: true, layoutId, arranged });
      else resolve({ ok: false, error: '未找到可移动排布的普通窗口（管理员窗口不可调整）' });
    });
  });
}

async function toggleFocusMode({ excludePid = process.pid, keepHwnd = '' } = {}) {
  if (process.platform !== 'win32') return { ok: false, error: '仅支持 Windows 专注模式' };
  if (focusBusy) return { ok: false, error: '专注模式切换中，请稍候' };
  focusBusy = true;
  try {
    if (focusModeActive) {
      if (focusMinimizedWindows.length === 0) {
        focusModeActive = false;
        return { ok: true, active: false, restored: 0 };
      }
      const pairs = focusMinimizedWindows.map(w => `'${w.hwnd}:${w.pid}'`).join(',');
      const ps = [
        `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class WFocus{`,
        `[DllImport("user32.dll")]public static extern bool IsWindow(IntPtr h);`,
        `[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);`,
        `[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h, int c);}'`,
        `$restored=0;`,
        `foreach($p in @(${pairs})){$parts=$p.Split(':');$h=[IntPtr]::new([int64]$parts[0]);if([WFocus]::IsWindow($h)){$pid2=[uint32]0;[WFocus]::GetWindowThreadProcessId($h,[ref]$pid2)|Out-Null;if($pid2 -eq [uint32]$parts[1]){[WFocus]::ShowWindow($h,9)|Out-Null;$restored++}}}`,
        `Write-Output $restored`
      ].join('\n');
      return await new Promise((resolve) => {
        let out = '';
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', d => { out += d; });
        child.on('error', err => resolve({ ok: false, error: err.message }));
        child.on('close', (code) => {
          if (code !== 0) {
            resolve({ ok: false, error: '恢复窗口失败，已保留专注状态' });
            return;
          }
          const restored = Number(out.trim()) || 0;
          focusModeActive = false;
          focusMinimizedWindows = [];
          resolve({ ok: true, active: false, restored });
        });
      });
    }

    const keepNum = /^\d+$/.test(String(keepHwnd || '')) ? String(keepHwnd) : '0';
    const ps = [
      `Add-Type -TypeDefinition 'using System;using System.Collections.Generic;using System.Runtime.InteropServices;public class WFocus{`,
      `public delegate bool EnumProc(IntPtr h, IntPtr l);`,
      `[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();`,
      `[DllImport("user32.dll")]public static extern bool IsWindow(IntPtr h);`,
      `[DllImport("user32.dll")]public static extern bool EnumWindows(EnumProc p, IntPtr l);`,
      `[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);`,
      `[DllImport("user32.dll")]public static extern bool IsIconic(IntPtr h);`,
      `[DllImport("user32.dll")]public static extern int GetWindowTextLength(IntPtr h);`,
      `[DllImport("user32.dll")]public static extern int GetWindowLong(IntPtr h, int idx);`,
      `[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);`,
      `[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h, int cmd);`,
      `public static List<string> MinimizeOthers(uint skipPid, long keepId){`,
      `  IntPtr target = keepId > 0 ? new IntPtr(keepId) : GetForegroundWindow();`,
      `  if (target == IntPtr.Zero || !IsWindow(target) || !IsWindowVisible(target) || IsIconic(target)) return null;`,
      `  uint tpid = 0; GetWindowThreadProcessId(target, out tpid);`,
      `  if (tpid == 0 || tpid == skipPid) return null;`,
      `  var done = new List<string>();`,
      `  EnumWindows((h,l)=>{if(h==target||!IsWindowVisible(h)||IsIconic(h))return true;if(GetWindowTextLength(h)==0)return true;int ex=GetWindowLong(h,-20);if((ex&0x80)!=0)return true;uint pid=0;GetWindowThreadProcessId(h,out pid);if(pid==skipPid||pid==0)return true;ShowWindow(h,6);if(IsIconic(h)){done.Add(h.ToInt64().ToString()+":"+pid.ToString());}return true;},IntPtr.Zero);`,
      `  return done;`,
      `}}'`,
      `$ids=[WFocus]::MinimizeOthers(${Number(excludePid) || 0}, ${keepNum}L);`,
      `if($null -eq $ids){exit 2}`,
      `Write-Output ($ids -join ',')`
    ].join('\n');
    return await new Promise((resolve) => {
      let out = '';
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', d => { out += d; });
      child.on('error', err => resolve({ ok: false, error: err.message }));
      child.on('close', (code) => {
        if (code === 2) {
          resolve({ ok: false, error: '未检测到可保留的外部目标窗口，请先切到要专注的应用后再开启' });
          return;
        }
        if (code !== 0) {
          resolve({ ok: false, error: '切换专注模式失败' });
          return;
        }
        const entries = out.trim().split(',').map(s => s.trim()).filter(Boolean).map(pair => {
          const [hwnd, pid] = pair.split(':');
          return (/^\d+$/.test(hwnd) && /^\d+$/.test(pid)) ? { hwnd, pid } : null;
        }).filter(Boolean);
        focusModeActive = true;
        focusMinimizedWindows = entries;
        resolve({ ok: true, active: true, minimized: entries.length });
      });
    });
  } finally {
    focusBusy = false;
  }
}

module.exports = {
  ALLOWED_SCRIPT_EXTS,
  WORKSPACE_LAYOUTS,
  expandSnippet,
  expandSnippetDetailed,
  cleanSnippet,
  buildScriptInvocation,
  runScriptCommand,
  snapForegroundWindow,
  computeLayoutRects,
  applyWorkspaceLayout,
  isFocusModeActive: () => focusModeActive,
  toggleFocusMode
};
