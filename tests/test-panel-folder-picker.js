'use strict';

/*
 * 悬浮板文件夹绑定辅助模块测试（lib/panel-folder-picker.js）。
 * 验证：
 * - 系统目录弹窗只传 openDirectory，不混传 promptToCreate 或 filters
 * - 直接识别/列出包含多层子文件夹与文件的大文件夹，拒绝单个文件与不存在路径
 * - 去掉首尾引号（Windows 复制文件地址）、支持筛选、常用根目录与上一级导航
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  folderBaseName,
  stripSurroundingQuotes,
  buildBindingDialogOptions,
  resolveExistingDirectory,
  listBindableFolders
} = require('../lib/panel-folder-picker');

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log('  PASS  ' + name);
    pass++;
  } catch (error) {
    console.log('  FAIL  ' + name + ' -> ' + (error?.message || error));
    fail++;
  }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-folder-picker-'));
  try {
    const desktop = path.join(tmp, 'Desktop');
    const docs = path.join(tmp, 'Documents');
    const bigProject = path.join(desktop, '截图工具');
    const deepSub = path.join(bigProject, 'src', 'nested');
    const dotFolder = path.join(desktop, '.hidden');
    const dotExeFolder = path.join(desktop, 'Tools.exe');
    const desktopFile = path.join(desktop, 'readme.txt');

    fs.mkdirSync(deepSub, { recursive: true });
    fs.mkdirSync(dotFolder, { recursive: true });
    fs.mkdirSync(dotExeFolder, { recursive: true });
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(deepSub, 'leaf.txt'), 'deep leaf');
    fs.writeFileSync(desktopFile, 'not a folder');

    console.log('\n== 系统选择弹窗参数 ==');
    await test('文件夹弹窗只传 openDirectory，不混入 promptToCreate 或 filters', () => {
      const opts = buildBindingDialogOptions('folder', { defaultPath: desktop });
      assert.deepEqual(opts.properties, ['openDirectory']);
      assert.equal(opts.properties.includes('promptToCreate'), false);
      assert.equal('filters' in opts, false);
      assert.equal(opts.defaultPath, desktop);
      assert.equal(opts.buttonLabel, '绑定此文件夹');
    });

    await test('应用与文件弹窗保持原有 openFile 配置', () => {
      const appOpts = buildBindingDialogOptions('app');
      assert.deepEqual(appOpts.properties, ['openFile']);
      assert.ok(Array.isArray(appOpts.filters) && appOpts.filters.length === 2);
      const fileOpts = buildBindingDialogOptions('file');
      assert.deepEqual(fileOpts.properties, ['openFile']);
      assert.equal('filters' in fileOpts, false);
    });

    console.log('\n== 路径校验与大文件夹解析 ==');
    await test('直接解析含深层子目录的大文件夹，支持带引号的路径', async () => {
      const plain = await resolveExistingDirectory(bigProject);
      assert.equal(plain.ok, true);
      assert.equal(plain.path, path.resolve(bigProject));
      assert.equal(plain.name, '截图工具');

      const quoted = await resolveExistingDirectory(`"${bigProject}"`);
      assert.equal(quoted.ok, true);
      assert.equal(quoted.path, path.resolve(bigProject));
      assert.equal(stripSurroundingQuotes(` '${bigProject}' `), bigProject);
    });

    await test('拒绝单个文件、空路径、不存在路径、相对路径与各类 UNC 路径且绝不触碰文件系统', async () => {
      const fileRes = await resolveExistingDirectory(desktopFile);
      assert.equal(fileRes.ok, false);
      assert.match(fileRes.error, /文件夹/);

      const missingRes = await resolveExistingDirectory(path.join(desktop, 'does-not-exist'));
      assert.equal(missingRes.ok, false);

      const emptyRes = await resolveExistingDirectory('   ');
      assert.equal(emptyRes.ok, false);

      const statCalls = [];
      const spyFs = {
        stat: async target => { statCalls.push(target); return { isDirectory: () => true }; },
        readdir: async () => [],
        readlink: async () => ''
      };
      const blocked = [
        '\\\\server\\share\\folder',
        '//server/share/folder',
        '\\/server\\share\\folder',
        '/\\server\\share\\folder',
        '\\\\?\\C:\\Windows',
        'relative\\folder',
        '.\\folder',
        'C:',
        'C:relative'
      ];
      for (const candidate of blocked) {
        const res = await resolveExistingDirectory(candidate, { fs: spyFs });
        assert.equal(res.ok, false, `应拒绝 ${candidate}`);
      }
      assert.deepEqual(statCalls, [], '非法或网络路径在规范化检查前必须拦截，不能触发任何 stat');
    });

    await test('目录浏览跳过指向 UNC 网络路径的符号链接，不触发网络 stat', async () => {
      const statCalls = [];
      const fakeFs = {
        stat: async target => {
          statCalls.push(target);
          return { isDirectory: () => true };
        },
        readdir: async () => [
          { name: '本地目录', isDirectory: () => true, isSymbolicLink: () => false },
          { name: '网络链接', isDirectory: () => false, isSymbolicLink: () => true },
          { name: '本地链接', isDirectory: () => false, isSymbolicLink: () => true }
        ],
        readlink: async target => target.endsWith('网络链接') ? '\\/fileserver\\share' : path.join(desktop, '截图工具')
      };
      const res = await listBindableFolders({ dirPath: desktop, fs: fakeFs });
      assert.equal(res.ok, true);
      assert.deepEqual(res.folders.map(item => item.name), ['本地链接', '本地目录']);
      assert.equal(statCalls.some(p => p.endsWith('网络链接')), false, '网络符号链接不能调用 stat');
    });

    await test('本地校验拦截直接 UNC 符号链接、多跳 UNC 链接、祖先链接与快捷根链接且不触发 stat/readdir', async () => {
      const statCalls = [];
      const readdirCalls = [];
      const links = new Map([
        [path.resolve('C:\\Users\\Demo\\net-direct').toLowerCase(), '\\\\fileserver\\share\\docs'],
        [path.resolve('C:\\Users\\Demo\\hop1').toLowerCase(), 'C:\\Users\\Demo\\hop2'],
        [path.resolve('C:\\Users\\Demo\\hop2').toLowerCase(), '\\\\?\\UNC\\fileserver\\share\\deep'],
        [path.resolve('C:\\Users\\Demo\\net-root').toLowerCase(), '\\\\nas\\public'],
        [path.resolve('C:\\Users\\Demo\\local-link1').toLowerCase(), 'C:\\Users\\Demo\\local-link2'],
        [path.resolve('C:\\Users\\Demo\\local-link2').toLowerCase(), path.resolve(bigProject)]
      ]);
      const mockFs = {
        lstat: async target => {
          const key = path.resolve(target).toLowerCase();
          if (links.has(key)) return { isSymbolicLink: () => true, isDirectory: () => false };
          return { isSymbolicLink: () => false, isDirectory: () => true };
        },
        readlink: async target => {
          const key = path.resolve(target).toLowerCase();
          if (!links.has(key)) throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
          return links.get(key);
        },
        stat: async target => {
          statCalls.push(path.resolve(target));
          return { isDirectory: () => true };
        },
        readdir: async target => {
          readdirCalls.push(path.resolve(target));
          return [
            { name: 'hop1', isDirectory: () => false, isSymbolicLink: () => true },
            { name: 'local-link1', isDirectory: () => false, isSymbolicLink: () => true }
          ];
        }
      };

      // 1. 直接输入指向 UNC 的本地符号链接
      const direct = await resolveExistingDirectory('C:\\Users\\Demo\\net-direct', { fs: mockFs });
      assert.equal(direct.ok, false);
      assert.match(direct.error, /网络路径/);

      // 2. 多跳符号链接最终指向 UNC
      const multiHop = await resolveExistingDirectory('C:\\Users\\Demo\\hop1', { fs: mockFs });
      assert.equal(multiHop.ok, false);
      assert.match(multiHop.error, /网络路径/);

      // 3. 祖先目录为指向 UNC 的符号链接
      const ancestor = await resolveExistingDirectory('C:\\Users\\Demo\\net-root\\sub\\leaf', { fs: mockFs });
      assert.equal(ancestor.ok, false);
      assert.match(ancestor.error, /网络路径/);

      assert.deepEqual(statCalls, [], '所有指向 UNC 的符号链接都不能触发 stat');
      assert.deepEqual(readdirCalls, [], '拒绝前不能触发 readdir');

      // 4. 作为快捷根时同样跳过 UNC 链接，不触发 stat；并列举子目录时跳过多跳 UNC 链接、保留多跳本地链接
      const listed = await listBindableFolders({
        dirPath: 'C:\\Users\\Demo',
        quickRoots: [
          { id: 'bad', label: '网络快捷根', path: 'C:\\Users\\Demo\\net-root' },
          { id: 'good', label: '本地链接根', path: 'C:\\Users\\Demo\\local-link1' }
        ],
        fs: mockFs
      });
      assert.equal(listed.ok, true);
      assert.deepEqual(listed.roots.map(r => r.id), ['good']);
      assert.deepEqual(listed.folders.map(f => f.name), ['local-link1']);
      assert.equal(statCalls.some(p => /net-root|hop1|hop2|fileserver|nas/i.test(p)), false);

      // 5. 浏览本地符号链接目录时，readdir 必须读取已解析的真实目录路径而非原链接路径
      readdirCalls.length = 0;
      const listedViaLink = await listBindableFolders({
        dirPath: 'C:\\Users\\Demo\\local-link1',
        fs: mockFs
      });
      assert.equal(listedViaLink.ok, true);
      assert.deepEqual(readdirCalls, [path.resolve(bigProject)], 'readdir 应使用解析后的真实本地路径，避免二次跟随链接');
    });

    await test('盘符根目录名称保留盘符本身', () => {
      assert.equal(folderBaseName('C:\\'), 'C:');
      assert.equal(folderBaseName('D:\\工作\\截图工具'), '截图工具');
    });

    console.log('\n== 悬浮板目录浏览与筛选 ==');
    const quickRoots = [
      { id: 'desktop', label: '桌面', path: desktop },
      { id: 'documents', label: '文档', path: docs },
      { id: 'dup', label: '重复桌面', path: desktop },
      { id: 'missing', label: '不存在', path: path.join(tmp, 'nope') }
    ];

    await test('默认列出桌面下的全部大文件夹，不包含普通文件，点文件夹排在后方', async () => {
      const res = await listBindableFolders({ quickRoots });
      assert.equal(res.ok, true);
      assert.equal(res.current.path, path.resolve(desktop));
      assert.equal(res.roots.length, 2);
      const names = res.folders.map(item => item.name);
      assert.ok(names.includes('截图工具'), '应直接列出桌面大文件夹「截图工具」');
      assert.ok(names.includes('Tools.exe'));
      assert.equal(names.includes('readme.txt'), false, '普通文件不出现在文件夹列表');
      assert.equal(names.at(-1), '.hidden', '点开头隐藏目录排在普通文件夹后面');
      assert.equal(res.parentPath, path.resolve(tmp));
    });

    await test('关键词筛选可直接命中目标大文件夹，无需逐层进入子目录', async () => {
      const res = await listBindableFolders({ dirPath: desktop, query: '截图', quickRoots });
      assert.equal(res.ok, true);
      assert.deepEqual(res.folders.map(item => item.name), ['截图工具']);
      assert.equal(res.folders[0].path, path.resolve(bigProject));
    });

    await test('允许按需进入子文件夹并保留上一级路径，也可直接绑定父目录', async () => {
      const res = await listBindableFolders({ dirPath: bigProject, quickRoots });
      assert.equal(res.ok, true);
      assert.equal(res.current.name, '截图工具');
      assert.equal(res.parentPath, path.resolve(desktop));
      assert.deepEqual(res.folders.map(item => item.name), ['src']);
    });

    await test('目录数量上限生效并标记 truncated', async () => {
      const res = await listBindableFolders({ dirPath: desktop, limit: 1, quickRoots });
      assert.equal(res.ok, true);
      assert.equal(res.folders.length, 1);
      assert.equal(res.total, 3);
      assert.equal(res.truncated, true);
    });

    await test('传入文件路径作为浏览目录时明确拒绝', async () => {
      const res = await listBindableFolders({ dirPath: desktopFile, quickRoots });
      assert.equal(res.ok, false);
      assert.match(res.error, /文件夹/);
    });
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
})();
