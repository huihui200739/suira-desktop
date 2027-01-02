'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_GIF_WIDTH = 1280;
const MAX_GIF_HEIGHT = 800;
const MAX_GIF_FRAMES = 480;
const MAX_GIF_RAW_BYTES = 64 * 1024 * 1024;

let cachedFfmpegPath = undefined;

const {GLOBAL_PALETTE, quantizeRgbaToIndices, applyChanges} = require('../src/gif-palette');

/**
 * Standard variable-width GIF LZW encoder (minCodeSize = 8).
 */
function lzwEncode(indices, table) {
  const minCodeSize = 8;
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const subBlocks = [];
  const block = new Uint8Array(256);
  let blockLen = 0;
  let bitBuf = 0;
  let bitCount = 0;

  function flushBlock() {
    if (blockLen > 0) {
      subBlocks.push(Buffer.from([blockLen]), Buffer.from(block.subarray(0, blockLen)));
      blockLen = 0;
    }
  }

  function emitCode(code, codeSize) {
    bitBuf |= (code << bitCount);
    bitCount += codeSize;
    while (bitCount >= 8) {
      block[blockLen++] = bitBuf & 0xff;
      bitBuf >>= 8;
      bitCount -= 8;
      if (blockLen === 255) flushBlock();
    }
  }

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  const usedKeys = [];

  function resetTable() {
    for (let i = 0; i < usedKeys.length; i++) table[usedKeys[i]] = 0;
    usedKeys.length = 0;
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
  }

  emitCode(clearCode, codeSize);
  if (indices.length > 0) {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const found = table[key];
      if (found !== 0) {
        prefix = found;
      } else {
        emitCode(prefix, codeSize);
        if (nextCode < 4096) {
          table[key] = nextCode;
          usedKeys.push(key);
          if (nextCode === (1 << codeSize) && codeSize < 12) codeSize++;
          nextCode++;
        } else {
          emitCode(clearCode, codeSize);
          resetTable();
        }
        prefix = k;
      }
    }
    emitCode(prefix, codeSize);
  }
  emitCode(eoiCode, codeSize);
  if (bitCount > 0) {
    block[blockLen++] = bitBuf & 0xff;
    bitCount = 0;
    bitBuf = 0;
  }
  flushBlock();
  resetTable();
  subBlocks.push(Buffer.from([0x00]));
  return Buffer.concat([Buffer.from([minCodeSize]), ...subBlocks]);
}

/**
 * Pure-JS GIF89a encoder from RGBA Uint8Array frames.
 * @param {{ width: number, height: number, frames: Array<Uint8Array|Buffer>, delayCs?: number }} options
 * @returns {Buffer}
 */
function encodeGif({ width, height, frames, delayCs = 10, indexed = false, paletteBase64, changes = false }) {
  const w = Math.floor(Number(width) || 0);
  const h = Math.floor(Number(height) || 0);
  if (w < 16 || h < 16 || w > MAX_GIF_WIDTH || h > MAX_GIF_HEIGHT) {
    throw new Error(`GIF 尺寸超出允许范围 (${w}x${h})`);
  }
  const sparse = indexed === true && changes === true;
  if (!Array.isArray(frames) || frames.length === 0 || frames.length > (sparse ? MAX_GIF_FRAMES : computeGifFrameLimit(w,h,indexed))) {
    throw new Error('GIF 帧数无效或超过上限');
  }
  const expectedLen = w * h * (indexed === true ? 1 : 4);
  const delay = Math.max(2, Math.min(500, Math.round(Number(delayCs) || 10)));
  const parts = [];

  // GIF89a Header + Logical Screen Descriptor
  const lsd = Buffer.alloc(13);
  lsd.write('GIF89a', 0, 'ascii');
  lsd.writeUInt16LE(w, 6);
  lsd.writeUInt16LE(h, 8);
  lsd[10] = 0xf7; // Global Color Table Flag=1, Color Res=7, Sort=0, Size=7 (256 colors)
  lsd[11] = 0;    // Background color index
  lsd[12] = 0;    // Pixel aspect ratio
  parts.push(lsd);
  if (paletteBase64 !== undefined && (!indexed || !isCanonicalBase64ForLength(paletteBase64,768))) throw Error('GIF 调色板无效');
  parts.push(paletteBase64 ? Buffer.from(paletteBase64,'base64') : Buffer.from(GLOBAL_PALETTE));

  // NETSCAPE2.0 Infinite Loop Application Extension
  parts.push(Buffer.from([
    0x21, 0xff, 0x0b,
    0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
    0x03, 0x01, 0x00, 0x00, 0x00
  ]));

  const pixelCount = w * h;
  // Codes are 12 bits. Reuse the cleared dictionary for every frame.
  const table = new Uint16Array(4096 * 256);
  const pixels = sparse ? new Uint8Array(pixelCount) : null;
  let stored = 0;
  for (const frame of frames) {
    if (!frame || !frame.length || frame.length > expectedLen || ((!sparse || !stored) && frame.length !== expectedLen)) {
      throw new Error('GIF 帧缓冲区长度与画面尺寸不匹配');
    }
    stored += frame.length;
    if (stored > MAX_GIF_RAW_BYTES) throw Error('GIF 帧数据超过内存预算');
    let x=0,y=0,width=w,height=h;
    let indices = indexed === true ? frame : quantizeRgbaToIndices(frame, pixelCount);
    if (sparse) {
      applyChanges(pixels,frame);
      // Disposal mode 1 keeps earlier pixels. Encode just the changed rows,
      // including a one-pixel hold for a stationary frame.
      if (frame.length===1) {
        width=height=1;
        indices=pixels.subarray(0,1);
      } else if (frame.length<pixelCount) {
        const view=new DataView(frame.buffer,frame.byteOffset,frame.length);
        let left=w, right=0, bottom=0;
        y=h;
        for(let p=0;p<frame.length;) {
          const start=view.getUint32(p,true), length=view.getUint32(p+4,true);
          const row=Math.floor(start/w), last=Math.floor((start+length-1)/w);
          left=Math.min(left,row===last ? start%w : 0);
          right=Math.max(right,row===last ? start%w+length : w);
          y=Math.min(y,row);
          bottom=Math.max(bottom,last+1);
          p+=8+length;
        }
        x=left; width=right-left; height=bottom-y;
        indices=new Uint8Array(width*height);
        for(let row=0;row<height;row++) {
          const from=(row+y)*w+x;
          indices.set(pixels.subarray(from,from+width),row*width);
        }
      }
    }
    // Graphic Control Extension
    const gce = Buffer.alloc(8);
    gce[0] = 0x21; gce[1] = 0xf9; gce[2] = 0x04;
    gce[3] = 0x04; // disposal=1 (do not dispose)
    gce.writeUInt16LE(delay, 4);
    gce[6] = 0x00; gce[7] = 0x00;
    parts.push(gce);

    // Image Descriptor
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(x, 1);
    desc.writeUInt16LE(y, 3);
    desc.writeUInt16LE(width, 5);
    desc.writeUInt16LE(height, 7);
    desc[9] = 0x00;
    parts.push(desc);

    parts.push(lzwEncode(indices, table));
  }

  parts.push(Buffer.from([0x3b])); // GIF Trailer
  return Buffer.concat(parts);
}

function computeGifFrameLimit(width, height, indexed = false) {
  const w = Math.floor(Number(width) || 0);
  const h = Math.floor(Number(height) || 0);
  if (w < 16 || h < 16 || w > MAX_GIF_WIDTH || h > MAX_GIF_HEIGHT) return 0;
  const frameBytes = w * h * (indexed === true ? 1 : 4);
  return Math.min(MAX_GIF_FRAMES, Math.max(1, Math.floor(MAX_GIF_RAW_BYTES / frameBytes)));
}

function isCanonicalBase64ForLength(b64, byteLen) {
  if (typeof b64 !== 'string') return false;
  const expectedLen = Math.ceil(byteLen / 3) * 4;
  if (b64.length !== expectedLen) return false;
  const rem = byteLen % 3;
  if (rem === 0) return /^[A-Za-z0-9+/]+$/.test(b64);
  if (rem === 1) return /^[A-Za-z0-9+/]*[AQgw]==$/.test(b64);
  return /^[A-Za-z0-9+/]*[AEIMQUYcgkosw048]=$/.test(b64);
}

function validateGifFrames({ width, height, framesBase64, indexed, changes, paletteBase64 }) {
  if (!Array.isArray(framesBase64) || !framesBase64.length) {
    return { ok: false, error: '未收到有效的 GIF 画面帧' };
  }
  const w = Math.floor(Number(width) || 0);
  const h = Math.floor(Number(height) || 0);
  if (w < 16 || h < 16 || w > MAX_GIF_WIDTH || h > MAX_GIF_HEIGHT) {
    return { ok: false, error: `GIF 尺寸超出允许范围 (${w}x${h})` };
  }
  const maxFramesForDims = computeGifFrameLimit(w, h, indexed);
  if (maxFramesForDims < 1) {
    return { ok: false, error: `GIF 尺寸超出允许范围 (${w}x${h})` };
  }
  const count = framesBase64.length;
  const frameBytes = w * h * (indexed === true ? 1 : 4);
  if (count > MAX_GIF_FRAMES) {
    return { ok: false, error: 'GIF 帧数超过上限' };
  }
  if (paletteBase64 !== undefined && (indexed !== true || !isCanonicalBase64ForLength(paletteBase64,768))) {
    return {ok:false,error:'GIF 调色板无效'};
  }
  const sparse = changes===true && indexed===true;
  if (!sparse && (count > maxFramesForDims || frameBytes * count > MAX_GIF_RAW_BYTES)) {
    return { ok: false, error: 'GIF 录制数据超出 64MB 内存预算，请缩短时长或缩小分辨率' };
  }
  let total=0;
  for (const b64 of framesBase64) {
    const bytes=sparse && total && typeof b64==='string' ? Buffer.byteLength(b64,'base64') : frameBytes;
    if (!bytes || bytes>frameBytes || (total+=bytes)>MAX_GIF_RAW_BYTES || !isCanonicalBase64ForLength(b64,bytes)) {
      return { ok: false, error: 'GIF 帧数据格式或长度无效' };
    }
  }
  return { ok: true, width: w, height: h, count, frameBytes };
}

function readEbmlVint(buf, offset, isId = false) {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || offset + len > buf.length) return null;
  const firstData = isId ? first : (first & (mask - 1));
  if (!isId) {
    let allOnes = firstData === (mask - 1);
    for (let i = 1; i < len && allOnes; i++) {
      if (buf[offset + i] !== 0xff) allOnes = false;
    }
    if (allOnes) return null; // Reject EBML unknown-size VINT
  }
  let value = firstData;
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[offset + i];
  }
  if (!Number.isSafeInteger(value)) return null;
  return { value, len };
}

function hasEbmlWebmDocType(buf) {
  // Parse the EBML Header element (ID 0x1A45DFA3) strictly within its declared length.
  if (buf.length < 6 || buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
    return false;
  }
  const hdrSize = readEbmlVint(buf, 4, false);
  if (!hdrSize || hdrSize.value <= 0) return false;
  let pos = 4 + hdrSize.len;
  const hdrEnd = pos + hdrSize.value;
  if (hdrEnd > buf.length) return false;
  let foundWebm = false;
  while (pos < hdrEnd) {
    const id = readEbmlVint(buf, pos, true);
    if (!id) return false;
    pos += id.len;
    const sz = readEbmlVint(buf, pos, false);
    if (!sz) return false;
    pos += sz.len;
    if (pos + sz.value > hdrEnd) return false;
    // DocType element ID is 0x4282; WebM requires exact lowercase ASCII bytes 'webm' (+ optional NUL padding).
    if (id.value === 0x4282) {
      if (sz.value < 4) return false;
      const b = buf.subarray(pos, pos + sz.value);
      let ok = b[0] === 0x77 && b[1] === 0x65 && b[2] === 0x62 && b[3] === 0x6d;
      for (let i = 4; i < b.length && ok; i++) {
        if (b[i] !== 0x00) ok = false;
      }
      if (!ok) return false;
      foundWebm = true;
    }
    pos += sz.value;
  }
  return foundWebm && pos === hdrEnd;
}

function validateRecordingBuffer(buf, format) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.length > MAX_VIDEO_BYTES) {
    return { ok: false, error: '录屏体积无效或超过 100MB 限制' };
  }
  const fmt = String(format || 'webm').toLowerCase();
  if (fmt === 'webm') {
    if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3 || !hasEbmlWebmDocType(buf)) {
      return { ok: false, error: '录屏数据不是有效的 WebM 视频格式' };
    }
    return { ok: true, format: 'webm' };
  }
  if (fmt === 'mp4') {
    if (buf.subarray(4, 8).toString('ascii') !== 'ftyp') {
      return { ok: false, error: '录屏数据不是有效的 MP4 视频格式' };
    }
    return { ok: true, format: 'mp4' };
  }
  if (fmt === 'gif') {
    const hdr = buf.subarray(0, 6).toString('ascii');
    if (hdr !== 'GIF89a' && hdr !== 'GIF87a') {
      return { ok: false, error: '录屏数据不是有效的 GIF 动图格式' };
    }
    return { ok: true, format: 'gif' };
  }
  return { ok: false, error: '不支持的录屏导出格式' };
}

function detectFfmpeg() {
  if (cachedFfmpegPath !== undefined) return Promise.resolve(cachedFfmpegPath);
  if (process.platform !== 'win32') {
    cachedFfmpegPath = '';
    return Promise.resolve('');
  }
  return new Promise((resolve) => {
    execFile('where.exe', ['ffmpeg'], { windowsHide: true, timeout: 2500 }, (err, stdout) => {
      if (err || !stdout) {
        cachedFfmpegPath = '';
        resolve('');
        return;
      }
      const first = String(stdout).split(/\r?\n/).map(s => s.trim()).find(p => p && fs.existsSync(p)) || '';
      cachedFfmpegPath = first;
      resolve(first);
    });
  });
}

async function remuxWebmToMp4(webmBuffer) {
  const ffmpegPath = await detectFfmpeg();
  if (!ffmpegPath) {
    return { ok: false, error: '当前环境未检测到 ffmpeg，无法将 WebM 转为 MP4（请安装 ffmpeg 或选择 WebM / GIF 导出）' };
  }
  const token = crypto.randomBytes(6).toString('hex');
  const inPath = path.join(os.tmpdir(), `suira-rec-${token}.webm`);
  const outPath = path.join(os.tmpdir(), `suira-rec-${token}.mp4`);
  try {
    await fsp.writeFile(inPath, webmBuffer);
    await new Promise((resolve, reject) => {
      execFile(ffmpegPath, [
        '-y', '-i', inPath,
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
        '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        '-fs', String(MAX_VIDEO_BYTES),
        outPath
      ], { windowsHide: true, timeout: 60000 }, (err, _out, stderr) => {
        if (err) reject(new Error(String(stderr || err.message).trim().slice(0, 240)));
        else resolve();
      });
    });
    const stat = await fsp.stat(outPath);
    if (!stat || stat.size < 12 || stat.size > MAX_VIDEO_BYTES) {
      return { ok: false, error: 'MP4 输出体积无效或超过 100MB 限制' };
    }
    const mp4Buf = await fsp.readFile(outPath);
    const valid = validateRecordingBuffer(mp4Buf, 'mp4');
    if (!valid.ok) return valid;
    return { ok: true, buffer: mp4Buf };
  } catch (error) {
    return { ok: false, error: 'MP4 转码失败：' + (error?.message || '未知错误') };
  } finally {
    await fsp.unlink(inPath).catch(() => {});
    await fsp.unlink(outPath).catch(() => {});
  }
}

function encodeGifAsync({ width, height, framesBase64, delayCs = 10, indexed, signal, changes, paletteBase64 }) {
  const checked = validateGifFrames({ width, height, framesBase64, indexed, changes, paletteBase64 });
  if (!checked.ok) {
    return Promise.reject(new Error(checked.error));
  }
  return require('./job-process').runJob(require.resolve('./gif-worker'), {
    width:checked.width, height:checked.height, framesBase64, delayCs, indexed: indexed === true, changes: changes===true, paletteBase64
  }, {signal});
}

module.exports = {
  MAX_VIDEO_BYTES,
  MAX_GIF_WIDTH,
  MAX_GIF_HEIGHT,
  MAX_GIF_FRAMES,
  MAX_GIF_RAW_BYTES,
  computeGifFrameLimit,
  validateGifFrames,
  encodeGif,
  encodeGifAsync,
  validateRecordingBuffer,
  detectFfmpeg,
  remuxWebmToMp4
};
