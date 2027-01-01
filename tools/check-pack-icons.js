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

if (require.main === module) checkIcons();
module.exports = { checkIcons, checkImageFiles };
