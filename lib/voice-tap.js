'use strict';

// Only receive the selected key edges and a flag for a chord. All other
// keystrokes and mouse buttons stay inside the existing native input hook.
const { voiceTapVk } = require('./shortcuts');
function watchVoiceTap(key, callback, onFailure, {
  create = require('./native-input-bridge').createNativeKeyWatchAdapter,
  now = () => performance.now()
} = {}) {
  const vk = voiceTapVk(key);
  if (!vk) return null;
  let active = true, start;
  const excludeVkCodes = [];
  for (let other = 1; other <= 254; other++) {
    // VK_CONTROL mirrors either physical side.
    if (other !== vk && other !== 0x11) excludeVkCodes.push(other);
  }
  function fail(message) {
    if (!active) return;
    active = false;
    onFailure?.(message);
  }
  const watcher = create({
    tap:true, vkCodes:[vk], excludeVkCodes,
    onDown(tick = now()) { if (active && start === undefined) start = tick; },
    onUp({tainted, tick = now()} = {}) {
      if (start === undefined) return;
      const elapsed = (tick - start) >>> 0;
      start = undefined;
      if (active && !tainted && elapsed <= 400) return callback();
    },
    onError: fail
  });
  const started = watcher.start();
  if (watcher.status === 'error') return null;
  void started.catch(() => fail('单键监听启动失败'));
  return {
    get active() { return active; },
    stop() { active = false; start = undefined; void watcher.stop().catch(() => {}); }
  };
}
module.exports = { watchVoiceTap };
