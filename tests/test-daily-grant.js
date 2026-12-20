'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { attachDailyGrant } = require('../lib/daily-grant');
const license = require('../lib/license-service');

test('signed daily allowance is bound to device, installation and server day, not client time', async t => {
  const { default: worker, DailyGrant } = await import('../pay-portal/worker.js');
  const keys = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' }
  });
  const entries = new Map();
  const env = { DAILY_SIGNING_KEY: keys.privateKey, DAILY_GRANTS: {
    idFromName: n => n,
    get(id) {
      const data = entries.get(id) || new Map();
      entries.set(id, data);
      const grant = new DailyGrant({
        storage: { get: k => data.get(k), put: (k,v) => data.set(k,v), setAlarm() {} },
        blockConcurrencyWhile: f => f()
      });
      return { fetch: (url, init) => grant.fetch(new Request(url, init)) };
    }
  } };
  const clock = Date.now;
  t.after(() => { Date.now = clock; });
  let server = Date.UTC(2026, 11, 19, 15, 59), client = server, calls = 0, offline = false;
  Date.now = () => client;
  const request = async (url, options) => {
    calls++;
    assert.deepEqual(Object.keys(JSON.parse(options.body)), ['subject', 'installation']);
    if (offline) throw Error('offline');
    Date.now = () => server;
    try { return await worker.fetch(new Request(url, options), env); }
    finally { Date.now = () => client; }
  };
  function fixture(settings = {}) {
    const store = {
      getSettings: () => settings,
      mutateLicenseSettings: f => f(settings, patch => Object.assign(settings, patch))
    };
    const grants = attachDailyGrant(store, {
      publicKey: keys.publicKey, base: 'https://test.invalid', request, device: 'test',
      isPro: s => license.isActivated(s.license, s)
    });
    t.after(() => grants.stop());
    return { store, grants, settings };
  }
  const { store, settings, grants } = fixture();
  await Promise.all([grants.refresh(), grants.refresh()]);
  assert.equal(calls, 1);
  for (let i = 0; i < 10; i++) assert.ok((await license.consumeTrial(store, 'voice')).allowed);
  client += 86400000;
  assert.equal((await license.consumeTrial(store, 'voice')).allowed, false);
  client -= 172800000;
  assert.equal((await license.consumeTrial(store, 'voice')).allowed, false);
  await grants.refresh(true);
  assert.equal(license.getTrialSummary(store).voice.remaining, 0);
  const replacement = fixture();
  assert.equal((await license.consumeTrial(replacement.store, 'voice')).code, 'GRANT_REQUIRED');
  offline = true;
  const reopen = fixture(structuredClone(settings));
  assert.equal((await license.consumeTrial(reopen.store, 'writing')).remaining, 9);
  const tampered = fixture(structuredClone(settings));
  tampered.settings.proTrials.receipt.time += 86400000;
  assert.equal((await license.consumeTrial(tampered.store, 'voice')).allowed, false);
  offline = false;
  server += 61000;
  await grants.refresh(true);
  assert.equal((await license.consumeTrial(store, 'voice')).remaining, 9);
  // A clean install can request a grant immediately (before the startup timer),
  // reopening the same database must not reset consumption, even when offline.
  const fs = require('node:fs');
  const profile = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'suira-grant-'));
  const { openLicenseSettingsStore } = require('../lib/sqlite-store');
  let db, active;
  function reopenDb() {
    active?.stop();
    db?.close();
    db = openLicenseSettingsStore(profile);
    active = attachDailyGrant(db, {
      publicKey: keys.publicKey, base: 'https://test.invalid', request, device: 'sqlite-fixture',
      isPro: s => license.isActivated(s.license, s)
    });
    active.start();
  }
  t.after(() => {
    active?.stop();
    db?.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  reopenDb();
  const results = await Promise.all(Array.from({ length: 12 }, () => license.consumeTrial(db, 'voice')));
  assert.equal(results.filter(result => result.allowed).length, 10);
  offline = true;
  reopenDb();
  assert.equal((await license.consumeTrial(db, 'voice')).allowed, false);
  assert.equal((await license.consumeTrial(db, 'writing')).remaining, 9);
  active.stop();
  offline = false;
  const pro = fixture({ license: { plan: 'pro', licenseKey: 'SUIRA-TEST-PRO1-9999', licenseToken: 'SL1.valid-token' } });
  const prev = calls;
  await pro.grants.refresh(true);
  assert.equal((await license.consumeTrial(pro.store, 'voice')).remaining, null);
  assert.equal(calls, prev);
});

test('standalone date rollback after crossing midnight does not refill the same budget', async t => {
  const settings = {}, orig = Date.now;
  const store = { getSettings: () => settings, updateSettings: p => Object.assign(settings, p) };
  t.after(() => { Date.now = orig; });
  Date.now = () => new Date(2026,11,20,13).getTime();
  await license.consumeTrial(store, 'writing');
  Date.now = () => new Date(2026,11,19,13).getTime();
  assert.equal((await license.consumeTrial(store, 'writing')).remaining, 8);
});

test('offline first launch is finite across restarts, then reconciles without doubling either allowance', async t => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { format: 'pem', type: 'spki' }
  });
  const original = Date.now;
  let now = original(), online = false, duplicate = false;
  Date.now = () => now;
  t.after(() => { Date.now = original; });
  const config = {}, calls = [];
  const store = {
    getSettings: () => config,
    mutateLicenseSettings: fn => fn(config, patch => Object.assign(config, patch))
  };
  function start() {
    const grant = attachDailyGrant(store, {
      publicKey, device: 'trial', bases: ['https://first.invalid', 'https://second.invalid'],
      isPro: () => false,
      request: async (url, options) => {
        calls.push(url);
        if (duplicate) return { status: 409 };
        if (!online || url.startsWith('https://first.')) throw Error('network');
        const { subject, installation } = JSON.parse(options.body);
        const message = ['suira-daily-v1', subject, installation, now].join(':');
        const signature = require('node:crypto').sign(null, Buffer.from(message), privateKey).toString('base64');
        return { ok: true, status: 200, json: async () => ({ time: now, signature }) };
      }
    });
    t.after(() => grant.stop());
    return grant;
  }
  const g = start();
  assert.equal((await license.consumeTrial(store, 'voice', { checkOnly: true })).remaining, 10);
  assert.equal(license.getStatus(store).quotaMode, 'starter');
  assert.equal((await license.consumeTrial(store, 'voice')).remaining, 9);
  g.stop();
  const second = start();
  for (let i = 0; i < 10; i++) assert.ok((await license.consumeTrial(store, 'writing')).allowed);
  assert.equal((await license.consumeTrial(store, 'writing')).allowed, false);
  now += 86400001;
  await second.refresh(true);
  assert.equal((await license.consumeTrial(store, 'voice')).allowed, false);
  const saved = structuredClone(config.proTrials);
  online = true;
  await second.refresh(true);
  assert.ok(calls.at(-1).startsWith('https://second.'));
  assert.equal(license.getStatus(store).quotaMode, 'signed');
  assert.equal(license.getTrialSummary(store).voice.remaining, 9);
  assert.equal(license.getTrialSummary(store).writing.remaining, 0);
  now += 86400000;
  await second.refresh(true);
  assert.equal(license.getTrialSummary(store).voice.remaining, 10);
  assert.equal(license.getTrialSummary(store).writing.remaining, 10);
  config.proTrials = saved;
  now = saved.starterAt + 1;
  duplicate = true;
  const n = calls.length;
  await second.refresh(true);
  assert.equal(calls.length, n + 1);
  assert.equal((await license.consumeTrial(store, 'voice')).allowed, false);
  duplicate = online = false;
  await second.refresh(true);
  assert.equal((await license.consumeTrial(store, 'voice')).allowed, false);
});

test('checkout fails over using only a public probe without sending the key', async t => {
  const old = process.env.SUIRA_LICENSE_API_BASES;
  const single = process.env.SUIRA_LICENSE_API_BASE;
  t.after(() => {
    if (single == null) delete process.env.SUIRA_LICENSE_API_BASE;
    else process.env.SUIRA_LICENSE_API_BASE = single;
    if (old == null) delete process.env.SUIRA_LICENSE_API_BASES;
    else process.env.SUIRA_LICENSE_API_BASES = old;
  });
  delete process.env.SUIRA_LICENSE_API_BASE;
  delete process.env.SUIRA_LICENSE_API_BASES;
  const visits = [];
  const result = await license.reachableBuyUrl('demo123', async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    visits.push(url);
    if (visits.length === 1) throw Error('unreachable');
    return Response.json({ ok: true });
  });
  assert.equal(visits.length, 2);
  assert.equal(visits[0], 'https://suira.me/api/health');
  assert.ok(visits.every(url => url.endsWith('/api/health')));
  assert.equal(result, new URL(visits[1]).origin + '/?key=demo123#checkout');
});
