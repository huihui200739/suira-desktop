'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  normalizeLicenseKey,
  verifyOfflineLicenseToken,
  OFFLINE_SIGNING_DOMAIN,
  DEFAULT_OFFLINE_PUBLIC_KEY_PEM
} = require('../lib/license-service');

const DEFAULT_PRIVATE_KEY_PATH = path.resolve(__dirname, '..', '.suira-secrets', 'offline-license-ed25519.pem');
const GIFT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomBlock(length = 4) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += GIFT_ALPHABET[bytes[i] % GIFT_ALPHABET.length];
  }
  return out;
}

function generateGiftKey(prefix = 'SUIRA-GIFT') {
  return `${prefix}-${randomBlock(4)}-${randomBlock(4)}`;
}

function normalizeExpiresAt(raw) {
  if (!raw) return '';
  const cleaned = String(raw).trim();
  if (!cleaned) return '';
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(cleaned) ? `${cleaned}T23:59:59Z` : cleaned;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`无效的过期时间格式: ${raw}`);
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function issueOfflineLicenseToken(options = {}) {
  const privateKey = typeof options.privateKey === 'string' || Buffer.isBuffer(options.privateKey)
    ? crypto.createPrivateKey(options.privateKey)
    : options.privateKey;
  if (!privateKey) throw new Error('缺少 Ed25519 私钥');

  const key = normalizeLicenseKey(options.key || generateGiftKey());
  if (!key) throw new Error(`无效的许可证密钥格式: ${options.key}`);

  const issuedAt = (options.issuedAt || new Date().toISOString()).replace(/\.\d{3}Z$/, 'Z');
  const payload = { v: 1, plan: 'pro', key, issuedAt };

  if (options.maxDevices !== undefined && Number.isInteger(Number(options.maxDevices)) && Number(options.maxDevices) > 0) {
    const max = Number(options.maxDevices);
    if (max !== 2) payload.maxDevices = max;
  }
  if (options.deviceHash) {
    const cleanedDevice = String(options.deviceHash).trim().toLowerCase();
    if (!/^[a-z0-9_-]{8,128}$/.test(cleanedDevice)) {
      throw new Error(`无效的设备标识格式: ${options.deviceHash}`);
    }
    payload.deviceHash = cleanedDevice;
  }
  const expiresAt = normalizeExpiresAt(options.expiresAt);
  if (expiresAt) payload.expiresAt = expiresAt;
  if (options.grant && options.grant !== 'offline') payload.grant = String(options.grant).trim().slice(0, 24);
  if (options.note) payload.note = String(options.note).trim().slice(0, 64);

  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.sign(null, Buffer.from(`${OFFLINE_SIGNING_DOMAIN}${body}`, 'utf8'), privateKey);
  return {
    token: `SO1.${body}.${signature.toString('base64url')}`,
    payload
  };
}

function loadPrivateKey(keyFile) {
  if (process.env.SUIRA_OFFLINE_LICENSE_PRIVATE_KEY) {
    return crypto.createPrivateKey(process.env.SUIRA_OFFLINE_LICENSE_PRIVATE_KEY.replace(/\\n/g, '\n'));
  }
  const resolved = path.resolve(keyFile || DEFAULT_PRIVATE_KEY_PATH);
  if (!fs.existsSync(resolved)) {
    throw new Error(`未找到签名私钥: ${resolved}\n请先运行: node tools/issue-offline-license.js --init`);
  }
  return crypto.createPrivateKey(fs.readFileSync(resolved, 'utf8'));
}

function parseArgs(argv) {
  const args = { count: 1 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--init') args.init = true;
    else if (arg === '--force') args.force = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--key') args.key = argv[++i];
    else if (arg === '--count') args.count = Number(argv[++i] || 1);
    else if (arg === '--device') args.deviceHash = argv[++i];
    else if (arg === '--expires') args.expiresAt = argv[++i];
    else if (arg === '--max-devices') args.maxDevices = Number(argv[++i]);
    else if (arg === '--note') args.note = argv[++i];
    else if (arg === '--key-file') args.keyFile = argv[++i];
    else if (arg === '--verify') args.verify = argv[++i];
    else throw new Error(`未知参数: ${arg}`);
  }
  return args;
}

function printHelp() {
  console.log(`随序 SUIRA · 离线许可证签发工具（Ed25519）

用法:
  node tools/issue-offline-license.js [选项]

常用示例:
  node tools/issue-offline-license.js --key SUIRA-MPUU-CJ2F-FVPG
  node tools/issue-offline-license.js --count 2 --note "给朋友的体验码"
  node tools/issue-offline-license.js --device <32位设备Hash> --expires 2027-12-31
  node tools/issue-offline-license.js --verify "SO1.xxxx.yyyy"
  node tools/issue-offline-license.js --init [--force]

说明:
  私钥默认读取 .suira-secrets/offline-license-ed25519.pem（已加入 .gitignore，绝不提交）。
  也支持通过环境变量 SUIRA_OFFLINE_LICENSE_PRIVATE_KEY 传入私钥 PEM。`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (args.verify) {
    const result = verifyOfflineLicenseToken(args.verify, '');
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) process.exitCode = 1;
    return;
  }

  if (args.init) {
    const target = path.resolve(args.keyFile || DEFAULT_PRIVATE_KEY_PATH);
    if (fs.existsSync(target) && !args.force) {
      const existingPub = crypto.createPublicKey(fs.readFileSync(target, 'utf8'))
        .export({ type: 'spki', format: 'pem' }).trim();
      console.log(`私钥已存在（未覆盖）: ${target}`);
      console.log('对应公钥 PEM:');
      console.log(existingPub);
      console.log(`与客户端内置公钥一致: ${existingPub === DEFAULT_OFFLINE_PUBLIC_KEY_PEM.trim() ? '是' : '否（请同步更新 lib/license-service.js）'}`);
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(target, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).trim();
    console.log(`已生成新的 Ed25519 私钥: ${target}`);
    console.log('请将以下公钥写入 lib/license-service.js 的 DEFAULT_OFFLINE_PUBLIC_KEY_PEM:');
    console.log(pubPem);
    return;
  }

  if (!Number.isInteger(args.count) || args.count < 1 || args.count > 100) {
    throw new Error('--count 必须是 1 到 100 之间的整数');
  }
  if (args.key && args.count > 1) {
    throw new Error('指定 --key 时不能同时设置大于 1 的 --count');
  }

  const privateKey = loadPrivateKey(args.keyFile);
  const derivedPub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).trim();
  const embeddedPub = (process.env.SUIRA_OFFLINE_LICENSE_PUBLIC_KEY || DEFAULT_OFFLINE_PUBLIC_KEY_PEM)
    .replace(/\\n/g, '\n')
    .trim();
  if (derivedPub !== embeddedPub) {
    throw new Error('当前私钥与客户端内置公钥不匹配，已中止签发，请核对 .suira-secrets/offline-license-ed25519.pem 与 lib/license-service.js');
  }

  for (let i = 0; i < args.count; i++) {
    const { token, payload } = issueOfflineLicenseToken({
      privateKey,
      key: args.key,
      deviceHash: args.deviceHash,
      expiresAt: args.expiresAt,
      maxDevices: args.maxDevices,
      note: args.note
    });
    const verified = verifyOfflineLicenseToken(token, payload.deviceHash || '');
    if (!verified.valid) {
      throw new Error(`签发自检失败: ${verified.message}`);
    }
    if (args.count > 1) console.log(`# ${i + 1} (${payload.key})`);
    else console.log(`密钥编号: ${payload.key}${payload.deviceHash ? ` | 绑定设备: ${payload.deviceHash}` : ' | 通用设备'}${payload.expiresAt ? ` | 过期时间: ${payload.expiresAt}` : ' | 永久有效'}`);
    console.log(token);
    if (i < args.count - 1) console.log('');
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[issue-offline-license] ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  DEFAULT_PRIVATE_KEY_PATH,
  generateGiftKey,
  issueOfflineLicenseToken
};
