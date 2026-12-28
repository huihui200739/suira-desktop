'use strict';

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_SHARED_ITEMS = 48;
const SAFE_ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;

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

function mimeForFileName(name, fallback = 'application/octet-stream') {
  const ext = path.extname(String(name || '')).toLowerCase();
  const table = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.zip': 'application/zip',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg'
  };
  return table[ext] || fallback;
}

function contentDisposition(fileName, inline = false) {
  const clean = safeFileName(fileName);
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || 'download.bin';
  const utf8 = encodeURIComponent(clean);
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

function makeItemId(prefix = 'sh') {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}

function renderMobilePage(token) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>随序 · 局域网随手传</title><style>
:root{color-scheme:light;--paper:#f7f8fa;--card:#fff;--secondary:#f1f3f6;--ink:#23262f;--muted:#63636e;--edge:#e7e9ed;--field:#c3c8d2;--action:#2563eb;--ok:#176c55;--error:#b3212a}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--paper:#18191b;--card:#212225;--secondary:#303338;--ink:#edeef0;--muted:#b0b4ba;--edge:#363a3f;--field:#757b85;--action:#356ee0;--ok:#84dbb9;--error:#ff9fa7}}
:focus-visible{outline:2px solid var(--action);outline-offset:2px}
:disabled{opacity:.6}
*{box-sizing:border-box}body{margin:0;padding:16px;font:15px/1.68 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif;font-kerning:normal;font-variant-numeric:tabular-nums;text-autospace:normal;text-spacing-trim:normal;line-break:strict;-webkit-font-smoothing:antialiased;background:var(--paper);color:var(--ink)}
.card{max-width:560px;margin:0 auto 14px;padding:16px;border-radius:16px;background:var(--card);box-shadow:0 2px 12px rgba(15,23,42,.06)}
h1{font-size:18px;line-height:1.28;letter-spacing:-0.02em;text-wrap:balance;margin:0 0 4px}h2{font-size:15px;line-height:1.35;letter-spacing:-0.01em;text-wrap:balance;margin:0 0 8px}small{color:var(--muted);line-height:1.55;text-wrap:pretty}
textarea{background:var(--paper);color:var(--ink);width:100%;min-height:88px;padding:10px 12px;border:1px solid var(--field);border-radius:10px;font:inherit;line-height:1.68;margin:10px 0}
textarea::placeholder{color:var(--muted);opacity:1}
button,.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:9px 14px;border:0;border-radius:10px;background:var(--action);color:#fff;font-weight:600;font-size:14px;cursor:pointer;text-decoration:none}
button.sec,.btn.sec{background:var(--secondary);color:var(--ink)}
input::file-selector-button{font:inherit;background:var(--secondary);color:var(--ink);border:1px solid var(--edge);padding:5px 9px;border-radius:8px;margin-right:8px}
input[type=file]{display:block;width:100%;margin:10px 0}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.status{margin-top:8px;font-size:13px;line-height:1.55;color:var(--ok)}.err{color:var(--error)}
.pc-box{padding:10px 12px;border-radius:10px;background:var(--paper);border:1px solid var(--edge);white-space:pre-wrap;word-break:break-word;line-height:1.68;text-wrap:pretty;margin:8px 0;max-height:200px;overflow:auto}
.shared-list{display:grid;gap:10px;margin-top:10px}
.shared-item{padding:12px;border-radius:12px;border:1px solid var(--edge);background:var(--paper);display:grid;gap:8px}
.shared-head{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:13px}
.shared-head b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.shared-img{width:100%;max-height:320px;object-fit:contain;border-radius:10px;background:var(--secondary);display:block}
.shared-empty{font-size:13px;color:var(--muted);padding:6px 0}
</style></head><body>
<div class="card"><div class="row" style="justify-content:space-between"><h1>随序 · 局域网扫码互传</h1><small id="connBadge">连接正常</small></div><small>同一 Wi-Fi 局域网双向直传，不经过任何外网服务器</small></div>
<div class="card">
  <div class="row" style="justify-content:space-between"><h2>来自电脑的内容</h2><button class="sec" id="refreshPc">刷新</button></div>
  <div id="pcBox" class="pc-box">正在同步共享内容…</div>
  <div class="row"><button class="sec" id="copyPc" disabled>一键复制文字</button><span id="copyStatus" class="status" style="margin:0"></span></div>
  <div id="sharedList" class="shared-list"></div>
</div>
<div class="card"><h2>发送文字到电脑剪贴板</h2><textarea id="txt" placeholder="粘贴或输入文字…"></textarea><div class="row"><button id="sendTxt">发送到电脑</button></div><div id="txtStatus" class="status"></div></div>
<div class="card"><h2>发送照片 / 文件到电脑浮引岛</h2><input id="file" type="file" multiple><div class="row"><button id="sendFile">上传到电脑</button></div><div id="fileStatus" class="status"></div></div>
<script>
const T=${JSON.stringify(token)};
const $=id=>document.getElementById(id);
const esc=s=>String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function setConn(ok,msg){const el=$('connBadge');if(!el)return;el.textContent=msg||(ok?'连接正常':'重连中…');el.style.color=ok?'var(--ok)':'var(--error)';}
async function fetchRetry(url,opts={},retries=3){
  let lastErr;
  for(let i=0;i<=retries;i++){
    const ac=typeof AbortController==='function'?new AbortController():null;
    const t=ac?setTimeout(()=>ac.abort(),opts.timeoutMs||15000):null;
    try{
      const r=await fetch(url,{...opts,signal:ac?ac.signal:undefined});
      if(t)clearTimeout(t);
      if(r.ok||r.status<500){setConn(true);return r;}
      lastErr=new Error('HTTP '+r.status);
    }catch(e){
      if(t)clearTimeout(t);
      lastErr=e;
    }
    if(i<retries){setConn(false,'网络抖动，重连中 ('+(i+1)+'/'+retries+')…');await new Promise(res=>setTimeout(res,250*Math.pow(2,i)));}
  }
  setConn(false,'连接中断，请检查 Wi-Fi');
  throw lastErr;
}
function fmtSize(n){if(!n)return '';if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1)+' KB';return (n/1048576).toFixed(1)+' MB';}
$('sendTxt').onclick=async()=>{
  const text=$('txt').value;if(!text.trim())return;
  try{
    const r=await fetchRetry('/api/text?token='+encodeURIComponent(T),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text})});
    const d=await r.json();$('txtStatus').className=d.ok?'status':'status err';$('txtStatus').textContent=d.ok?'已发送到电脑剪贴板':'发送失败：'+(d.error||'');
    if(d.ok)$('txt').value='';
  }catch{$('txtStatus').className='status err';$('txtStatus').textContent='发送失败：网络已断开，请重试';}
};
$('sendFile').onclick=async()=>{
  const files=Array.from($('file').files||[]);if(!files.length)return;
  let okCount=0;
  for(let i=0;i<files.length;i++){
    const f=files[i];
    $('fileStatus').className='status';
    $('fileStatus').textContent='正在传输 ('+(i+1)+'/'+files.length+')：'+f.name;
    try{
      const r=await fetchRetry('/api/file?token='+encodeURIComponent(T)+'&name='+encodeURIComponent(f.name),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:f,timeoutMs:60000});
      const d=await r.json();
      if(!d.ok){$('fileStatus').className='status err';$('fileStatus').textContent='上传失败：'+(d.error||'');return;}
      okCount++;
    }catch{$('fileStatus').className='status err';$('fileStatus').textContent='上传中断：'+f.name+'（请检查 Wi-Fi 后重试）';return;}
  }
  $('fileStatus').className='status';
  $('fileStatus').textContent='已传至电脑浮引岛（共 '+okCount+' 个文件）';
  $('file').value='';
};
async function copyPhoneText(node){
  try{
    if(navigator.clipboard?.writeText){
      await navigator.clipboard.writeText(node.textContent);
      return '已复制';
    }
  }catch{}
  try{
    const selection=window.getSelection();
    const range=document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
    if(document.execCommand('copy')){selection.removeAllRanges();return '已复制';}
  }catch{}
  return '请长按文字复制';
}
async function loadPc(){
  try{
    const r=await fetchRetry('/api/shared-items?token='+encodeURIComponent(T),{},2);
    const d=await r.json();
    if(!d.ok)return;
    $('pcBox').hidden=!d.pcText;
    $('copyPc').hidden=!d.pcText;
    $('copyPc').disabled=!d.pcText;
    $('pcBox').textContent=d.pcText||'（电脑剪贴板暂无文字）';
    const host=$('sharedList');
    const items=Array.isArray(d.items)?d.items:[];
    if(!items.length){host.innerHTML='<div class="shared-empty">电脑端添加内容后，点击刷新即可查看</div>';return;}
    host.innerHTML=items.map(it=>{
      const size=fmtSize(it.size);
      if(it.kind==='image'){
        return '<div class="shared-item"><div class="shared-head"><b>'+esc(it.name)+'</b><small>'+esc(size)+'</small></div>'
          +'<img class="shared-img" src="'+esc(it.previewUrl)+'" alt="'+esc(it.name)+'">'
          +'<div class="row"><a class="btn" href="'+esc(it.downloadUrl)+'" download="'+esc(it.name)+'">下载原图</a><small>也可长按图片直接保存</small></div></div>';
      }
      if(it.kind==='text'){
        return '<div class="shared-item"><div class="shared-head"><b>'+esc(it.name)+'</b></div>'
          +'<div class="pc-box" style="margin:0">'+esc(it.text||'')+'</div>'
          +'<div class="row"><button class="sec" data-copy-text="true">复制此段</button></div></div>';
      }
      return '<div class="shared-item"><div class="shared-head"><b>'+esc(it.name)+'</b><small>'+esc(size)+'</small></div>'
        +'<div class="row"><a class="btn" href="'+esc(it.downloadUrl)+'" download="'+esc(it.name)+'">下载文件</a></div></div>';
    }).join('');
    host.querySelectorAll('[data-copy-text]').forEach(btn=>{
      btn.onclick=async()=>{
        btn.textContent=await copyPhoneText(btn.closest('.shared-item').querySelector('.pc-box'));
        setTimeout(()=>btn.textContent='复制此段',2200);
      };
    });
  }catch{$('copyStatus').textContent='同步失败，请检查 Wi-Fi 后点刷新';}
}
$('refreshPc').onclick=loadPc;
$('copyPc').onclick=async()=>{
  $('copyStatus').textContent=await copyPhoneText($('pcBox'));
  setTimeout(()=>$('copyStatus').textContent='',2200);
};
window.addEventListener('online',()=>loadPc());
document.addEventListener('visibilitychange',()=>{if(!document.hidden)loadPc();});
loadPc();
</script></body></html>`;
}

class LanTransferServer {
  constructor(options = {}) {
    this.uploadDir = options.uploadDir || path.join(os.tmpdir(), 'suira-lan-uploads');
    this.onReceiveText = options.onReceiveText || (async () => {});
    this.onReceiveFile = options.onReceiveFile || (async () => {});
    this.getPcText = options.getPcText || (async () => '');
    this.syncSharedItems = typeof options.syncSharedItems === 'function' ? options.syncSharedItems : null;
    this.maxUploadBytes = Number(options.maxUploadBytes) || 25 * 1024 * 1024;
    this.server = null;
    this.token = '';
    this.port = 0;
    this.host = '';
    this.url = '';
    this.qrDataUrl = '';
    this.receivedCount = 0;
    this.sharedItems = new Map();
  }

  _trimSharedPool() {
    while (this.sharedItems.size > MAX_SHARED_ITEMS) {
      let victimKey = '';
      for (const [key, item] of this.sharedItems.entries()) {
        if (item?.auto) {
          victimKey = key;
          break;
        }
      }
      if (!victimKey) victimKey = this.sharedItems.keys().next().value;
      if (!victimKey) break;
      this.sharedItems.delete(victimKey);
    }
  }

  _canInsertAuto(itemId) {
    if (this.sharedItems.has(itemId)) {
      return Boolean(this.sharedItems.get(itemId)?.auto);
    }
    let manualCount = 0;
    for (const item of this.sharedItems.values()) {
      if (!item?.auto) manualCount += 1;
    }
    return manualCount < MAX_SHARED_ITEMS;
  }

  _sanitizeItemId(id, prefix = 'sh') {
    const clean = String(id || '').trim();
    return SAFE_ITEM_ID.test(clean) ? clean : makeItemId(prefix);
  }

  _serializeItem(entry) {
    const tokenParam = encodeURIComponent(this.token || '');
    const base = {
      id: entry.id,
      kind: entry.kind,
      name: entry.name,
      mime: entry.mime,
      size: entry.size,
      createdAt: entry.createdAt
    };
    if (entry.kind === 'text') {
      return { ...base, text: entry.text || '' };
    }
    const downloadUrl = `/api/download/${encodeURIComponent(entry.id)}?token=${tokenParam}`;
    return {
      ...base,
      downloadUrl,
      ...(entry.kind === 'image' ? { previewUrl: `${downloadUrl}&inline=1` } : {})
    };
  }

  listSharedItems() {
    return Array.from(this.sharedItems.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((entry) => this._serializeItem(entry));
  }

  clearSharedItems() {
    this.sharedItems.clear();
  }

  removeSharedItem(id) {
    return this.sharedItems.delete(String(id || ''));
  }

  shareImage({ id, name, buffer, filePath, mime, createdAt, auto = false } = {}) {
    let resolvedPath = '';
    let dataBuffer = null;
    let size = 0;
    let fileName = safeFileName(name || (filePath ? path.basename(filePath) : 'screenshot.png'));
    if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(fileName)) fileName += '.png';

    if (Buffer.isBuffer(buffer) && buffer.length > 0) {
      dataBuffer = buffer;
      size = buffer.length;
    } else if (typeof filePath === 'string' && filePath.trim() && !filePath.includes('\0')) {
      resolvedPath = path.resolve(filePath);
      const stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) throw new Error('只能共享本机图片文件');
      size = stat.size;
    } else {
      throw new Error('缺少有效的图片数据或路径');
    }

    const itemId = this._sanitizeItemId(id, 'img');
    const resolvedMime = (typeof mime === 'string' && /^image\/(png|jpeg|webp|gif|bmp)$/i.test(mime))
      ? mime.toLowerCase()
      : mimeForFileName(fileName, 'image/png');
    const entry = {
      id: itemId,
      kind: 'image',
      name: fileName,
      mime: resolvedMime,
      size,
      buffer: dataBuffer,
      filePath: resolvedPath,
      auto: Boolean(auto),
      createdAt: Number(createdAt) || Date.now()
    };
    if (entry.auto && !this._canInsertAuto(itemId)) return null;
    this.sharedItems.delete(itemId);
    this.sharedItems.set(itemId, entry);
    this._trimSharedPool();
    return this._serializeItem(entry);
  }

  shareFile({ id, name, filePath, buffer, mime, createdAt, auto = false } = {}) {
    let resolvedPath = '';
    let dataBuffer = null;
    let size = 0;
    let fileName = safeFileName(name || (filePath ? path.basename(filePath) : 'shared.bin'));

    if (typeof filePath === 'string' && filePath.trim() && !filePath.includes('\0')) {
      resolvedPath = path.resolve(filePath);
      const stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) throw new Error('只能共享普通本地文件');
      size = stat.size;
    } else if (Buffer.isBuffer(buffer) && buffer.length > 0) {
      dataBuffer = buffer;
      size = buffer.length;
    } else {
      throw new Error('缺少有效的文件路径或数据');
    }

    const itemId = this._sanitizeItemId(id, 'file');
    const resolvedMime = typeof mime === 'string' && mime.trim()
      ? mime.trim()
      : mimeForFileName(fileName, 'application/octet-stream');
    const kind = /^image\/(png|jpeg|webp|gif|bmp)$/i.test(resolvedMime) ? 'image' : 'file';
    const entry = {
      id: itemId,
      kind,
      name: fileName,
      mime: resolvedMime,
      size,
      buffer: dataBuffer,
      filePath: resolvedPath,
      auto: Boolean(auto),
      createdAt: Number(createdAt) || Date.now()
    };
    if (entry.auto && !this._canInsertAuto(itemId)) return null;
    this.sharedItems.delete(itemId);
    this.sharedItems.set(itemId, entry);
    this._trimSharedPool();
    return this._serializeItem(entry);
  }

  shareText({ id, name, text, createdAt, auto = false } = {}) {
    const cleanText = String(text || '').slice(0, 100000);
    if (!cleanText.trim()) throw new Error('共享文本不能为空');
    const itemId = this._sanitizeItemId(id, 'txt');
    const entry = {
      id: itemId,
      kind: 'text',
      name: String(name || '电脑文本').trim().slice(0, 80) || '电脑文本',
      mime: 'text/plain; charset=utf-8',
      size: Buffer.byteLength(cleanText, 'utf8'),
      text: cleanText,
      auto: Boolean(auto),
      createdAt: Number(createdAt) || Date.now()
    };
    if (entry.auto && !this._canInsertAuto(itemId)) return null;
    this.sharedItems.delete(itemId);
    this.sharedItems.set(itemId, entry);
    this._trimSharedPool();
    return this._serializeItem(entry);
  }

  setSharedItems(items = []) {
    this.sharedItems.clear();
    if (!Array.isArray(items)) return [];
    const results = [];
    for (const item of items.slice(0, MAX_SHARED_ITEMS)) {
      if (!item || typeof item !== 'object') continue;
      try {
        if (item.kind === 'image') results.push(this.shareImage(item));
        else if (item.kind === 'file') results.push(this.shareFile(item));
        else if (item.kind === 'text') results.push(this.shareText(item));
      } catch {}
    }
    return results;
  }

  status() {
    return {
      running: Boolean(this.server),
      url: this.url,
      host: this.host,
      port: this.port,
      qrDataUrl: this.qrDataUrl,
      receivedCount: this.receivedCount,
      sharedCount: this.sharedItems.size,
      sharedItems: this.listSharedItems()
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
    // Keep-Alive reuse for mobile browsers + bounded timeouts so half-open Wi-Fi sockets never hang.
    this.server.keepAliveTimeout = 30000;
    this.server.headersTimeout = 35000;
    this.server.requestTimeout = 120000;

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
    this.sharedItems.clear();
    if (!srv) return { ok: true };
    await new Promise((resolve) => srv.close(() => resolve()));
    return { ok: true };
  }

  async _handleRequest(req, res) {
    const rawUrl = String(req.url || '/');
    const parsed = new URL(rawUrl, 'http://localhost');
    const token = parsed.searchParams.get('token') || '';
    if (!safeTokenEqual(token, this.token)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '访问令牌无效，请重新扫码' }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/api/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, ts: Date.now() }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(renderMobilePage(this.token));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/api/pc-clipboard') {
      const text = String((await this.getPcText()) || '').slice(0, 100000);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, text }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/api/shared-items') {
      if (this.syncSharedItems) {
        try { await this.syncSharedItems(this); } catch {}
      }
      const pcText = String((await this.getPcText()) || '').slice(0, 100000);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, pcText, items: this.listSharedItems() }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname.startsWith('/api/download/')) {
      const rawPathPart = rawUrl.split('?')[0].slice('/api/download/'.length);
      if (!rawPathPart || /(?:%2e|%2f|%5c|\.\.|\/|\\)/i.test(rawPathPart) || !SAFE_ITEM_ID.test(rawPathPart)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '非法下载标识' }));
        return;
      }
      const entry = this.sharedItems.get(rawPathPart);
      if (!entry || entry.kind === 'text') {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '共享文件不存在或已移除' }));
        return;
      }
      const inline = parsed.searchParams.get('inline') === '1' && entry.kind === 'image';
      const headers = {
        'Content-Type': entry.mime || 'application/octet-stream',
        'Content-Disposition': contentDisposition(entry.name, inline),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      };
      if (Buffer.isBuffer(entry.buffer)) {
        headers['Content-Length'] = entry.buffer.length;
        res.writeHead(200, headers);
        res.end(entry.buffer);
        return;
      }
      if (!entry.filePath || !path.isAbsolute(entry.filePath)) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '文件不可用' }));
        return;
      }
      let stat;
      try { stat = await fsp.stat(entry.filePath); } catch { stat = null; }
      if (!stat || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '源文件已不存在' }));
        return;
      }
      headers['Content-Length'] = stat.size;
      res.writeHead(200, headers);
      await new Promise((resolve, reject) => {
        const stream = fs.createReadStream(entry.filePath);
        stream.on('error', reject);
        res.on('close', resolve);
        res.on('finish', resolve);
        stream.pipe(res);
      });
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

module.exports = {
  LanTransferServer,
  findLanIpv4,
  safeFileName,
  mimeForFileName,
  contentDisposition,
  renderMobilePage
};
