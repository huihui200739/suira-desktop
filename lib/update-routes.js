'use strict';
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const SAMPLE = 128 * 1024;

// Only the public installer is interchangeable. The provider owns the feed,
// blockmaps, checksums, cache and installation transaction.
function releaseRoutes(info) {
  const version = info?.version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  const name = 'Suira-' + version + '-x64.exe';
  const file = info.files?.find(f => f.url === name);
  if (!Number.isSafeInteger(file?.size) || file.size < SAMPLE || !file.sha512) return null;
  const github = 'https://github.com/huihui200739/suira-updates/releases/download/v' + version + '/' + name;
  return { size: file.size, github, urls: [
    'https://download.suira.me/' + name, 'https://suira.me/download/' + name,
    'https://www.suira.me/download/' + name, github
  ] };
}

class InstallerRoutes {
  constructor(release, fetch, report, signal, now = () => performance.now()) {
    Object.assign(this, { release, fetch, report, signal, now });
    this.routes = [];
  }

  get host() { return new URL(this.routes[0]?.url || this.release.github).hostname; }

  async request(url, start, end, signal, probe = false) {
    const github = url === this.release.github;
    const endpoint = github ? (this.assetUrl || url) : url + (probe ? '?probe=1' : '');
    const r = await this.fetch(endpoint, {
      signal, credentials: 'omit', cache: 'no-store', redirect: github ? 'follow' : 'error',
      headers: { Range: 'bytes=' + start + '-' + end }
    });
    if (r.status !== 206 || !r.body ||
        r.headers.get('content-range') !== 'bytes ' + start + '-' + end + '/' + this.release.size ||
        Number(r.headers.get('content-length')) !== end - start + 1) {
      await r.body?.cancel();
      throw Error('Invalid installer range');
    }
    // Reuse the temporary GitHub asset URL only within this download. This
    // avoids a fresh release redirect on each small differential request.
    if (github && r.url && new URL(r.url).origin === 'https://release-assets.githubusercontent.com') {
      this.assetUrl = r.url;
    }
    return r;
  }

  async measure() {
    this.report({ testing: true });
    const stop = new AbortController();
    const signal = AbortSignal.any([this.signal, stop.signal]);
    let timer = setTimeout(() => stop.abort(), 5000);
    const results = [];
    try {
      await Promise.all(this.release.urls.map(async url => {
        try {
          const start = this.now();
          const r = await this.request(url, 0, SAMPLE - 1, signal, true);
          const headers = this.now();
          const data = new Uint8Array(await r.arrayBuffer());
          const end = this.now();
          if (signal.aborted || data.length !== SAMPLE || data[0] !== 77 || data[1] !== 90) return;
          results.push({ url, rate: SAMPLE * 1000 / Math.max(1, end - headers), elapsed: end - start });
          // Bound the wait for unreachable hosts once a good route responds.
          if (results.length === 1 && end - start < 4000) {
            clearTimeout(timer);
            timer = setTimeout(() => stop.abort(), 950);
          }
        } catch { /* A failed probe cannot block the original GitHub path. */ }
      }));
    } finally { clearTimeout(timer); }
    this.routes = results.sort((a,b) => b.rate - a.rate || a.elapsed - b.elapsed);
    this.report({ testing: false, host: this.host });
  }

  async *bytes(start, end) {
    // Preserve the blockmap range, resuming at the first byte not yet delivered.
    while (start <= end && this.routes.length) {
      this.signal.throwIfAborted();
      const [route, next] = this.routes;
      const stop = new AbortController();
      const signal = AbortSignal.any([this.signal, stop.signal]);
      let timer;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(), next ? 7000 : 18000);
      };
      try {
        arm();
        const response = await this.request(route.url, start, end, signal);
        let mark = this.now(), from = start;
        for await (const chunk of response.body) {
          if (start + chunk.length > end + 1) throw Error('Oversized range');
          start += chunk.length;
          clearTimeout(timer);
          yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          arm();
          const elapsed = this.now() - mark;
          if (elapsed >= 6000 && start <= end) {
            if (next && (start - from) * 1000 / elapsed < Math.min(256 * 1024, next.rate / 3)) {
              throw Error('Slow route');
            }
            mark = this.now();
            from = start;
          }
        }
        if (start <= end) throw Error('Incomplete range');
      } catch (error) {
        this.signal.throwIfAborted();
        this.routes.shift();
        if (!this.routes.length) throw error;
        this.report({ host: this.host, switched: true });
      } finally {
        clearTimeout(timer);
        stop.abort();
      }
    }
    if (start <= end) throw Error('No available installer route');
  }
}

// electron-updater 6.8 requests one range at a time. Return a Node readable
// so its existing progress, differential assembly and SHA-512 checks still run.
function routedRequest(routes, options, callback) {
  if (!routes || options.protocol !== 'https:' || options.hostname !== 'github.com' ||
      options.path !== new URL(routes.release.github).pathname) return null;
  const range = options.headers?.range ?? options.headers?.Range;
  const match = range && /^bytes=(\d+)-(\d+)$/.exec(range);
  if (range && !match) return null;
  const start = match ? +match[1] : 0;
  const end = match ? +match[2] : routes.release.size - 1;
  if (!(start <= end && end < routes.release.size)) return null;
  routes.report({ mode: match ? 'delta' : 'full', host: routes.host });
  if (!routes.routes.length) return null;
  const request = new EventEmitter();
  const response = Readable.from(routes.bytes(start, end), { objectMode: false });
  response.statusCode = match ? 206 : 200;
  response.headers = { 'content-length': String(end - start + 1) };
  if (match) response.headers['content-range'] = 'bytes ' + start + '-' + end + '/' + routes.release.size;
  request.end = () => callback(response);
  request.abort = () => response.destroy(Error('Cancelled'));
  return request;
}

function createUpdater() {
  const { NsisUpdater } = require('electron-updater');
  const { ElectronHttpExecutor, getNetSession } = require('electron-updater/out/electronHttpExecutor');
  class InstallerExecutor extends ElectronHttpExecutor {
    createRequest(options, callback) {
      return routedRequest(this.selection, options, callback) || super.createRequest(options, callback);
    }
    async download(url, destination, options) {
      const selection = this.selection;
      if (!selection || url.href !== selection.release.github) return super.download(url, destination, options);
      selection.report({ mode: 'full', host: selection.host });
      if (selection.routes.length) {
        try { return await super.download(url, destination, options); }
        catch (error) {
          if (options.cancellationToken.cancelled) throw error;
          // A mirror can serve the expected length but fail SHA-512.
          selection.routes = [];
          selection.report({ mode: 'full', host: 'github.com', switched: true, restart: true });
        }
      }
      return super.download(url, destination, options);
    }
  }
  class DesktopUpdater extends NsisUpdater {
    async doDownloadUpdate(options) {
      const release = releaseRoutes(options.updateInfoAndProvider.info);
      if (!release) return super.doDownloadUpdate(options);
      const stop = new AbortController();
      const cancel = () => stop.abort();
      const token = options.cancellationToken;
      token.on('cancel', cancel);
      const session = getNetSession();
      const selection = new InstallerRoutes(release, (url, init) => session.fetch(url, init),
        state => this.emit('installer-route', state), stop.signal);
      try {
        await selection.measure();
        this.httpExecutor.selection = selection;
        return await super.doDownloadUpdate(options);
      } finally {
        token.removeListener('cancel', cancel);
        stop.abort();
        this.httpExecutor.selection = null;
      }
    }
  }
  const engine = new DesktopUpdater();
  engine.httpExecutor = new InstallerExecutor((auth, callback) => engine.emit('login', auth, callback));
  engine.disableWebInstaller = true;
  return engine;
}

module.exports = { createUpdater, releaseRoutes, InstallerRoutes, routedRequest };
