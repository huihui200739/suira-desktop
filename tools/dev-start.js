'use strict';

/**
 * 开发启动器（npm start / npm run dev 的实际入口）。
 *
 * 为什么需要它：Chromium 的沙箱在 electron.exe 位于非 ASCII 路径时起不来。
 * 本仓库的路径是「C:\Users\huihui\Desktop\截图工具」，直接 `electron .`
 * 会让浏览器进程以 STATUS_BREAKPOINT 立刻退出（process_singleton_win.cc
 * 报 Lock file can not be created / access denied）。应用代码路径带中文没问题，
 * 出问题的只是可执行文件路径。
 *
 * 做法：可执行文件在非 ASCII 路径时，把它镜像到 ASCII 目录（默认 %LOCALAPPDATA%，
 * 首次约 360MB；已存在则复用），再用镜像里的 electron.exe 加载本仓库代码。
 * 这样开发时代码仍然改在本仓库、每次启动都是最新代码，只是 exe 换了个位置。
 * 路径本来就是 ASCII 的机器上完全走原来的直启路径。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const appArgs = process.argv.slice(2);
const isAscii = (value) => /^[\x00-\x7F]*$/.test(String(value));

const bundledExe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const mirrorDir = path.join(os.homedir(), 'suira-electron-dist');
const mirrorExe = path.join(mirrorDir, 'electron.exe');
// 本机第一次修复时已经建好的镜像：直接复用，避免重复拷贝 360MB
const legacyMirrorExe = 'C:\\suira-electron\\electron.exe';

/**
 * 为开发态镜像 exe 注入随序应用图标与产品元信息，避免 Windows 11 任务栏把
 * electron.exe 显示为默认 Electron 原子图标。
 * 使用独立的 suira-dev.exe 文件名，彻底绕开 Windows Explorer 对 electron.exe 的旧图标缓存。
 */
function ensureBrandedDevExe(baseExe) {
  if (process.platform !== 'win32') return baseExe;
  const iconPath = path.join(root, 'assets', 'icon.ico');
  if (!fs.existsSync(iconPath)) return baseExe;

  const dir = path.dirname(baseExe);
  const brandedExe = path.join(dir, 'suira-dev.exe');
  const stampPath = path.join(dir, '.suira-dev-icon.stamp');
  try {
    const iconBuf = fs.readFileSync(iconPath);
    const iconHash = crypto.createHash('sha1').update(iconBuf).digest('hex');
    const baseStat = fs.statSync(baseExe);
    const desiredStamp = `resedit-v1:${iconHash}:${baseStat.size}:${Math.trunc(baseStat.mtimeMs)}`;
    if (fs.existsSync(brandedExe) && fs.existsSync(stampPath)) {
      if (fs.readFileSync(stampPath, 'utf8').trim() === desiredStamp) {
        return brandedExe;
      }
    }
    const ResEdit = require('resedit');
    const exe = ResEdit.NtExecutable.from(fs.readFileSync(baseExe), { ignoreCert: true });
    const res = ResEdit.NtExecutableResource.from(exe);
    const iconFile = ResEdit.Data.IconFile.from(iconBuf);
    const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
    const iconGroupId = groups.length ? groups[0].id : 1;
    const iconLang = groups.length ? groups[0].lang : 1033;
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
      res.entries,
      iconGroupId,
      iconLang,
      iconFile.icons.map((item) => item.data)
    );
    const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
    if (viList.length) {
      const vi = viList[0];
      const langs = vi.getAllLanguagesForStringValues();
      const targetLang = langs.length ? langs[0] : { lang: 1033, codepage: 1200 };
      vi.setStringValues(targetLang, {
        ProductName: '随序',
        FileDescription: '随序 SUIRA',
        InternalName: 'suira',
        OriginalFilename: 'suira-dev.exe'
      });
      vi.outputToResourceEntries(res.entries);
    }
    res.outputResource(exe);
    const stagingExe = path.join(dir, `suira-dev.staging.${process.pid}.exe`);
    fs.writeFileSync(stagingExe, Buffer.from(exe.generate()));
    try {
      fs.renameSync(stagingExe, brandedExe);
    } catch {
      fs.rmSync(stagingExe, { force: true });
      if (fs.existsSync(brandedExe)) return brandedExe;
      return baseExe;
    }
    fs.writeFileSync(stampPath, desiredStamp, 'utf8');
    return brandedExe;
  } catch (error) {
    console.warn('[dev-start] 注入开发态应用图标失败，回退默认 exe:', error.message);
    return fs.existsSync(brandedExe) ? brandedExe : baseExe;
  }
}

/** 确保有一个 ASCII 路径下的 electron.exe，返回它的路径。 */
function resolveElectronExe() {
  let baseExe;
  if (isAscii(bundledExe)) baseExe = bundledExe;
  else if (fs.existsSync(legacyMirrorExe)) baseExe = legacyMirrorExe;
  else if (fs.existsSync(mirrorExe)) baseExe = mirrorExe;
  else {
    console.log('[dev-start] Electron 位于非 ASCII 路径，镜像到 ' + mirrorDir + '（首次约 360MB）...');
    fs.rmSync(mirrorDir, { recursive: true, force: true });
    fs.mkdirSync(mirrorDir, { recursive: true });
    fs.cpSync(path.dirname(bundledExe), mirrorDir, { recursive: true });
    if (!fs.existsSync(mirrorExe)) throw new Error('Electron 镜像失败: ' + mirrorExe);
    baseExe = mirrorExe;
  }
  return ensureBrandedDevExe(baseExe);
}

if (require.main === module) {
  const exe = resolveElectronExe();
  // 第一个参数是应用目录（本项目根目录），随后是应用自己的参数（如 --dev）。
  const childArgs = [root].concat(appArgs);
  const child = spawn(exe, childArgs, {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  });
  child.unref();
  console.log('[dev-start] 已启动: ' + exe + ' ' + childArgs.map((item) => ('"' + item + '"')).join(' '));
}

module.exports = { resolveElectronExe, ensureBrandedDevExe };
