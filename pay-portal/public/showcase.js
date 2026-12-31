// Homepage demos are local illustrations. They never use the extension or clipboard.
(() => {
  const routes = document.getElementById('other-downloads');
  document.addEventListener('click', event => {
    if (routes.open && (!routes.contains(event.target) || event.target.closest('a'))) routes.open = false;
  });
  routes.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !routes.open) return;
    routes.open = false;
    routes.querySelector('summary').focus();
  });
  const guide = document.getElementById('extension-guide');
  function showGuide() {
    if (location.hash === '#extension-guide') guide.open = true;
  }
  showGuide();
  window.addEventListener('hashchange', showGuide);
  document.querySelector('a[href="#extension-guide"]').addEventListener('click', () => { guide.open = true; });

  const post = document.querySelector('.post-demo');
  const action = document.getElementById('post-action');
  const preview = post.querySelector('.post-source');
  const hint = document.getElementById('post-status');
  const label = action.querySelector('span');
  const initial = [preview.textContent, hint.textContent, label.textContent];
  action.hidden = false;
  action.addEventListener('click', () => {
    const saved = post.classList.toggle('is-saved');
    [preview.textContent, hint.textContent, label.textContent] = saved
      ? ['江南短片 · 1 项', '已收进 · 含原文链接', '撤销']
      : initial;
  });

  // Reveal once. Keep everything visible with scripting disabled or reduced motion.
  const motion = matchMedia('(prefers-reduced-motion:no-preference)');
  if (motion.matches && 'IntersectionObserver' in window && Element.prototype.animate) {
    const entrance = new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        if (!isIntersecting) continue;
        entrance.unobserve(target);
        if (!motion.matches) continue;
        target.animate([
          { opacity:.5, transform:'translateY(22px)' },
          { opacity:1, transform:'translateY(0)' }
        ], { duration:480, delay:target.matches('.keys-sample') ? 70 : 0,
             fill:'backwards', easing:'cubic-bezier(.2,.72,.2,1)' });
      }
    });
    document.querySelectorAll('.sample, .studio, #stage-frame').forEach(el => entrance.observe(el));
  }

  // Native interpretations of React Bits' Magic Bento and Waves. Only paint
  // while the pointer is moving or easing back to rest.
  const interactive = matchMedia('(hover:hover) and (pointer:fine) and (prefers-reduced-motion:no-preference)');
  for (const card of document.querySelectorAll('.sample')) {
    let update = 0;
    card.addEventListener('pointermove', event => {
      if (!interactive.matches || event.pointerType !== 'mouse') return;
      cancelAnimationFrame(update);
      update = requestAnimationFrame(() => {
        const bounds = card.getBoundingClientRect();
        card.style.setProperty('--x', event.clientX - bounds.left + 'px');
        card.style.setProperty('--y', event.clientY - bounds.top + 'px');
      });
    });
  }

  const canvas = document.querySelector('.silk');
  const hero = canvas.parentElement;
  const context = canvas.getContext('2d');
  if (!context) return;
  // Rasterize the line work once per size. The pointer moves the composited
  // layer, so high-DPI screens don't redraw millions of pixels on every frame.
  function resize() {
    const width = hero.clientWidth;
    const height = hero.clientHeight;
    if (!width || !height) return;
    const scale = Math.min(devicePixelRatio, 2, 2400 / width);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    const ink = context.createLinearGradient(0, 0, width, 0);
    ink.addColorStop(0, '#417bff38');
    ink.addColorStop(.09, '#69aaff08');
    ink.addColorStop(.32, '#69aaff03');
    ink.addColorStop(.58, '#48c3ff5c');
    ink.addColorStop(.82, '#4787ff80');
    ink.addColorStop(1, '#9268ff52');
    const mobile = width <= 800;
    const y = height * (mobile ? .8 : .69);
    const size = Math.min(width / 1.8, height);
    context.strokeStyle = ink;
    context.lineWidth = .85;
    for (let n = 0; n < 36; n++) {
      const t = n / 35;
      context.beginPath();
      context.moveTo(-1, y - size * (.18 - .42*t));
      context.bezierCurveTo(width * .32, y + size * (.56 - .54*t),
        width * .56, y + size * (.04 + .4*t),
        width * .76, y - size * (.09 + .16*t));
      context.bezierCurveTo(width * .86, y - size * (.16 + .39*t),
        width * .91, y - size * (.19 + .52*t),
        width + 1, y - size * (.1 + .5*t));
      context.stroke();
    }
  }
  new ResizeObserver(resize).observe(hero);

  const archive = hero.querySelector('.archive');
  const folder = archive.querySelector('.folder');
  let frame = 0;
  function reset() {
    cancelAnimationFrame(frame);
    canvas.style.removeProperty('transform');
    folder.style.removeProperty('rotate');
    folder.style.removeProperty('translate');
  }
  hero.addEventListener('pointermove', event => {
    if (!interactive.matches || event.pointerType !== 'mouse') return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const area = hero.getBoundingClientRect();
      const bounds = archive.getBoundingClientRect();
      const y = (event.clientY - area.y) / area.height - .5;
      canvas.style.transform = 'skewY(' + y * 3 + 'deg)';
      const inside = archive.contains(event.target);
      folder.style.rotate = inside ? ((event.clientX - bounds.x) / bounds.width - .5) * 5 + 'deg' : '';
      folder.style.translate = inside ? '0 ' + ((event.clientY - bounds.y) / bounds.height - .5) * 12 + 'px' : '';
    });
  });
  hero.addEventListener('pointerleave', reset);
  interactive.addEventListener('change', reset);
})();
