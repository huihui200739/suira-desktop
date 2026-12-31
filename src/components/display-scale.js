'use strict';

// A monitor switch can change the backing scale without resizing the CSS viewport.
window.watchDisplayScale = function watchDisplayScale(redraw) {
  let query;
  function arm() {
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    query.addEventListener('change', changed, { once: true });
  }
  function changed() {
    arm();
    redraw(window.devicePixelRatio);
  }
  arm();
  return () => query.removeEventListener('change', changed);
};
