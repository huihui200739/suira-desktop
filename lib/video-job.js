'use strict';

const path = require('node:path');
const { MAX_VIDEO_BYTES, validateRecordingBuffer } = require('./recorder-export');

function validEdit(edit) {
  if (!edit || !Number.isFinite(edit.start) || !Number.isFinite(edit.end) ||
      edit.start < 0 || edit.end <= edit.start || edit.end > 86400 ||
      !Number.isFinite(edit.radius) || edit.radius < 0 || edit.radius > 36) return false;
  return edit.colors === null || (Array.isArray(edit.colors) && edit.colors.length === 3 &&
    edit.colors.every(value => typeof value === 'string' && value.length <= 200));
}

// A single sandboxed renderer owns the decoder, compositor and encoder for
// one export. The window identity also serves as the job id.
function createVideoJobs(windowIpc, srcDir) {
  let current;
  windowIpc.handle('video:take', event => {
    if (!current || event.sender !== current.worker || !current.input) return null;
    const input = current.input;
    current.input = null;
    return input;
  });
  windowIpc.handle('video:update', (event, result) => {
    if (!current || event.sender !== current.worker || current.input) return false;
    if (Number.isInteger(result?.progress) && result.progress >= 0 && result.progress <= 100) {
      current.progress(result.progress);
      return true;
    }
    current.finish(result);
    return true;
  });

  async function run(webContents, input) {
    if (current) return { ok: false, error: '已有视频正在导出' };
    if (!validEdit(input.edit)) return { ok: false, error: '视频裁剪或背景参数无效' };
    const win = windowIpc.create('videoWorker', {
      show: false, skipTaskbar: true, focusable: false, width: 1, height: 1,
      webPreferences: { preload: path.join(__dirname, 'video-preload.js'), backgroundThrottling: false }
    });
    const worker = win.webContents;
    const { promise, resolve: finish } = Promise.withResolvers();
    const cancel = () => finish({ error: '视频导出已取消' });
    const failed = () => finish({ error: '视频处理进程异常退出' });
    const timeout = setTimeout(() => finish({ error: '视频处理超时，请缩短片段后重试' }), 45000);
    current = { worker, input: { ...input, maxBytes: MAX_VIDEO_BYTES }, finish, cancel,
      progress(percent) {
        timeout.refresh();
        if (!webContents.isDestroyed()) webContents.send('recorder:progress', percent);
      }
    };
    webContents.once('destroyed', cancel);
    webContents.once('render-process-gone', cancel);
    worker.once('render-process-gone', failed);
    win.once('closed', failed);
    try {
      win.loadFile(path.join(srcDir, 'video-worker.html')).catch(failed);
      const result = await promise;
      if (result?.error) return { ok: false, error: String(result.error).slice(0, 200) };
      if (!(result?.bytes instanceof ArrayBuffer) ||
          !(result.format === input.format || (input.format === 'mp4' && result.format === 'webm'))) {
        return { ok: false, error: '视频编码结果无效' };
      }
      const buffer = Buffer.from(result.bytes);
      const valid = validateRecordingBuffer(buffer, result.format);
      return valid.ok ? { ...valid, buffer } : valid;
    } finally {
      current = null;
      clearTimeout(timeout);
      webContents.removeListener('destroyed', cancel);
      webContents.removeListener('render-process-gone', cancel);
      if (!win.isDestroyed()) win.destroy();
    }
  }
  return { run, cancel: () => current?.cancel() };
}

module.exports = { createVideoJobs };
