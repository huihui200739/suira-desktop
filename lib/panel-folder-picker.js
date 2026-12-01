'use strict';

/**
 * 悬浮板键位绑定：文件夹选择、校验与系统选择窗口参数构造。
 *
 * 为什么单独成纯模块：
 * 1. Windows 原生 openDirectory 选择窗不能混传 promptToCreate（FOS_CREATEPROMPT），
 *    且在系统弹窗里双击文件夹会进入下一级而不是直接选中，容易误以为必须点到最底层文件。
 * 2. 提供悬浮板内直接浏览/单击绑定文件夹与路径解析，同时保留修正后的系统目录选择窗。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_FOLDER_LIST = 200;
const SKIP_FOLDER_NAMES = new Set(['$recycle.bin', 'system volume information']);

function folderBaseName(dirPath) {
  const clean = String(dirPath || '').trim();
  if (!clean) return '';
  const parsed = path.win32.parse(clean);
  if (parsed.root && clean.replace(/[\\/]+$/, '').toLowerCase() === parsed.root.replace(/[\\/]+$/, '').toLowerCase()) {
    return parsed.root.replace(/[\\/]+$/, '') || clean;
  }
  return clean.split(/[\\/]/).filter(Boolean).pop() || clean;
}

function stripSurroundingQuotes(raw) {
  let value = String(raw || '').trim();
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

/** 识别所有 UNC 与 Windows 设备命名空间前缀（含混用正反斜杠，如 \/server、/\server、\\?\）。 */
function isUncOrDevicePath(value) {
  return /^[\\/]{2}/.test(String(value || ''));
}

/** 要求完整的绝对路径（Windows 下必须带盘符根如 C:\，拒绝相对路径与盘符相对路径如 C: / C:foo）。 */
function isFullAbsolutePath(value, { allowUnc = false } = {}) {
  const raw = String(value || '');
  if (!raw || raw.includes('\0')) return false;
  if (isUncOrDevicePath(raw)) {
    return Boolean(allowUnc && !/^[\\/]{2}[?.][\\/]/.test(raw));
  }
  if (process.platform === 'win32') {
    return /^[a-zA-Z]:[\\/]/.test(raw);
  }
  return raw.startsWith('/');
}

/**
 * 构造 dialog.showOpenDialog 参数。
 * 文件夹绑定只传 openDirectory（绝不混入 promptToCreate），不传 filters。
 */
function buildBindingDialogOptions(type, { defaultPath = '' } = {}) {
  const kind = String(type || 'file');
  if (kind === 'folder') {
    const cleanDefault = stripSurroundingQuotes(defaultPath);
    return {
      title: '选择要绑定的文件夹',
      buttonLabel: '绑定此文件夹',
      properties: ['openDirectory'],
      ...(cleanDefault ? { defaultPath: cleanDefault } : {})
    };
  }
  if (kind === 'app') {
    return {
      title: '选择要绑定的应用',
      properties: ['openFile'],
      filters: [
        { name: '应用与快捷方式', extensions: ['exe', 'lnk', 'url'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    };
  }
  return {
    title: '选择要绑定的文件',
    properties: ['openFile']
  };
}

/**
 * 校验并规范化一个已存在的文件夹路径。
 * 默认要求完整本地绝对路径，且在任何文件系统调用前完成规范化与 UNC 拦截。
 */
async function resolveExistingDirectory(rawPath, { fs = fsp, allowUnc = false } = {}) {
  const cleaned = stripSurroundingQuotes(rawPath);
  if (!cleaned || cleaned.includes('\0')) {
    return { ok: false, error: '请输入有效的文件夹路径' };
  }
  if (!allowUnc && isUncOrDevicePath(cleaned)) {
    return { ok: false, error: '暂不支持直接浏览网络路径，请使用本地文件夹' };
  }
  if (!isFullAbsolutePath(cleaned, { allowUnc })) {
    return { ok: false, error: '请输入完整的文件夹绝对路径' };
  }
  const resolved = path.resolve(cleaned);
  if (!allowUnc && isUncOrDevicePath(resolved)) {
    return { ok: false, error: '暂不支持直接浏览网络路径，请使用本地文件夹' };
  }
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    return { ok: false, error: '该文件夹不存在或无法访问' };
  }
  if (!stat || typeof stat.isDirectory !== 'function' || !stat.isDirectory()) {
    return { ok: false, error: '请选择文件夹而非单个文件' };
  }
  return { ok: true, path: resolved, name: folderBaseName(resolved) };
}

/**
 * 过滤并去重常用根目录（桌面 / 文档 / 下载 / 用户目录等）。
 */
async function resolveQuickRoots(candidates = [], { fs = fsp } = {}) {
  const roots = [];
  const seen = new Set();
  for (const item of Array.isArray(candidates) ? candidates : []) {
    const label = String(item?.label || '').trim();
    const raw = stripSurroundingQuotes(item?.path || '');
    if (!label || !isFullAbsolutePath(raw, { allowUnc: false })) continue;
    const resolved = path.resolve(raw);
    if (isUncOrDevicePath(resolved)) continue;
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    try {
      const stat = await fs.stat(resolved);
      if (!stat?.isDirectory?.()) continue;
      seen.add(key);
      roots.push({ id: String(item?.id || key), label, path: resolved });
    } catch {
      // 跳过不存在或无权限的快捷目录
    }
  }
  return roots;
}

async function isDirectoryEntry(dirPath, entry, fs) {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  const fullPath = path.join(dirPath, entry.name);
  try {
    if (typeof fs.readlink === 'function') {
      const linkTarget = await fs.readlink(fullPath);
      if (isUncOrDevicePath(linkTarget)) return false;
      const resolvedLink = path.resolve(dirPath, linkTarget);
      if (isUncOrDevicePath(resolvedLink)) return false;
    }
    const stat = await fs.stat(fullPath);
    return Boolean(stat?.isDirectory?.());
  } catch {
    return false;
  }
}

/**
 * 列出指定目录下的直接子文件夹，供悬浮板一键绑定大文件夹或按需进入下一级。
 */
async function listBindableFolders({
  dirPath = '',
  query = '',
  quickRoots = [],
  limit = MAX_FOLDER_LIST,
  fs = fsp
} = {}) {
  const roots = await resolveQuickRoots(quickRoots, { fs });
  const requested = stripSurroundingQuotes(dirPath);
  const fallback = roots[0]?.path || '';
  const target = requested || fallback;
  if (!target) {
    return { ok: false, error: '没有可浏览的本地文件夹', roots };
  }
  const checked = await resolveExistingDirectory(target, { fs, allowUnc: false });
  if (!checked.ok) {
    return { ok: false, error: checked.error, roots };
  }
  const currentDir = checked.path;
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return { ok: false, error: '无法读取这个文件夹的内容', roots };
  }

  const needle = String(query || '').trim().toLowerCase();
  const matched = [];
  for (const entry of entries) {
    const name = String(entry?.name || '');
    if (!name || SKIP_FOLDER_NAMES.has(name.toLowerCase())) continue;
    if (needle && !name.toLowerCase().includes(needle)) continue;
    if (!(await isDirectoryEntry(currentDir, entry, fs))) continue;
    matched.push({ name, path: path.join(currentDir, name) });
  }

  matched.sort((a, b) => {
    const aDot = a.name.startsWith('.') ? 1 : 0;
    const bDot = b.name.startsWith('.') ? 1 : 0;
    if (aDot !== bDot) return aDot - bDot;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
  });

  const max = Math.max(1, Math.min(MAX_FOLDER_LIST, Number(limit) || MAX_FOLDER_LIST));
  const parentCandidate = path.dirname(currentDir);
  const parentPath = parentCandidate && parentCandidate.toLowerCase() !== currentDir.toLowerCase()
    ? parentCandidate
    : '';

  return {
    ok: true,
    current: { path: currentDir, name: checked.name },
    parentPath,
    roots,
    total: matched.length,
    truncated: matched.length > max,
    folders: matched.slice(0, max)
  };
}

module.exports = {
  MAX_FOLDER_LIST,
  folderBaseName,
  stripSurroundingQuotes,
  isUncOrDevicePath,
  isFullAbsolutePath,
  buildBindingDialogOptions,
  resolveExistingDirectory,
  resolveQuickRoots,
  listBindableFolders
};
