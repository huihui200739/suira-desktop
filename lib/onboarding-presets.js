'use strict';

const { cleanBindingMap } = require('./panel-bindings');
const { cleanRecipe, listRecipes } = require('./recipes');
const BUILTIN_RECIPE_IDS = new Set((listRecipes() || []).map(r => r.id));

const SEEDED_RECIPES = [
  {
    id: 'user.ocr-clean-copy',
    version: 1,
    title: '提取并整理文字后复制',
    steps: [
      { action: 'ocr.local', onError: 'stop' },
      { action: 'text.merge-lines', onError: 'stop' },
      { action: 'text.clean', onError: 'continue' }
    ],
    commit: { action: 'output.copy', explicit: true }
  },
  {
    id: 'user.json-pretty-copy',
    version: 1,
    title: 'JSON 格式化并复制',
    steps: [
      { action: 'text.convert.json', onError: 'stop' }
    ],
    commit: { action: 'output.copy', explicit: true }
  },
  {
    id: 'user.extract-links-dedupe',
    version: 1,
    title: '提取链接并去重',
    steps: [
      { action: 'text.convert.links', onError: 'stop' },
      { action: 'text.convert.lines.unique-sort', onError: 'continue' }
    ],
    commit: { action: 'output.copy', explicit: true }
  },
  {
    id: 'user.clean-simplified',
    version: 1,
    title: '去空行并转简体',
    steps: [
      { action: 'text.merge-lines', onError: 'stop' },
      { action: 'text.convert.simplified', onError: 'continue' }
    ],
    commit: { action: 'output.copy', explicit: true }
  }
];

const ONBOARDING_PRESETS = [
  {
    id: 'balanced',
    name: '效率全能',
    badge: '推荐',
    summary: '保留完整键盘映射，预装常用离线组合动作，适合日常办公与知识整理。',
    highlights: ['Alt+C 截图 / Alt+V 剪贴板 / Alt+K 浮引岛', '预置 3 条离线组合动作', '完整 38 键空间记忆'],
    compact: false,
    recipeIds: ['user.ocr-clean-copy', 'user.extract-links-dedupe', 'user.clean-simplified'],
    bindings: {
      '1': { type: 'recipe', id: 'user.ocr-clean-copy', name: '提取并整理文字后复制' },
      '2': { type: 'recipe', id: 'user.clean-simplified', name: '去空行并转简体' }
    }
  },
  {
    id: 'developer',
    name: '研发极客',
    badge: '代码',
    summary: '为开发者优化：JSON 格式化、链接提取与终端/代码高频工具直达数字键。',
    highlights: ['Alt+1 JSON 格式化 / Alt+2 提取链接去重', 'Alt+C 截图 / Alt+X 文本转换 / Alt+M 文档', '完整 38 键随时扩展脚本与 IDE'],
    compact: false,
    recipeIds: ['user.json-pretty-copy', 'user.extract-links-dedupe', 'user.ocr-clean-copy'],
    bindings: {
      '1': { type: 'recipe', id: 'user.json-pretty-copy', name: 'JSON 格式化并复制' },
      '2': { type: 'recipe', id: 'user.extract-links-dedupe', name: '提取链接并去重' },
      '3': { type: 'recipe', id: 'user.ocr-clean-copy', name: '提取并整理文字后复制' }
    }
  },
  {
    id: 'designer',
    name: '设计视觉',
    badge: '视觉',
    summary: '聚焦截图取色、改图美化、钉图对照与浮引岛素材暂存。',
    highlights: ['Alt+C 截图取色 / Alt+I 改图 / Alt+P 钉图', 'Alt+K 浮引岛素材暂存 / Alt+G 长截图', '预置「提取并整理文字」组合动作'],
    compact: false,
    recipeIds: ['user.ocr-clean-copy', 'user.extract-links-dedupe'],
    bindings: {
      '1': { type: 'recipe', id: 'user.ocr-clean-copy', name: '提取并整理文字后复制' }
    }
  },
  {
    id: 'minimal',
    name: '极简截图党',
    badge: '轻盈',
    summary: '只显示已绑定的高频核心键位，界面极简零干扰，同样支持全局盲打。',
    highlights: ['开启紧凑面板，零空键噪音', '聚焦截图、提取文字、钉图、剪贴板、翻译', '随时可在设置切回完整键位'],
    compact: true,
    recipeIds: ['user.ocr-clean-copy'],
    bindings: {}
  },
  {
    id:'study',name:'学习阅读',badge:'学习',compact:false,
    summary:'提取课程截图中的文字，整理段落并复制参考链接。',
    highlights:['截图识字与段落整理','数字键 1 提取文字、2 转简体、3 提取参考链接'],
    recipeIds:['user.ocr-clean-copy','user.clean-simplified','user.extract-links-dedupe'],
    bindings:{
      '1':{type:'recipe',id:'user.ocr-clean-copy',name:'提取并整理文字后复制'},
      '2':{type:'recipe',id:'user.clean-simplified',name:'去空行并转简体'},
      '3':{type:'recipe',id:'user.extract-links-dedupe',name:'提取链接并去重'}
    }
  }
];

function listOnboardingPresets() {
  return ONBOARDING_PRESETS.map(({ id, name, badge, summary, highlights, compact }) => ({
    id, name, badge, summary, highlights: highlights.slice(), compact
  }));
}

function getOnboardingPreset(presetId) {
  return ONBOARDING_PRESETS.find(item => item.id === presetId) || ONBOARDING_PRESETS[0];
}

const MAX_STORED_RECIPES = 50;

function buildOnboardingPlan(presetId, { currentBindings = {}, currentRecipes = [], maxRecipes = MAX_STORED_RECIPES } = {}) {
  const preset = getOnboardingPreset(presetId);
  const cap = Math.max(1, Math.min(MAX_STORED_RECIPES, Number(maxRecipes) || MAX_STORED_RECIPES));
  const existingRecipes = (Array.isArray(currentRecipes) ? currentRecipes.map(cleanRecipe).filter(Boolean) : []).slice(0, cap);
  const recipeById = new Map(existingRecipes.map(item => [item.id, item]));
  for (const seed of SEEDED_RECIPES) {
    if (!preset.recipeIds.includes(seed.id) || recipeById.has(seed.id)) continue;
    if (recipeById.size >= cap) break;
    const cleaned = cleanRecipe(seed);
    if (cleaned) recipeById.set(cleaned.id, cleaned);
  }
  // Clean existing bindings first and prune dangling recipe references so corrupt or deleted
  // entries do not shadow valid preset defaults, while preserving explicit `none` & built-in bindings.
  const sanitizedExisting = cleanBindingMap(currentBindings && typeof currentBindings === 'object' ? currentBindings : {});
  const validExisting = {};
  for (const [key, binding] of Object.entries(sanitizedExisting)) {
    if (binding?.type === 'recipe' && !recipeById.has(binding.id) && !BUILTIN_RECIPE_IDS.has(binding.id)) {
      continue;
    }
    validExisting[key] = binding;
  }
  const nextBindings = { ...validExisting };
  for (const [key, binding] of Object.entries(preset.bindings)) {
    if (Object.prototype.hasOwnProperty.call(validExisting, key)) continue;
    if (binding?.type === 'recipe' && !recipeById.has(binding.id)) continue;
    nextBindings[key] = binding;
  }
  const mergedBindings = cleanBindingMap(nextBindings);
  return {
    preset,
    bindings: mergedBindings,
    recipes: [...recipeById.values()],
    settingsPatch: {
      panelCompact: Boolean(preset.compact),
      onboardingPreset: preset.id,
      panelGuideSeen: true
    }
  };
}

module.exports = {
  SEEDED_RECIPES,
  ONBOARDING_PRESETS,
  listOnboardingPresets,
  getOnboardingPreset,
  buildOnboardingPlan
};
