'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const license = require('../lib/license-service');
const { openLicenseSettingsStore, SqliteSuiraStore } = require('../lib/sqlite-store');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('accepts checkout links and rejects invalid keys and non-activation URLs', () => {
  assert.equal(license.normalizeLicenseKey(' suira-abc-def '), 'SUIRA-ABC-DEF');
  assert.equal(license.extractProtocolKey('sUiRa://ACTIVATE?key=%20suira-ab12%20#checkout'), 'SUIRA-AB12');
  assert.equal(license.extractProtocolKey(['app.exe', '--background', 'suira://activate?licenseKey=Buyer%3A42%40ABC']), 'Buyer:42@ABC');
  assert.equal(license.extractProtocolKey('suira://activate?buyerId=order_42'), 'order_42');
  for (const invalid of ['https://activate?key=valid', 'suira://other?key=valid', 'suira://activate?key=ab',
    'suira://activate?key=x%2fy', 'suira://activate?key=%ZZ', 'suira://activate?key=' + 'x'.repeat(129)]) {
    assert.equal(license.extractProtocolKey(invalid), '', invalid);
  }
});

test('activates, reports the seat limit, and unbinds using the native SQLite settings row', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-license-test-'));
  const sqlite = new DatabaseSync(path.join(profile, 'suira.db'));
  sqlite.exec(`CREATE TABLE kv_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO kv_meta VALUES ('revision', '7');
    CREATE TABLE kv_config(key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
    INSERT INTO kv_config VALUES ('settings', '{"theme":"dark","encryptContent":true}');`);
  const store = openLicenseSettingsStore(profile);
  t.after(() => {
    store.close();
    sqlite.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const key = 'SUIRA-ABCD-EFGH-IJKL';
  const seats = new Set(['already-on-another-computer']);
  const calls = [];
  const issuedAt = '2026-12-09T00:00:00.000Z';
  const portal = http.createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const payload = JSON.parse(Buffer.concat(body).toString());
    calls.push({ url: req.url, method: req.method, payload });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/deactivate') {
      seats.delete(payload.deviceHash);
      res.end(JSON.stringify({ ok: true, deactivated: true }));
    } else if (payload.licenseKey === 'SUIRA-BAD-TOKEN') {
      res.end(JSON.stringify({ activated: true, licenseToken: 'invalid' }));
    } else if (!seats.has(payload.deviceHash) && seats.size >= 2) {
      res.statusCode = 409;
      res.end(JSON.stringify({ activated: false, code: 'DEVICE_LIMIT_REACHED', maxDevices: 2, activeDevices: 2, message: '已达上限' }));
    } else {
      seats.add(payload.deviceHash);
      res.end(JSON.stringify({ activated: true, licenseKey: key, licenseToken: 'SL1.mock-token', maxDevices: 2,
        activeDevices: seats.size, issuedAt }));
    }
  });
  await new Promise(resolve => portal.listen(0, '127.0.0.1', resolve));
  const previousBase = process.env.SUIRA_LICENSE_API_BASE;
  const base = `http://127.0.0.1:${portal.address().port}`;
  process.env.SUIRA_LICENSE_API_BASE = base + '/';
  t.after(async () => {
    if (previousBase === undefined) delete process.env.SUIRA_LICENSE_API_BASE;
    else process.env.SUIRA_LICENSE_API_BASE = previousBase;
    await new Promise(resolve => portal.close(resolve));
  });

  assert.equal(license.buildBuyUrl('Buyer:42@ABC'), base + '/?key=Buyer%3A42%40ABC#checkout');
  assert.equal(license.buildBuyUrl('invalid key'), base + '/#checkout');
  const free = license.getStatus(store, key);
  assert.deepEqual(free, { activated: false, plan: 'free', licenseKey: '', maskedKey: '', deviceHash: free.deviceHash,
    deviceName: os.hostname(), maxDevices: 2, activeDevices: 0, issuedAt: '', buyUrl: base + '/#checkout', pendingKey: key });
  assert.match(free.deviceHash, /^[0-9a-f]{32}$/);
  assert.equal((await license.activate(store, 'invalid key')).code, 'INVALID_KEY');
  assert.equal(calls.length, 0);
  assert.equal((await license.activate(store, 'SUIRA-BAD-TOKEN')).code, 'NOT_ACTIVATED');
  assert.equal(store.getSettings().license, undefined);
  const activated = await license.activate(store, key.toLowerCase());
  assert.equal(activated.activated, true);
  assert.deepEqual(calls.at(-1), { url: '/api/activate', method: 'POST',
    payload: { licenseKey: key, deviceHash: free.deviceHash, deviceName: os.hostname() } });
  const readSettings = () => JSON.parse(sqlite.prepare("SELECT value_json FROM kv_config WHERE key='settings'").get().value_json);
  const record = { plan: 'pro', licenseKey: key, maskedKey: 'SUIRA-ABCD••••IJKL', licenseToken: 'SL1.mock-token',
    deviceHash: free.deviceHash, maxDevices: 2, activeDevices: 2, issuedAt };
  assert.deepEqual(readSettings(), { theme: 'dark', encryptContent: true, license: record });
  assert.equal(sqlite.prepare("SELECT value FROM kv_meta WHERE key='revision'").get().value, '8');
  assert.equal(license.getStatus(store).licenseKey, key);
  assert.equal(Object.hasOwn(license.getStatus(store), 'licenseToken'), false);

  const updateFromNative = sqlite.prepare("UPDATE kv_config SET value_json=json_set(value_json,'$.license.deviceHash',?) WHERE key='settings'");
  updateFromNative.run('different-device');
  assert.equal(license.getStatus(store).activated, false);
  updateFromNative.run('');
  assert.equal(license.getStatus(store).activated, true);
  seats.delete(free.deviceHash);
  seats.add('second-computer');
  assert.deepEqual(await license.activate(store, key), {
    ok: true, activated: false, code: 'DEVICE_LIMIT_REACHED', maxDevices: 2, activeDevices: 2, message: '已达上限'
  });
  assert.equal(readSettings().license.licenseToken, record.licenseToken);
  assert.deepEqual(await license.deactivate(store), { ok: true, deactivated: true, activated: false, plan: 'free' });
  assert.deepEqual(calls.at(-1), { url: '/api/deactivate', method: 'POST',
    payload: { licenseKey: key, deviceHash: free.deviceHash } });
  assert.deepEqual(readSettings(), { theme: 'dark', encryptContent: true, license: null });
  assert.equal(license.getStatus(store).activated, false);
});

test('both surfaces use the same modal and only their IPC roles can manage licenses', () => {
  const panel = source('src/quickpanel.html');
  const main = source('src/index.html');
  const modal = html => html.match(/<div id="license-backdrop"[\s\S]+?\n  <\/div>/)?.[0];
  assert.ok(modal(panel));
  assert.equal(modal(panel), modal(main));
  assert.match(panel, /<footer class="panel-foot">[\s\S]*id="hotkey-status-chip"[\s\S]*id="quick-license-btn"[^>]*>未激活<\/button>\s*<\/footer>/);
  assert.match(source('src/quickpanel.css'), /\.quick-license-chip\s*\{[^}]*margin-inline-start:\s*auto/);
  assert.ok(panel.includes('href="license-modal.css"') && panel.includes('src="license-modal.js"'));
  assert.match(source('src/quickpanel.js'), /if \(\$\('#license-backdrop'\)\?\.hidden === false\) return/);
  assert.match(source('src/license-modal.js'), /api\.onUpdated\?\.\(/);
  const preload = source('preload.js');
  const host = source('main.js');
  const native = source('native/src/host_ipc.cpp');
  const roles = source('lib/window-ipc.js');
  for (const channel of ['status', 'activate', 'deactivate', 'open-buy']) {
    assert.ok(preload.includes(`ipcRenderer.invoke('license:${channel}'`));
    assert.ok(host.includes(`windowIpc.handle('license:${channel}'`));
    assert.ok(native.includes(`{"license:${channel}", mainRole | panelRole,`));
  }
  assert.ok(roles.includes("grant(['main', 'panel'], 'license:status license:activate license:deactivate license:open-buy')"));
  assert.ok(host.includes('licenseService.extractProtocolKey(process.argv)') && host.includes('licenseService.extractProtocolKey(args)'));
  assert.ok(host.includes("app.setAsDefaultProtocolClient('suira')"));
  assert.ok(host.includes("webContents.send('license:updated'") && preload.includes("subscribe('license:updated'"));
});

test('migrates a legacy library when SQLite already contains the license', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-license-migration-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const store = openLicenseSettingsStore(profile);
  const saved = { plan: 'pro', licenseKey: 'SUIRA-MIGRATION-TEST', licenseToken: 'SL1.mock-token' };
  try { store.updateSettings({ license: saved }); }
  finally { store.close(); }
  fs.writeFileSync(path.join(profile, 'suira-data.json'), JSON.stringify({
    settings: { theme: 'dark', encryptContent: false },
    items: [{ id: 'legacy-item', kind: 'text', title: 'Test', text: '旧记录' }]
  }));
  const migrated = new SqliteSuiraStore(profile);
  try {
    assert.equal(migrated.getItem('legacy-item').text, '旧记录');
    assert.equal(migrated.getSettings().theme, 'dark');
    assert.deepEqual(migrated.getSettings().license, saved);
  } finally {
    await migrated.dispose();
  }
});
