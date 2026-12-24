(() => {
  // A successful HEAD can still lead to a stalled body. Test two small ranges
  // below the download-count threshold, without credentials or a cached reply.
  const downloadLinks = [...document.querySelectorAll('a[data-auto-download]')];
  const artifact = downloadLinks[0]?.pathname.split('/').pop();
  if (['suira.me','www.suira.me'].includes(location.hostname) &&
      /^Suira-\d+\.\d+\.\d+-x64\.exe$/.test(artifact) && window.AbortSignal?.timeout) {
    const base = 'https://download.suira.me/';
    const edge = base + artifact;
    const origin = '/download/' + artifact;
    const choose = url => { for (const a of downloadLinks) a.href = url; };
    // A hostname cannot pin an anycast site. Prefer a verified Hong Kong
    // connection, then other healthy routes. Only try a third host on LAX.
    const alternate = 'https://' + (location.hostname === 'suira.me' ? 'www.suira.me' : 'suira.me') + origin;
    let best, extra;
    const deadline = AbortSignal.timeout(3500);
    const hongKongDeadline = AbortSignal.timeout(7000);
    const probe = async url => {
      const start = performance.now();
      if (deadline.aborted) return;
      const controller = new AbortController();
      const stop = () => controller.abort();
      deadline.addEventListener('abort',stop,{once:true});
      try {
        const r = await fetch(url, { headers:{Range:'bytes=0-49151'}, credentials:'omit',
          redirect:'error', cache:'no-store', signal:controller.signal });
        if (r.status !== 206 || !/^bytes 0-49151\/\d+$/.test(r.headers.get('Content-Range')) ||
            r.headers.get('Content-Length') !== '49152') {
          await r.body?.cancel();
          return;
        }
        const route = r.headers.get('X-Suira-Route');
        if (route === 'HKG') {
          deadline.removeEventListener('abort',stop);
          if (hongKongDeadline.aborted) return stop();
          hongKongDeadline.addEventListener('abort',stop,{once:true});
        }
        if (route === 'LAX' && url !== alternate && best?.tier !== 0) extra ??= probe(alternate);
        const data = new Uint8Array(await r.arrayBuffer());
        if (data.length !== 49152 || data[0] !== 77 || data[1] !== 90) return;
        const tier = route === 'HKG' ? 0 : route === 'LAX' ? 2 : 1;
        const score = performance.now()-start - (url === edge ? 500 : 0);
        if (!best || tier < best.tier || (tier === best.tier && score < best.score)) {
          best = { tier, score, url };
          if (tier !== 2) choose(url);
        }
      } catch { /* DNS, TLS, timeout, or interruption while receiving the body */ }
      finally {
        deadline.removeEventListener('abort',stop);
        hongKongDeadline.removeEventListener('abort',stop);
      }
    };
    Promise.all([probe(origin),probe(edge)]).then(() => extra).then(() => {
      choose(best?.url || '/download-fast.html#start');
    });
  }
  const toggle = document.getElementById("menu-toggle");
  const nav = document.getElementById("primary-nav");
  if (!toggle || !nav) return;

  const setOpen = (open) => {
    nav.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "关闭导航" : "打开导航");
  };

  toggle.addEventListener("click", () => {
    setOpen(toggle.getAttribute("aria-expanded") !== "true");
  });
  nav.querySelectorAll("a").forEach((link) => {
    link.addEventListener("click", () => setOpen(false));
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && nav.classList.contains("is-open")) {
      event.preventDefault();
      setOpen(false);
      toggle.focus();
    }
  });

  const header = document.querySelector("header.wrap");
  const heroActions = document.querySelector(".intro .actions");
  const quick = header.querySelector(".quick-actions");
  const links = [...document.querySelectorAll('.nav-links a[href^="#"]:not([href="#recover"]),.versions a[href^="#"]')];
  const sections = links.map(link => document.getElementById(link.hash.slice(1)));
  let frame = 0;
  function syncNavigation() {
    frame = 0;
    const edge = header.getBoundingClientRect().bottom + 16;
    header.classList.toggle("scrolled", scrollY > 12);
    if (quick && heroActions) {
      const show = heroActions.getBoundingClientRect().bottom <= edge || quick.matches(":focus-within");
      header.classList.toggle("has-actions", show);
      quick.inert = !show;
    }
    let current = sections.findLastIndex(el => el && el.getBoundingClientRect().top <= edge + 52);
    if (!heroActions) {
      current = Math.max(0,current);
      if (scrollY + innerHeight >= document.documentElement.scrollHeight - 2) {
        const target = sections.findIndex(el => '#' + el.id === location.hash && el.getBoundingClientRect().top >= edge);
        current = target < 0 ? sections.length - 1 : target;
      }
    }
    links.forEach((link,i) => {
      if (i === current) link.setAttribute("aria-current","location");
      else link.removeAttribute("aria-current");
    });
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(syncNavigation); };
  quick?.addEventListener("focusout", schedule);
  window.addEventListener("scroll", schedule, {passive:true});
  window.addEventListener("resize", schedule);
  window.addEventListener("pageshow", schedule);
  window.addEventListener("hashchange", schedule);
  new ResizeObserver(schedule).observe(document.body);
  syncNavigation();
  document.addEventListener("pointerdown", event => {
    if (!nav.contains(event.target) && !toggle.contains(event.target)) setOpen(false);
  });
  document.addEventListener("focusin", event => {
    if (!nav.contains(event.target) && !toggle.contains(event.target)) setOpen(false);
  });
  matchMedia("(max-width: 800px)").addEventListener("change", () => setOpen(false));

  if (location.protocol === "https:") {
    try {
      const payload = JSON.stringify({ page: location.pathname || "/", ref: document.referrer || "" });
      fetch("/api/visit", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, keepalive: true }).catch(() => {});
    } catch {}
  }
})();
