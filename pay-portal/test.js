'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const {
  DEFAULT_OUT_PRODUCT_ID,
  buildSignContent,
  signRsa2,
  wrapPem,
  parsePrivateKey,
  parsePublicKey,
  queryChargeProduct,
  consultPurchase,
  createPurchaseLink
} = require('./lib/alipay-nowpay');
const { createAppServer } = require('./server');

function stripPem(pem) {
  return pem.replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '');
}

async function run() {
  // Generate ephemeral 2048-bit RSA keypairs for app & mock Alipay gateway.
  const appKeys = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const alipayKeys = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });

  // Verify raw base64 key wrapping works (what Alipay console copies).
  const rawAppPrivate = stripPem(appKeys.privateKey);
  const rawAlipayPublic = stripPem(alipayKeys.publicKey);
  assert.ok(wrapPem(rawAppPrivate, 'PRIVATE KEY').includes('BEGIN PRIVATE KEY'));
  assert.ok(parsePrivateKey(rawAppPrivate));
  assert.ok(parsePublicKey(rawAlipayPublic));

  const paidBuyers = new Set(['suira_paid_user', 'suira_bad_signature_paid']);
  const invalidSignatureBuyers = new Set(['suira_bad_signature_paid']);
  let consultCalls = 0;
  let createCalls = 0;

  // Mock Alipay OpenAPI gateway that verifies incoming RSA2 signatures and signs responses.
  const mockGateway = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const form = new URLSearchParams(raw);
      const params = Object.fromEntries(form.entries());
      assert.equal(params.sign_type, 'RSA2');
      assert.equal(params.app_id, '2026000000000001');

      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(buildSignContent(params), 'utf8');
      verifier.end();
      const requestSigOk = verifier.verify(appKeys.publicKey, params.sign, 'base64');
      assert.equal(requestSigOk, true, 'Request RSA2 signature must verify');

      const biz = JSON.parse(params.biz_content);
      const method = params.method;
      let payload;

      if (method === 'alipay.aipay.nowpaydirect.charge.query') {
        assert.equal(biz.out_product_id, DEFAULT_OUT_PRODUCT_ID);
        payload = {
          code: '10000',
          msg: 'Success',
          out_product_id: biz.out_product_id,
          capability_status: 'ENABLED',
          billing_mode: 'ONE_TIME',
          price_amount: '1.00'
        };
      } else if (method === 'alipay.aipay.nowpaydirect.purchase.consult') {
        consultCalls++;
        assert.equal(biz.out_product_id, DEFAULT_OUT_PRODUCT_ID);
        if (paidBuyers.has(biz.external_buyer_id)) {
          payload = {
            code: '10000',
            msg: 'Success',
            decision: 'ALLOW',
            out_product_id: biz.out_product_id,
            external_buyer_id: biz.external_buyer_id
          };
        } else if (biz.external_buyer_id === 'suira_fallback_user') {
          payload = {
            code: '10000',
            msg: 'Success',
            decision: 'PURCHASE_REQUIRED',
            out_product_id: biz.out_product_id
          };
        } else {
          payload = {
            code: '10000',
            msg: 'Success',
            decision: 'PURCHASE_REQUIRED',
            out_product_id: biz.out_product_id,
            purchase_url: 'https://render.alipay.com/p/yuyan/180020010001278900/checkout?mock=1'
          };
        }
      } else if (method === 'alipay.aipay.nowpaydirect.purchase.create') {
        createCalls++;
        assert.ok(biz.out_request_no && biz.out_request_no.length >= 8);
        payload = {
          code: '10000',
          msg: 'Success',
          out_product_id: biz.out_product_id,
          out_request_no: biz.out_request_no,
          purchase_url: 'https://render.alipay.com/p/yuyan/180020010001278900/checkout?created=1'
        };
      } else {
        payload = { code: '40004', msg: 'Business Failed', sub_code: 'INVALID_METHOD', sub_msg: 'Unknown method' };
      }

      const responseKey = `${method.replace(/\./g, '_')}_response`;
      const payloadJson = JSON.stringify(payload);
      let sig = signRsa2(payloadJson, alipayKeys.privateKey);
      if (invalidSignatureBuyers.has(biz.external_buyer_id)) {
        sig = `${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
      }
      const body = `{"${responseKey}":${payloadJson},"sign":"${sig}"}`;

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(body);
    });
  });

  await new Promise((resolve) => mockGateway.listen(0, '127.0.0.1', resolve));
  const gatewayUrl = `http://127.0.0.1:${mockGateway.address().port}/gateway.do`;

  const overrides = {
    appId: '2026000000000001',
    privateKey: rawAppPrivate,
    alipayPublicKey: rawAlipayPublic,
    outProductId: DEFAULT_OUT_PRODUCT_ID,
    gateway: gatewayUrl
  };

  try {
    // 1. Direct library calls
    const charge = await queryChargeProduct(overrides);
    assert.equal(charge.ok, true);
    assert.equal(charge.enabled, true);
    assert.equal(charge.verified, true);
    assert.equal(charge.billingMode, 'ONE_TIME');

    const unpaid = await consultPurchase({ externalBuyerId: 'suira_new_user' }, overrides);
    assert.equal(unpaid.ok, true);
    assert.equal(unpaid.purchaseRequired, true);
    assert.equal(unpaid.allowed, false);
    assert.ok(unpaid.purchaseUrl.startsWith('https://render.alipay.com/'));

    const consultCallsBeforeMissingKey = consultCalls;
    await assert.rejects(
      consultPurchase({ externalBuyerId: 'suira_paid_user' }, { ...overrides, alipayPublicKey: '' }),
      (err) => err.code === 'ALIPAY_PUBLIC_KEY_MISSING'
    );
    assert.equal(consultCalls, consultCallsBeforeMissingKey, 'consult must reject before contacting the gateway without ALIPAY_PUBLIC_KEY');

    const paid = await consultPurchase({ externalBuyerId: 'suira_paid_user' }, overrides);
    assert.equal(paid.ok, true);
    assert.equal(paid.allowed, true);
    assert.equal(paid.decision, 'ALLOW');
    assert.equal(paid.verified, true, 'ALLOW must pass only with a valid Alipay response signature');
    await assert.rejects(
      consultPurchase({ externalBuyerId: 'suira_bad_signature_paid' }, overrides),
      (err) => err.code === 'ALIPAY_VERIFY_FAILED'
    );

    const created = await createPurchaseLink({ externalBuyerId: 'suira_new_user' }, overrides);
    assert.equal(created.ok, true);
    assert.ok(created.purchaseUrl.includes('created=1'));

    // 2. End-to-end HTTP server routes (/api/health, /api/product, /api/consult, /api/purchase, /)
    process.env.ALIPAY_APP_ID = overrides.appId;
    process.env.ALIPAY_PRIVATE_KEY = overrides.privateKey;
    process.env.ALIPAY_PUBLIC_KEY = overrides.alipayPublicKey;
    process.env.ALIPAY_OUT_PRODUCT_ID = overrides.outProductId;
    process.env.ALIPAY_GATEWAY = gatewayUrl;

    const appServer = createAppServer();
    await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
    const appBase = `http://127.0.0.1:${appServer.address().port}`;

    try {
      const htmlRes = await fetch(`${appBase}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes(DEFAULT_OUT_PRODUCT_ID));
      assert.ok(html.includes('href=\"/site.css\"'));
      assert.ok(html.includes('src=\"/site.js\"'));
      const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
      assert.equal(new Set(ids).size, ids.length, 'landing-page IDs must be unique');
      for (const id of ['capture-selection', 'selection-measure', 'capture-live-label', 'collect', 'lake', 'plan-pro', 'plan-free']) {
        assert.ok(ids.includes(id), 'missing interactive capture demo control: ' + id);
      }
      assert.match(html, /真实截图由随序桌面端完成/);
      assert.match(html, /class="capture-surface"[^>]*tabindex="0"/);
      for (const id of ['stage-img', 'stage-frame', 'stage-tab-panel', 'stage-tab-workbench', 'stage-tab-clipboard', 'stage-tab-markdown', 'menu-toggle', 'primary-nav', 'license-step', 'btn-generate-qr', 'btn-cert-copy', 'btn-recover']) {
        assert.ok(ids.includes(id), 'missing landing-page control: ' + id);
      }
      const imageTags = [...html.matchAll(/<img\b[^>]*>/gs)].map((match) => match[0]);
      assert.ok(imageTags.every((tag) => /\balt="[^"]*"/.test(tag)), 'every image must declare alternative text');
      const panel = html.match(/<([a-z][a-z0-9-]*)[^>]*id="stage-frame"[^>]*>/i)?.[0] || '';
      assert.match(panel, /role="tabpanel"/);
      assert.match(panel, /aria-labelledby="stage-tab-home"/);
      for (const tabId of ['stage-tab-home', 'stage-tab-link', 'stage-tab-library', 'stage-tab-toolbox', 'stage-tab-panel', 'stage-tab-workbench', 'stage-tab-clipboard', 'stage-tab-markdown']) {
        assert.match(html, new RegExp('id="' + tabId + '"[^>]*role="tab"'));
        assert.match(html, new RegExp('id="' + tabId + '"[^>]*aria-controls="stage-frame"'));
      }
      for (const match of html.matchAll(/\b(?:src|href)="(\/[^\"]+)"/g)) {
        const localPath = match[1].split(/[?#]/, 1)[0];
        if (localPath !== '/') {
          const resource = await fetch(appBase + localPath, {redirect:'manual'});
          if (localPath.startsWith('/download/')) {
            assert.equal(resource.status, 302);
            assert.equal(resource.headers.get('location'), 'https://suira.me' + localPath);
            continue;
          }
          assert.equal(resource.status, 200, 'landing-page asset unavailable: ' + localPath);
        }
      }
      const productInfo = JSON.parse(html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1]);
      assert.equal(productInfo.softwareVersion, require('../package.json').version);
      assert.ok(html.includes('href="/download/Suira-' + productInfo.softwareVersion + '-x64.exe" data-auto-download'));
      for (const asset of ['/robots.txt','/sitemap.xml',new URL(productInfo.image).pathname]) {
        assert.equal((await fetch(appBase + asset)).status,200,asset);
      }
      const styles = await fetch(`${appBase}/site.css`);
      assert.equal(styles.status, 200);
      assert.match(styles.headers.get('content-type') || '', /text\/css/);
      const css = await styles.text();
      assert.match(css, /@media\s*\(\s*max-width:\s*800px\s*\)/);
      assert.match(css, /prefers-reduced-motion:\s*reduce/);
      const script = await fetch(`${appBase}/site.js`);
      assert.equal(script.status, 200);
      assert.match(script.headers.get('content-type') || '', /javascript/);
      const js = await script.text();
      const logPage = await (await fetch(appBase + '/releases.html')).text();
      const latest = productInfo.softwareVersion;
      assert.equal(productInfo.downloadUrl,'https://download.suira.me/Suira-Setup.exe');
      const installer='/download/Suira-'+latest+'-x64.exe';
      assert.ok(html.includes('https://github.com/huihui200739/suira-updates/releases/download/v'+latest+'/'));
      assert.ok(logPage.includes('href="' + installer + '"'), 'release download must match the homepage');
      assert.equal(logPage.match(/<article id="v([\d.]+)"/)[1], latest, 'show latest desktop version first');
      for (const [,id] of logPage.matchAll(/<a href="#(v[\d.]+)">/g)) {
        assert.ok(logPage.includes('<article id="' + id + '">'), 'missing release ' + id);
      }
      const navigation = await (await fetch(appBase + '/navigation.js')).text();
      assert.ok(navigation.includes('aria-expanded'));
      assert.ok(js.includes('ArrowRight') && js.includes('ArrowLeft') && js.includes('Home') && js.includes('End'), 'product previews must support keyboard tab navigation');
      assert.ok(navigation.includes('event.key === \"Escape\"'), 'mobile navigation must close on Escape');
      assert.ok(js.includes('certPanel.scrollIntoView'), 'paid verification must reveal the certificate in the viewport');
      assert.ok(js.includes('sessionStorage.setItem(CHECKOUT_KEY'), 'checkout key should not be placed in the URL');
      assert.ok(!js.includes('/api/bind-email') && !js.includes('/api/recover'), 'landing page must not transmit unverified emails');
      assert.ok(!html.includes('用于许可证绑定与找回的邮箱'), 'do not promise unsupported email recovery');

      const cashier = await (await fetch(`${appBase}/cashier.html`)).text();
      assert.ok(cashier.includes("history.replaceState(null, '', location.pathname)"), 'legacy credential query strings should be removed from browser history');
      assert.ok(!cashier.includes('/api/bind-email') && !cashier.includes("params.get('email')"), 'cashier must not send/store email mappings');

      const health = await (await fetch(`${appBase}/api/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.configured, true);
      assert.equal(health.outProductId, DEFAULT_OUT_PRODUCT_ID);

      const product = await (await fetch(`${appBase}/api/product`)).json();
      assert.equal(product.ok, true);
      assert.equal(product.enabled, true);

      // Consult triggers purchase.create fallback automatically when consult omits URL
      const fallback = await (await fetch(`${appBase}/api/consult`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ externalBuyerId: 'suira_fallback_user' })
      })).json();
      assert.equal(fallback.ok, true);
      assert.equal(fallback.purchaseRequired, true);
      assert.ok(fallback.purchaseUrl.includes('created=1'));

      // Consult returns ALLOW after buyer pays
      paidBuyers.add('suira_fallback_user');
      const unlocked = await (await fetch(`${appBase}/api/consult?buyerId=suira_fallback_user`)).json();
      assert.equal(unlocked.ok, true);
      assert.equal(unlocked.allowed, true);
      assert.equal(unlocked.decision, 'ALLOW');

      // Invalid buyerId rejected cleanly with HTTP 400
      const badReq = await fetch(`${appBase}/api/consult?buyerId=bad%20id!!`);
      assert.equal(badReq.status, 400);

      const invalidSignatureActivation = await fetch(`${appBase}/api/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: 'suira_bad_signature_paid', deviceHash: 'device_hash_bad_signature' })
      });
      assert.equal(invalidSignatureActivation.status, 500);
      const rejectedActivation = await invalidSignatureActivation.json();
      assert.equal(rejectedActivation.code, 'ALIPAY_VERIFY_FAILED');
      assert.equal(rejectedActivation.activated, undefined);
      assert.equal(rejectedActivation.licenseToken, undefined);

      // Email recovery fails closed: no transient Map, secret echo, or account enumeration.
      for (const route of ['bind-email', 'recover']) {
        const disabled = await fetch(`${appBase}/api/${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'qa@example.invalid', licenseKey: 'suira_paid_user' })
        });
        assert.equal(disabled.status, 410);
        const body = await disabled.json();
        assert.equal(body.code, 'EMAIL_RECOVERY_UNAVAILABLE');
        assert.equal(body.ok, false);
        assert.ok(!JSON.stringify(body).includes('suira_paid_user'));
        assert.ok(!JSON.stringify(body).includes('qa@example.invalid'));
      }
      for (const route of ['bind-email', 'recover']) {
        const vercelFunction = require(`./api/${route}`);
        const response = { headers: {}, setHeader(name, value) { this.headers[name] = value; }, end(payload) { this.payload = payload; } };
        vercelFunction({ method: 'POST', url: `/api/${route}`, headers: {} }, response);
        assert.equal(response.statusCode, 410, `${route} Vercel function should fail closed`);
        assert.equal(JSON.parse(response.payload).code, 'EMAIL_RECOVERY_UNAVAILABLE');
      }

      // License activation: unpaid rejected, paid activates up to 2 devices, deactivate frees seat
      const unpaidAct = await (await fetch(`${appBase}/api/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: 'SUIRA-AAAA-BBBB-CCCC', deviceHash: 'device_hash_0001', deviceName: 'Office-PC' })
      })).json();
      assert.equal(unpaidAct.ok, true);
      assert.equal(unpaidAct.activated, false);

      paidBuyers.add('SUIRA-AAAA-BBBB-CCCC');
      const pc1 = await (await fetch(`${appBase}/api/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: 'suira-aaaa-bbbb-cccc', deviceHash: 'device_hash_0001', deviceName: 'Office-PC' })
      })).json();
      assert.equal(pc1.ok, true);
      assert.equal(pc1.activated, true);
      assert.equal(pc1.licenseKey, 'SUIRA-AAAA-BBBB-CCCC');
      assert.ok(pc1.licenseToken.startsWith('SL1.'));
      assert.equal(pc1.activeDevices, 1);

      const pc2 = await (await fetch(`${appBase}/api/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: 'SUIRA-AAAA-BBBB-CCCC', deviceHash: 'device_hash_0002', deviceName: 'Home-PC' })
      })).json();
      assert.equal(pc2.activated, true);
      assert.equal(pc2.activeDevices, 2);

      const pc3Blocked = await (await fetch(`${appBase}/api/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: 'SUIRA-AAAA-BBBB-CCCC', deviceHash: 'device_hash_0003', deviceName: 'Laptop' })
      })).json();
      assert.equal(pc3Blocked.activated, false);
      assert.equal(pc3Blocked.code, 'DEVICE_LIMIT_REACHED');

      const deact = await (await fetch(`${appBase}/api/deactivate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: 'SUIRA-AAAA-BBBB-CCCC', deviceHash: 'device_hash_0001' })
      })).json();
      assert.equal(deact.deactivated, true);
      assert.equal(deact.activeDevices, 1);

      const pc3Allowed = await (await fetch(`${appBase}/api/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: 'SUIRA-AAAA-BBBB-CCCC', deviceHash: 'device_hash_0003', deviceName: 'Laptop' })
      })).json();
      assert.equal(pc3Allowed.activated, true);
      assert.equal(pc3Allowed.activeDevices, 2);

      // Promo license keys: bypass Alipay gateway, work across /api/consult & /api/activate, enforce 2-device seat limit
      const previousPromoKeys = process.env.PROMO_LICENSE_KEYS;
      const previousPromoBatch = process.env.PROMO_LICENSE_KEYS_BATCH2;
      process.env.PROMO_LICENSE_KEYS = 'suira-frnd-1111-2222, SUIRA-FRND-3333-4444';
      process.env.PROMO_LICENSE_KEYS_BATCH2 = 'SUIRA-BTCH-5555-6666';
      try {
        const healthWithPromo = await (await fetch(`${appBase}/api/health`)).json();
        assert.equal(healthWithPromo.hasPromoKeys, true);
        assert.ok(!JSON.stringify(healthWithPromo).includes('SUIRA-FRND'));
        assert.ok(!JSON.stringify(healthWithPromo).includes('SUIRA-BTCH'));

        const consultCallsBeforePromo = consultCalls;
        const promoBatchConsult = await (await fetch(`${appBase}/api/consult`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ externalBuyerId: 'suira-btch-5555-6666', createLinkIfNeeded: false })
        })).json();
        assert.equal(promoBatchConsult.ok, true);
        assert.equal(promoBatchConsult.allowed, true);
        assert.equal(promoBatchConsult.grantType, 'promo');
        assert.equal(promoBatchConsult.externalBuyerId, 'SUIRA-BTCH-5555-6666');
        assert.equal(consultCalls, consultCallsBeforePromo, 'batch promo consult must not contact Alipay gateway');
        const promoConsult = await (await fetch(`${appBase}/api/consult`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ externalBuyerId: 'suira-frnd-1111-2222', createLinkIfNeeded: false })
        })).json();
        assert.equal(promoConsult.ok, true);
        assert.equal(promoConsult.allowed, true);
        assert.equal(promoConsult.decision, 'ALLOW');
        assert.equal(promoConsult.verified, true);
        assert.equal(promoConsult.grantType, 'promo');
        assert.equal(promoConsult.externalBuyerId, 'SUIRA-FRND-1111-2222');
        assert.equal(consultCalls, consultCallsBeforePromo, 'promo consult must not contact Alipay gateway');

        const promoPc1 = await (await fetch(`${appBase}/api/activate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: 'suira-frnd-1111-2222', deviceHash: 'promo_device_0001', deviceName: 'Friend-PC-1' })
        })).json();
        assert.equal(promoPc1.ok, true);
        assert.equal(promoPc1.activated, true);
        assert.equal(promoPc1.licenseKey, 'SUIRA-FRND-1111-2222');
        assert.equal(promoPc1.grantType, 'promo');
        assert.ok(promoPc1.licenseToken.startsWith('SL1.'));
        assert.equal(promoPc1.activeDevices, 1);
        assert.equal(consultCalls, consultCallsBeforePromo, 'promo activation must not contact Alipay gateway');

        const promoPc2 = await (await fetch(`${appBase}/api/activate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: 'SUIRA-FRND-1111-2222', deviceHash: 'promo_device_0002', deviceName: 'Friend-PC-2' })
        })).json();
        assert.equal(promoPc2.activated, true);
        assert.equal(promoPc2.activeDevices, 2);

        const promoPc3 = await (await fetch(`${appBase}/api/activate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: 'SUIRA-FRND-1111-2222', deviceHash: 'promo_device_0003', deviceName: 'Friend-PC-3' })
        })).json();
        assert.equal(promoPc3.activated, false);
        assert.equal(promoPc3.code, 'DEVICE_LIMIT_REACHED');

        const nonPromoStillBlocked = await (await fetch(`${appBase}/api/activate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: 'SUIRA-NOTP-ROMO-0000', deviceHash: 'promo_device_0004' })
        })).json();
        assert.equal(nonPromoStillBlocked.activated, false);
        assert.equal(consultCalls, consultCallsBeforePromo + 1);
      } finally {
        if (previousPromoKeys === undefined) delete process.env.PROMO_LICENSE_KEYS;
        else process.env.PROMO_LICENSE_KEYS = previousPromoKeys;
        if (previousPromoBatch === undefined) delete process.env.PROMO_LICENSE_KEYS_BATCH2;
        else process.env.PROMO_LICENSE_KEYS_BATCH2 = previousPromoBatch;
      }
    } finally {
      await new Promise((resolve) => appServer.close(resolve));
    }

    // 3. Cloudflare Worker (worker.js) promo key + durable seat enforcement test
    const { default: worker, LicenseSeats } = await import('./worker.js');
    // Exercise the Worker's actual prepared SQL against a private, in-memory database.
    const { DatabaseSync } = require('node:sqlite');
    const feedbackDb = new DatabaseSync(':memory:');
    feedbackDb.exec(require('node:fs').readFileSync(require.resolve('./feedback.sql'),'utf8'));
    feedbackDb.exec(require('node:fs').readFileSync(require.resolve('./inbox.sql'),'utf8'));
    feedbackDb.exec(require('node:fs').readFileSync(require.resolve('./analytics.sql'),'utf8'));
    const wrap = statement => {
      const bound = (...args) => ({
        run:()=>statement.run(...args), first:()=>statement.get(...args), all:()=>({results:statement.all(...args)})
      });
      return {...bound(),bind:bound};
    };
    let allowed = true;
    const feedbackEnv = {
      FEEDBACK_LIMIT: { limit: async () => ({success:allowed}) },
      FEEDBACK_DB: {
        prepare: sql => wrap(feedbackDb.prepare(sql)),
        batch(statements) {
          feedbackDb.exec('BEGIN');
          try {
            const results = statements.map(statement => statement.all());
            feedbackDb.exec('COMMIT');
            return results;
          } catch (err) {
            feedbackDb.exec('ROLLBACK');
            throw err;
          }
        }
      }
    };
    const sample = { id:crypto.randomUUID(), category:'idea', message:"I’d like a 'save' option", email:'test@example.com', version:'0.2.97' };
    const sendFeedback = (patch={}, origin='https://suira.me', method='POST') => worker.fetch(new Request('https://suira.me/api/feedback', {
      method, headers:{origin,'content-type':'application/json','cf-connecting-ip':'192.0.2.1'},
      body:method==='POST'?JSON.stringify({...sample,...patch}):undefined
    }),feedbackEnv);
    assert.equal((await sendFeedback({},'https://example.org')).status,403);
    assert.equal((await sendFeedback({},'https://suira.me','GET')).status,405);
    for (const invalid of [{category:'public'},{email:'invalid'},{version:'<script>'},{message:'   '},{message:'A'.repeat(2001)}])
      assert.equal((await sendFeedback(invalid)).status,400);
    assert.equal((await sendFeedback({message:'x'.repeat(20000)})).status,413);
    allowed=false;
    assert.equal((await sendFeedback()).status,429);
    allowed=true;
    const posted=await sendFeedback();
    assert.equal(posted.status,201);
    assert.deepEqual(await posted.json(),{ok:true,id:sample.id});
    assert.equal((await sendFeedback()).status,201);
    assert.equal((await sendFeedback({message:'changed text'})).status,409);
    assert.equal(feedbackDb.prepare('SELECT count(*) AS total FROM feedback').get().total,1);
    assert.equal(feedbackDb.prepare('SELECT message FROM feedback').get().message,sample.message);
    assert.equal((await sendFeedback({id:crypto.randomUUID(),category:'bug',email:'',version:''})).status,201);
    const {notify,retryInbox} = await import('./inbox.mjs');
    const messages = [];
    const owner = 'admin@example.org';
    feedbackEnv.FEEDBACK_TO=owner;
    feedbackEnv.INBOX_LIMIT=feedbackEnv.FEEDBACK_LIMIT;
    feedbackEnv.FEEDBACK_MAIL={send:async mail=>{ messages.push(mail);return {messageId:'test'}; }};
    await Promise.all([notify(feedbackEnv,sample.id),notify(feedbackEnv,sample.id)]);
    assert.equal(messages.length,1);
    assert.equal(messages[0].to,owner);
    assert.ok(messages[0].text.includes(sample.message));
    const nextId=feedbackDb.prepare('SELECT id FROM feedback WHERE id<>?').get(sample.id).id;
    feedbackEnv.FEEDBACK_MAIL.send=async()=>{throw Error('test failure');};
    await retryInbox(feedbackEnv);
    assert.equal(feedbackDb.prepare('SELECT attempts FROM feedback_work WHERE id=?').get(nextId).attempts,1);
    feedbackDb.prepare('UPDATE feedback_work SET next_attempt=0 WHERE id=?').run(nextId);
    feedbackEnv.FEEDBACK_MAIL.send=async mail=>{messages.push(mail);return {messageId:'second'};};
    await retryInbox(feedbackEnv);
    assert.equal(messages.length,2);
    const origin='https://suira.me';
    const call=(action,body={},cookie='',source=origin)=>worker.fetch(new Request(origin+'/api/inbox/'+action,{
      method:'POST',headers:{origin:source,cookie,'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.2'},
      body:JSON.stringify(body)
    }),feedbackEnv);
    assert.equal((await call('list')).status,401);
    assert.equal((await call('save')).status,401);
    const visit=async cookie=>(await worker.fetch(new Request(origin+'/inbox',{headers:{cookie}}),feedbackEnv)).text();
    assert.ok(!(await visit('')).includes('id="detail"'));
    const key=crypto.randomBytes(32).toString('hex');
    feedbackDb.prepare('INSERT INTO inbox_codes VALUES(?,unixepoch()+300)').run(crypto.createHash('sha256').update(key).digest('hex'));
    const signed=await call('login',{key});
    assert.equal(signed.status,200);
    const session=signed.headers.get('set-cookie').split(';')[0];
    assert.match(signed.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Lax/);
    assert.equal((await call('login',{key})).status,401);
    assert.equal((await call('list',{},session,'https://evil.example')).status,403);
    assert.ok((await visit(session)).includes('id="detail"'));
    const {submitMail,mailbox}=await import('./smtp.mjs');
    assert.equal(mailbox('a@example.com\r\nBcc: x@y.com'),false);
    const commands=[];
    const open=async()=>({
      close:async()=>{},
      readable:new ReadableStream({start(c){
        c.enqueue(new TextEncoder().encode('220 OK\r\n250-mx\r\n250 AUTH LOGIN\r\n334 user\r\n334 pass\r\n235 OK\r\n250 OK\r\n250 OK\r\n354 enter data\r\n250 accepted\r\n'));c.close();
      }}),
      writable:new WritableStream({write(b){commands.push(new TextDecoder().decode(b));}})
    });
    assert.equal(await submitMail({from:'test@qq.com',to:sample.email,auth:'fixture',id:sample.id,text:'收到'},open),'accepted');
    assert.ok(commands.at(-1).includes(Buffer.from('收到').toString('base64')));
    const reply={id:sample.id,text:'收到',nonce:crypto.randomUUID()};
    assert.equal((await call('reply',reply)).status,401);
    assert.equal((await call('reply',reply,session)).status,503);
    feedbackEnv.QQ_SMTP_AUTH='fixture';
    feedbackEnv.INBOX_OWNER='invalid';
    assert.equal((await call('reply',{...reply,id:nextId},session)).status,422);
    assert.equal((await (await call('reply',reply,session)).json()).state,'failed');
    assert.equal((await call('reply',reply,session)).status,429);
    assert.equal((await (await call('history',reply,session)).json()).items[0].body,'收到');
    delete feedbackEnv.QQ_SMTP_AUTH;
    const patch={id:sample.id,note:'checked',status:'active',revision:0};
    assert.equal((await call('save',patch,session)).status,200);
    assert.equal((await call('save',patch,session)).status,409);
    const found=await (await call('list',{status:'active',q:'checked',category:'idea'},session)).json();
    assert.equal(found.total,1);
    assert.equal(found.items[0].id,sample.id);

    // Product analytics: /api/visit, real downloads vs tiny probes, and authenticated /api/inbox/stats
    assert.equal((await call('stats',{range:14})).status,401);
    assert.equal((await call('stats',{range:99},session)).status,400);
    assert.equal((await worker.fetch(new Request(origin+'/api/visit',{
      method:'POST',headers:{origin:'https://evil.example','content-type':'application/json'},
      body:JSON.stringify({page:'/'})
    }),feedbackEnv)).status,403);
    const sendVisit=(page,ip,ua,ref='',extra={})=>worker.fetch(new Request(origin+'/api/visit',{
      method:'POST',headers:{origin,'content-type':'application/json','cf-connecting-ip':ip,'user-agent':ua,...extra},
      body:JSON.stringify({page,ref})
    }),feedbackEnv);
    assert.equal((await sendVisit('/','198.51.100.10','Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131')).status,204);
    assert.equal((await sendVisit('/releases.html','198.51.100.10','Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131')).status,204);
    assert.equal((await sendVisit('/','198.51.100.11','Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) MicroMessenger/8.0')).status,204);
    assert.equal((await sendVisit('/','198.51.100.12','Googlebot/2.1')).status,204);
    const browserUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131';
    const visitorIp = '198.51.100.10';
    await sendVisit('/', '198.51.100.18', browserUa, '', {cookie:session});
    await sendVisit('/', '198.51.100.19', browserUa, '', {'X-Suira-Test':'1'});
    const savedFetch = global.fetch;
    try {
      global.fetch = async (_url, init) => {
        assert.equal(init.headers.has('Cookie'),false);
        assert.equal(init.headers.has('X-Suira-Test'),false);
        const rng = init?.headers?.get('Range');
        if (rng === 'bytes=0-65535') {
          return new Response('installer-stream',{status:206,headers:{'Content-Range':'bytes 0-65535/216208045','Content-Length':'65536'}});
        }
        if (rng === 'bytes=0-262143') {
          return new Response(new Uint8Array(262144),{status:206,headers:{'Content-Range':'bytes 0-262143/216208045','Content-Length':'262144'}});
        }
        if (rng === 'bytes=0-15') {
          return new Response('MZ0123456789abcd', { status: 206, headers: { 'Content-Range': 'bytes 0-15/216208045', 'Content-Length': '16' } });
        }
        return new Response('installer-stream', { status: 200, headers: { 'Content-Length': '216208045' } });
      };
      // Tiny probe range must not be counted as a real download
      const probeDl = await worker.fetch(new Request(origin+'/download/Suira-0.2.106-x64.exe', {
        headers: { Range: 'bytes=0-15', 'cf-connecting-ip': '198.51.100.20', 'user-agent': 'Mozilla/5.0 Windows' }
      }), feedbackEnv);
      assert.equal(probeDl.status, 206);
      const speedProbe = await worker.fetch(new Request(origin+'/download/Suira-0.2.106-x64.exe?probe=1', {
        headers: { Range:'bytes=0-262143','cf-connecting-ip':'198.51.100.21','user-agent':browserUa }
      }),feedbackEnv);
      assert.equal(speedProbe.status,206);
      await speedProbe.arrayBuffer();
      const start = async (headers = {}, method = 'GET', status = 200) => {
        const response = await worker.fetch(new Request(origin+'/download/Suira-0.2.106-x64.exe', {
          method, headers:{'cf-connecting-ip': visitorIp, 'user-agent':browserUa, ...headers}
        }),feedbackEnv);
        assert.equal(response.status,status);
      };
      await start({},'HEAD');
      await start({Range:'bytes=0-1'});
      await start({Range:'bytes=12345-'});
      await start({'Sec-Purpose':'prefetch'});
      await start({'user-agent':'Googlebot'});
      await start({cookie:session, Range:'bytes=0-65535'},'GET',206);
      await start({'X-Suira-Test':'1','user-agent':'curl/8'});
      await start({'user-agent':'Mozilla/5.0 Windows'}); // same IP, no matching visit
      await Promise.all([start(), start({cookie:'__Host-inbox='+crypto.randomUUID()})]);
    } finally { global.fetch = savedFetch; }
    const statsRes = await call('stats',{range:7},session);
    assert.equal(statsRes.status,200);
    const stats = await statsRes.json();
    assert.equal(stats.ready,true);
    assert.equal(stats.days,7);
    assert.equal(stats.series.length,7);
    assert.equal(stats.summary.today.pv,3);
    assert.equal(stats.summary.today.uv,2);
    assert.equal(stats.summary.today.dl,2);
    assert.equal(stats.summary.today.dlUv,1);
    assert.equal(stats.devices.desktop,1);
    assert.equal(stats.devices.mobile,1);
    assert.ok(stats.sources.some(s => s.name === '微信内打开' && s.count === 1));
    assert.deepEqual(stats.downloads.web.installers,[{name:'Suira-0.2.106-x64.exe',dl:2,dlUv:1}]);
    assert.equal(stats.events[0].kind,'web:download');
    assert.equal(stats.events.length,5);
    assert.equal(stats.downloads.test.dl,2);
    assert.deepEqual(stats.events.filter(e=>e.kind==='test:download').map(e=>e.meta).sort(),['管理台登录','脚本标记'].sort());
    assert.equal(stats.downloads.unmatched.dl,1);
    assert.equal(stats.downloads.legacy.dl,0);
    assert.equal(stats.summary.total.dl,2);
    assert.equal(stats.series.at(-1).dlUv,1);
    assert.equal(stats.summary.range.dlUv / stats.summary.range.uv,0.5);

    // Legacy counters cannot prove attribution, even on the day of rollout.
    const {beijingDay,recordDownload} = await import('./analytics.mjs');
    const oldDay = beijingDay(Date.now() - 9 * 86400000);
    const insertMetric = feedbackDb.prepare('INSERT INTO site_daily VALUES(?,?,?,?)');
    insertMetric.run(stats.today,'uv','',6);
    insertMetric.run(stats.today,'dl_uv_all','',13);
    insertMetric.run(stats.today,'dl','old.exe',30);
    insertMetric.run(stats.today,'dl_uv','old.exe',13);
    insertMetric.run(oldDay,'dl','older.exe',5);
    feedbackDb.prepare("INSERT INTO site_events(kind,label) VALUES('download','old.exe')").run();
    const req = new Request(origin, {headers:{'cf-connecting-ip':visitorIp,'user-agent':browserUa}});
    const digest = text => crypto.createHash('sha256').update(text).digest('hex');
    await recordDownload(req,'second.exe',feedbackEnv,digest);
    const updated = await (await call('stats',{range:7},session)).json();
    assert.equal(updated.downloads.web.installers.length,2);
    assert.equal(updated.downloads.web.dl,3);
    assert.equal(updated.downloads.web.dlUv,1);
    assert.equal(updated.summary.range.uv,2);
    assert.equal(updated.summary.range.dlUv,1);
    assert.equal(updated.summary.range.legacyUv,6);
    assert.equal(updated.downloads.legacy.dl,30);
    assert.equal(updated.downloads.legacy.dlUv,13);
    assert.equal(updated.events[1].kind,'download');
    assert.equal((await (await call('stats',{range:14},session)).json()).downloads.legacy.dl,35);
    assert.equal(stats.feedback.active,1);
    assert.equal(stats.feedback.new,1);
    console.log('PASS product analytics: cookieless visits, download dedupe, probe filtering, and authenticated dashboard stats');

    assert.equal((await call('logout',{},session)).status,200);
    assert.equal((await call('list',{},session)).status,401);
    console.log('PASS private inbox, status, conflict detection, mail delivery, retries and deduplication');
    // Test only with the simulated mailbox. Never print codes or cookie values.
    feedbackEnv.INBOX_OWNER='private@example.com';
    const requestCode = (email=feedbackEnv.INBOX_OWNER,cookie='') => call('send-code',{email},cookie);
    const cookiePart = res => res.headers.get('set-cookie').split(';')[0];
    const lastOtp = () => messages.at(-1).text.match(/[0-9]{6}/)[0];
    const age = seconds => feedbackDb.prepare('UPDATE inbox_email_codes SET issued=issued-?').run(seconds);
    const count = messages.length;
    assert.equal((await requestCode(owner)).status,200);
    assert.equal(messages.length,count);
    assert.equal((await call('send-code',{email:feedbackEnv.INBOX_OWNER},'','https://example.org')).status,403);
    const sent = await requestCode('PRIVATE@example.com');
    assert.equal(sent.status,200);
    const cookie1=cookiePart(sent), otp1=lastOtp();
    assert.equal(messages.at(-1).to,feedbackEnv.INBOX_OWNER);
    assert.equal(messages.length,count+1);
    assert.ok(!(await sent.text()).includes(otp1));
    assert.match(sent.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Strict/);
    assert.equal((await requestCode()).status,429);
    assert.equal((await requestCode(owner)).status,429);
    assert.equal((await call('login',{otp:otp1})).status,401);
    assert.equal((await call('login',{otp:otp1},cookie1,'https://example.org')).status,403);
    const success = await call('login',{otp:otp1},cookie1);
    assert.equal(success.status,200);
    assert.equal((await call('list',{},cookiePart(success))).status,200);
    assert.equal((await call('login',{otp:otp1},cookie1)).status,401);
    age(61);
    const cookie2=cookiePart(await requestCode());
    const otp2=lastOtp();
    const bad = otp2==='000000'?'111111':'000000';
    for (let i=0;i<5;i++) assert.equal((await call('login',{otp:bad},cookie2)).status,401);
    assert.equal((await call('login',{otp:otp2},cookie2)).status,401);
    age(61);
    const cookie3=cookiePart(await requestCode()), otp3=lastOtp();
    age(301);
    assert.equal((await call('login',{otp:otp3},cookie3)).status,401);
    const cookie4=cookiePart(await requestCode()), otp4=lastOtp();
    age(61);
    const cookie5=cookiePart(await requestCode(feedbackEnv.INBOX_OWNER,cookie4)), otp5=lastOtp();
    assert.equal((await call('login',{otp:otp4},cookie4)).status,401);
    const attempts = await Promise.all([call('login',{otp:otp5},cookie5),call('login',{otp:otp5},cookie5)]);
    assert.deepEqual(attempts.map(r=>r.status).sort(),[200,401]);
    age(61);
    feedbackEnv.FEEDBACK_MAIL.send=async()=>{throw Error('simulated bounce');};
    assert.equal((await requestCode()).status,200);
    assert.equal(feedbackDb.prepare("SELECT used FROM inbox_email_codes ORDER BY issued DESC LIMIT 1").get().used,1);
    for(let i=0;i<2;i++){age(61);assert.equal((await requestCode()).status,200);}
    age(61);
    assert.equal((await requestCode()).status,429);
    age(3601);
    await retryInbox(feedbackEnv);
    assert.equal(feedbackDb.prepare('SELECT count(*) AS n FROM inbox_email_codes').get().n,0);
    console.log('PASS email login, recipient, expiration, attempt limits, browser binding, replay and delivery failure');
    feedbackDb.close();
    assert.equal((await sendFeedback()).status,503);
    const objects = new Map();
    const seats = {
      idFromName: key => key,
      get(id) {
        if (!objects.has(id)) {
          const storage = new Map();
          let queue = Promise.resolve();
          objects.set(id, new LicenseSeats({
            storage: { get: k => structuredClone(storage.get(k)), put: (k,v) => storage.set(k, structuredClone(v)) },
            blockConcurrencyWhile(fn) { return queue = queue.then(fn); }
          }));
        }
        return { fetch: (url, init) => objects.get(id).fetch(new Request(url, init)) };
      }
    };
    const workerEnv = {
      ALIPAY_OUT_PRODUCT_ID: DEFAULT_OUT_PRODUCT_ID,
      LICENSE_SIGNING_SECRET: 'worker-test-signing-secret',
      PROMO_LICENSE_KEYS: '["SUIRA-WRKR-AAAA-1111", "suira-wrkr-bbbb-2222"]',
      PROMO_LICENSE_KEYS_BATCH2: 'SUIRA-WRKR-CCCC-3333',
      LICENSE_SEATS: seats
    };

    const packagePath = '/download/Suira-0.2.106-x64.exe';
    const download = (path, init) => worker.fetch(new Request('https://suira.me'+path, init), workerEnv);
    const oldFetch = global.fetch;
    try {
      let fetches = 0;
      global.fetch = async (url, init) => {
        fetches++;
        assert.equal(init.redirect, 'manual');
        assert.equal(init.headers.get('Cookie'), null);
        assert.equal(init.headers.get('Authorization'), null);
        assert.equal(init.headers.get('Range'), 'bytes=1-3');
        if (fetches === 1) return Response.redirect('https://release-assets.githubusercontent.com/example');
        return new Response('abc',{status:206, headers:{
          'Content-Range':'bytes 1-3/216208045','Content-Length':'3','Set-Cookie':'private=test'
        }});
      };
      assert.equal((await download('/download/other.exe')).status,404);
      assert.equal((await download(packagePath, {method:'POST'})).status,405);
      assert.equal((await download(packagePath, {headers:{Range:'bytes=0-2,5-6'}})).status,416);
      assert.equal(fetches,0);
      const part = await download(packagePath,{headers:{Range:'bytes=1-3',Cookie:'ignore',Authorization:'ignore'}});
      assert.equal(part.status,206);
      assert.equal(part.headers.get('Set-Cookie'),null);
      assert.equal(await part.text(),'abc');
      global.fetch = async () => Response.redirect('https://example.org/other.exe');
      assert.equal((await download(packagePath)).status,502);
    } finally { global.fetch = oldFetch; }
    const workerHealthRes = await worker.fetch(new Request('https://suira-pay.example/api/health'), workerEnv);
    const workerHealth = await workerHealthRes.json();
    assert.equal(workerHealth.ok, true);
    assert.equal(workerHealth.hasPromoKeys, true);
    assert.equal(workerHealth.seatsConfigured, true);
    assert.ok(!JSON.stringify(workerHealth).includes('SUIRA-WRKR'));

    const workerConsultRes = await worker.fetch(new Request('https://suira-pay.example/api/consult', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ externalBuyerId: 'suira-wrkr-bbbb-2222', createLinkIfNeeded: false })
    }), workerEnv);
    const workerConsult = await workerConsultRes.json();
    assert.equal(workerConsult.ok, true);
    assert.equal(workerConsult.allowed, true);
    assert.equal(workerConsult.decision, 'ALLOW');
    assert.equal(workerConsult.grantType, 'promo');
    assert.equal(workerConsult.externalBuyerId, 'SUIRA-WRKR-BBBB-2222');

    const workerBatchConsult = await (await worker.fetch(new Request('https://suira-pay.example/api/consult', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ externalBuyerId: 'suira-wrkr-cccc-3333', createLinkIfNeeded: false })
    }), workerEnv)).json();
    assert.equal(workerBatchConsult.ok, true);
    assert.equal(workerBatchConsult.allowed, true);
    assert.equal(workerBatchConsult.grantType, 'promo');
    assert.equal(workerBatchConsult.externalBuyerId, 'SUIRA-WRKR-CCCC-3333');

    const workerAct1 = await (await worker.fetch(new Request('https://suira-pay.example/api/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: 'suira-wrkr-aaaa-1111', deviceHash: 'worker_dev_0001', deviceName: 'Worker-PC-1' })
    }), workerEnv)).json();
    assert.equal(workerAct1.ok, true);
    assert.equal(workerAct1.activated, true);
    assert.equal(workerAct1.grantType, 'promo');
    assert.equal(workerAct1.licenseKey, 'SUIRA-WRKR-AAAA-1111');
    assert.ok(workerAct1.licenseToken.startsWith('SL1.'));
    assert.equal(workerAct1.activeDevices, 1);

    const workerAct2 = await (await worker.fetch(new Request('https://suira-pay.example/api/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: 'SUIRA-WRKR-AAAA-1111', deviceHash: 'worker_dev_0002', deviceName: 'Worker-PC-2' })
    }), workerEnv)).json();
    assert.equal(workerAct2.activated, true);
    assert.equal(workerAct2.activeDevices, 2);

    const workerAct3 = await (await worker.fetch(new Request('https://suira-pay.example/api/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: 'SUIRA-WRKR-AAAA-1111', deviceHash: 'worker_dev_0003', deviceName: 'Worker-PC-3' })
    }), workerEnv)).json();
    assert.equal(workerAct3.activated, false);
    assert.equal(workerAct3.code, 'DEVICE_LIMIT_REACHED');

    const workerDeact = await (await worker.fetch(new Request('https://suira-pay.example/api/deactivate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: 'SUIRA-WRKR-AAAA-1111', deviceHash: 'worker_dev_0001' })
    }), workerEnv)).json();
    assert.equal(workerDeact.deactivated, true);
    assert.equal(workerDeact.activeDevices, 1);

    const workerNonPromo = await worker.fetch(new Request('https://suira-pay.example/api/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: 'SUIRA-UNKN-OWN0-0000', deviceHash: 'worker_dev_0004' })
    }), workerEnv);
    assert.equal(workerNonPromo.status, 503);
    assert.equal((await workerNonPromo.json()).code, 'ALIPAY_NOT_CONFIGURED');

    const paidEnv = { ...workerEnv, ALIPAY_GATEWAY: gatewayUrl, ALIPAY_APP_ID: '2026000000000001',
      ALIPAY_PRIVATE_KEY: rawAppPrivate, ALIPAY_PUBLIC_KEY: rawAlipayPublic };
    const activateDevice = (licenseKey, deviceHash, env = paidEnv) => worker.fetch(new Request(
      'https://suira-pay.example/api/activate', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({licenseKey, deviceHash})}), env);
    assert.equal((await activateDevice('suira_paid_user', '')).status, 400);
    assert.equal((await activateDevice('suira_paid_user', 'device_001', {...paidEnv, LICENSE_SEATS:null})).status, 503);
    const [first, second, third] = await Promise.all(['device_001','device_002','device_003'].map(async hash =>
      (await activateDevice('suira_paid_user', hash)).json()));
    const results = [first,second,third];
    assert.equal(results.filter(r => r.activated && r.verified && r.seatEnforced).length, 2, JSON.stringify(results.map(r=>r.code)));
    assert.equal(results.filter(r => r.code === 'DEVICE_LIMIT_REACHED').length, 1);
    const invalid = await (await activateDevice('suira_bad_signature_paid', 'device_001')).json();
    assert.ok(!invalid.activated && !invalid.licenseToken);
    assert.ok(consultCalls >= 4);
    assert.ok(createCalls >= 2);
    console.log('PASS pay-portal RSA2 signing, verification, charge.query, purchase.consult, purchase.create, promo keys, Worker, and HTTP APIs');
  } finally {
    await new Promise((resolve) => mockGateway.close(resolve));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
