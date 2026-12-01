'use strict';

/**
 * Context-aware dynamic quick actions based on foreground application.
 * Matches executable/process name FIRST so browser tabs mentioning "Visual Studio Code"
 * remain classified as reading/browser rather than dev IDE.
 */

const CONTEXT_SCENES = [
  {
    id: 'dev',
    label: '开发场景',
    match: /(^|\b)(code|cursor|windsurf|idea64|webstorm|pycharm|goland|clion|devenv|windowsterminal|wt|powershell|pwsh|cmd|bash|mintty|zed|sublime_text)(\b|\.|$)/i,
    actions: ['text-clean', 'ocr', 'markdown', 'clipboard']
  },
  {
    id: 'chat',
    label: '沟通场景',
    match: /(^|\b)(wechat|weixin|feishu|lark|dingtalk|qq|tim|slack|teams|outlook|thunderbird|telegram|discord)(\b|\.|$)/i,
    actions: ['capture', 'voice', 'island', 'translate']
  },
  {
    id: 'reading',
    label: '阅读场景',
    match: /(^|\b)(chrome|msedge|firefox|arc|brave|opera|vivaldi|acrobat|foxit|sumatrapdf|zotero|obsidian|notion)(\b|\.|$)/i,
    actions: ['capture-translate', 'ocr', 'note', 'translate']
  },
  {
    id: 'design',
    label: '视觉场景',
    match: /(^|\b)(figma|photoshop|illustrator|afterfx|premiere|blender|xd|affinity|sketch|canva)(\b|\.|$)/i,
    actions: ['capture', 'edit-image', 'pin', 'island']
  }
];

function matchScene(text) {
  for (const scene of CONTEXT_SCENES) {
    if (scene.match.test(text)) return scene;
  }
  return null;
}

function detectContextScene(appName = '', windowTitle = '') {
  const safeApp = typeof appName === 'string' ? appName.trim() : '';
  const safeTitle = typeof windowTitle === 'string' ? windowTitle.trim() : '';
  if (!safeApp && !safeTitle) return null;

  const scene = (safeApp ? matchScene(safeApp) : null) || (safeTitle ? matchScene(safeTitle) : null);
  if (!scene) return null;
  return {
    id: scene.id,
    label: scene.label,
    appName: safeApp.replace(/\.exe$/i, ''),
    actions: scene.actions.slice()
  };
}

module.exports = { detectContextScene, CONTEXT_SCENES };
