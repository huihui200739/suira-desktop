'use strict';

/**
 * Dual-mode Alt interaction state machine:
 * - Clean short tap (<= tapMaxMs, untainted): toggles Quick Panel open/closed with focus.
 * - Long hold (>= holdDelayMs, untainted): opens Quick Panel in non-focus peek mode, stays visible
 *   for the entire duration Alt is held, and hides immediately on release or taint.
 */

function createAltPeekController({
  holdDelayMs = 360,
  tapMaxMs = 360,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  isBusy = () => false,
  isPanelVisible = () => false,
  isPanelActuallyVisible = null,
  showPanel = async () => {},
  hidePanel = () => {},
  sendPeek = () => {}
} = {}) {
  const checkHoldVisible = typeof isPanelActuallyVisible === 'function' ? isPanelActuallyVisible : isPanelVisible;
  let timer = null;
  let downAt = 0;
  let downWasVisible = false;
  let peekOpened = false;
  let down = false;
  let sessionGen = 0;

  function clearPending() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function resetPeek() {
    clearPending();
    if (!peekOpened) return false;
    peekOpened = false;
    sendPeek(false);
    return true;
  }

  function dismissPeek() {
    clearPending();
    if (!peekOpened) return false;
    peekOpened = false;
    sendPeek(false);
    hidePanel();
    return true;
  }

  function resetAll() {
    sessionGen += 1;
    down = false;
    downAt = 0;
    downWasVisible = false;
    dismissPeek();
  }

  function onDown() {
    clearPending();
    down = true;
    if (isBusy()) {
      downAt = 0;
      downWasVisible = false;
      return;
    }
    const gen = ++sessionGen;
    downAt = now();
    downWasVisible = Boolean(isPanelVisible());
    if (downWasVisible) return;
    timer = setTimer(async () => {
      timer = null;
      if (gen !== sessionGen || !down) return;
      if (isBusy() || checkHoldVisible()) return;
      peekOpened = true;
      await showPanel({ focus: false });
      if (gen !== sessionGen) return;
      if (peekOpened && down) {
        sendPeek(true);
      } else if (peekOpened && !down) {
        dismissPeek();
      }
    }, holdDelayMs);
  }

  function onUp(info = {}) {
    const timerPending = timer !== null;
    clearPending();
    down = false;
    const heldMs = downAt ? (now() - downAt) : Infinity;
    const wasVisible = downWasVisible;
    downAt = 0;
    downWasVisible = false;
    if (peekOpened) {
      dismissPeek();
      return 'dismiss-peek';
    }
    const withinTapWindow = timerPending || heldMs <= Math.max(tapMaxMs, holdDelayMs);
    if (info?.tainted || !withinTapWindow || isBusy()) return 'ignored';
    if (wasVisible) {
      hidePanel();
      return 'tap-hide';
    }
    showPanel({ focus: true });
    return 'tap-show';
  }

  return {
    get isPeekOpen() { return peekOpened; },
    onDown,
    onUp,
    resetPeek,
    dismissPeek,
    resetAll
  };
}

module.exports = { createAltPeekController };
