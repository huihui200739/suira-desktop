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

  const paidBuyers = new Set(['suira_paid_user']);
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
      const sig = signRsa2(payloadJson, alipayKeys.privateKey);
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

    const paid = await consultPurchase({ externalBuyerId: 'suira_paid_user' }, overrides);
    assert.equal(paid.ok, true);
    assert.equal(paid.allowed, true);
    assert.equal(paid.decision, 'ALLOW');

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
    } finally {
      await new Promise((resolve) => appServer.close(resolve));
    }

    assert.ok(consultCalls >= 4);
    assert.ok(createCalls >= 2);
    console.log('PASS pay-portal RSA2 signing, verification, charge.query, purchase.consult, purchase.create, and HTTP APIs');
  } finally {
    await new Promise((resolve) => mockGateway.close(resolve));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
