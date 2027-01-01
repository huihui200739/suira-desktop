'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const license = require('../lib/license-service');
const { openLicenseSettingsStore, SqliteSuiraStore } = require('../lib/sqlite-store');
const { issueOfflineLicenseToken } = require('../tools/issue-offline-license');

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
  const expectedTrials = Object.fromEntries(
    Object.entries(license.PRO_FEATURES).map(([id, { label, limit }]) => [id, { featureId: id, label, used: 0, limit, remaining: limit }])
  );
  assert.deepEqual(free, { activated: false, plan: 'free', licenseKey: '', maskedKey: '', deviceHash: free.deviceHash,
    deviceName: os.hostname(), maxDevices: 2, activeDevices: 0, issuedAt: '', buyUrl: base + '/#checkout', pendingKey: key,
    trials: expectedTrials });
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

test('Electron surfaces use the same modal and only their IPC roles can manage licenses', () => {
  const panel = source('src/quickpanel.html');
  const main = source('src/index.html');
  const modal = html => html.match(/<div id="license-backdrop"[\s\S]+?\n  <\/div>/)?.[0];
  assert.ok(modal(panel));
  assert.equal(modal(panel), modal(main));
  assert.match(panel, /<footer class="panel-foot">[\s\S]*id="hotkey-status-chip"[\s\S]*id="quick-license-btn"[^>]*>免费版 · 升级 Pro<\/button>\s*<\/div>\s*<\/footer>/);
  assert.match(source('src/quickpanel.css'), /\.quick-license-chip\s*\{[^}]*margin-inline-start:\s*auto/);
  assert.ok(panel.includes('href="license-modal.css"') && panel.includes('src="license-modal.js"'));
  assert.match(source('src/quickpanel.js'), /if \(\$\('#license-backdrop'\)\?\.hidden === false\) return/);
  assert.match(source('src/license-modal.js'), /api\.onUpdated\?\.\(/);
  assert.match(source('src/license-modal.js'), /再次点击确认解绑本机/);
  assert.match(source('src/license-modal.js'), /license-trials-list/);
  assert.match(source('preload.js'), /verify: \(\) => ipcRenderer\.invoke\('license:status', \{ verify: true \}\)/);
  assert.match(source('main.js'), /options\?\.verify === true \? licenseService\.verify\(store\)/);
  const preload = source('preload.js');
  const host = source('main.js');
  const roles = source('lib/window-ipc.js');
  for (const channel of ['status', 'consume-trial', 'activate', 'deactivate', 'open-buy']) {
    assert.ok(preload.includes(`ipcRenderer.invoke('license:${channel}'`));
    assert.ok(host.includes(`windowIpc.handle('license:${channel}'`));
  }
  assert.ok(roles.includes("grant(['main', 'panel'], 'license:status license:activate license:deactivate license:open-buy license:consume-trial')"));
  assert.ok(roles.includes("grant(['main', 'panel', 'settings', 'overlay', 'editor', 'ocrWindow'], 'license:prompt-pro')"));
  assert.ok(preload.includes("promptPro: reason => ipcRenderer.invoke('license:prompt-pro', reason)"));
  assert.ok(host.includes('checkCaptureProExportGate') && host.includes("windowIpc.handle('license:prompt-pro'"));
  assert.ok(host.includes('proPreviewOnly = true'));
  assert.ok(source('src/overlay.js').includes('openProExportGate') && source('src/overlay.js').includes('stripPreviewOnlyProFeatures'));
  assert.ok(source('src/ocr-window.js').includes('res.proPreviewOnly') && source('src/quickpanel.js').includes('res.proPreviewOnly'));
  assert.ok(host.includes('licenseService.extractProtocolKey(process.argv)') && host.includes('licenseService.extractProtocolKey(args)'));
  assert.ok(host.includes("app.setAsDefaultProtocolClient('suira')"));
  assert.ok(host.includes("webContents.send('license:updated'") && preload.includes("subscribe('license:updated'"));
});

test('only a normal launch can register the Windows license protocol', () => {
  const host = fs.readFileSync(path.resolve(__dirname, '../main.js'), 'utf8');
  const source = host.match(/function registerLicenseProtocol\(\) \{[\s\S]*?\n\}/)[0];
  for (const [packaged, isolated, diag, preview, wrapper, expected] of [
    [true,false,false,false,false,1], [true,true,false,false,false,0],
    [true,false,true,false,false,0], [false,false,false,true,false,0],
    [false,false,false,false,true,0], [false,false,false,false,false,1]
  ]) {
    const calls = [], main = {};
    const app = {isPackaged:packaged, commandLine:{hasSwitch:name=>name==='user-data-dir' && isolated},
      setAsDefaultProtocolClient:(...args)=>calls.push(args)};
    require('node:vm').runInNewContext(source+';registerLicenseProtocol()', {
      app, path, require:{main}, module:wrapper?{}:main, IS_PREVIEW_MODE:preview,
      __dirname, __filename, process:{defaultApp:true, argv:['electron', __dirname, diag?'--diag':'']}
    });
    assert.equal(calls.length,expected);
    if (expected) assert.equal(calls[0][0],'suira');
  }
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

test('daily allowances persist across reopen, activation unlocks without losing free counts', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-pro-trials-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const store = new SqliteSuiraStore(profile);
  const featureIds = Object.keys(license.PRO_FEATURES);
  const limits = { voice: 5, writing: 5 };
  assert.deepEqual(featureIds, Object.keys(limits));

  try {
    // Unknown / free features are never blocked.
    assert.deepEqual(await license.consumeTrial(store, 'capture'), { allowed: true, pro: false, featureId: 'capture' });

    await store.updateSettings({ proTrials: { 'lan-transfer': 3, 'long-capture': 3, 'translate-voice': 3 } });
    for (const id of ['stepshot', 'lan-transfer', 'keymap-pro', 'snippets-snap', 'context-capsule', 'long-capture', 'recorder', 'translate', 'translate-voice', 'stepshot-recorder']) {
      for (let n = 0; n < 12; n++) assert.equal((await license.consumeTrial(store, id)).allowed, true);
    }
    for (const id of featureIds) {
      const limit = limits[id];
      const check = await license.consumeTrial(store, id, { checkOnly: true });
      assert.equal(check.remaining, limit);
      assert.equal(license.getTrialSummary(store)[id].used, 0);
      for (let i = 1; i <= limit; i++) {
        const res = await license.consumeTrial(store, id);
        assert.equal(res.allowed, true, `${id} trial ${i}`);
        assert.equal(res.trial, true);
        assert.equal(res.used, i);
        assert.equal(res.remaining, limit - i);
      }
      const blocked = await license.consumeTrial(store, id);
      assert.equal(blocked.allowed, false, `${id} over quota`);
      assert.equal(blocked.exhausted, true);
      assert.equal(blocked.code, 'PRO_TRIAL_EXHAUSTED');
      assert.equal(blocked.used, limit);
      assert.match(blocked.message, /明天零点恢复/);
      assert.equal(blocked.remaining, 0);
    }
  } finally {
    await store.dispose();
  }

  // Reopen SQLite from disk: exhausted counts persist, Pro unlocks immediately, deactivation restores counts.
  const reopened = new SqliteSuiraStore(profile);
  try {
    const stillBlocked = await license.consumeTrial(reopened, 'voice');
    assert.equal(stillBlocked.allowed, false);
    for (const id of ['writing', 'voice']) assert.equal((await license.consumeTrial(reopened, id)).allowed, false);
    assert.equal(stillBlocked.code, 'PRO_TRIAL_EXHAUSTED');

    await reopened.updateSettings({
      license: { plan: 'pro', licenseKey: 'SUIRA-TEST-PRO1-9999', licenseToken: 'SL1.valid-token', deviceHash: '' }
    });
    const unlocked = await license.consumeTrial(reopened, 'voice');
    assert.equal(unlocked.allowed, true);
    assert.equal(unlocked.pro, true);
    assert.equal(unlocked.remaining, null);
    for (const id of ['writing', 'voice']) assert.equal((await license.consumeTrial(reopened, id)).remaining, null);

    await reopened.updateSettings({ license: null });
    const reblocked = await license.consumeTrial(reopened, 'voice');
    assert.equal(reblocked.allowed, false);
    for (const id of ['writing', 'voice']) assert.equal((await license.consumeTrial(reopened, id)).allowed, false);
    assert.equal(reblocked.code, 'PRO_TRIAL_EXHAUSTED');
    const tomorrow = new Date();
    tomorrow.setHours(24, 0, 0, 0);
    const reset = license.getStatus(reopened, '', { now: tomorrow.getTime() });
    for (const [id, value] of Object.entries(reset.trials)) assert.equal(value.remaining, limits[id]);
  } finally {
    await reopened.dispose();
  }
});

test('StepShot remains free across cancellation and repeated outputs', async t => {
  const { registerStepShotIpc } = require('../lib/stepshot-ipc');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-steps-quota-'));
  const store = new SqliteSuiraStore(profile);
  const handles = new Map();
  let cancel = true;
  const ipc = registerStepShotIpc({
    app: { getPath: () => profile },
    windowIpc: { handle: (id, fn) => handles.set(id, fn) },
    dialog: { showSaveDialog: async () => cancel ? { canceled: true } : { filePath: path.join(profile, 'result.md') } },
    shell: { showItemInFolder() {} },
  });
  t.after(async () => {
    ipc.cleanup();
    await store.dispose();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const invoke = name => handles.get('stepshot:' + name)({ sender: {} });
  invoke('state');
  assert.equal((await invoke('copy-long-image')).ok, false);
  ipc.getSession().steps.push({ annotatedPng: Buffer.from('fixture') });
  assert.equal((await invoke('export-long-image')).canceled, true);
  assert.equal(license.getTrialSummary(store).stepshot, undefined);
  cancel = false;
  assert.ok((await invoke('export-markdown')).ok);
  assert.ok((await invoke('open-in-markdown')).ok);
  const pair = await Promise.all([invoke('export-markdown'), invoke('open-in-markdown')]);
  assert.equal(pair.filter(res => res.ok).length, 1);
  for (let i = 0; i < 5; i++) assert.equal((await invoke('export-markdown')).ok, true);
  assert.equal(license.getTrialSummary(store).voice.used, 0);
  assert.equal(license.getTrialSummary(store).writing.used, 0);
});

test('manual verification never downgrades a valid offline SL1 credential', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-license-verify-'));
  const store = new SqliteSuiraStore(profile);
  const previousBase = process.env.SUIRA_LICENSE_API_BASE;
  const requests = [];
  const portal = http.createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    requests.push({ url: req.url, payload: JSON.parse(Buffer.concat(body).toString()) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, allowed: true, verified: true }));
  });
  await new Promise(resolve => portal.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (previousBase === undefined) delete process.env.SUIRA_LICENSE_API_BASE;
    else process.env.SUIRA_LICENSE_API_BASE = previousBase;
    await new Promise(resolve => portal.close(resolve));
    await store.dispose();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await store.updateSettings({ license: {
    plan: 'pro', licenseKey: 'SUIRA-OFFLINE-TEST', maskedKey: 'SUIRA-OFF••••TEST',
    licenseToken: 'SL1.offline-token', deviceHash: '', maxDevices: 2, activeDevices: 1
  } });
  process.env.SUIRA_LICENSE_API_BASE = 'http://127.0.0.1:1';
  const verified = await license.verify(store);
  assert.equal(verified.activated, true);
  assert.equal(verified.offline, true);
  assert.equal(store.getSettings().license.licenseToken, 'SL1.offline-token');

  process.env.SUIRA_LICENSE_API_BASE = `http://127.0.0.1:${portal.address().port}`;
  const online = await license.verify(store);
  assert.equal(online.activated, true);
  assert.equal(online.verified, true);
  assert.deepEqual(requests, [{ url: '/api/consult', payload: {
    externalBuyerId: 'SUIRA-OFFLINE-TEST', createLinkIfNeeded: false,
    deviceHash: online.deviceHash, deviceName: os.hostname()
  } }]);
  assert.equal(store.getSettings().license.licenseToken, 'SL1.offline-token');
});

test('activates, verifies, and rejects Ed25519 offline licenses completely without network', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-offline-license-'));
  const store = new SqliteSuiraStore(profile);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const prevPub = process.env.SUIRA_OFFLINE_LICENSE_PUBLIC_KEY;
  const prevBase = process.env.SUIRA_LICENSE_API_BASE;
  process.env.SUIRA_OFFLINE_LICENSE_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
  process.env.SUIRA_LICENSE_API_BASE = 'http://127.0.0.1:1';
  t.after(async () => {
    if (prevPub === undefined) delete process.env.SUIRA_OFFLINE_LICENSE_PUBLIC_KEY;
    else process.env.SUIRA_OFFLINE_LICENSE_PUBLIC_KEY = prevPub;
    if (prevBase === undefined) delete process.env.SUIRA_LICENSE_API_BASE;
    else process.env.SUIRA_LICENSE_API_BASE = prevBase;
    await store.dispose();
    fs.rmSync(profile, { recursive: true, force: true });
  });

  const deviceHash = license.getStatus(store).deviceHash;

  // Issuing without device binding and without explicit unbound flag must throw.
  assert.throws(() => issueOfflineLicenseToken({ privateKey, key: 'SUIRA-GIFT-NO-BIND' }), /必须绑定设备/);

  // 2-device bound token strictly enforces the 2 bound devices and rejects any 3rd device.
  const secondDevice = '1'.repeat(32);
  const thirdDevice = '2'.repeat(32);
  const twoDevice = issueOfflineLicenseToken({
    privateKey,
    key: 'SUIRA-GIFT-TWO-SEAT',
    deviceHashes: [deviceHash, secondDevice]
  });
  assert.equal(license.verifyOfflineLicenseToken(twoDevice.token, deviceHash).valid, true);
  assert.equal(license.verifyOfflineLicenseToken(twoDevice.token, secondDevice).valid, true);
  assert.equal(license.verifyOfflineLicenseToken(twoDevice.token, secondDevice).maxDevices, 2);
  assert.equal(license.verifyOfflineLicenseToken(twoDevice.token, thirdDevice).code, 'DEVICE_MISMATCH');

  // Single-device bound token reports maxDevices === 1.
  const { token } = issueOfflineLicenseToken({
    privateKey,
    key: 'SUIRA-GIFT-TEST-0001',
    deviceHash,
    note: 'friend-a'
  });
  assert.equal(license.extractProtocolKey(`suira://activate?key=${encodeURIComponent(token)}`), token);

  // Tampered signature must be rejected without touching SQLite.
  const tampered = `${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`;
  const badSig = await license.activate(store, tampered);
  assert.equal(badSig.activated, false);
  assert.equal(badSig.code, 'INVALID_OFFLINE_SIGNATURE');
  assert.equal(license.getStatus(store).activated, false);

  // Device mismatch and expiration must be enforced.
  const wrongDevice = issueOfflineLicenseToken({
    privateKey,
    key: 'SUIRA-GIFT-TEST-0002',
    deviceHash: '0'.repeat(32)
  }).token;
  assert.equal((await license.activate(store, wrongDevice)).code, 'DEVICE_MISMATCH');

  const expired = issueOfflineLicenseToken({
    privateKey,
    key: 'SUIRA-GIFT-TEST-0003',
    deviceHash,
    issuedAt: '2019-01-01T00:00:00Z',
    expiresAt: '2020-01-01T00:00:00Z'
  }).token;
  assert.equal((await license.activate(store, expired)).code, 'OFFLINE_LICENSE_EXPIRED');

  // Copy-pasted device-bound token with whitespace activates offline and passes local verify.
  const wrapped = `  ${token.slice(0, 40)}\n  ${token.slice(40)}  `;
  const activated = await license.activate(store, wrapped);
  assert.equal(activated.activated, true);
  assert.equal(activated.offline, true);
  assert.equal(activated.maxDevices, 1);
  assert.equal(activated.offlineUnbound, false);
  assert.equal(activated.licenseKey, 'SUIRA-GIFT-TEST-0001');
  assert.equal(license.getStatus(store).activated, true);
  assert.equal(license.getStatus(store).maxDevices, 1);

  const verified = await license.verify(store);
  assert.equal(verified.activated, true);
  assert.equal(verified.verified, true);
  assert.equal(verified.offline, true);

  // Explicit unbound gift token sets maxDevices: 0 and offlineUnbound: true truthfully.
  const unboundToken = issueOfflineLicenseToken({
    privateKey,
    key: 'SUIRA-GIFT-UNBOUND1',
    unbound: true
  }).token;
  const unboundRes = await license.activate(store, unboundToken);
  assert.equal(unboundRes.activated, true);
  assert.equal(unboundRes.maxDevices, 0);
  assert.equal(unboundRes.offlineUnbound, true);
  assert.equal(license.getStatus(store).maxDevices, 0);
  assert.equal(license.getStatus(store).offlineUnbound, true);

  // Forged SO1 token written directly to SQLite must fail signature verification.
  await store.updateSettings({
    license: { plan: 'pro', licenseKey: 'SUIRA-GIFT-TEST-0001', licenseToken: tampered, deviceHash }
  });
  assert.equal(license.getStatus(store).activated, false);

  // Timed offline token resists system clock rollback (both before issuedAt and after expiry).
  const tIssue = Date.parse('2026-12-01T00:00:00Z');
  const tActive = Date.parse('2026-12-10T00:00:00Z');
  const tExpire = Date.parse('2026-12-20T00:00:00Z');
  const tAfterExpire = Date.parse('2026-12-21T00:00:00Z');
  const timedToken = issueOfflineLicenseToken({
    privateKey,
    key: 'SUIRA-GIFT-TIMED001',
    deviceHash,
    issuedAt: new Date(tIssue).toISOString(),
    expiresAt: new Date(tExpire).toISOString()
  }).token;
  const rolledBeforeIssue = await license.activate(store, timedToken, { now: tIssue - 3600_000 });
  assert.equal(rolledBeforeIssue.activated, false);
  assert.equal(rolledBeforeIssue.code, 'CLOCK_ROLLBACK_DETECTED');

  const activeTimed = await license.activate(store, timedToken, { now: tActive });
  assert.equal(activeTimed.activated, true);

  // Ordinary status refresh past expiry must persist the clock floor synchronously before exit/restart,
  // and must keep SqliteSuiraStore's cached revision in sync so subsequent saves succeed.
  await store.updateSettings({ encryptContent: false });
  const statusAfterExpire = license.getStatus(store, '', { now: tAfterExpire });
  assert.equal(statusAfterExpire.activated, false);
  const savedItem = await store.addItem({ kind: 'text', title: 'After clock floor', text: 'still saves cleanly' });
  await store.save();
  assert.equal(savedItem.text, 'still saves cleanly');

  // Simulate full app exit and restart, then roll clock back between tActive and tExpire: must remain inactive.
  const reopened = new SqliteSuiraStore(profile);
  try {
    assert.equal(reopened.getItem(savedItem.id)?.text, 'still saves cleanly');
    const rolledBetween = tActive + 24 * 3600_000;
    assert.equal(license.getStatus(reopened, '', { now: rolledBetween }).activated, false);
    const rolledBackVerify = await license.verify(reopened, { now: rolledBetween });
    assert.equal(rolledBackVerify.activated, false);
    assert.equal(rolledBackVerify.code, 'CLOCK_ROLLBACK_DETECTED');
    await license.deactivate(reopened, { now: rolledBetween });
    const rolledBackReactivate = await license.activate(reopened, timedToken, { now: rolledBetween });
    assert.equal(rolledBackReactivate.activated, false);
    assert.equal(rolledBackReactivate.code, 'CLOCK_ROLLBACK_DETECTED');
  } finally {
    await reopened.dispose();
  }

  // Restore valid permanent offline token and confirm local deactivate succeeds without network.
  await license.activate(store, token);
  const deactivated = await license.deactivate(store);
  assert.deepEqual(deactivated, { ok: true, deactivated: true, activated: false, plan: 'free' });
  assert.equal(license.getStatus(store).activated, false);
});

test('fails over across configured portal endpoints when primary endpoints fail or return non-JSON', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-portal-failover-'));
  const store = new SqliteSuiraStore(profile);
  const badGateway = http.createServer((_req, res) => {
    res.statusCode = 502;
    res.setHeader('content-type', 'text/html');
    res.end('<html>502 Bad Gateway</html>');
  });
  const healthyPortal = http.createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const payload = JSON.parse(Buffer.concat(body).toString());
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      ok: true,
      activated: true,
      licenseKey: payload.licenseKey,
      licenseToken: 'SL1.failover-token',
      maxDevices: 2,
      activeDevices: 1,
      issuedAt: '2026-12-16T08:50:00.000Z'
    }));
  });
  await new Promise(resolve => badGateway.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => healthyPortal.listen(0, '127.0.0.1', resolve));
  const prevBase = process.env.SUIRA_LICENSE_API_BASE;
  const prevBases = process.env.SUIRA_LICENSE_API_BASES;
  delete process.env.SUIRA_LICENSE_API_BASE;
  process.env.SUIRA_LICENSE_API_BASES = [
    'http://127.0.0.1:1',
    `http://127.0.0.1:${badGateway.address().port}`,
    `http://127.0.0.1:${healthyPortal.address().port}`
  ].join(',');
  t.after(async () => {
    if (prevBase === undefined) delete process.env.SUIRA_LICENSE_API_BASE;
    else process.env.SUIRA_LICENSE_API_BASE = prevBase;
    if (prevBases === undefined) delete process.env.SUIRA_LICENSE_API_BASES;
    else process.env.SUIRA_LICENSE_API_BASES = prevBases;
    await new Promise(resolve => badGateway.close(resolve));
    await new Promise(resolve => healthyPortal.close(resolve));
    await store.dispose();
    fs.rmSync(profile, { recursive: true, force: true });
  });

  assert.equal(license.portalBases().length, 3);
  const res = await license.activate(store, 'SUIRA-FAILOVER-0001');
  assert.equal(res.activated, true);
  assert.equal(res.licenseKey, 'SUIRA-FAILOVER-0001');
  assert.equal(license.getStatus(store).activated, true);
});

test('automation Pro gates enforce 2 free recipes, 5 free snippets, Pro local scripts and capture workflow', async () => {
  assert.deepEqual(license.FREE_AUTOMATION_LIMITS, { recipes: 2, snippets: 5 });

  const { registerSnippetIpc } = require('../lib/snippet-ipc');
  const handlers = new Map();
  const fakeStore = { data: { snippets: [] }, async save() {} };
  let proFlag = false;
  registerSnippetIpc({
    windowIpc: { handle: (ch, fn) => handlers.set(ch, fn) },
    store: fakeStore,
    snippetExpander: { sync: async () => {} },
    readClipboardText: async () => '',
    writeClipboardText: async () => {},
    isPro: () => proFlag
  });
  const saveSnippet = handlers.get('snippets:save');
  for (let i = 1; i <= 5; i++) {
    const okRes = await saveSnippet(null, { trigger: `;t${i}`, body: `body ${i}` });
    assert.equal(okRes.ok, true, `free user should create snippet #${i}`);
  }
  const sixthBlocked = await saveSnippet(null, { trigger: ';t6', body: 'body 6' });
  assert.equal(sixthBlocked.ok, false);
  assert.equal(sixthBlocked.proRequired, true);
  assert.equal(sixthBlocked.limit, 5);

  const editExisting = await saveSnippet(null, { id: fakeStore.data.snippets[0].id, trigger: ';t5', body: 'updated' });
  assert.equal(editExisting.ok, true, 'free user can still edit existing snippet');

  proFlag = true;
  const sixthPro = await saveSnippet(null, { trigger: ';t6', body: 'body 6' });
  assert.equal(sixthPro.ok, true, 'Pro user can create unlimited snippets');

  const { createCaptureWorkflow } = require('../lib/capture-workflow');
  const wfCalls = [];
  const wfStore = { getSettings: () => ({ captureWorkflow: 'archive' }), getItem: () => ({ id: 'x' }) };
  const freeWf = createCaptureWorkflow({
    store: wfStore, broadcast() {}, report() {}, isPro: () => false,
    actions: { async execute(_id, act) { wfCalls.push(act); return { ok: true, output: { id: 'y' } }; } }
  });
  await freeWf.enqueue('x');
  assert.deepEqual(wfCalls, [], 'free user captureWorkflow enqueue must not execute');

  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(mainSource.includes('FREE_AUTOMATION_LIMITS.recipes'), 'main.js must enforce free custom recipe limit');
  assert.ok(mainSource.includes('运行自定义本地脚本属于随序 Pro 权益'), 'main.js must gate local scripts behind Pro');
  assert.ok(mainSource.includes('截图后后台自动整理与翻译归档属于随序 Pro 权益'), 'main.js must gate captureWorkflow setting behind Pro');
});
