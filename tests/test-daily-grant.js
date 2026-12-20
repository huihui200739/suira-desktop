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
