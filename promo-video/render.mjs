/**
 * SUIRA (随序 v0.2.91) — Headless Chrome CDP + FFmpeg 1080p 60fps Deterministic Renderer
 *
 * Usage:
 *   node promo-video/render.mjs --keyframes     (fast 14-shot visual audit across all 7 acts)
 *   node promo-video/render.mjs                 (full 1920x1080 @ 60fps master MP4 + 48kHz audio)
 *   node promo-video/render.mjs --fps=30        (optional 30fps render)
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const isKeyframes = args.includes('--keyframes');
const fpsArg = args.find(a => a.startsWith('--fps='));
const FPS = fpsArg ? parseInt(fpsArg.split('=')[1], 10) : 60;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2'
};

function findFfmpeg() {
  const out = execSync('python -c "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())"', { encoding: 'utf8' }).trim();
  if (!out || !fs.existsSync(out)) throw new Error('ffmpeg not found via imageio_ffmpeg');
  return out;
}

function findChrome() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Edge binary found');
}

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const safeRel = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(REPO_ROOT, safeRel === '/' ? 'promo-video/engine/player.html' : safeRel);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const ext = path.extname(fullPath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        fs.createReadStream(fullPath).pipe(res);
      } else {
        res.writeHead(404);
        res.end('Not found: ' + urlPath);
      }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', err => reject(err));
      this.ws.addEventListener('message', ev => {
        const msg = JSON.parse(ev.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { res, rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          console.error('[Browser Error]', JSON.stringify(msg.params.args));
        } else if (msg.method === 'Runtime.exceptionThrown') {
          console.error('[Browser Exception]', msg.params?.exceptionDetails?.text, msg.params?.exceptionDetails?.exception?.description);
        }
      });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function waitForDevTools(port, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await resp.json();
      const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for Chrome DevTools');
}

async function main() {
  const chromeExe = findChrome();
  const ffmpegExe = findFfmpeg();
  const { server, port } = await startServer();
  const debugPort = 9322 + Math.floor(Math.random() * 400);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-promo-chrome-'));

  console.log(`[Render] Serving on http://127.0.0.1:${port}`);
  console.log(`[Render] Mode: ${isKeyframes ? 'KEYFRAMES AUDIT (14 shots)' : `FULL MASTER 1920x1080 @ ${FPS}fps`}`);

  const chrome = spawn(chromeExe, [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1920,1080',
    '--force-device-scale-factor=1',
    '--use-gl=angle',
    '--use-angle=d3d11',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    'about:blank'
  ], { stdio: 'ignore' });

  let cdp;
  try {
    const wsUrl = await waitForDevTools(debugPort);
    cdp = new CDPClient(wsUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false
    });

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/promo-video/engine/player.html` });

    for (let i = 0; i < 120; i++) {
      const st = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ ready: Boolean(window.__PROMO && window.__PROMO.ready), error: window.__PROMO && window.__PROMO.error, dur: window.__PROMO && window.__PROMO.totalDuration })'
      });
      const parsed = JSON.parse(st?.result?.value || '{}');
      if (parsed.error) throw new Error('Scene boot error: ' + parsed.error);
      if (parsed.ready) break;
      await new Promise(r => setTimeout(r, 200));
      if (i === 119) throw new Error('Timed out waiting for __PROMO.ready');
    }

    const durRes = await cdp.send('Runtime.evaluate', { expression: 'window.__PROMO.totalDuration' });
    const totalDuration = Number(durRes.result.value) || 63.4;
    console.log(`[Render] Cinema scene ready! Duration: ${totalDuration}s`);

    if (isKeyframes) {
      const kfDir = path.join(__dirname, 'keyframes');
      fs.mkdirSync(kfDir, { recursive: true });
      const samples = [
        { name: '01_act1_alt_macro', t: 2.2 },
        { name: '02_act1_alt_shockwave', t: 6.55 },
        { name: '03_act2_panel_dark', t: 9.8 },
        { name: '04_act2_panel_pro_macro', t: 13.4 },
        { name: '05_act2_panel_theme_morph', t: 15.1 },
        { name: '06_act3_capture_toolbar', t: 19.6 },
        { name: '07_act3_color_loupe', t: 21.8 },
        { name: '08_act3_ocr_translate', t: 24.7 },
        { name: '09_act4_clipboard_ribbon', t: 29.5 },
        { name: '10_act4_workbench_folders', t: 35.8 },
        { name: '11_act5_agents_radar', t: 43.2 },
        { name: '12_act5_gallery_wide', t: 47.2 },
        { name: '13_act6_cpp_vault', t: 51.2 },
        { name: '14_act7_finale_emblem', t: 58.6 }
      ];
      for (const s of samples) {
        await cdp.send('Runtime.evaluate', { expression: `window.__PROMO.seek(${s.t.toFixed(4)}); true;` });
        await cdp.send('Runtime.evaluate', {
          expression: 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))',
          awaitPromise: true
        });
        const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 92 });
        fs.writeFileSync(path.join(kfDir, `${s.name}.jpg`), Buffer.from(shot.data, 'base64'));
        console.log(`[Keyframe] ${s.name}.jpg @ t=${s.t.toFixed(2)}s`);
      }
      console.log('[Render] All 14 audit keyframes saved to', kfDir);
    } else {
      const totalFrames = Math.ceil(totalDuration * FPS);
      const audioWav = path.join(__dirname, 'assets', 'master_audio.wav');
      const outMp4 = path.join(__dirname, 'output', `suira-v0.2.91-promo-1080p${FPS}.mp4`);
      fs.mkdirSync(path.dirname(outMp4), { recursive: true });

      const ffArgs = [
        '-y',
        '-f', 'image2pipe',
        '-vcodec', 'mjpeg',
        '-framerate', String(FPS),
        '-i', 'pipe:0',
        '-i', audioWav,
        '-vf', 'scale=in_range=full:out_range=tv:out_color_matrix=bt709,format=yuv420p',
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-profile:v', 'high',
        '-crf', '16',
        '-color_range', 'tv',
        '-colorspace', 'bt709',
        '-color_primaries', 'bt709',
        '-color_trc', 'bt709',
        '-c:a', 'aac',
        '-b:a', '256k',
        '-movflags', '+faststart',
        '-shortest',
        outMp4
      ];
      const ff = spawn(ffmpegExe, ffArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
      let ffErr = '';
      ff.stderr.on('data', d => { ffErr += d.toString(); });

      const t0 = Date.now();
      for (let f = 0; f < totalFrames; f++) {
        const t = f / FPS;
        await cdp.send('Runtime.evaluate', { expression: `window.__PROMO.seek(${t.toFixed(5)}); true;` });
        const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 94 });
        const buf = Buffer.from(shot.data, 'base64');
        if (!ff.stdin.write(buf)) {
          await new Promise(r => ff.stdin.once('drain', r));
        }
        if (f % (FPS * 5) === 0 || f === totalFrames - 1) {
          const elapsed = (Date.now() - t0) / 1000;
          const pct = (((f + 1) / totalFrames) * 100).toFixed(1);
          const curFps = ((f + 1) / Math.max(0.1, elapsed)).toFixed(1);
          const eta = ((totalFrames - f - 1) / Math.max(0.1, parseFloat(curFps))).toFixed(0);
          console.log(`[Render] Frame ${f + 1}/${totalFrames} (${pct}%) | ${curFps} fps | ETA ${eta}s`);
        }
      }

      ff.stdin.end();
      await new Promise((resolve, reject) => {
        ff.on('close', code => code === 0 ? resolve() : reject(new Error(`FFmpeg exited ${code}:\n${ffErr.slice(-1500)}`)));
      });
      const mb = (fs.statSync(outMp4).size / 1e6).toFixed(2);
      console.log(`[Render] MASTER COMPLETE: ${outMp4} (${mb} MB)`);
    }
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill(); } catch {}
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch(err => {
  console.error('[Render Failed]', err);
  process.exit(1);
});
