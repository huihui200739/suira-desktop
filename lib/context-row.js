'use strict';

/**
 * Context-aware dynamic quick actions based on foreground application.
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

function detectContextScene(appName = '', windowTitle = '') {
  const hay = `${String(appName || '')} ${String(windowTitle || '')}`.trim();
  if (!hay) return null;
  for (const scene of CONTEXT_SCENES) {
    if (scene.match.test(hay)) {
      return {
        id: scene.id,
        label: scene.label,
        appName: String(appName || '').replace(/\.exe$/i, ''),
        actions: scene.actions.slice()
      };
    }
  }
  return null;
}

module.exports = { detectContextScene, CONTEXT_SCENES };
