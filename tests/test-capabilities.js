'use strict';
/* 新增能力测试：搜索（拼音/首字母）、配方（动作链）、剪贴板守卫。 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { libraryPinyinMatches, pinyinForms, scoreText, searchCandidates, COMMANDS, isSubsequence } = require('../lib/search');
const { RECIPES, getRecipe, listRecipes, runRecipe } = require('../lib/recipes');
const {
  readWithRetry,
  shouldExcludeCapture,
  summarizeLargeText,
  sameBytes,
  LARGE_TEXT_THRESHOLD
} = require('../lib/clipboard-guard');
const { SuiraStore } = require('../lib/store');
const { createActionRegistry } = require('../lib/actions');

let pass = 0, fail = 0;
const t = (n, f) => { try { f(); console.log('  PASS  ' + n); pass++; } catch (e) { console.log('  FAIL  ' + n + ' -> ' + e.message); fail++; } };
const ta = async (n, f) => { try { await f(); console.log('  PASS  ' + n); pass++; } catch (e) { console.log('  FAIL  ' + n + ' -> ' + e.message); fail++; } };

(async () => {
  console.log('\n== 拼音与首字母 ==');
  await ta('素材库拼音补充不重复字面结果，排除工作区并保留同分顺序', async () => {
    const items = [
      {id:'literal', title:'rwx 任务匣'}, {id:'doc',title:'任务匣',meta:{workspace:true}},
      {id:'a',title:'任务匣'}, {id:'b',text:'任务匣'}, {id:'c',title:'无关'}
    ];
    assert.deepStrictEqual(await libraryPinyinMatches('RWX', items), ['a','b'].map(id=>({id,kind:'content'})));
    assert.deepStrictEqual(await libraryPinyinMatches('任务',items), []);
  });
  await ta('大库只生成一次拼音，复用结果并回收子进程', async () => {
    const jobs = require('../lib/job-process');
    const rows = Array.from({length:80},(_,i)=>({id:String(i),title:'验收清单 '+i,text:'准备交付 '+i}));
    const first = await libraryPinyinMatches('ysqd', rows);
    assert.equal(first.length,rows.length);
    const job = jobs.metrics().recent[0];
    assert.equal(job.job,'library-search-worker.js');
    assert.equal(jobs.metrics().active,0);
    assert.deepStrictEqual(await libraryPinyinMatches('zbjf',rows),first);
    assert.strictEqual(jobs.metrics().recent[0],job);
    const controller = new AbortController();
    const pending = libraryPinyinMatches('ys',rows.map(r=>({...r,title:r.title+'修改'})),controller.signal);
    controller.abort();
    await assert.rejects(pending,/取消/);
    assert.equal(jobs.metrics().active,0);
  });
  await ta('连续输入共用一次拼音计算，只有最后的词能更新筛选', async () => {
    const jobs = require('../lib/job-process');
    const previous = jobs.metrics().recent.length;
    const items = Array.from({length:100}, (_,i) => ({id:String(i),title:'重庆银行 '+i, text:'行长会议 '+i}));
    const request = {};
    const result = await Promise.all(['c','cq','cqyh'].map(q => libraryPinyinMatches(q,items,undefined,request)));
    assert.deepStrictEqual(result.slice(0,2),[[],[]]);
    assert.equal(result[2].length,items.length);
    assert.equal(jobs.metrics().recent.length,previous+1);
    assert.equal(jobs.metrics().active,0);
  });
  await ta('混合编号、空格、多音字和中文零与整句转换一致', async () => {
    const texts = ['〇 7 测试','重庆银行 123 行长','报告 v2 复核','第 3 行','音乐会 2026年','A1测试 B2','中国人民银行 1','银行\n重庆','数字1和〇及两'];
    const forms = await require('../lib/job-process').runJob(require.resolve('../lib/library-search-worker'),{texts});
    assert.deepStrictEqual(forms,texts.map(pinyinForms));
  });
  await ta('拼音分段后保持标题、摘要和混排跨字段排序', async () => {
    const rows = [
      ['银行 1','重庆'], ['北京','行长 2'], ['会议A','Bank 3'], ['PDF','会议 1'],
      ['〇 1','银行'], ['设计，复核','项目 12'], ['项目 3','重庆银行'], ['第1份','会议记录']
    ].map(([title, text], i) => ({id:String(i), title, text}));
    for (const q of ['yhcq','bjhz','hyab','pdfhy','yh','xm','hyjl','chongqing']) {
      const candidates = rows.filter(row => !row.title.toLowerCase().includes(q) && !row.text.toLowerCase().includes(q))
        .map(({id,title,text}) => ({id,title,subtitle:text,kind:'content'}));
      const expected = searchCandidates(q, candidates).map(({id,kind})=>({id,kind}));
      assert.deepStrictEqual(await libraryPinyinMatches(q, rows), expected, q);
    }
  });
  t('中文转全拼', () => assert.deepStrictEqual(pinyinForms('任务匣').full, 'renwuxia'));
  t('中文转首字母', () => assert.deepStrictEqual(pinyinForms('任务匣').initials, 'rwx'));
  t('纯英文不做拼音转换', () => assert.strictEqual(pinyinForms('Settings').full, ''));
  t('空串安全', () => assert.deepStrictEqual(pinyinForms(''), { full: '', initials: '', plain: '' }));
  t('子序列判定', () => {
    assert.strictEqual(isSubsequence('rwx', 'renwuxia'), true);
    assert.strictEqual(isSubsequence('xyz', 'renwuxia'), false);
  });

  console.log('\n== 搜索打分 ==');
  t('精确匹配得分最高', () => assert.ok(scoreText('任务匣', '任务匣') > scoreText('任务匣', '任务匣子')));
  t('中文子串命中', () => assert.ok(scoreText('任务', '任务匣') > 0));
  t('拼音全拼命中', () => assert.ok(scoreText('renwuxia', '任务匣') > 0));
  t('拼音前缀命中', () => assert.ok(scoreText('renwu', '任务匣') > 0));
  t('首字母命中', () => assert.ok(scoreText('rwx', '任务匣') > 0));
  t('首字母子序列命中', () => assert.ok(scoreText('rw', '任务匣') > 0));
  t('不相关返回 0', () => assert.strictEqual(scoreText('zzzzz', '任务匣'), 0));
  t('空查询返回基础分', () => assert.strictEqual(scoreText('', '任意'), 1));

  console.log('\n== 候选检索 ==');
  t('中文查询命中命令', () => {
    const r = searchCandidates('截图', COMMANDS);
    assert.ok(r.length > 0);
    assert.ok(r.some((c) => c.id === 'cmd.capture'));
  });
  t('拼音查询命中命令', () => {
    const r = searchCandidates('jietu', COMMANDS);
    assert.ok(r.some((c) => c.id === 'cmd.capture'), '实际: ' + r.map((c) => c.id).join(','));
  });
  t('首字母查询命中命令', () => {
    const r = searchCandidates('rwx', COMMANDS);
    assert.ok(r.some((c) => c.id === 'cmd.shelf'), '实际: ' + r.map((c) => c.id).join(','));
  });
  t('英文查询命中命令', () => {
    const r = searchCandidates('clipboard', COMMANDS);
    assert.ok(r.some((c) => c.id === 'cmd.clipboard'));
  });
  t('limit 生效', () => assert.ok(searchCandidates('', COMMANDS, { limit: 3 }).length <= 3));
  t('无结果返回空数组', () => assert.deepStrictEqual(searchCandidates('zzzzzz', COMMANDS), []));

  console.log('\n== 配方定义 ==');
  t('内置 3 条配方', () => assert.strictEqual(RECIPES.length, 3));
  t('每条配方都有 id/version/accepts/steps', () => {
    for (const r of RECIPES) {
      assert.ok(r.id && r.version >= 1);
      assert.ok(Array.isArray(r.accepts) && r.accepts.length);
      assert.ok(Array.isArray(r.steps) && r.steps.length);
      for (const s of r.steps) assert.ok(s.action && ['stop', 'continue'].includes(s.onError));
    }
  });
  t('按 kind 过滤配方', () => {
    const imageOnly = listRecipes('image');
    assert.ok(imageOnly.every((r) => r.accepts.includes('image')));
    assert.ok(imageOnly.some((r) => r.id === 'capture-to-clean-text'));
  });
  t('getRecipe 未知 id 返回 null', () => assert.strictEqual(getRecipe('nope'), null));

  console.log('\n== 配方执行 ==');
  const tmp = path.join(os.tmpdir(), 'suira-recipe-' + Date.now());
  fs.mkdirSync(tmp, { recursive: true });
  const store = new SuiraStore(path.join(tmp, 'd.json'));
  const written = [];
  const registry = createActionRegistry({
    store,
    ocr: { recognizeFile: async () => ({ text: '第一行\n第二行\n\n第三段', confidence: 90, blocks: [], engine: 'test', cached: false }) },
    clipboard: { writeText: async (v) => written.push(v), writeImage: async () => {} },
    shell: { showItemInFolder: () => {}, openExternal: async () => {} },
    nativeImage: { createFromBuffer: () => ({ getSize: () => ({ width: 10, height: 10 }) }) },
    openPath: async () => '', pinImage: async () => {}, broadcast: () => {}, assetPath: () => '',
    capturesDir: () => tmp, makeId: (p) => p + '-t'
  });
  const deps = { execute: (id, a) => registry.execute(id, a) };

  const img = store.addItem({ kind: 'image', title: '图', filePath: path.join(tmp, 'a.png') });
  const textItem = store.addItem({ kind: 'text', title: '文字', text: '甲\n乙\n\n丙' });

  await ta('capture-to-clean-text 跑通三步', async () => {
    const r = await runRecipe(deps, img.id, 'capture-to-clean-text');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.steps.length, 3);
    assert.ok(r.steps.every((s) => s.ok));
    assert.strictEqual(r.output.text, '第一行第二行\n\n第三段');
  });

  await ta('每步都生成新版本，不覆盖原始内容', async () => {
    const r = await runRecipe(deps, img.id, 'capture-to-clean-text');
    assert.ok(r.output.id !== img.id);
    assert.strictEqual(store.getItem(img.id).kind, 'image');
    assert.strictEqual(store.getItem(img.id).text, '');
  });

  await ta('clean-text 配方对文字可用', async () => {
    const r = await runRecipe(deps, textItem.id, 'clean-text');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.output.text, '甲乙\n\n丙');
  });

  await ta('未请求 commit 时不产生副作用', async () => {
    written.length = 0;
    const r = await runRecipe(deps, textItem.id, 'clean-text', { commit: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(written.length, 0, '不应写剪贴板');
  });

  await ta('显式 commit 时才执行副作用', async () => {
    written.length = 0;
    const r = await runRecipe(deps, textItem.id, 'clean-text', { commit: true });
    assert.strictEqual(r.ok, true);
    assert.ok(written.length >= 1, '应写剪贴板');
  });

  await ta('未知配方返回 ok:false', async () => {
    const r = await runRecipe(deps, textItem.id, 'ghost');
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /配方不存在/);
  });

  await ta('步骤失败且 onError=stop 时停在当前步骤', async () => {
    const bad = store.addItem({ kind: 'image', title: 'bad', filePath: '' });
    const r = await runRecipe(deps, bad.id, 'capture-to-clean-text');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stoppedAt, 'ocr.local');
    assert.strictEqual(r.steps.length, 1);
  });

  await ta('取消后丢弃结果并标记 canceled', async () => {
    const controller = new AbortController();
    controller.abort();
    const r = await runRecipe(deps, textItem.id, 'clean-text', { signal: controller.signal });
    assert.strictEqual(r.canceled, true);
    assert.strictEqual(r.ok, false);
  });

  await ta('执行中取消不会推进后续步骤', async () => {
    const controller = new AbortController();
    const slowDeps = {
      execute: async (id, action) => {
        const res = await registry.execute(id, action);
        controller.abort();
        return res;
      }
    };
    const r = await runRecipe(slowDeps, textItem.id, 'clean-text', { signal: controller.signal });
    assert.strictEqual(r.canceled, true);
    assert.ok(r.steps.length <= 1, '实际步数 ' + r.steps.length);
  });

  console.log('\n== 剪贴板守卫：重试 ==');
  await ta('首次成功不重试', async () => {
    let calls = 0;
    const r = await readWithRetry(async () => { calls++; return 'ok'; }, (v) => !v);
    assert.strictEqual(r.value, 'ok');
    assert.strictEqual(calls, 1);
  });

  await ta('锁竞争后重试成功', async () => {
    let calls = 0;
    const r = await readWithRetry(async () => {
      calls++;
      if (calls < 3) throw new Error('clipboard locked');
      return 'recovered';
    }, (v) => !v);
    assert.strictEqual(r.value, 'recovered');
    assert.strictEqual(calls, 3);
  });

  await ta('全部失败时返回最后错误而不抛出', async () => {
    const r = await readWithRetry(async () => { throw new Error('always locked'); }, (v) => !v);
    assert.strictEqual(r.value, null);
    assert.ok(r.error);
    assert.match(r.error.message, /locked/);
  });

  console.log('\n== 剪贴板守卫：敏感排除 ==');
  t('密码管理器进程被排除', () => {
    assert.strictEqual(shouldExcludeCapture({ processName: '1Password.exe' }).excluded, true);
    assert.strictEqual(shouldExcludeCapture({ processName: 'keepassxc' }).excluded, true);
    assert.strictEqual(shouldExcludeCapture({ processName: 'bitwarden.exe' }).excluded, true);
  });
  t('敏感窗口标题被排除', () => {
    assert.strictEqual(shouldExcludeCapture({ windowTitle: '登录 - 密码管理' }).excluded, true);
    assert.strictEqual(shouldExcludeCapture({ windowTitle: 'Enter your password' }).excluded, true);
    assert.strictEqual(shouldExcludeCapture({ windowTitle: '两步验证验证码' }).excluded, true);
  });
  t('私钥与密钥形态内容被排除', () => {
    assert.strictEqual(shouldExcludeCapture({ text: '-----BEGIN RSA PRIVATE KEY-----' }).excluded, true);
    assert.strictEqual(shouldExcludeCapture({ text: 'AKIAIOSFODNN7EXAMPLE' }).excluded, true);
    assert.strictEqual(shouldExcludeCapture({ text: 'ghp_abcdefghijklmnopqrstuvwx' }).excluded, true);
  });
  t('普通内容不被误伤', () => {
    assert.strictEqual(shouldExcludeCapture({ text: '这是一段普通的会议记录' }).excluded, false);
    assert.strictEqual(shouldExcludeCapture({ text: 'https://example.com/doc' }).excluded, false);
    assert.strictEqual(shouldExcludeCapture({ processName: 'notepad.exe', text: 'hello' }).excluded, false);
  });
  t('用户关闭排除开关时不再拦截', () => {
    assert.strictEqual(shouldExcludeCapture({ processName: '1password', excludeSensitive: false }).excluded, false);
  });
  t('排除时给出可读原因', () => {
    const r = shouldExcludeCapture({ processName: '1password' });
    assert.ok(r.reason.length > 0);
  });

  console.log('\n== 剪贴板守卫：超大内容 ==');
  t('未超阈值原样返回', () => {
    const r = summarizeLargeText('short');
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.text, 'short');
  });
  t('超阈值被截断并标注', () => {
    const big = 'x'.repeat(LARGE_TEXT_THRESHOLD + 500);
    const r = summarizeLargeText(big);
    assert.strictEqual(r.truncated, true);
    assert.ok(r.text.length < big.length);
    assert.match(r.text, /内容过长/);
  });

  console.log('\n== 剪贴板守卫：图片字节比对（未变就不解码）==');
  t('内容相同判为没变', () => {
    assert.strictEqual(sameBytes(Buffer.from([1, 2, 3]), Buffer.from([1, 2, 3])), true);
  });
  t('长度不同直接判为变了', () => {
    assert.strictEqual(sameBytes(Buffer.from([1, 2]), Buffer.from([1, 2, 3])), false);
  });
  t('同长度不同内容判为变了', () => {
    assert.strictEqual(sameBytes(Buffer.from([1, 2, 3]), Buffer.from([1, 2, 4])), false);
  });
  t('任一侧为空判为变了（首次读到图片）', () => {
    assert.strictEqual(sameBytes(null, Buffer.from([1])), false);
    assert.strictEqual(sameBytes(Buffer.from([1]), null), false);
    assert.strictEqual(sameBytes(null, null), false);
  });
  t('大 buffer 比较不走编码（只做字节比较）', () => {
    const a = Buffer.alloc(4 * 1024 * 1024, 7);
    const b = Buffer.from(a);
    assert.strictEqual(sameBytes(a, b), true);
    b[1024] = 8;
    assert.strictEqual(sameBytes(a, b), false);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n========== ' + pass + ' 通过 / ' + fail + ' 失败 ==========');
  process.exit(fail ? 1 : 0);
})();
