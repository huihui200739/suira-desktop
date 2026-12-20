'use strict';
const { randomUUID, verify, createPublicKey, createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const DAY = 86400000;
const grants = new WeakMap();

function serverDay(ms) {
  const d = new Date(ms + 8 * 3600000);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

// One grant per device per Beijing calendar day. Keep receipts in the same
// SQLite settings transaction as the counters. No content or feature names.
function attachDailyGrant(store, { publicKey, base, bases = [base], device, isPro, onUpdate = () => {},
  request = fetch, monotonic = () => performance.now() }) {
  if (!publicKey) return;
  const key = createPublicKey(publicKey.replace(/\\n/g, '\n'));
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Invalid daily grant key');
  const subject = createHash('sha256').update('suira-daily-v1:' + device).digest('hex');
  const settings = () => store.getLicenseSettings?.() ?? store.getSettings();
  let flight, next = 0, timer, stopped = false, controller, cached, failure = '';
  function readDay(trials) {
    if (trials?.denied) return 0;
    const receipt = trials?.receipt;
    if (!receipt || !Number.isSafeInteger(receipt.time) || typeof receipt.signature !== 'string'
        || receipt.signature.length !== 88 || !/^[a-f0-9-]{36}$/.test(trials.installation)) return 0;
    const payload = 'suira-daily-v1:' + subject + ':' + trials.installation + ':' + receipt.time;
    if (cached?.payload !== payload || cached?.signature !== receipt.signature) {
      if (!verify(null, Buffer.from(payload), key, Buffer.from(receipt.signature, 'base64'))) return 0;
      cached = { payload, signature: receipt.signature };
    }
    return serverDay(receipt.time);
  }
  // -1 is never a server day. It cannot advance with the computer calendar.
  function starterDay(trials) {
    if (trials?.receipt || trials?.denied || !Number.isSafeInteger(trials?.starterAt)) return 0;
    const elapsed = Date.now() - trials.starterAt;
    return elapsed >= 0 && elapsed < DAY ? -1 : 0;
  }
  function markOffline(installation, denied) {
    if (stopped) return;
    store.mutateLicenseSettings((s, write) => {
      const t = s.proTrials;
      if (isPro(s) || t?.installation !== installation || t.denied) return;
      if (denied) write({ proTrials: { ...t, denied: true } });
      else if (!t.receipt && !t.latestDay && t.starterAt == null) {
        write({ proTrials: { ...t, starterAt: Date.now() } });
      }
    });
  }
  const schedule = ms => {
    clearTimeout(timer);
    next = monotonic() + ms;
    if (!stopped) {
      timer = setTimeout(() => refresh(true), ms);
      timer.unref();
    }
  };
  async function fetchGrant() {
    let installation;
    store.mutateLicenseSettings((s, write) => {
      if (isPro(s)) return;
      installation = s.proTrials?.installation;
      if (!installation) {
        installation = randomUUID();
        write({ proTrials: { ...s.proTrials, installation } });
      }
    });
    if (!installation) return;
    controller = new AbortController();
    let response;
    for (const endpoint of bases) {
      if (stopped || controller.signal.aborted) return;
      try {
        response = await request(endpoint + '/api/daily-grant', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
          body: JSON.stringify({ subject, installation }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(Math.floor(4500 / bases.length))])
        });
        if (response.status < 500 && response.status !== 404) break;
      } catch { response = null; }
    }
    if (stopped || controller.signal.aborted) return;
    if (!response || response.status >= 500 || response.status === 404) {
      markOffline(installation, false);
      throw Error('offline');
    }
    if (response.status === 409) {
      markOffline(installation, true);
      failure = '本机今天已领取免费额度，请明天再试。';
      schedule(15 * 60000);
      onUpdate();
      return;
    }
    if (!response.ok) throw Error('grant unavailable');
    const { time, signature } = await response.json();
    const receipt = { time, signature };
    const day = readDay({ installation, receipt });
    if (!day || stopped) throw Error('invalid grant');
    store.mutateLicenseSettings((s, write) => {
      if (isPro(s) || s.proTrials?.installation !== installation) return;
      if (day < readDay({ ...s.proTrials, denied: false })) throw Error('stale grant');
      const trials = { ...s.proTrials, receipt, denied: false };
      // Counts from the first offline session belong to the first signed day.
      for (const group of ['voice', 'writing']) {
        if (trials[group]?.day === -1) trials[group] = { ...trials[group], day };
      }
      delete trials.starterAt;
      write({ proTrials: trials });
    });
    failure = '';
    schedule(DAY - ((time + 8 * 3600000) % DAY) + 250);
    onUpdate();
  }
  function refresh(force = false, firstUse = false) {
    if (stopped) return;
    if (flight) return flight;
    if (!force && !(firstUse && !failure) && monotonic() < next) return;
    if (isPro(settings())) { clearTimeout(timer); next = 0; return; }
    flight = fetchGrant().catch(() => {
      failure = '暂时无法刷新免费额度，请检查网络。已有额度仍可离线使用。';
      schedule(60000);
      if (!stopped && !isPro(settings())) onUpdate();
    }).finally(() => { flight = null; });
    return flight;
  }
  const api = {
    readDay, starterDay, refresh, error: () => failure,
    start() { schedule(1000); },
    stop() { stopped = true; clearTimeout(timer); controller?.abort(); },
    changed() {
      if (isPro(settings())) { clearTimeout(timer); controller?.abort(); next = 0; }
      else void refresh(true);
    }
  };
  grants.set(store, api);
  return api;
}
module.exports = { attachDailyGrant, dailyGrant: store => grants.get(store) };
