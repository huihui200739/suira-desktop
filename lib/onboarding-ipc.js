'use strict';
const {listOnboardingPresets,buildOnboardingPlan}=require('./onboarding-presets');
function registerOnboardingIpc({windowIpc,store,queuePanelConfiguration,globalShortcutsEnabled,
  currentShortcutReport,commitPanelConfiguration,registerShortcuts,setupMomentaryProbe,
  broadcast,publicSettings,panelState}) {
  windowIpc.handle('onboarding:presets', () => ({
    ok: true,
    presets: listOnboardingPresets(),
    globalEnabled: globalShortcutsEnabled(),
    altHoldPeek: store.getSettings().altHoldPeek !== false,
    conflictPreview: currentShortcutReport()
  }));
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
