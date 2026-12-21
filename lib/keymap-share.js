'use strict';

/**
 * 38 键预设包导入导出（.suira-keymap.json）
 *
 * 安全设计原则：
 * 1. 导出时自动剔除本机绝对路径（app / folder / file），仅保留可移植的占位提示（不含路径隐私），
 *    完整保留内置动作（action）、动态参数网页（Quicklinks url）、组合动作（recipe）与显式清空（none）。
 * 2. 导入时执行严格 Schema 白名单校验：
 *    - 限制文件大小与格式版本；
 *    - 防御原型污染键（__proto__ / constructor / prototype）；
 *    - 绝不导入不受信任的本地可执行路径（app/file/folder）；
 *    - 仅接受合法 38 键、已实现内置动作、http(s) 网页模板与通过 cleanRecipe 白名单校验的组合动作。
 */

const { VALID_KEYS, cleanBinding, effectiveBinding } = require('./panel-bindings');
const { cleanRecipe } = require('./recipes');
const fs = require('node:fs/promises');

const SUIRA_KEYMAP_FORMAT = 'suira-keymap';
const SUIRA_KEYMAP_VERSION = 1;
const MAX_PACKAGE_BYTES = 512 * 1024;
const PORTABLE_TYPES = new Set(['action', 'url', 'recipe', 'none']);
const LOCAL_PATH_TYPES = new Set(['app', 'folder', 'file']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

async function readKeymapPackage(filePath) {
  const file = await fs.open(filePath, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return { ok: false, error: '请选择一个本地键位包文件' };
    if (stat.size > MAX_PACKAGE_BYTES) return { ok: false, error: '键位包文件超过 512KB 安全上限' };
    const buffer = Buffer.alloc(MAX_PACKAGE_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total > MAX_PACKAGE_BYTES) return { ok: false, error: '键位包文件超过 512KB 安全上限' };
    return validateAndParseKeymapPackage(buffer.toString('utf8', 0, total).replace(/^\uFEFF/, ''));
  } finally {
    await file.close();
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 导出用户当前 38 键自定义绑定与离线组合动作为安全可分享的 `.suira-keymap.json` 对象。
 */
function exportKeymapPackage({ bindings = {}, recipes = [], name = '', themePreset = '', includeUrls = true, recipesOnly = false } = {}) {
  const safeBindings = {};
  const portableLocalHints = [];
  const rawOverrides = !recipesOnly && isPlainObject(bindings) ? bindings : {};

  for (const key of VALID_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rawOverrides, key)) continue;
    const cleaned = cleanBinding(rawOverrides[key]);
    if (!cleaned) continue;
    if (LOCAL_PATH_TYPES.has(cleaned.type)) {
      // 隐私脱敏：绝不把 C:\Users\... 等本机绝对路径导出到分享包
      portableLocalHints.push({
        key,
        type: cleaned.type,
        name: '本地目标',
        portablePlaceholder: true
      });
      continue;
    }
    if (!includeUrls && cleaned.type === 'url') continue;
    if (PORTABLE_TYPES.has(cleaned.type)) {
      safeBindings[key] = cleaned;
    }
  }

  const safeRecipes = (Array.isArray(recipes) ? recipes : [])
    .map(cleanRecipe)
    .filter(Boolean)
    .slice(0, 50);

  let effectiveBoundCount = 0;
  for (const key of VALID_KEYS) {
    const eff = effectiveBinding(rawOverrides, key);
    if (eff && eff.type !== 'none') effectiveBoundCount += 1;
  }

  return {
    format: SUIRA_KEYMAP_FORMAT,
    version: SUIRA_KEYMAP_VERSION,
    exportedAt: new Date().toISOString(),
    name: String(name || '我的随序 38 键桌搭').trim().slice(0, 80) || '我的随序 38 键桌搭',
    ...(themePreset ? { themePreset: String(themePreset).slice(0, 40) } : {}),
    bindings: safeBindings,
    recipes: safeRecipes,
    portableLocalHints,
    stats: {
      overrideCount: Object.keys(safeBindings).length,
      effectiveBoundCount,
      recipeCount: safeRecipes.length,
      strippedLocalCount: portableLocalHints.length
    }
  };
}

/**
 * 严格 Schema 白名单校验并解析 `.suira-keymap.json` 字符串或对象。
 */
function validateAndParseKeymapPackage(rawInput) {
  let parsed = null;
  if (typeof rawInput === 'string') {
    if (!rawInput.trim()) return { ok: false, error: '键位包内容为空' };
    if (Buffer.byteLength(rawInput, 'utf8') > MAX_PACKAGE_BYTES) {
      return { ok: false, error: '键位包文件超过 512KB 安全上限' };
    }
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      return { ok: false, error: '键位包不是有效的 JSON 格式' };
    }
  } else if (isPlainObject(rawInput)) {
    parsed = rawInput;
  } else {
    return { ok: false, error: '键位包数据格式无效' };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: '键位包顶层结构必须为对象' };
  }
  if (parsed.format !== SUIRA_KEYMAP_FORMAT) {
    return { ok: false, error: '不是有效的随序键位包（format 字段不匹配）' };
  }
  if (parsed.version !== SUIRA_KEYMAP_VERSION) {
    return { ok: false, error: `不支持的键位包版本：${String(parsed.version ?? 'unknown')}` };
  }
  if (parsed.bindings !== undefined && !isPlainObject(parsed.bindings)) {
    return { ok: false, error: '键位包 bindings 字段必须为映射对象' };
  }
  if (parsed.recipes !== undefined && !Array.isArray(parsed.recipes)) {
    return { ok: false, error: '键位包 recipes 字段必须为数组' };
  }

  // 先清洗组合动作（recipes），供 recipe 绑定引用校验
  const recipes = [];
  const recipeIds = new Set();
  let rejectedRecipes = 0;
  for (const item of (parsed.recipes || [])) {
    if (recipes.length >= 50) break;
    const cleaned = cleanRecipe(item);
    if (!cleaned) {
      rejectedRecipes += 1;
      continue;
    }
    if (recipeIds.has(cleaned.id)) continue;
    recipeIds.add(cleaned.id);
    recipes.push(cleaned);
  }

  const BUILTIN_RECIPES = new Set(['capture-to-clean-text', 'clean-text', 'collect-to-shelf']);
  const bindings = Object.create(null);
  const skippedKeys = [];

  for (const [rawKey, rawVal] of Object.entries(parsed.bindings || {})) {
    if (FORBIDDEN_KEYS.has(rawKey)) {
      skippedKeys.push({ key: rawKey, reason: 'forbidden-key' });
      continue;
    }
    const key = String(rawKey).length === 1 ? rawKey.toUpperCase() : rawKey;
    if (!VALID_KEYS.has(key)) {
      skippedKeys.push({ key: rawKey, reason: 'invalid-key' });
      continue;
    }
    if (!isPlainObject(rawVal)) {
      skippedKeys.push({ key, reason: 'invalid-entry' });
      continue;
    }
    // 严格安全白名单：导入时拒绝一切本地路径类型（防止恶意键位包诱导打开任意可执行文件）
    if (LOCAL_PATH_TYPES.has(rawVal.type)) {
      skippedKeys.push({ key, reason: 'local-path-blocked' });
      continue;
    }
    if (!PORTABLE_TYPES.has(rawVal.type)) {
      skippedKeys.push({ key, reason: 'unsupported-type' });
      continue;
    }
    const cleaned = cleanBinding(rawVal);
    if (!cleaned) {
      skippedKeys.push({ key, reason: 'validation-failed' });
      continue;
    }
    if (cleaned.type === 'recipe' && !BUILTIN_RECIPES.has(cleaned.id) && !recipeIds.has(cleaned.id)) {
      skippedKeys.push({ key, reason: 'missing-recipe' });
      continue;
    }
    bindings[key] = cleaned;
  }

  const plainBindings = { ...bindings };
  const name = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 80) : '导入的键位包';

  return {
    ok: true,
    name: name || '导入的键位包',
    bindings: plainBindings,
    recipes,
    skippedKeys,
    rejectedRecipes,
    stats: {
      importedBindings: Object.keys(plainBindings).length,
      importedRecipes: recipes.length,
      skippedBindings: skippedKeys.length,
      rejectedRecipes
    }
  };
}

/**
 * 将校验通过的导入包合并到现有组合动作与键位覆盖表（支持 merge 或 replace 模式）。
 */
function mergeImportedKeymap({ currentBindings = {}, currentRecipes = [], imported, mode = 'merge' }) {
  if (!imported || !imported.ok) {
    return { ok: false, error: imported?.error || '无效的导入包' };
  }
  const preserve = mode === 'preserve';
  const nextBindings = mode === 'replace' ? {} : { ...currentBindings };
  let importedBindings = 0, importedRecipes = 0;
  const occupied = new Set();
  if (preserve) {
    for (const key of VALID_KEYS) {
      const binding = effectiveBinding(currentBindings,key);
      if (binding.type === 'action') occupied.add(binding.id);
    }
  }
  for (const [key,binding] of Object.entries(imported.bindings)) {
    if (preserve && (binding.type === 'none' || effectiveBinding(currentBindings,key).type !== 'none'
        || (binding.type === 'action' && occupied.has(binding.id)))) continue;
    if (binding.type === 'action') occupied.add(binding.id);
    nextBindings[key] = binding;
    importedBindings++;
  }

  const recipeMap = new Map();
  if (mode !== 'replace') {
    for (const r of currentRecipes) {
      if (r?.id) recipeMap.set(r.id, r);
    }
  }
  for (const r of imported.recipes) {
    if (!r?.id || (preserve && recipeMap.has(r.id))) continue;
    recipeMap.set(r.id, r);
    importedRecipes++;
  }
  if (recipeMap.size > 50) return { ok: false, error: '导入后组合动作将超过 50 个，请先整理现有组合动作' };
  const nextRecipes = [...recipeMap.values()];

  return {
    ok: true,
    bindings: nextBindings,
    recipes: nextRecipes,
    stats: { ...imported.stats, importedBindings, importedRecipes }
  };
}

module.exports = {
  SUIRA_KEYMAP_FORMAT,
  SUIRA_KEYMAP_VERSION,
  MAX_PACKAGE_BYTES,
  exportKeymapPackage,
  readKeymapPackage,
  validateAndParseKeymapPackage,
  mergeImportedKeymap
};
