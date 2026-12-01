const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.commandLine.appendSwitch('force-device-scale-factor', '1');

async function renderSvgToPng(svg, size) {
  const win = new BrowserWindow({
    width: size,
    height: size,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true },
  });
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:${size}px;height:${size}px;overflow:hidden;background:transparent;}svg{display:block;width:${size}px;height:${size}px;}</style></head><body>${svg}</body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
  const png = image.getSize().width === size
    ? image.toPNG()
    : image.resize({ width: size, height: size, quality: 'best' }).toPNG();
  win.destroy();
  return png;
}

app.whenReady().then(async () => {
  try {
    const assetsDir = path.join(__dirname, 'assets');
    const svg = fs.readFileSync(path.join(assetsDir, 'brand.svg'), 'utf8');
    const { default: pngToIco } = await import('png-to-ico');

    const [png1024, png512, png256, png128, png64, png48, png32, png24, png16] = await Promise.all([
      renderSvgToPng(svg, 1024),
      renderSvgToPng(svg, 512),
      renderSvgToPng(svg, 256),
      renderSvgToPng(svg, 128),
      renderSvgToPng(svg, 64),
      renderSvgToPng(svg, 48),
      renderSvgToPng(svg, 32),
      renderSvgToPng(svg, 24),
      renderSvgToPng(svg, 16),
    ]);

    fs.writeFileSync(path.join(assetsDir, 'suira-icon.png'), png1024);
    fs.writeFileSync(path.join(assetsDir, 'logo.png'), png512);
    fs.writeFileSync(path.join(assetsDir, 'icon.png'), png256);
    fs.writeFileSync(path.join(assetsDir, 'suira-icon-runtime.png'), png128);

    const ico = await pngToIco([png256, png64, png48, png32, png24, png16]);
    fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico);
    app.quit();
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
