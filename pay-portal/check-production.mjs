import { strict as assert } from 'node:assert';

// Read-only production checks. Never submit a device, order, key or payment.
const failures = new Set();
async function endpoint(url) {
  return fetch(url, { headers:{'X-Suira-Test':'1'}, redirect: 'manual', signal: AbortSignal.timeout(12000) });
}
async function checkPortal(host) {
  const origin = 'https://' + host;
  const redirect = await endpoint('http://' + host + '/');
  assert.ok([301, 308].includes(redirect.status) && redirect.headers.get('location') === origin + '/', 'HTTPS redirect missing');
  const page = await endpoint(origin);
  const html = await page.text();
  assert.ok(page.ok && html.includes('随序'), 'Unexpected portal homepage');
  const download = html.match(/href="(\/download\/Suira-[\d.]+-x64\.exe)"/)?.[1];
  assert.ok(download, 'No first-party Windows download');
  assert.ok(html.includes('/download-fast.html#start'),'Missing accelerated download');
  const manifest = await (await endpoint(origin+'/installer.json')).json();
  assert.ok(html.includes('href="/download/'+manifest.artifact+'" data-auto-download'));
  assert.equal(download, '/download/'+manifest.artifact);
  assert.ok(html.includes('"downloadUrl":"https://download.suira.me/Suira-Setup.exe"'));
  const latest=await endpoint('https://download.suira.me/Suira-Setup.exe');
  assert.equal(latest.status,307);
  const target='https://download.suira.me/'+manifest.artifact;
  assert.equal(latest.headers.get('location'),target);
  const probe=await fetch(target+'?probe=1',{headers:{Origin:origin,Range:'bytes=0-262143','X-Suira-Test':'1'}, signal:AbortSignal.timeout(20000)});
  assert.equal(probe.status,206);
  assert.equal(probe.headers.get('access-control-allow-origin'),'*');
  assert.equal(probe.headers.get('access-control-expose-headers'),'Content-Range');
  assert.equal(probe.headers.get('cache-control'),'private, no-store');
  assert.equal(probe.headers.get('content-range'),'bytes 0-262143/'+manifest.bytes);
  assert.equal(probe.headers.get('content-length'),'262144');
  assert.ok(['assets','cache'].includes(probe.headers.get('x-suira-source')));
  assert.equal(probe.headers.get('etag'),'"'+manifest.sha256+'"');
  const prefixSample=Buffer.from(await probe.arrayBuffer());
  assert.equal(prefixSample.length,262144);
  assert.equal(prefixSample.toString('ascii',0,2),'MZ');
  const alternate=await fetch(origin+download+'?probe=1',{headers:{Origin:'https://download.suira.me',Range:'bytes=0-262143','X-Suira-Test':'1'}, signal:AbortSignal.timeout(20000)});
  assert.equal(alternate.status,206);
  assert.equal(alternate.headers.get('access-control-allow-origin'),'*');
  assert.equal(alternate.headers.get('access-control-expose-headers'),'Content-Range');
  assert.deepEqual(Buffer.from(await alternate.arrayBuffer()),prefixSample);
  const bytes = await fetch(origin + download, {headers:{Range:'bytes=0-15','X-Suira-Test':'1'}, redirect:'manual', signal:AbortSignal.timeout(20000)});
  assert.equal(bytes.status,206,'Windows download does not support partial requests');
  assert.equal(bytes.headers.get('x-suira-source'),'assets','Installer fell back to GitHub');
  assert.equal(bytes.headers.get('content-range'),'bytes 0-15/'+manifest.bytes);
  assert.equal(bytes.headers.get('etag'),'"'+manifest.sha256+'"');
  const prefix = Buffer.from(await bytes.arrayBuffer());
  assert.equal(prefix.length, 16);
  assert.equal(prefix.toString('ascii',0,2),'MZ');
  const health = await (await endpoint(origin + '/api/health')).json();
  assert.ok(health.ok && health.service === 'suira-pay-portal-cf' && health.configured, 'Portal setup incomplete');
  const product = await (await endpoint(origin + '/api/product')).json();
  assert.ok(product.enabled && product.verified && product.billingMode === 'ONE_TIME', 'Check one-time product status');
  const price = product.product?.charging_options?.[0]?.price;
  assert.equal(Number(price), 9.90, 'Verify price against the current offer');
  const grant = await endpoint(origin + '/api/daily-grant');
  console.log(host, 'HTTP', redirect.status, 'HTTPS', page.status, 'ONE_TIME', price, 'seats', health.seatsConfigured, 'daily GET', grant.status);
  if (health.maxDevices !== 2 || !health.seatsConfigured) failures.add('Check LICENSE_SEATS binding and two-device configuration');
  if (grant.status !== 405 || !health.dailyGrantsConfigured) failures.add('Check DAILY_GRANTS, DAILY_SIGNING_KEY and route deployment');
}
for (const host of ['suira.me', 'www.suira.me']) {
  try { await checkPortal(host); }
  catch (error) { failures.add(host + ' ' + (error.cause?.code || error.message)); }
}
for (const failure of failures) console.error('BLOCKED', failure);
if (failures.size) process.exitCode = 1;
