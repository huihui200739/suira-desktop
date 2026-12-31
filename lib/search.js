'use strict';

/**
 * 搜索与候选排序。
 *
 * 对应开发方案 5.1：搜索命令、应用、收藏与本地内容；支持拼音与首字母。
 * 对应 5.1「面板打开后冻结候选顺序」：排序结果一旦产出即固定，
 * 由调用方缓存，异步补充只追加到指定区域而不重排。
 */

/*
 * pinyin-pro 带一份完整词库，顶层 require 会让主进程常驻内存多出十几 MB。
 * 搜索面板第一次用到拼音时才加载，之后复用同一个模块实例。
 */
let pinyinModule = null;
function loadPinyin() {
  if (!pinyinModule) pinyinModule = require('pinyin-pro');
  return pinyinModule.pinyin;
}
const { RECIPES } = require('./recipes');

const CJK = /[\u3400-\u9fff]/;

/** 预计算一个字符串的拼音全拼与首字母（含中文原串），结果按字符串缓存。 */
const pinyinCache = new Map();
const PINYIN_CACHE_LIMIT = 4000;

function pinyinForms(text) {
  const source = String(text || '');
  if (!source) return { full: '', initials: '', plain: '' };
  const cached = pinyinCache.get(source);
  if (cached) {
    // Promote hot entries in insertion-ordered Map for smooth LRU behavior.
    pinyinCache.delete(source);
    pinyinCache.set(source, cached);
    return cached;
  }
  let forms;
  if (!CJK.test(source)) {
    forms = { full: '', initials: '', plain: source.toLowerCase() };
  } else {
    try {
      const toPinyin = loadPinyin();
      const full = toPinyin(source, { toneType: 'none', type: 'array', nonZh: 'consecutive' }).join('').toLowerCase();
      const initials = toPinyin(source, { pattern: 'first', toneType: 'none', type: 'array', nonZh: 'consecutive' }).join('').toLowerCase();
      forms = { full, initials, plain: source.toLowerCase() };
    } catch {
      forms = { full: '', initials: '', plain: source.toLowerCase() };
    }
  }
  rememberForms(source, forms);
  return forms;
}

function rememberForms(source, forms) {
  if (pinyinCache.size >= PINYIN_CACHE_LIMIT) {
    // Evict oldest 25% instead of wiping the entire cache at once.
    const dropCount = Math.max(1, Math.floor(PINYIN_CACHE_LIMIT / 4));
    let dropped = 0;
    for (const key of pinyinCache.keys()) {
      pinyinCache.delete(key);
      if (++dropped >= dropCount) break;
    }
  }
  pinyinCache.set(source, forms);
}

/**
 * 计算一条候选对查询串的匹配得分。0 表示不匹配，分值越高越靠前。
 * 支持：中文子串、拼音全拼前缀/包含、首字母前缀、连续子序列。
 */
function scoreText(query, text, prepared) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 1;
  const target = String(text || '');
  if (!target) return 0;

  const lower = target.toLowerCase();
  if (lower === q) return 100;
  if (lower.startsWith(q)) return 90;
  if (lower.includes(q)) return 70;

  if (CJK.test(q) || !CJK.test(target)) return 0;
  const forms = prepared?.get(target) || pinyinForms(target);
  if (!forms.full && !forms.initials) return 0;

  if (forms.full === q) return 88;
  if (forms.full.startsWith(q)) return 80;
  if (forms.initials === q) return 78;
  if (forms.initials.startsWith(q)) return 74;
  if (forms.full.includes(q)) return 50;
  if (forms.initials.includes(q)) return 46;

  // 首字母子序列，例如 "rwx" 命中「任务」
  if (q.length >= 2 && isSubsequence(q, forms.initials)) return 30;
  return 0;
}

function isSubsequence(needle, haystack) {
  let index = 0;
  for (const char of haystack) {
    if (char === needle[index]) index += 1;
    if (index === needle.length) return true;
  }
  return false;
}

const KIND_BONUS = { command: 12, favorite: 10, app: 6, content: 4, task: 2 };

// Compare Latin and pinyin prefixes on the name alone. A short name such
// as 微信 must not fall behind every Windows utility before the result cap.
function appNameScore(q, name) {
  if (!q || !name) return 0;
  const { plain, full, initials } = pinyinForms(name);
  if (plain === q || full === q || initials === q) return 110;
  if (plain.startsWith(q) || full.startsWith(q) || initials.startsWith(q)) {
    return 90 + 10 / plain.length;
  }
  return 0;
}

// Pronunciations belong to the content snapshot, not to the typed prefix.
// Keep word context for polyphones. Spaces and serial numbers separate runs,
// so "交付 12" and "交付 13" need only one dictionary lookup between them.
async function prepareLibrarySearch(items, signal) {
  const candidates = [], forms = new Map(), missing = new Set();
  for (const row of items) {
    if (row.meta?.workspace || !row.id) continue;
    const title = row.title || '', subtitle = row.text?.slice(0, 80) || '';
    if (!CJK.test(title) && !CJK.test(subtitle)) continue;
    candidates.push({id:row.id, kind:'content', title, subtitle});
    const fields = [title, subtitle];
    // Keep the original joint pronunciation for mixed-script edge cases.
    if (title && subtitle && /[^\x00-\x7f\u3400-\u9fff]/.test(title + subtitle)) fields.push(title + ' ' + subtitle);
    for (const text of fields) {
      if (!CJK.test(text) || forms.has(text)) continue;
      if (pinyinCache.has(text)) forms.set(text, pinyinCache.get(text));
      else missing.add(text);
    }
  }
  if (missing.size) {
    const texts = [...missing];
    const values = pinyinModule && texts.length <= 32 ? texts.map(pinyinForms) :
      await require('./job-process').runJob(require.resolve('./library-search-worker'),
        {texts}, {signal, timeoutMs:15000});
    if (signal?.aborted) return;
    for (let i = 0; i < texts.length; i++) {
      forms.set(texts[i], values[i]);
      rememberForms(texts[i], values[i]);
    }
  }
  return {candidates, forms};
}

async function libraryPinyinMatches(query, items, signal, batch = {}) {
  const q = query.trim().toLowerCase();
  if (!/^[a-z]+$/.test(q) || signal?.aborted) return [];
  const token = batch.latest = {};
  const prepared = await (batch.preparing ??= prepareLibrarySearch(items, signal));
  if (signal?.aborted || batch.latest !== token) return [];
  const {candidates, forms} = prepared;
  // pageOf already includes literal matches. Preserve the same merged score
  // without running the dictionary on each title + space + excerpt again.
  const additional = [];
  for (const candidate of candidates) {
    const {title, subtitle} = candidate;
    if (title.toLowerCase().includes(q) || subtitle.toLowerCase().includes(q)) continue;
    if (title && subtitle && !forms.has(title + ' ' + subtitle)) {
      const a = forms.get(title), b = forms.get(subtitle);
      forms.set(title + ' ' + subtitle, {
        full:(a?.full ?? title.toLowerCase()) + ' ' + (b?.full ?? subtitle.toLowerCase()),
        initials:(a?.initials ?? title.toLowerCase()) + ' ' + (b?.initials ?? subtitle.toLowerCase())
      });
    }
    additional.push(candidate);
  }
  return searchCandidates(q, additional, {limit:500, forms}).map(({id,kind})=>({id,kind}));
}

/**
 * 从候选集合里检索。
 * @param {string} query
 * @param {Array<{id:string,kind:string,title:string,subtitle?:string,keywords?:string}>} candidates
 * @param {{limit?:number}} [options]
 */
function searchCandidates(query, candidates, options = {}) {
  const limit = Number(options.limit) || 50;
  const q = String(query || '').trim().toLowerCase();
  const scored = [];
  for (const candidate of candidates || []) {
    if (!candidate || !candidate.id) continue;
    const haystack = [candidate.title, candidate.subtitle, candidate.keywords]
      .filter(Boolean)
      .join(' ');
    const mergedScore = (candidate.kind === 'app' && appNameScore(q, candidate.title)) || scoreText(q, haystack, options.forms);
    const score = mergedScore > 30 ? mergedScore : Math.max(
      scoreText(q, candidate.title, options.forms), scoreText(q, candidate.subtitle, options.forms), scoreText(q, candidate.keywords, options.forms)
    );
    if (!score) continue;
    scored.push({ candidate, score: score + (KIND_BONUS[candidate.kind] || 0) });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // 同分时保持稳定顺序：收藏优先，其次按原始次序
    const fa = a.candidate.kind === 'favorite' ? 1 : 0;
    const fb = b.candidate.kind === 'favorite' ? 1 : 0;
    if (fa !== fb) return fb - fa;
    return 0;
  });
  return scored.slice(0, limit).map((entry) => entry.candidate);
}

// An application name must match on its own. Including the generic “应用”
// subtitle and duplicate shortcut name can create unrelated pinyin subsequences.
function searchAppCandidates(query,candidates,options={}) {
  const value=String(query||'').trim();
  const matches=(candidates||[]).filter(candidate=>!value||scoreText(value,candidate.title)>=46||scoreText(value,candidate.keywords)>=46);
  const ranked = searchCandidates(value,matches,options);
  // Keep the binding picker strict. Only the launchpad offers loose matches,
  // after literal names, full pinyin and contiguous initials.
  const q = value.toLowerCase().replace(/\s+/g, '');
  const limit = Number(options.limit) || 50;
  if (!options.fuzzy || q.length < 2 || ranked.length >= limit) return ranked;
  const seen = new Set(matches);
  const loose = (candidates || []).filter(item => {
    if (seen.has(item)) return false;
    const title = String(item.title || '').toLowerCase();
    const initials = title.split(/[^a-z0-9]+/).map(word => word[0]).join('');
    return initials.startsWith(q) || isSubsequence(q, pinyinForms(title).initials) ||
      (q.length >= 3 && isSubsequence(q, title));
  });
  return ranked.concat(loose.slice(0, limit - ranked.length));
}

/**
 * 命令表里用到的配方 id 统一从配方定义取，不手写字符串。
 * 曾因手写 'capture-to-text'（实际是 'capture-to-clean-text'）导致
 * 搜索命令按 Enter 必定报「配方不存在」。
 */
const RECIPE_IDS = {
  cleanText: RECIPES.find((recipe) => recipe.title === '整理文字').id,
  captureToCleanText: RECIPES.find((recipe) => recipe.id === 'capture-to-clean-text').id
};

/** 内置命令表。id 与动作或导航目标对应。 */
const COMMANDS = [
  {id:'cmd.long-capture',kind:'command',title:'长截图',subtitle:'框选滚动区域，停稳后自动拼接',keywords:'scroll long screenshot changjietu 长截图 滚动截图',action:'long-capture'},
  { id:'cmd.edit-image',kind:'command',title:'改图',subtitle:'打开图片并标注、复制或另存为',keywords:'image edit gaitu 图片 编辑 改图',action:'edit-image' },
  { id: 'cmd.capture', kind: 'command', title: '区域截图', subtitle: '框选屏幕区域并标注', keywords: 'screenshot capture jietu 截图', action: 'capture' },
  { id: 'cmd.quick', kind: 'command', title: '动作面板', subtitle: '打开 38 键动作面板', keywords: 'quick panel suishou 面板', action: 'quick' },
  { id: 'cmd.clipboard', kind: 'command', title: '剪贴板历史', subtitle: '查看最近复制的内容', keywords: 'clipboard jiqieban 剪贴板', action: 'navigate:library' },
  { id: 'cmd.shelf', kind: 'command', title: '任务', subtitle: '接住待处理的内容', keywords: 'task shelf renwuxia 任务', action: 'navigate:shelf' },
  { id: 'cmd.trail', kind: 'command', title: '处理轨迹', subtitle: '查看每一步动作记录', keywords: 'trail history guiji 轨迹', action: 'navigate:trail' },
  { id: 'cmd.settings', kind: 'command', title: '设置', subtitle: '记录、保留与快捷键', keywords: 'settings shezhi 设置', action: 'navigate:settings' },
  { id: 'cmd.merge', kind: 'command', title: '整理文字', subtitle: '合并换行并清理多余空格', keywords: 'merge lines hebing 换行 整理', action: `recipe:${RECIPE_IDS.cleanText}` },
  { id: 'cmd.ocr', kind: 'command', title: '截图提取文字', subtitle: '截图后离线识别并整理文字', keywords: 'ocr shibie 提字 识别', action: `recipe:${RECIPE_IDS.captureToCleanText}` },
  { id: 'cmd.export', kind: 'command', title: '导出任务', subtitle: '把任务内容导出为 Markdown', keywords: 'export daochu 导出', action: 'navigate:shelf' },
  // 第三批：速记。搜索「suji / 速记 / note」都能直接开一条
  { id: 'cmd.note', kind: 'command', title: '速记', subtitle: '随手记一笔，可钉在桌面', keywords: 'note suji biji 速记 笔记', action: 'note' },
  { id: 'cmd.stepshot', kind: 'command', title: '步骤捕手 StepShot', subtitle: '点击自动截帧标注序号，一键生成图文 SOP 或步骤长图', keywords: 'stepshot sop guide buzhou bushou 步骤 教程 捕手', action: 'stepshot' }
];

module.exports = { libraryPinyinMatches, pinyinForms, scoreText, searchCandidates, searchAppCandidates, COMMANDS, RECIPE_IDS, isSubsequence, ...require('./search-command') };

// Keep full bodies in the main process. Only send a matched fragment to the ranker.
function matchingExcerpt(text, query) {
  if (!text || !query) return '';
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  return index < 0 ? '' : text.slice(index,index+query.length);
}

function appendLibraryCandidates(candidates,store,value) {
  const path = require('node:path');
  for (const note of value ? store.data.notes : []) {
    candidates.push({id:'note:'+note.id,kind:'command',action:'note:'+note.id,
      title:note.customTitle || note.title || '速记', subtitle:'速记 · '+String(note.text||'').slice(0,80),
      keywords:matchingExcerpt(note.text,value)});
  }
  for (const item of value ? store.data.items : store.listItems({ limit: 200 })) {
    if (item.meta?.workspace) {
      const type = item.meta.workspace;
      candidates.push({id:item.id,kind:'command',action:'document:'+item.id,title:item.title,
        subtitle:type === 'calendar' ? '日程 · '+item.meta.date+' '+(item.meta.time||'') : '文档 · '+String(item.text||'').slice(0,80),
        keywords:matchingExcerpt(item.text,value)});
      continue;
    }
    candidates.push({
      id: item.id,
      kind: 'content',
      contentKind: item.kind,
      title: item.title,
      subtitle: item.kind==='image' ? `${item.source?.appName||'本机'} 图片` : item.text ? item.text.slice(0,80) : path.basename(item.filePath||''),
      keywords: [item.source?.appName, path.basename(item.filePath||''),matchingExcerpt(item.text,value)].join(' '),
      itemId: item.id
    });
  }
}
module.exports.appendLibraryCandidates = appendLibraryCandidates;
