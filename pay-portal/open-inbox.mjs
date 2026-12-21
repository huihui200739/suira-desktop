// Run on an authorized maintainer machine. The raw login token never goes to Wrangler.
import { randomBytes,createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const cwd = dirname(fileURLToPath(import.meta.url));
const token = randomBytes(32).toString('hex');
const digest = createHash('sha256').update(token).digest('hex');
const sql = "INSERT INTO inbox_codes(digest,expires) VALUES ('"+digest+"',unixepoch()+300)";
const args = ['d1','execute','suira-feedback','--remote','--command',sql,'--json'];
const cli = process.env.npm_execpath;
const result = cli ? spawnSync(process.execPath,[cli,'exec','--offline','--','wrangler',...args],{cwd,encoding:'utf8'}) :
  spawnSync('npx',['--offline','wrangler',...args],{cwd,encoding:'utf8'});
if (result.status !== 0 || !JSON.parse(result.stdout)[0]?.success) {
  console.error(result.stderr || '请先使用 Wrangler 登录有权限的 Cloudflare 账号。');
  process.exit(1);
}
const url='https://suira.me/inbox#login='+token;
if (process.platform==='win32') {
  const opened = spawnSync('rundll32.exe',['url.dll,FileProtocolHandler',url],{windowsHide:true,stdio:'ignore'});
  if (opened.status !== 0) throw Error('无法启动默认浏览器');
  console.log('已打开反馈管理页。登录链接 5 分钟内有效，仅可使用一次。');
} else console.log('一次性登录链接（请勿转发）', url);
