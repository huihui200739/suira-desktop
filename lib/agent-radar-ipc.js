'use strict';

const ACTIONS = new Set([
  'open-dir', 'reveal-log', 'copy-summary', 'to-shelf', 'dismiss-waiting', 'restore-waiting'
]);

function registerAgentRadarIpc({
  handle, service, openPath, showItemInFolder, copyText, addToShelf
} = {}) {
  if (typeof handle !== 'function' || !service) throw new TypeError('缺少 IPC handler 或会话服务');
  handle('agents:snapshot', async (_event, options) =>
    service.getSnapshot({ force: Boolean(options?.force) }));
  handle('agents:watch', async (_event, payload) =>
    service.setWatching(Boolean(payload?.active)));
  handle('agents:action', async (_event, payload) => {
    if (!payload || typeof payload !== 'object' || !ACTIONS.has(payload.type)) {
      throw new Error('无效的会话操作');
    }
    if (payload.sessionId !== undefined
      && (typeof payload.sessionId !== 'string' || payload.sessionId.length > 600)) {
      throw new Error('无效的会话标识');
    }
    return service.performAction(payload, { openPath, showItemInFolder, copyText, addToShelf });
  });
  handle('agents:settings:update', async (_event, patch) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('无效的看板设置');
    }
    const allowed = {};
    if (Object.hasOwn(patch, 'greetingName')) {
      if (typeof patch.greetingName !== 'string') throw new Error('称呼必须是文本');
      allowed.greetingName = patch.greetingName.trim().slice(0, 24);
    }
    if (Object.hasOwn(patch, 'notifyWaiting')) {
      if (typeof patch.notifyWaiting !== 'boolean') throw new Error('通知选项必须是布尔值');
      allowed.notifyWaiting = patch.notifyWaiting;
    }
    if (!Object.keys(allowed).length || Object.keys(patch).some(key => !['greetingName', 'notifyWaiting'].includes(key))) {
      throw new Error('无效的看板设置');
    }
    return service.updateSettings(allowed);
  });
}

module.exports = { registerAgentRadarIpc, ACTIONS };
