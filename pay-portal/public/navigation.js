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
    choose(origin); // Safe even when clicked before the subdomain finishes resolving.
    const probe = async url => {
      const start = performance.now();
      try {
        const r = await fetch(url, { headers:{Range:'bytes=0-49151'}, credentials:'omit',
          redirect:'error', cache:'no-store', signal:AbortSignal.timeout(3500) });
        if (r.status !== 206 || !/^bytes 0-49151\/\d+$/.test(r.headers.get('Content-Range')) ||
            r.headers.get('Content-Length') !== '49152') {
          await r.body?.cancel();
          return Infinity;
        }
        const data = new Uint8Array(await r.arrayBuffer());
        if (data.length === 49152 && data[0] === 77 && data[1] === 90) return performance.now()-start;
      } catch { /* DNS, TLS, timeout, or interruption while receiving the body */ }
      return Infinity;
    };
    if (downloadLinks.length) {
      const main = probe(origin);
      const dedicated = probe(edge).then(ms => {
        if (Number.isFinite(ms)) choose(edge);
        return ms;
      });
      Promise.all([main,dedicated]).then(([a,b]) => {
        if (!Number.isFinite(Math.min(a,b))) choose('/download-fast.html#start');
        else choose(b <= a+500 ? edge : origin);
      });
    }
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
