'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
const { SuiraStore } = require('../lib/store');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed += 1;
  console.log('  PASS ', name);
}

(async () => {
  console.log('\n== 60 秒冷启动预设 ==');

  await t('返回 5 套有效身份预设', () => {
    const list = listOnboardingPresets();
    assert.equal(list.length, 5);
    assert.deepEqual(list.map(p => p.id), ['balanced', 'developer', 'designer', 'minimal', 'study']);
    for (const item of list) {
      assert.ok(item.name && item.summary && Array.isArray(item.highlights) && item.highlights.length >= 2);
    }
  });

  await t('未知 presetId 回落默认 balanced', () => {
    assert.equal(getOnboardingPreset('nonexistent').id, 'balanced');
  });

  await t('developer 预设预装离线组合动作并绑定到数字键，且不覆盖用户已有绑定与显式 none', () => {
    const plan = buildOnboardingPlan('developer', {
      currentBindings: {
        '1': { type: 'url', target: 'https://example.com', name: '示例' },
        '2': { type: 'none' },
        '3': { type: 'corrupt-kind', target: '' } // corrupt entry should NOT block preset default
      },
      currentRecipes: []
    });
    assert.equal(plan.preset.id, 'developer');
    assert.equal(plan.settingsPatch.panelCompact, false);
    assert.equal(plan.settingsPatch.panelGuideSeen, true);
    assert.equal(plan.bindings['1'].type, 'url', '不覆盖已有键位');
    assert.equal(plan.bindings['2'].type, 'none', '保留显式清空');
    assert.equal(plan.bindings['3'].type, 'recipe', '损坏条目不遮蔽有效默认');
    assert.equal(plan.recipes.length, 3);
    assert.ok(SEEDED_RECIPES.every(r => r.steps.length > 0 && r.commit?.action === 'output.copy'));
  });

  await t('失效的用户配方绑定会被清理且不遮蔽预设默认，同时保留内置配方与显式 none', () => {
    const plan = buildOnboardingPlan('developer', {
      currentBindings: {
        '1': { type: 'recipe', id: 'user.missing', name: '已删除的旧配方' },
        '2': { type: 'none' },
        '4': { type: 'recipe', id: 'clean-text', name: '内置整理文字' }
      },
      currentRecipes: []
    });
    assert.equal(plan.bindings['1'].id, 'user.json-pretty-copy', '失效旧配方引用应被替换成预设默认');
    assert.equal(plan.bindings['2'].type, 'none', '保留显式清空');
    assert.equal(plan.bindings['4'].id, 'clean-text', '保留内置配方绑定');
  });

  await t('已有 50 条组合动作时不会超限追加也不会绑定未保存的配方', () => {
    const full = Array.from({ length: 50 }, (_, i) => ({
      id: `user.existing-${i}`,
      title: `配方 ${i}`,
      steps: [{ action: 'text.clean', onError: 'stop' }],
      commit: { action: 'output.copy' }
    }));
    const plan = buildOnboardingPlan('developer', { currentBindings: {}, currentRecipes: full });
    assert.equal(plan.recipes.length, 50);
    assert.equal(plan.bindings['1'], undefined, '未落盘的配方不得绑定到键位');
  });

  await t('minimal 预设开启紧凑面板', () => {
    const plan = buildOnboardingPlan('minimal', {});
    assert.equal(plan.settingsPatch.panelCompact, true);
    assert.equal(plan.recipes.length, 1);
  });

  await t('altHoldPeek、onboardingPreset 与 snippetExpanderEnabled 可持久保存并重载恢复', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-onboarding-store-'));
    try {
      const file = path.join(dir, 'data.json');
      const store = new SuiraStore(file);
      await store.updateSettings({ altHoldPeek: false, onboardingPreset: 'developer', snippetExpanderEnabled: true });
      assert.equal(store.getSettings().altHoldPeek, false);
      assert.equal(store.getSettings().onboardingPreset, 'developer');
      assert.equal(store.getSettings().snippetExpanderEnabled, true);

      const reloaded = new SuiraStore(file);
      await reloaded.load();
      assert.equal(reloaded.getSettings().altHoldPeek, false);
      assert.equal(reloaded.getSettings().onboardingPreset, 'developer');
      assert.equal(reloaded.getSettings().snippetExpanderEnabled, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log('\n== Alt-Hold Peek 键码与排除键 ==');

  await t('ALT_PEEK_VK_CODES 监听 Alt 且排除修饰键与常用字母数字', () => {
    assert.deepEqual([...ALT_PEEK_VK_CODES], [0x12]);
    assert.ok(ALT_PEEK_EXCLUDE_VK_CODES.includes(0x09), '排除 Tab (Alt+Tab)');
    assert.ok(ALT_PEEK_EXCLUDE_VK_CODES.includes(0x10), '排除 Shift (Alt+Shift)');
    assert.ok(ALT_PEEK_EXCLUDE_VK_CODES.includes(0x11), '排除 Ctrl');
    assert.ok(ALT_PEEK_EXCLUDE_VK_CODES.includes(0x43), '排除 C (Alt+C)');
  });

  await t('KeyWatchProbe 支持 vkCodes + excludeVkCodes 参数拼装', () => {
    const probe = new KeyWatchProbe({
      vkCodes: [0x12],
      excludeVkCodes: [0x09, 0x10],
      nativeHost: 'C:\\fake\\key-watch-host.exe'
    });
    const args = probe._buildArgs([0x12]);
    assert.deepEqual(args, ['-VkCodes', '18', '-ExcludeVkCodes', '9,16', '-PollMs', '25']);
  });

  console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
})().catch((err) => { console.error(err); process.exit(1); });
