'use strict';

const assert = require('node:assert/strict');
const {
  listOnboardingPresets,
  getOnboardingPreset,
  buildOnboardingPlan,
  SEEDED_RECIPES
} = require('../lib/onboarding-presets');
const {
  KeyWatchProbe,
  ALT_PEEK_VK_CODES,
  ALT_PEEK_EXCLUDE_VK_CODES
} = require('../lib/key-watch');

let passed = 0;
function t(name, fn) {
  fn();
  passed += 1;
  console.log('  PASS ', name);
}

console.log('\n== 60 秒冷启动预设 ==');

t('返回 4 套有效身份预设', () => {
  const list = listOnboardingPresets();
  assert.equal(list.length, 4);
  assert.deepEqual(list.map(p => p.id), ['balanced', 'developer', 'designer', 'minimal']);
  for (const item of list) {
    assert.ok(item.name && item.summary && Array.isArray(item.highlights) && item.highlights.length >= 2);
  }
});

t('未知 presetId 回落默认 balanced', () => {
  assert.equal(getOnboardingPreset('nonexistent').id, 'balanced');
});

t('developer 预设预装离线组合动作并绑定到数字键，且不覆盖用户已有绑定', () => {
  const plan = buildOnboardingPlan('developer', {
    currentBindings: { '1': { type: 'url', target: 'https://example.com', name: '示例' } },
    currentRecipes: []
  });
  assert.equal(plan.preset.id, 'developer');
  assert.equal(plan.settingsPatch.panelCompact, false);
  assert.equal(plan.settingsPatch.panelGuideSeen, true);
  assert.equal(plan.bindings['1'].type, 'url', '不覆盖已有键位');
  assert.equal(plan.bindings['2'].type, 'recipe');
  assert.equal(plan.recipes.length, 3);
  assert.ok(SEEDED_RECIPES.every(r => r.steps.length > 0 && r.commit?.action === 'output.copy'));
});

t('minimal 预设开启紧凑面板', () => {
  const plan = buildOnboardingPlan('minimal', {});
  assert.equal(plan.settingsPatch.panelCompact, true);
  assert.equal(plan.recipes.length, 1);
});

console.log('\n== Alt-Hold Peek 键码与排除键 ==');

t('ALT_PEEK_VK_CODES 监听 Alt 且排除修饰键与常用字母数字', () => {
  assert.deepEqual([...ALT_PEEK_VK_CODES], [0x12]);
  assert.ok(ALT_PEEK_EXCLUDE_VK_CODES.includes(0x09), '排除 Tab (Alt+Tab)');
  assert.ok(ALT_PEEK_EXCLUDE_VK_CODES.includes(0x10), '排除 Shift (Alt+Shift)');
  assert.ok(ALT_PEEK_EXCLUDE_VK_CODES.includes(0x11), '排除 Ctrl');
  assert.ok(ALT_PEEK_EXCLUDE_VK_CODES.includes(0x43), '排除 C (Alt+C)');
});

t('KeyWatchProbe 支持 vkCodes + excludeVkCodes 参数拼装', () => {
  const probe = new KeyWatchProbe({
    vkCodes: [0x12],
    excludeVkCodes: [0x09, 0x10],
    nativeHost: 'C:\\fake\\key-watch-host.exe'
  });
  const args = probe._buildArgs([0x12]);
  assert.deepEqual(args, ['-VkCodes', '18', '-ExcludeVkCodes', '9,16', '-PollMs', '25']);
});

console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
