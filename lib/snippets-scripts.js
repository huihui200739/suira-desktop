'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ALLOWED_SCRIPT_EXTS = new Set(['.ps1', '.py', '.bat', '.cmd', '.js']);

function expandSnippet(body, { clipboard = '', now = new Date() } = {}) {
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const datetimeStr = `${dateStr} ${timeStr}`;
  return String(body || '')
    .replace(/\{date\}/gi, dateStr)
    .replace(/\{time\}/gi, timeStr)
    .replace(/\{datetime\}/gi, datetimeStr)
    .replace(/\{clipboard\}/gi, String(clipboard || ''))
    .replace(/\{uuid\}/gi, () => crypto.randomUUID());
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
    : `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class WSnap{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);[DllImport("user32.dll")]public static extern bool MoveWindow(IntPtr h,int X,int Y,int W,int H,bool r);}';$h=[WSnap]::GetForegroundWindow();if($h -ne [IntPtr]::Zero){[WSnap]::ShowWindow($h,9)|Out-Null;[WSnap]::MoveWindow($h,${rect.x},${rect.y},${rect.w},${rect.h},$true)|Out-Null}`;
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    child.on('error', err => resolve({ ok: false, error: err.message }));
    child.on('close', code => resolve(code === 0 ? { ok: true, mode } : { ok: false, error: '窗口分屏失败' }));
  });
}

module.exports = {
  ALLOWED_SCRIPT_EXTS,
  expandSnippet,
  cleanSnippet,
  buildScriptInvocation,
  runScriptCommand,
  snapForegroundWindow
};
