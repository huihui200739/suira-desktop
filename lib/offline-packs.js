'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const catalog = require('./offline-models.json');

const names = { voice: '语音识别包', en: '英译中模型', zh: '中译英模型', ai: '写作与多语翻译包' };
function stamp(filename, expected) {
  const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || Number(stat.size) !== expected) return null;
  // Rapid same-length rewrites can share even the NTFS timestamps reported by Node.
  // Only a verification started after the filesystem timestamp tick is reusable.
  const settled = Math.max(Number(stat.mtimeMs), Number(stat.ctimeMs)) < Date.now() - 2000;
  return { key:[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/'), settled };
}

function createModelPacks(root, { fetchImpl = fetch, manifest = catalog, bundledRoot, voiceMirror = false } = {}) {
  const checked = new Map();
  const active = new Map();
  let batch = null;
  const mirrorRoot = path.join(root, 'suira-voice-v1');
  const files = (id, folder = root) => Object.entries(manifest[id].files).map(([name, spec]) => ({
    ...((folder === bundledRoot || folder === mirrorRoot) && manifest[id].bundledFiles?.[name] || spec),
    name, filename: path.join(folder, manifest[id].model, name)
  }));
  const bundled = id => id === 'voice' && !!bundledRoot && files(id, bundledRoot)
    .every(f => stamp(f.filename, f.size) && checked.get(f.filename) !== false);
  const mirrored = id => voiceMirror && id === 'voice' && files(id, mirrorRoot)
    .every(f => stamp(f.filename, f.size) && checked.get(f.filename) !== false);
  const rootFor = id => bundled(id) ? bundledRoot : mirrored(id) ? mirrorRoot : root;
  function ready(id) {
    return Object.hasOwn(manifest, id) && files(id, rootFor(id)).every(f => stamp(f.filename, f.size) && checked.get(f.filename) !== false);
  }
  async function valid(file, force = false) {
    const before = stamp(file.filename, file.size);
    if (!before) return false;
    if (!force && checked.get(file.filename) === before.key) return true;
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file.filename)) hash.update(chunk);
    const ok = hash.digest('hex') === file.sha256 && stamp(file.filename, file.size)?.key === before.key;
    if (!ok) checked.set(file.filename, false);
    else if (before.settled) checked.set(file.filename, before.key);
    else checked.delete(file.filename);
    return ok;
  }
  async function verify(id) {
    if (!Object.hasOwn(manifest, id)) return false;
    if (bundled(id)) {
      let ok = true;
      for (const file of files(id, bundledRoot)) if (!await valid(file)) { ok = false; break; }
      if (ok) return true;
    }
    if (mirrored(id)) {
      let ok = true;
      for (const file of files(id, mirrorRoot)) if (!await valid(file)) { ok = false; break; }
      if (ok) return true;
    }
    for (const file of files(id)) if (!await valid(file)) return false;
    return true;
  }
  function status() {
    return Object.keys(manifest).map(id => ({
      id, label: names[id], model: manifest[id].model, ready: ready(id), bundled: bundled(id),
      size: files(id, voiceMirror && id === 'voice' && !ready(id) ? mirrorRoot : rootFor(id)).reduce((n, f) => n + f.size, 0),
      batch: !!batch, received: active.get(id)?.received ?? 0, downloading: active.has(id)
    }));
  }
  async function download(id, file, job, firstParty = false) {
    const { model, revision } = manifest[id];
    const temp = file.filename + '.part';
    await fsp.mkdir(path.dirname(temp), { recursive: true });
    const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(1800000)]);
    const remote = '/' + model + '/resolve/' + revision + '/' + file.name;
    let offset = fs.lstatSync(temp, { throwIfNoEntry: false });
    if (offset && !offset.isFile()) throw Error('模型文件路径不可用');
    offset = offset?.size || 0;
    if (offset >= file.size) offset = 0;
    // Only public, revision-pinned files are requested. Never send account or user content.
    const headers = offset ? { Range: 'bytes=' + offset + '-' } : {};
    let response;
    const urls = firstParty
      ? ['https://download.suira.me/voice/', 'https://suira.me/voice/'].map(base => base + file.sha256)
      : ['https://huggingface.co', 'https://hf-mirror.com'].map(base => base + remote);
    for (const url of urls) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), url.startsWith('https://huggingface.co/') ? 4500 : 20000);
      try {
        response = await fetchImpl(url, {
          headers, credentials: 'omit', signal: AbortSignal.any([signal, controller.signal])
        });
        if (response.status === 200 || (response.status === 206 && response.headers.get('content-range')?.startsWith('bytes ' + offset + '-'))) break;
        await response.body?.cancel();
        response = null;
      } catch {
        signal.throwIfAborted();
      } finally { clearTimeout(timer); }
    }
    if (!response) throw Error('模型源暂时无法连接，请稍后重试或本地导入');
    if (response.status === 200) offset = 0;
    job.received += offset;
    let bytes = offset;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        bytes += chunk.length;
        if (bytes > file.size) return cb(Error('模型大小不符'));
        job.received += chunk.length;
        cb(null, chunk);
      }
    });
    await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(temp, { flags: offset ? 'a' : 'w' }), { signal });
    if (bytes !== file.size) throw Error('下载中断，可继续下载');
    if (!await valid({ ...file, filename: temp }, true)) {
      await fsp.unlink(temp);
      throw Error('模型校验失败，请重新下载');
    }
    signal.throwIfAborted();
    await fsp.rename(temp, file.filename);
    checked.delete(temp);
    checked.delete(file.filename);
  }
  async function importFolder(folder) {
    if (batch) return {ok:false,error:'请先暂停一键下载'};
    const imported = [], failed = [];
    for (const [id, pack] of Object.entries(manifest)) {
      const source = path.join(folder, pack.model);
      if (!fs.existsSync(source)) continue;
      if (bundled(id) && await verify(id)) { imported.push(names[id]); continue; }
      if (active.has(id)) { failed.push(names[id]); continue; }
      const job = { controller: new AbortController(), received: 0 };
      active.set(id, job);
      try {
        for (const file of files(id)) {
          const signal = job.controller.signal;
          signal.throwIfAborted();
          if (!await valid(file, true)) {
            const filename = path.join(source, file.name);
            if (!stamp(filename, file.size)) throw Error('文件缺失或大小错误');
            const temp = file.filename + '.' + require('node:crypto').randomUUID() + '.import';
            await fsp.mkdir(path.dirname(temp), { recursive: true });
            await fsp.copyFile(filename, temp, fs.constants.COPYFILE_EXCL);
            try {
              if (!await valid({ ...file, filename: temp }, true)) throw Error('校验失败');
              signal.throwIfAborted();
              await fsp.rename(temp, file.filename);
              checked.delete(file.filename);
              await fsp.unlink(file.filename + '.part').catch(() => {});
            } finally {
              checked.delete(temp);
              await fsp.unlink(temp).catch(() => {});
            }
          }
          job.received += file.size;
        }
        imported.push(names[id]);
      } catch { failed.push(names[id]); }
      finally { active.delete(id); }
      if (job.controller.signal.aborted) return { ok: false, error: '导入已中止' };
    }
    if (failed.length) return { ok: false, error: failed.join('、') + '导入失败，请检查模型版本、文件完整性、磁盘空间和正在运行的下载。' };
    if (!imported.length) return { ok: false, error: '未找到模型，请选择解压后包含 Xenova 或 onnx-community 的目录。' };
    return { ok: true, imported };
  }
  async function install(id, owner = null) {
    if (batch && owner !== batch) return {ok:false,error:'请先暂停一键下载'};
    if (typeof id !== 'string' || !Object.hasOwn(manifest, id)) return { ok: false, error: '未知模型包' };
    if ((bundled(id) || (voiceMirror && id === 'voice' && ready(id))) && await verify(id)) return { ok: true };
    if (active.has(id)) return { ok: false, error: '正在下载' };
    const job = { controller: new AbortController(), received: 0 };
    active.set(id, job);
    try {
      if (voiceMirror && id === 'voice') {
        // Separate directories keep an interrupted mirror transfer independent
        // from upstream files or a previously imported user model.
        try {
          for (const file of files(id, mirrorRoot)) {
            job.controller.signal.throwIfAborted();
            if (await valid(file, true)) job.received += file.size;
            else await download(id, file, job, true);
          }
          return { ok: true };
        } catch (error) {
          job.controller.signal.throwIfAborted();
          if (error.code === 'ENOSPC') throw error;
          job.received = 0;
        }
      }
      for (const file of files(id)) {
        job.controller.signal.throwIfAborted();
        if (await valid(file, true)) job.received += file.size;
        else await download(id, file, job);
      }
      return { ok: true };
    } catch (error) {
      const cancelled = job.controller.signal.aborted;
      return { ok: false, cancelled, error: cancelled ? '已暂停，可继续下载'
        : error.code === 'ENOSPC' ? '磁盘空间不足' : '模型下载或校验失败，请检查网络和磁盘后重试' };
    } finally { active.delete(id); }
  }
  // Keep the queue in the main process so closing the guide never drops pending packs.
  async function installMissing() {
    if (batch || active.size) return { ok:false, error:'已有模型任务进行中' };
    batch = { cancelled:false };
    try {
      for (const pack of status()) {
        if (batch.cancelled) return { ok:false, cancelled:true };
        if (pack.ready) continue;
        const result = await install(pack.id,batch);
        if (!result.ok) return result;
      }
      return { ok:true };
    } finally { batch = null; }
  }
  function cancelBatch() {
    if (batch) {
      batch.cancelled = true;
      active.forEach(job => job.controller.abort());
    }
  }
  function cancel(id) { active.get(id)?.controller.abort(); }
  return { ready, rootFor, status, verify, install, installMissing, cancelBatch, importFolder, cancel, label: id => names[id], stop: () => { cancelBatch(); active.forEach(job => job.controller.abort()); } };
}

module.exports = { createModelPacks };
