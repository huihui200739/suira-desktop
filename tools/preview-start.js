'use strict';

/**
 * 随序免发版独立预览启动器（npm run preview / preview.cmd）。
 *
 * 特点：
 * 1. 使用独立的 ASCII 预览数据目录（%LOCALAPPDATA%\suira-preview-profile），
 *    与托盘中正在运行的正式版完全隔离单实例锁，互不打架、互不污染正式数据；
 * 2. 首次启动（或传入 --sync）时，单向只读拷贝正式版 suira.db / suira-data.key，
 *    让你在预览版里直接看到真实的主题、键位与素材；
 * 3. 默认开启 src/ 自动热刷新（--hot-reload）且不抢占正式版全局快捷键。
 *
 * 常用参数：
 *   --panel         启动后直接打开 38 键随手面板
 *   --sync          从正式版重新同步一份最新配置到预览目录
 *   --fresh         清空预览目录，以全新空白态预览
 *   --with-hotkeys  允许预览版注册全局快捷键（默认关闭以免与正式版冲突）
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { resolveElectronExe } = require('./dev-start');

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'utf8');
const root = path.join(__dirname, '..');
const rawArgs = process.argv.slice(2);

function defaultPreviewDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'suira-preview-profile');
}

function defaultProdProfileDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, '随序 SUIRA');
}

function defaultLegacyProdDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'suira-desktop');
}

function copyFileSafe(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

function isSqliteDatabaseFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(SQLITE_HEADER.length);
    const bytesRead = fs.readSync(fd, buf, 0, SQLITE_HEADER.length, 0);
    return bytesRead === SQLITE_HEADER.length && buf.equals(SQLITE_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function copySqliteSnapshotSafe(src, dst) {
  if (!fs.existsSync(src)) return false;
  if (!isSqliteDatabaseFile(src)) return copyFileSafe(src, dst);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmpDst = `${dst}.snap-${process.pid}-${Date.now()}`;
  let db;
  try {
    fs.rmSync(tmpDst, { force: true });
    db = new DatabaseSync(src);
    db.exec('PRAGMA busy_timeout = 3000;');
    db.prepare('VACUUM INTO ?').run(tmpDst);
    db.close();
    db = null;
    for (const sidecar of [`${dst}-wal`, `${dst}-shm`]) {
      fs.rmSync(sidecar, { force: true });
    }
    fs.rmSync(dst, { force: true });
    fs.renameSync(tmpDst, dst);
    return true;
  } catch (err) {
    try { db?.close(); } catch {}
    fs.rmSync(tmpDst, { force: true });
    throw err;
  }
}

function preparePreviewProfile({ previewDir, prodDir, legacyProdDir = '', fresh = false, sync = false } = {}) {
  if (fresh && fs.existsSync(previewDir)) {
    fs.rmSync(previewDir, { recursive: true, force: true });
  }
  fs.mkdirSync(previewDir, { recursive: true });
  const targetJson = path.join(previewDir, 'suira-data.json');
  const targetDb = path.join(previewDir, 'suira.db');
  const shouldCopyFromProd = !fresh && (sync || !fs.existsSync(targetJson) || !fs.existsSync(targetDb));
  const copied = [];
  const sources = [
    { dir: prodDir, files: ['suira-data.json', 'suira-data.key', 'suira.db', 'suira-store.key'] },
    { dir: legacyProdDir, files: ['suira.db', 'suira-store.key', 'suira-data.json', 'suira-data.key'] }
  ];
  if (shouldCopyFromProd) {
    const done = new Set();
    for (const source of sources) {
      if (!source.dir || !fs.existsSync(source.dir)) continue;
      for (const fileName of source.files) {
        if (done.has(fileName)) continue;
        const srcPath = path.join(source.dir, fileName);
        if (!fs.existsSync(srcPath)) continue;
        const dstPath = path.join(previewDir, fileName);
        if (!sync && fs.existsSync(dstPath)) {
          done.add(fileName);
          continue;
        }
        try {
          const ok = fileName.endsWith('.db')
            ? copySqliteSnapshotSafe(srcPath, dstPath)
            : copyFileSafe(srcPath, dstPath);
          if (ok) {
            copied.push(fileName);
            done.add(fileName);
          }
        } catch (error) {
          console.warn(`[preview] 跳过同步 ${fileName}: ${error.message}`);
        }
      }
    }
  }
  return { previewDir, copied, fresh };
}

function buildPreviewArgs(args = []) {
  const fresh = args.includes('--fresh');
  const sync = args.includes('--sync');
  const passThrough = args.filter((arg) => arg !== '--fresh' && arg !== '--sync');
  return { fresh, sync, passThrough };
}

if (require.main === module) {
  const { fresh, sync, passThrough } = buildPreviewArgs(rawArgs);
  const previewDir = defaultPreviewDir();
  const prodDir = defaultProdProfileDir();
  const legacyProdDir = defaultLegacyProdDir();
  const prep = preparePreviewProfile({ previewDir, prodDir, legacyProdDir, fresh, sync });
  const exe = resolveElectronExe();
  const childArgs = [
    root,
    `--user-data-dir=${previewDir}`,
    '--preview',
    '--hot-reload',
    ...passThrough
  ];
  const child = spawn(exe, childArgs, {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    env: { ...process.env, SUIRA_PREVIEW: '1' }
  });
  child.unref();
  const syncNote = prep.fresh
    ? '（全新空白预览）'
    : prep.copied.length
      ? `（已同步正式版配置：${prep.copied.join(', ')}）`
      : '（沿用独立预览配置）';
  console.log(`[preview] 已启动独立预览版 ${syncNote}`);
  console.log(`[preview] 预览目录: ${previewDir}`);
  console.log('[preview] src/ 下 .css / .html / .js 保存后将自动热刷新，不干扰托盘正式版。');
}

module.exports = {
  defaultPreviewDir,
  defaultProdProfileDir,
  defaultLegacyProdDir,
  preparePreviewProfile,
  buildPreviewArgs
};
