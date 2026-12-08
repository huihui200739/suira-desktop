'use strict';

const { open } = require('node:fs/promises');

const JPEG_HEADER_LIMIT = 64 * 1024;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

function dimensions(width, height) {
  return width > 0 && height > 0 ? { width, height } : null;
}

function jpegDimensions(header) {
  let offset = 2;
  while (offset < header.length) {
    if (header[offset++] !== 0xff) return null;
    while (header[offset] === 0xff) offset++;
    const marker = header[offset++];
    if (marker === 0 || marker === 0xd9 || marker === 0xda || offset + 2 > header.length) return null;
    if (marker === 0x01) continue; // TEM has no length field.
    const size = header.readUInt16BE(offset);
    if (size < 2 || offset + size > header.length) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const components = header[offset + 7];
      if (!components || size !== 8 + 3 * components) return null;
      return dimensions(header.readUInt16BE(offset + 5), header.readUInt16BE(offset + 3));
    }
    offset += size;
  }
  return null;
}

function webpDimensions(header) {
  if (header.length < 20 || header.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunkSize = header.readUInt32LE(16);
  if (header.readUInt32LE(4) < 12 + chunkSize + (chunkSize % 2)) return null;
  switch (header.toString('latin1', 12, 16)) {
    case 'VP8X':
      if (chunkSize !== 10 || header.length < 30) return null;
      return dimensions(1 + header.readUIntLE(24, 3), 1 + header.readUIntLE(27, 3));
    case 'VP8L': {
      if (chunkSize < 5 || header.length < 25 || header[20] !== 0x2f) return null;
      const bits = header.readUInt32LE(21);
      if (bits >>> 29) return null;
      return dimensions(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
    }
    case 'VP8 ':
      if (chunkSize < 10 || header.length < 30 || (header[20] & 1) ||
        header.readUIntBE(23, 3) !== 0x9d012a) return null;
      return dimensions(header.readUInt16LE(26) & 0x3fff, header.readUInt16LE(28) & 0x3fff);
    default:
      return null;
  }
}

function shortHeaderDimensions(header) {
  const signature = header.toString('latin1', 0, 6);
  if (header.length >= 24 && header.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (header.readUInt32BE(8) !== 13 || header.toString('latin1', 12, 16) !== 'IHDR') return null;
    return dimensions(header.readInt32BE(16), header.readInt32BE(20));
  }
  if (header.length >= 13 && (signature === 'GIF87a' || signature === 'GIF89a')) {
    return dimensions(header.readUInt16LE(6), header.readUInt16LE(8));
  }
  if (header.length >= 26 && signature.startsWith('BM')) {
    const dibSize = header.readUInt32LE(14);
    if (dibSize === 12) return dimensions(header.readUInt16LE(18), header.readUInt16LE(20));
    if (dibSize === 16 || dibSize >= 40) {
      return dimensions(header.readInt32LE(18), Math.abs(header.readInt32LE(22)));
    }
  }
  return signature.startsWith('RIFF') ? webpDimensions(header) : null;
}

async function readHeader(file, buffer, offset = 0) {
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

async function readImageFileDimensions(filePath) {
  let file;
  try {
    file = await open(filePath, 'r');
    const header = await readHeader(file, Buffer.allocUnsafe(32));
    if (header[0] !== 0xff || header[1] !== 0xd8) return shortHeaderDimensions(header);
    const size = jpegDimensions(header);
    if (size || header.length < 32) return size;
    const extended = Buffer.allocUnsafe(JPEG_HEADER_LIMIT);
    header.copy(extended);
    return jpegDimensions(await readHeader(file, extended, header.length));
  } catch {
    return null;
  } finally {
    if (file) await file.close().catch(() => {});
  }
}

module.exports = { readImageFileDimensions };
