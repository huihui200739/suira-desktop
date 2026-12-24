(() => {
  // Keep the main CTA usable on networks where the download subdomain
  // cannot resolve or complete TLS. HEAD never records a download.
  const fallback = document.querySelector('[data-origin-download]');
  const latest = 'https://download.suira.me/Suira-Setup.exe';
  if (fallback && ['suira.me','www.suira.me'].includes(location.hostname)) {
    fetch(latest, { method:'HEAD', mode:'no-cors', credentials:'omit', cache:'no-store',
      signal:AbortSignal.timeout(4500) }).catch(() => {
      for (const link of document.links) if (link.href === latest) link.href = fallback.href;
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
