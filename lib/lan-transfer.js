'use strict';

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

function findLanIpv4() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!Array.isArray(addrs)) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const ip = addr.address;
      const isPrivate = ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
      const priority = /wi-?fi|wlan|ethernet|以太网/i.test(name) ? 2 : isPrivate ? 1 : 0;
      candidates.push({ ip, priority });
    }
  }
  candidates.sort((a, b) => b.priority - a.priority);
  return candidates[0]?.ip || '127.0.0.1';
}

function safeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function safeFileName(rawName) {
  const base = path.basename(String(rawName || 'file')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  return (base || 'upload.bin').slice(0, 120);
}

function renderMobilePage(token) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>随序 · 局域网随手传</title><style>
*{box-sizing:border-box}body{margin:0;padding:18px;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f5f6f8;color:#1c2024}
.card{max-width:520px;margin:0 auto 14px;padding:16px;border-radius:16px;background:#fff;box-shadow:0 2px 10px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 4px}small{color:#667085}textarea{width:100%;min-height:96px;padding:10px;border:1px solid #d0d5dd;border-radius:10px;font:inherit;margin:10px 0}
button{padding:10px 16px;border:0;border-radius:10px;background:#1f6feb;color:#fff;font-weight:600;font-size:14px;cursor:pointer}
button.sec{background:#eef2f6;color:#1c2024}input[type=file]{display:block;width:100%;margin:10px 0}.row{display:flex;gap:8px;flex-wrap:wrap}
.status{margin-top:8px;font-size:13px;color:#067647}.err{color:#b42318}.pc-box{padding:10px;border-radius:10px;background:#f8fafc;border:1px solid #e4e7ec;white-space:pre-wrap;word-break:break-word;margin:8px 0;max-height:220px;overflow:auto}
</style></head><body>
<div class="card"><h1>随序 · 局域网随手传</h1><small>纯局域网直连，不经任何外网服务器</small></div>
<div class="card"><b>发送文字到电脑剪贴板</b><textarea id="txt" placeholder="粘贴或输入文字…"></textarea><div class="row"><button id="sendTxt">发送到电脑</button></div><div id="txtStatus" class="status"></div></div>
<div class="card"><b>发送照片 / 文件到电脑浮引岛</b><input id="file" type="file"><div class="row"><button id="sendFile">上传到电脑</button></div><div id="fileStatus" class="status"></div></div>
<div class="card"><b>来自电脑的推送</b><div id="pcBox" class="pc-box">暂无推送内容</div><div class="row"><button class="sec" id="refreshPc">刷新电脑剪贴板</button><button class="sec" id="copyPc">复制</button></div></div>
<script>
const T=${JSON.stringify(token)};
const $=id=>document.getElementById(id);
$('sendTxt').onclick=async()=>{
  const text=$('txt').value;if(!text.trim())return;
  const r=await fetch('/api/text?token='+encodeURIComponent(T),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text})});
  const d=await r.json();$('txtStatus').className=d.ok?'status':'status err';$('txtStatus').textContent=d.ok?'已发送到电脑剪贴板':'发送失败：'+(d.error||'');
  if(d.ok)$('txt').value='';
};
$('sendFile').onclick=async()=>{
  const f=$('file').files[0];if(!f)return;
  $('fileStatus').textContent='正在传输…';
  const r=await fetch('/api/file?token='+encodeURIComponent(T)+'&name='+encodeURIComponent(f.name),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:f});
  const d=await r.json();$('fileStatus').className=d.ok?'status':'status err';$('fileStatus').textContent=d.ok?'已传至电脑：'+d.name:'上传失败：'+(d.error||'');
};
async function loadPc(){
  const r=await fetch('/api/pc-clipboard?token='+encodeURIComponent(T));
  const d=await r.json();if(d.ok)$('pcBox').textContent=d.text||'（电脑剪贴板为空）';
}
$('refreshPc').onclick=loadPc;
$('copyPc').onclick=()=>{navigator.clipboard?.writeText($('pcBox').textContent).catch(()=>{});};
loadPc();
</script></body></html>`;
}

class LanTransferServer {
  constructor(options = {}) {
    this.uploadDir = options.uploadDir || path.join(os.tmpdir(), 'suira-lan-uploads');
    this.onReceiveText = options.onReceiveText || (async () => {});
    this.onReceiveFile = options.onReceiveFile || (async () => {});
    this.getPcText = options.getPcText || (async () => '');
    this.maxUploadBytes = Number(options.maxUploadBytes) || 25 * 1024 * 1024;
    this.server = null;
    this.token = '';
    this.port = 0;
    this.host = '';
    this.url = '';
    this.qrDataUrl = '';
    this.receivedCount = 0;
  }

  status() {
    return {
      running: Boolean(this.server),
      url: this.url,
      host: this.host,
      port: this.port,
      qrDataUrl: this.qrDataUrl,
      receivedCount: this.receivedCount
    };
  }

  async start(bindHost = '0.0.0.0') {
    if (this.server) return { ok: true, ...this.status() };
    await fsp.mkdir(this.uploadDir, { recursive: true });
    this.token = crypto.randomBytes(16).toString('hex');
    this.receivedCount = 0;

    this.server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        if (res.writableEnded || res.destroyed) return;
        const code = Number(err?.statusCode) || 500;
        if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
        res.end(JSON.stringify({ ok: false, error: err?.message || '服务错误' }));
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, bindHost, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.port = addr.port;
    this.host = bindHost === '127.0.0.1' ? '127.0.0.1' : findLanIpv4();
    this.url = `http://${this.host}:${this.port}/?token=${this.token}`;
    try {
      const QRCode = require('qrcode');
      this.qrDataUrl = await QRCode.toDataURL(this.url, { width: 220, margin: 1 });
    } catch {
      this.qrDataUrl = '';
    }
    return { ok: true, ...this.status() };
  }

  async stop() {
    const srv = this.server;
    this.server = null;
    this.token = '';
    this.port = 0;
    this.url = '';
    this.qrDataUrl = '';
    if (!srv) return { ok: true };
    await new Promise((resolve) => srv.close(() => resolve()));
    return { ok: true };
  }

  async _handleRequest(req, res) {
    const parsed = new URL(req.url || '/', 'http://localhost');
    const token = parsed.searchParams.get('token') || '';
    if (!safeTokenEqual(token, this.token)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '访问令牌无效，请重新扫码' }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(renderMobilePage(this.token));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/api/pc-clipboard') {
      const text = String((await this.getPcText()) || '').slice(0, 100000);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, text }));
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/api/text') {
      const body = await this._readBody(req, 512 * 1024);
      const data = JSON.parse(body.toString('utf8'));
      const text = String(data?.text || '').slice(0, 200000);
      if (!text.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '内容为空' }));
        return;
      }
      await this.onReceiveText(text);
      this.receivedCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/api/file') {
      const name = safeFileName(parsed.searchParams.get('name'));
      const buf = await this._readBody(req, this.maxUploadBytes);
      if (!buf.length) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '文件为空' }));
        return;
      }
      const targetPath = path.join(this.uploadDir, `${Date.now()}-${name}`);
      await fsp.writeFile(targetPath, buf);
      await this.onReceiveFile({ filePath: targetPath, name, size: buf.length });
      this.receivedCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, name, filePath: targetPath }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
  }

  _readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let overflowed = false;
      req.on('data', (chunk) => {
        if (overflowed) return;
        total += chunk.length;
        if (total > limit) {
          overflowed = true;
          chunks.length = 0;
          req.pause();
          const err = new Error('文件体积超出 25MB 限制');
          err.statusCode = 413;
          reject(err);
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => { if (!overflowed) resolve(Buffer.concat(chunks)); });
      req.on('error', (err) => { if (!overflowed) reject(err); });
    });
  }
}

module.exports = { LanTransferServer, findLanIpv4, safeFileName };
