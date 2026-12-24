'use strict';
const {listOnboardingPresets,buildOnboardingPlan}=require('./onboarding-presets');
function registerOnboardingIpc({windowIpc,store,queuePanelConfiguration,globalShortcutsEnabled,
  currentShortcutReport,commitPanelConfiguration,registerShortcuts,setupMomentaryProbe,
  broadcast,publicSettings,panelState,openOnboardingWindow,closeOnboardingWindow,onOnboardingClosed}) {
  windowIpc.handle('onboarding:presets', () => ({
    ok: true,
    presets: listOnboardingPresets(),
    globalEnabled: globalShortcutsEnabled(),
    altHoldPeek: store.getSettings().altHoldPeek !== false,
    conflictPreview: currentShortcutReport()
  }));
  windowIpc.handle('onboarding:open', (_event, options = {}) => {
    if (typeof openOnboardingWindow !== 'function') return { ok: false, error: '当前环境不支持独立引导窗口' };
    return openOnboardingWindow({ replay: Boolean(options?.replay) });
  });
  windowIpc.handle('onboarding:close', async (_event, payload = {}) => {
    closeOnboardingWindow?.();
    await onOnboardingClosed?.({
      completed: Boolean(payload?.completed),
      skipped: Boolean(payload?.skipped),
      openMain: Boolean(payload?.openMain),
      presetId: typeof payload?.presetId === 'string' ? payload.presetId : ''
    });
    return { ok: true };
  });
  windowIpc.handle('onboarding:apply', (_event, payload) => queuePanelConfiguration(async () => {
    const plan = buildOnboardingPlan(payload?.presetId || 'balanced', {
      currentBindings: store.getPanelBindings(),
      currentRecipes: store.data.recipes || []
    });
    const prevGlobal = globalShortcutsEnabled();
    const extraSettings = { ...plan.settingsPatch };
    if (typeof payload?.altHoldPeek === 'boolean') extraSettings.altHoldPeek = payload.altHoldPeek;
    if (typeof payload?.enableGlobalShortcuts === 'boolean') extraSettings.globalShortcutsEnabled = payload.enableGlobalShortcuts;
    const saved = await commitPanelConfiguration(plan.bindings, {}, { recipes: plan.recipes, extraSettings });
    if (!saved.ok) return saved;
    if (typeof payload?.enableGlobalShortcuts === 'boolean' && payload.enableGlobalShortcuts !== prevGlobal) {
      registerShortcuts();
    }
    await setupMomentaryProbe();
    broadcast('panel:changed');
    const settings = publicSettings();
    broadcast('settings:changed', settings);
    return { ok: true, preset: plan.preset.id, settings, state: panelState() };
  }));
}
module.exports={registerOnboardingIpc};
