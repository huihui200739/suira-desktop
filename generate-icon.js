const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.on('window-all-closed', (e) => e.preventDefault());

async function rasterizeSvgSizes(svg, jobs) {
  const win = new BrowserWindow({
    width: 128,
    height: 128,
    show: false,
    frame: false,
    webPreferences: { offscreen: true },
  });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html><body></body></html>'));

  const results = await win.webContents.executeJavaScript(`
    (async (svgText, jobs) => {
      const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText);
      const loadImg = (src) => new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = (e) => reject(new Error('Failed to load SVG image'));
        img.src = src;
      });
      const svgImg = await loadImg(svgUrl);
      const out = {};
      for (const job of jobs) {
        const renderSize = job.renderSize || job.size;
        const hi = document.createElement('canvas');
        hi.width = renderSize;
        hi.height = renderSize;
        const hctx = hi.getContext('2d');
        hctx.imageSmoothingEnabled = true;
        hctx.imageSmoothingQuality = 'high';
        hctx.drawImage(svgImg, 0, 0, renderSize, renderSize);

        let finalCanvas = hi;
        if (renderSize !== job.size) {
          // Step down smoothly by 2x stages for cinema-grade anti-aliasing
          let cur = hi;
          let curSize = renderSize;
          while (curSize / 2 > job.size) {
            const nextSize = Math.round(curSize / 2);
            const step = document.createElement('canvas');
            step.width = nextSize;
            step.height = nextSize;
            const sctx = step.getContext('2d');
            sctx.imageSmoothingEnabled = true;
            sctx.imageSmoothingQuality = 'high';
            sctx.drawImage(cur, 0, 0, nextSize, nextSize);
            cur = step;
            curSize = nextSize;
          }
          const dst = document.createElement('canvas');
          dst.width = job.size;
          dst.height = job.size;
          const dctx = dst.getContext('2d');
          dctx.imageSmoothingEnabled = true;
          dctx.imageSmoothingQuality = 'high';
          dctx.drawImage(cur, 0, 0, job.size, job.size);
          finalCanvas = dst;
        }
        out[job.name] = finalCanvas.toDataURL('image/png').split(',')[1];
      }
      return out;
    })(${JSON.stringify(svg)}, ${JSON.stringify(jobs)})
  `);

  win.destroy();
  const buffers = {};
  for (const [k, b64] of Object.entries(results)) {
    buffers[k] = Buffer.from(b64, 'base64');
  }
  return buffers;
}

app.whenReady().then(async () => {
  try {
    const assetsDir = path.join(__dirname, 'assets');
    const svg = fs.readFileSync(path.join(assetsDir, 'brand.svg'), 'utf8');
    const { default: pngToIco } = await import('png-to-ico');

    const bufs = await rasterizeSvgSizes(svg, [
      { name: '2048', size: 2048, renderSize: 2048 },
      { name: '1024', size: 1024, renderSize: 2048 },
      { name: '512', size: 512, renderSize: 2048 },
      { name: '256', size: 256, renderSize: 1024 },
      { name: '180', size: 180, renderSize: 1440 },
      { name: '64', size: 64, renderSize: 512 },
      { name: '48', size: 48, renderSize: 384 },
      { name: '32', size: 32, renderSize: 256 },
      { name: '24', size: 24, renderSize: 192 },
      { name: '16', size: 16, renderSize: 128 },
    ]);

    fs.writeFileSync(path.join(assetsDir, 'suira-icon.png'), bufs['2048']);
    fs.writeFileSync(path.join(assetsDir, 'logo.png'), bufs['1024']);
    fs.writeFileSync(path.join(assetsDir, 'icon.png'), bufs['512']);
    fs.writeFileSync(path.join(assetsDir, 'suira-icon-runtime.png'), bufs['256']);

    // Reuse the same artwork for the portal when building from the full tree.
    const portal = path.join(__dirname, 'pay-portal', 'public');
    if (fs.existsSync(portal)) {
      fs.writeFileSync(path.join(portal, 'icon.png'), bufs['256']);
      fs.writeFileSync(path.join(portal, 'apple-touch-icon.png'), bufs['180']);
      fs.writeFileSync(path.join(portal, 'favicon-32.png'), bufs['32']);
    }

    const ico = await pngToIco([bufs['256'], bufs['64'], bufs['48'], bufs['32'], bufs['24'], bufs['16']]);
    fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico);
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
