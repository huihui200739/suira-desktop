import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const cwd = dirname(fileURLToPath(import.meta.url));
const npx = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');

function wrangler(args, input) {
  // No shell interpolation, command-line credential, or console echo.
  return spawnSync(process.execPath, [npx, '--offline', '--yes', 'wrangler@4.176.0',
    'secret', ...args, '--name', 'suira-pay'], {
    cwd, input, encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }
  });
}

function prompt() {
  const rl = createInterface({
    input: process.stdin, terminal: true, historySize: 0,
    output: new Writable({ write(_chunk, _encoding, done) { done(); } })
  });
  return new Promise(resolve => {
    rl.once('SIGINT', () => rl.close());
    rl.once('close', () => resolve(''));
    process.stdout.write('粘贴 QQ 邮箱 SMTP 授权码后按回车（输入隐藏，空回车取消）');
    rl.question('', value => { resolve(value.trim()); rl.close(); });
  });
}

async function main() {
  if (process.argv[2] === '--check') {
    const result = wrangler(['list']);
    if (result.status !== 0) throw Error();
    const exists = JSON.parse(result.stdout).some(s => s.name === 'QQ_SMTP_AUTH');
    console.log(exists ? '已配置授权码，尚未验证发信。' : '可以访问 suira-pay，尚未配置授权码。');
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('请双击「配置QQ回复.cmd」，在本机终端内输入。');
    process.exitCode = 1;
    return;
  }
  console.log('随序 · 配置 QQ 邮箱回复');
  console.log('授权码将保存为 suira-pay 的 Cloudflare Worker 加密机密，电脑关机后也可从手机回复。');
  console.log('请勿输入 QQ 登录密码、短信验证码或邮箱登录验证码。');
  const value = await prompt();
  console.log();
  if (!value) return console.log('已取消，配置未变。');
  if (!/^[A-Za-z0-9]{12,64}$/.test(value)) {
    console.error('授权码格式不正确，未保存。');
    process.exitCode = 1;
    return;
  }
  console.log('正在保存…');
  if (wrangler(['put', 'QQ_SMTP_AUTH'], value).status !== 0) throw Error();
  console.log('已保存。请刷新手机上的反馈管理页面。首次发送时会验证 QQ 邮箱授权。');
}

main().catch(() => {
  console.error('未能确认配置。请检查网络、Wrangler 登录状态和本机 npm 缓存。');
  process.exitCode = 1;
});
