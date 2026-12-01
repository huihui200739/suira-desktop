'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * Packs a list of existing local file paths into a ZIP archive via PowerShell Compress-Archive.
 * Uses encoded arguments / -LiteralPath to prevent injection or wildcard expansion.
 */
function packFilesToZip(filePaths, outputZipPath) {
  const existing = (Array.isArray(filePaths) ? filePaths : [])
    .map(p => String(p || '').trim())
    .filter(p => p && fs.existsSync(p));
  if (!existing.length) {
    return Promise.resolve({ ok: false, error: '没有可打包的本地文件' });
  }
  if (!outputZipPath) {
    return Promise.resolve({ ok: false, error: '未指定压缩包保存路径' });
  }
  const payload = JSON.stringify({ files: existing, dest: path.resolve(outputZipPath) });
  const encoded = Buffer.from(payload, 'utf8').toString('base64');
  const script = `$raw=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encoded}'));$cfg=$raw|ConvertFrom-Json;$dir=[System.IO.Path]::GetDirectoryName($cfg.dest);if($dir -and -not (Test-Path -LiteralPath $dir)){New-Item -ItemType Directory -Path $dir -Force|Out-Null};if(Test-Path -LiteralPath $cfg.dest){Remove-Item -LiteralPath $cfg.dest -Force};Compress-Archive -LiteralPath @($cfg.files) -DestinationPath $cfg.dest -Force`;
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', err => resolve({ ok: false, error: err.message || 'ZIP 打包失败' }));
    child.on('close', code => {
      if (code === 0 && fs.existsSync(outputZipPath)) {
        resolve({ ok: true, zipPath: outputZipPath, count: existing.length });
      } else {
        resolve({ ok: false, error: stderr.trim() || 'ZIP 打包失败' });
      }
    });
  });
}

/**
 * Vertically stitches multiple PNG files into one combined PNG using pngjs.
 */
async function stitchPngsVertically(imagePaths, outputPngPath, { gap = 12, padding = 16 } = {}) {
  const { PNG } = require('pngjs');
  const valid = (Array.isArray(imagePaths) ? imagePaths : [])
    .filter(p => typeof p === 'string' && /\.png$/i.test(p) && fs.existsSync(p));
  if (valid.length < 2) {
    return { ok: false, error: '至少需要 2 张 PNG 图片才能拼接长图' };
  }
  const decoded = [];
  for (const file of valid) {
    const buf = await fsp.readFile(file);
    decoded.push(PNG.sync.read(buf));
  }
  const maxWidth = Math.max(...decoded.map(img => img.width));
  const totalHeight = decoded.reduce((sum, img) => sum + img.height, 0) + gap * (decoded.length - 1) + padding * 2;
  const outWidth = maxWidth + padding * 2;
  if (outWidth > 16384 || totalHeight > 32768) {
    return { ok: false, error: '拼接后图片尺寸过大' };
  }
  const out = new PNG({ width: outWidth, height: totalHeight });
  // Fill soft off-white canvas background
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = 248;
    out.data[i + 1] = 249;
    out.data[i + 2] = 251;
    out.data[i + 3] = 255;
  }
  let y = padding;
  for (const img of decoded) {
    const xOffset = padding + Math.floor((maxWidth - img.width) / 2);
    PNG.bitblt(img, out, 0, 0, img.width, img.height, xOffset, y);
    y += img.height + gap;
  }
  await fsp.mkdir(path.dirname(outputPngPath), { recursive: true });
  await fsp.writeFile(outputPngPath, PNG.sync.write(out));
  return { ok: true, outputPath: outputPngPath, width: outWidth, height: totalHeight, count: decoded.length };
}

function summarizeBundleToNote(items, now = new Date()) {
  const list = Array.isArray(items) ? items : [];
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const lines = [`浮引岛素材清单 · ${stamp}（共 ${list.length} 项）`, ''];
  list.forEach((item, index) => {
    lines.push(`${index + 1}. [${item.kind || 'file'}] ${item.name || path.basename(item.path || '')}`);
    if (item.path) lines.push(`   ${item.path}`);
  });
  return lines.join('\n');
}

module.exports = {
  packFilesToZip,
  stitchPngsVertically,
  summarizeBundleToNote
};
