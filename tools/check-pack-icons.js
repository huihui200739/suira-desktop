'use strict';

// A linked worktree may contain LFS pointers even when the shared cache has
// the files. Only hydrate explicit inputs, never fetch or replace edits.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

function checkImageFiles(files, dir = root, checkout = files => {
  execFileSync('git', ['lfs','checkout',...files], { cwd:dir, windowsHide:true });
}) {
  const read = file => fs.readFileSync(path.join(dir, file));
  const pointers = files.filter(file => read(file).subarray(0, 64).toString()
    .startsWith('version https://git-lfs.github.com/spec/v1'));
  if (pointers.length) {
    try { checkout(pointers); }
    catch (error) { throw new Error('无法从本地 Git LFS 缓存恢复 ' + pointers.join('、') + '，请先运行 git lfs pull。', {cause:error}); }
  }
  for (const file of files) {
    const signature = file.endsWith('.ico') ? Buffer.from([0, 0, 1, 0]) : Buffer.from('89504e470d0a1a0a', 'hex');
    if (!read(file).subarray(0, signature.length).equals(signature)) {
      throw new Error(file + ' 不是有效的图片文件，请运行 git lfs pull 后重试。');
    }
  }
}

function checkIcons(dir, checkout) {
  checkImageFiles(['assets/icon.ico', 'assets/suira-icon-runtime.png'], dir, checkout);
  console.log('PASS Windows installer and runtime icon headers');
}

// Compare actual Windows icon resources and the package's runtime files. Enumerating
// only files present in the archive cannot catch an omitted script or stylesheet.
function checkPackagedIcons(dir, payload, binaries) {
  const assert = require('node:assert/strict');
  const asar = require('@electron/asar');
  const { NtExecutable, NtExecutableResource, Resource } = require('resedit');
  const ico = fs.readFileSync(path.join(dir, 'assets/icon.ico'));
  const sizes = new Map();
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const offset = 6 + i * 16;
    const size = ico[offset] || 256;
    assert.equal(ico[offset + 1] || 256, size);
    const start = ico.readUInt32LE(offset + 12);
    const length = ico.readUInt32LE(offset + 8);
    assert.ok(length && start + length <= ico.length, 'Truncated icon frame ' + size);
    sizes.set(size, ico.subarray(start, start + length));
  }
  for (const size of [16, 24, 32, 48, 64, 256]) assert.ok(sizes.has(size), 'Missing ICO size ' + size);
  for (const file of binaries) {
    const exe = NtExecutable.from(fs.readFileSync(file), { ignoreCert:true });
    const { entries } = NtExecutableResource.from(exe);
    const [group] = Resource.IconGroupEntry.fromEntries(entries);
    assert.ok(group, 'No Windows icon group in ' + file);
    for (const [size, expected] of sizes) {
      const icon = group.icons.find(item => (item.width || 256) === size && (item.height || 256) === size);
      const resource = entries.find(item => item.type === 3 && item.id === icon?.iconID && item.lang === group.lang);
      assert.ok(resource && expected.equals(Buffer.from(resource.bin)), file + ' incorrect icon at ' + size);
    }
  }
  const required = ['assets/icon.ico', 'assets/suira-icon-runtime.png', 'src/icons.js', 'src/panel-icons.js',
    'src/tool-art.js', 'src/tool-art.css', 'src/theme.css', 'src/keycap-material.css',
    'src/collection-surface.js', 'src/collection-surface.css', 'src/folder-style.js', 'src/folder-catalog.js'];
  for (const file of required) {
    const bytes = asar.extractFile(payload, path.normalize(file));
    assert.ok(bytes.equals(fs.readFileSync(path.join(dir, file))), 'Wrong packaged asset ' + file);
  }
  const png = require('pngjs').PNG.sync.read(asar.extractFile(payload, path.normalize(required[1])));
  assert.ok(png.width === png.height && png.width >= 64 && png.data.some((value,i)=>i%4===3 && value>0));
  console.log('PASS Windows icon frames ' + [...sizes.keys()].join('/') + ' and ' + required.length + ' packaged icon assets');
}

if (require.main === module) checkIcons();
module.exports = { checkIcons, checkImageFiles, checkPackagedIcons };
