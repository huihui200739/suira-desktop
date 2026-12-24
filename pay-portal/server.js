'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { loadLocalEnv } = require('./lib/alipay-nowpay');

const { activateHandler, deactivateHandler } = require('./api/activate');
const { bindEmailHandler, recoverHandler } = require('./api/license-email');

const routes = {
  '/api/health': require('./api/health'),
  '/api/product': require('./api/product'),
  '/api/consult': require('./api/consult'),
  '/api/purchase': require('./api/purchase'),
  '/api/activate': activateHandler,
  '/api/deactivate': deactivateHandler,
  '/api/bind-email': bindEmailHandler,
  '/api/recover': recoverHandler
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function createAppServer() {
  loadLocalEnv();
  const publicDir = path.join(__dirname, 'public');

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    if (['/download/Suira-0.2.92-x64.exe','/download/Suira-0.2.93-x64.exe','/download/Suira-0.2.94-x64.exe','/download/Suira-0.2.95-x64.exe','/download/Suira-0.2.96-x64.exe','/download/Suira-0.2.97-x64.exe','/download/Suira-0.2.98-x64.exe','/download/Suira-0.2.99-x64.exe','/download/Suira-0.2.100-x64.exe','/download/Suira-0.2.101-x64.exe','/download/Suira-0.2.102-x64.exe','/download/Suira-0.2.103-x64.exe','/download/Suira-0.2.104-x64.exe','/download/Suira-0.2.105-x64.exe','/download/Suira-0.2.106-x64.exe'].includes(pathname) && ['GET','HEAD'].includes(req.method)) {
      res.writeHead(302, {Location:'https://suira.me' + pathname});
      return res.end();
    }
    if (routes[pathname]) {
      return routes[pathname](req, res);
    }

    const rel = pathname === '/' ? '/index.html' : pathname;
    const resolved = path.resolve(publicDir, `.${rel}`);
    if (!resolved.startsWith(publicDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not Found');
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    fs.createReadStream(resolved).pipe(res);
  });
}

if (require.main === module) {
  loadLocalEnv();
  const port = Number(process.env.PORT || 3456);
  const host = process.env.HOST || '0.0.0.0';
  const server = createAppServer();
  server.listen(port, host, () => {
    console.log(`Suira Pay Portal running at http://${host}:${port}`);
  });
}

module.exports = { createAppServer };
