'use strict';

/**
 * 38 键面板的自定义键位绑定（纯模型，便于测试）。
 *
 * 数据形态：一张「覆盖表」——键位字母 → 绑定描述。
 *   { type:'action', id:'capture' }                  内置面板动作
 *   { type:'app' | 'folder' | 'file', target, name } 本机路径
 *   { type:'url', target, name }                     网页（http/https）
 *   { type:'recipe', id, name }                     用户组合动作
 *   { type:'none' }                                  显式清空：出厂默认也不生效
 * 不在表里的键回落出厂默认（lib/keybindings.js 的 DEFAULT_KEY_BINDINGS）。
 *
 * 换位语义（对应用户「把截图功能换到其他键位」的说法）：把内置动作指派到
 * 新键时，与目标键的当前有效绑定互换——动作挪过来，目标键原有的内容挪到
 * 动作原来的键上，双方都不丢。
 */

const { PANEL_ACTIONS, DEFAULT_KEY_BINDINGS, KEY_ROWS, normalizeKey } = require('./keybindings');

const BINDING_TYPES = new Set(['action', 'app', 'folder', 'url', 'file', 'recipe', 'none']);
const VALID_KEYS = new Set(KEY_ROWS.flat());
const QUICKLINK_VARS = ['selection', 'clipboard', 'query'];
const QUICKLINK_TOKEN_RE = /\{(selection|clipboard|query)\}/gi;

function isQuicklinkTemplate(url) {
  if (typeof url !== 'string') return false;
  QUICKLINK_TOKEN_RE.lastIndex = 0;
  return QUICKLINK_TOKEN_RE.test(url);
}

function quicklinkVariables(url) {
  return new Set(Array.from(String(url).matchAll(/\{(selection|clipboard|query)\}/gi), match => match[1].toLowerCase()));
}

/**
 * 校验并解析含动态变量（{selection} / {clipboard} / {query}）的网页模板：
 * - 只允许 http: / https: 协议且禁止携带认证信息（username/password）；
 * - 动态参数强制经 encodeURIComponent 安全编码替换；
 * - 替换完成后二次校验 URL 合法性与协议白名单。
 */
function validateUrlTemplate(raw) {
  const target = String(raw || '').trim();
  if (!target || target.length > 4096 || /[\u0000-\u001F\u007F]/.test(target)) return null;
  // 把合法占位符暂替为安全字面量后再用 URL 校验协议与结构，保留原始模板中的 {var}
  const probe = target.replace(QUICKLINK_TOKEN_RE, 'suira_placeholder');
  try {
    const parsed = new URL(probe);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || !parsed.hostname) return null;
    // 禁止把占位符放在协议头位置
    const authority = /^https?:\/\/([^/?#\\]+)/i.exec(target);
    if (!authority || /[{}]/.test(authority[1]) || target.includes('\\')) return null;
    return { target: isQuicklinkTemplate(target) ? target : parsed.href, hostname: parsed.hostname };
  } catch {
    return null;
  }
}

function resolveQuicklinkUrl(templateUrl, context = {}) {
  const checked = validateUrlTemplate(templateUrl);
  if (!checked) return { ok: false, error: '不是有效的 http / https 网页模板' };
  const selection = String(context.selection ?? '').trim();
  const clipboard = String(context.clipboard ?? '').trim();
  const query = String(context.query ?? '').trim();

  try {
    const values = { selection, clipboard, query };
    if ([...quicklinkVariables(checked.target)].some(key => !values[key])) {
      return { ok: false, error: '链接缺少所需的选中文字、剪贴板内容或查询词' };
    }
    const resolved = checked.target.replace(QUICKLINK_TOKEN_RE, (_match, key) =>
      encodeURIComponent(values[key.toLowerCase()].slice(0, 2000).toWellFormed()));
    const finalParsed = new URL(resolved);
    if (finalParsed.protocol !== 'http:' && finalParsed.protocol !== 'https:') {
      return { ok: false, error: '解析后的协议不受支持' };
    }
    if (finalParsed.username || finalParsed.password) {
      return { ok: false, error: '不允许包含账号凭证的链接' };
    }
    return { ok: true, url: finalParsed.href, isTemplate: isQuicklinkTemplate(checked.target) };
  } catch {
    return { ok: false, error: '动态网页参数替换后网址无效' };
  }
}

function baseName(value) {
  return String(value || '').split(/[\\/]/).filter(Boolean).pop() || '';
}

/** 校验并规范化一个绑定；非法返回 null（调用方据此拒绝落盘）。 */
function cleanBinding(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.type === 'none') return { type: 'none' };
  const type = BINDING_TYPES.has(input.type) ? input.type : '';
  if (!type) return null;
  if(type==='recipe'){const id=String(input.id||'');if(!/^(?:user\.[a-zA-Z0-9_-]{1,80}|capture-to-clean-text|clean-text|collect-to-shelf)$/.test(id))return null;return {type,id,name:String(input.name||'组合动作').trim().slice(0,60)};}
  if (type === 'action') {
    const id = String(input.id || '').trim();
    if (!PANEL_ACTIONS[id] || !PANEL_ACTIONS[id].implemented) return null;
    return { type, id };
  }
  const target = String(input.target || '').trim();
  if (!target) return null;
  if (type === 'url') {
    const checked = validateUrlTemplate(target);
    if (!checked) return null;
    const fallbackName = checked.hostname.replace(/^www\./, '') || target;
    return { type, target: checked.target, name: String(input.name || fallbackName).trim().slice(0, 60) || fallbackName };
  }
  const fallbackName = baseName(target);
  return { type, target: target.slice(0, 4096), name: String(input.name || fallbackName).trim().slice(0, 60) || fallbackName };
}

/** 清洗整张覆盖表：非法条目丢弃，键位统一大写。 */
function cleanBindingMap(input) {
  const map = {};
  if (!input || typeof input !== 'object') return map;
  for (const [key, value] of Object.entries(input)) {
    const normalized = normalizeKey(key);
    if (!VALID_KEYS.has(normalized)) continue;
    const cleaned = cleanBinding(value);
    if (cleaned) map[normalized] = cleaned;
  }
  return map;
}

/** 某键当前的有效绑定：覆盖表优先，否则出厂默认；无绑定返回 {type:'none'}。 */
function effectiveBinding(bindings, key) {
  const normalized = normalizeKey(key);
  if (bindings && Object.prototype.hasOwnProperty.call(bindings, normalized)) {
    return bindings[normalized] || { type: 'none' };
  }
  return DEFAULT_KEY_BINDINGS[normalized] ? { type: 'action', id: DEFAULT_KEY_BINDINGS[normalized] } : { type: 'none' };
}

function bindingLabel(binding) {
  if (!binding || binding.type === 'none') return '空';
  if (binding.type === 'action') return PANEL_ACTIONS[binding.id]?.label || binding.id;
  return binding.name || binding.target || '未命名';
}

/**
 * 把一个绑定指派到键位上。
 * @param {object} bindings 当前覆盖表
 * @param {string} key 目标键位（字母/数字，大小写不限）
 * @param {object|null} binding 新绑定；null 等价于清除
 * @returns {{ok:boolean, error?:string, bindings:object, message:string, changed:boolean}}
 */
function assignPanelBinding(bindings, key, binding) {
  const normalized = normalizeKey(key);
  if (!VALID_KEYS.has(normalized)) return { ok: false, error: '未知的键位', bindings, message: '', changed: false };
  const cleaned = binding ? cleanBinding(binding) : { type: 'none' };
  if (!cleaned) return { ok: false, error: '绑定内容无效', bindings, message: '', changed: false };
  const next = { ...bindings };
  const previous = effectiveBinding(bindings, normalized);

  if (cleaned.type === 'none') {
    if (previous.type === 'none') {
      return { ok: true, bindings: next, message: `${normalized} 键本来就没有绑定`, changed: false };
    }
    next[normalized] = { type: 'none' };
    return { ok: true, bindings: next, message: `已清除 ${normalized} 键的「${bindingLabel(previous)}」`, changed: true };
  }

  if (cleaned.type === 'action') {
    const sameAction = (entry) => Boolean(entry) && entry.type === 'action' && entry.id === cleaned.id;
    if (sameAction(previous)) {
      return { ok: true, bindings: next, message: `「${bindingLabel(cleaned)}」本来就在 ${normalized} 键上`, changed: false };
    }
    // 未实现的占位动作（壁纸/长截图等）没有真实内容可保留，换位时视同空键
    const swapOut = previous.type === 'action' && !PANEL_ACTIONS[previous.id]?.implemented
      ? { type: 'none' }
      : previous;
    // 动作当前所在键（默认键位或已被用户换过的键）
    let homeKey = '';
    for (const candidate of VALID_KEYS) {
      if (candidate === normalized) continue;
      if (sameAction(effectiveBinding(bindings, candidate))) { homeKey = candidate; break; }
    }
    next[normalized] = cleaned;
    if (homeKey) {
      next[homeKey] = swapOut.type === 'none' ? { type: 'none' } : swapOut;
      const moved = swapOut.type === 'none'
        ? ''
        : `，${normalized} 键原来的「${bindingLabel(swapOut)}」换到 ${homeKey}`;
      return { ok: true, bindings: next, message: `「${bindingLabel(cleaned)}」已换到 ${normalized} 键${moved}`, changed: true };
    }
    const replaced = swapOut.type === 'none' ? '' : `，原「${bindingLabel(swapOut)}」已移除`;
    return { ok: true, bindings: next, message: `「${bindingLabel(cleaned)}」已绑到 ${normalized} 键${replaced}`, changed: true };
  }

  // 自定义绑定（应用 / 文件夹 / 网页 / 文件）：直接落到目标键
  next[normalized] = cleaned;
  const replaced = previous.type === 'none' ? '' : `，原「${bindingLabel(previous)}」已移除`;
  return { ok: true, bindings: next, message: `${normalized} 键已绑定「${bindingLabel(cleaned)}」${replaced}`, changed: true };
}

/** 左键拖动只允许移到空位；源和目标必须在同一次保存中更新。 */
function movePanelBinding(bindings, fromKey, toKey) {
  const from = normalizeKey(fromKey), to = normalizeKey(toKey);
  const reject = (error) => ({ ok: false, error, bindings, changed: false });
  if (!VALID_KEYS.has(from) || !VALID_KEYS.has(to)) return reject('未知的键位');
  const source = effectiveBinding(bindings, from);
  if (source.type === 'none' || !cleanBinding(source)) return reject('这个键没有可移动的绑定');
  if (from === to) return { ok: true, bindings, changed: false, message: '键位没有改变' };
  const target = effectiveBinding(bindings, to);
  const placeholder = target.type === 'action' && !PANEL_ACTIONS[target.id]?.implemented;
  if (target.type !== 'none' && !placeholder) return reject(`${to} 键已经绑定「${bindingLabel(target)}」，请移到空键位`);
  return {
    ok: true, changed: true,
    bindings: { ...bindings, [from]: { type: 'none' }, [to]: { ...source } },
    message: `「${bindingLabel(source)}」已移到 ${to} 键`
  };
}

const APP_EXTENSIONS = new Set(['.exe', '.bat', '.cmd', '.com', '.msi', '.appref-ms']);

function parseInternetShortcutUrl(content) {
  const match = /^\s*URL\s*=\s*(.+?)\s*$/im.exec(String(content || ''));
  if (!match) return '';
  const checked = validateUrlTemplate(match[1]);
  return checked ? checked.target : '';
}

function extractDroppedUrl(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  for (const line of lines) {
    const checked = validateUrlTemplate(line);
    if (checked) return checked;
  }
  return null;
}

/**
 * 将外部拖入随手面板的目标（本机路径或网页文本）归一化为合法绑定描述。
 * 纯函数便于测试；.lnk/.url 的磁盘读取由主进程完成并传入 resolvedTarget / shortcutUrl。
 */
function classifyDroppedTarget({ filePath = '', text = '', isDirectory = false, resolvedTarget = '', shortcutUrl = '' } = {}) {
  if (shortcutUrl) {
    const checked = validateUrlTemplate(shortcutUrl);
    if (checked) {
      const rawName = baseName(filePath).replace(/\.url$/i, '');
      const fallback = checked.hostname.replace(/^www\./, '') || checked.target;
      return cleanBinding({ type: 'url', target: checked.target, name: rawName || fallback });
    }
  }
  const effectivePath = String(resolvedTarget || filePath || '').trim();
  if (effectivePath) {
    const rawName = baseName(filePath || effectivePath).replace(/\.(lnk|exe|appref-ms|url)$/i, '');
    if (isDirectory) {
      return cleanBinding({ type: 'folder', target: effectivePath, name: rawName || baseName(effectivePath) });
    }
    const dot = effectivePath.lastIndexOf('.');
    const ext = dot >= 0 ? effectivePath.slice(dot).toLowerCase() : '';
    const type = APP_EXTENSIONS.has(ext) ? 'app' : 'file';
    return cleanBinding({ type, target: effectivePath, name: rawName || baseName(effectivePath) });
  }
  const url = extractDroppedUrl(text);
  if (url) {
    const fallback = url.hostname.replace(/^www\./, '') || url.target;
    return cleanBinding({ type: 'url', target: url.target, name: fallback });
  }
  return null;
}

module.exports = {
  BINDING_TYPES,
  VALID_KEYS,
  QUICKLINK_VARS,
  isQuicklinkTemplate,
  quicklinkVariables,
  validateUrlTemplate,
  resolveQuicklinkUrl,
  parseInternetShortcutUrl,
  extractDroppedUrl,
  classifyDroppedTarget,
  cleanBinding,
  cleanBindingMap,
  effectiveBinding,
  bindingLabel,
  assignPanelBinding,
  movePanelBinding
};
