(() => {
  // Test real installer data. For a large download, body throughput matters
  // much more than which connection finished TLS first.
  const linksToInstaller = [...document.querySelectorAll('a[data-auto-download]')];
  const artifact = linksToInstaller[0]?.pathname.split('/').pop();
  if (['suira.me','www.suira.me'].includes(location.hostname) &&
      /^Suira-\d+\.\d+\.\d+-x64\.exe$/.test(artifact) && window.AbortSignal?.timeout) {
    const origin = '/download/' + artifact;
    const other = location.hostname === 'suira.me' ? 'www.suira.me' : 'suira.me';
    const routes = [origin, 'https://download.suira.me/' + artifact, 'https://' + other + origin];
    const fallback = '/download-fast.html#start';
    const status = document.getElementById('download-route');
    const sample = 256 * 1024;
    let pending, checkedAt, waiting = false;

    async function probe(url, signal) {
      try {
        const start = performance.now();
        const r = await fetch(url+'?probe=1', {
          headers:{Range:'bytes=0-'+(sample-1)}, credentials:'omit', redirect:'error', cache:'no-store', signal
        });
        const headersAt = performance.now();
        const range = /^bytes 0-(\d+)\/(\d+)$/.exec(r.headers.get('Content-Range'));
        if (r.status !== 206 || !range || +range[1] !== sample-1 || +range[2] < sample ||
            Number(r.headers.get('Content-Length')) !== sample) {
          await r.body?.cancel();
          return;
        }
        const data = new Uint8Array(await r.arrayBuffer());
        const end = performance.now();
        if (signal.aborted || data.length !== sample || data[0] !== 77 || data[1] !== 90) return;
        return {url, rate:sample/Math.max(1,end-headersAt), elapsed:end-start};
      } catch { /* DNS, TLS, timeout, or interrupted transfer */ }
    }

    function measure() {
      if (pending || (checkedAt !== undefined && performance.now()-checkedAt < 120000)) return;
      if (status) status.textContent = '自动测速中…';
      const signal = AbortSignal.timeout(6000);
      pending = Promise.all(routes.map(url => probe(url,signal))).then(results => {
        const valid = results.filter(Boolean).sort((a,b) => b.rate-a.rate || a.elapsed-b.elapsed);
        const best = valid[0];
        const url = best?.url || fallback;
        for (const a of linksToInstaller) a.href = url;
        if (status) {
          status.textContent = !best ? '已切换到分段下载' : valid.length > 1 ? '已选最快线路' : '已选可用线路';
          status.title = valid.map(r => new URL(r.url,location.href).hostname+' · 采样 '+(r.rate/1000).toFixed(2)+' MB/s').join('\n');
        }
        checkedAt = performance.now();
        pending = null;
        return url;
      });
    }

    for (const link of linksToInstaller) {
      link.addEventListener('pointerenter',measure);
      link.addEventListener('focus',measure);
      link.addEventListener('click',async event => {
        if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        measure();
        if (!pending) return;
        event.preventDefault();
        if (waiting) return;
        waiting = true;
        const label = link.lastChild;
        const text = label?.nodeType === 3 ? label.nodeValue : null;
        if (text) label.nodeValue = '测速中…';
        link.setAttribute('aria-busy','true');
        const url = await pending;
        link.removeAttribute('aria-busy');
        if (text) label.nodeValue = text;
        waiting = false;
        location.assign(url);
      });
    }
    measure();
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
    const show = quick && heroActions && (heroActions.getBoundingClientRect().bottom <= edge || quick.matches(":focus-within"));
    let current = sections.findLastIndex(el => el && el.getBoundingClientRect().top <= edge + 52);
    if (!heroActions) {
      current = Math.max(0,current);
      if (scrollY + innerHeight >= document.documentElement.scrollHeight - 2) {
        const target = sections.findIndex(el => '#' + el.id === location.hash && el.getBoundingClientRect().top >= edge);
        current = target < 0 ? sections.length - 1 : target;
      }
    }
    header.classList.toggle("scrolled", scrollY > 12);
    if (quick && heroActions && quick.inert === show) {
      header.classList.toggle("has-actions", show);
      quick.inert = !show;
    }
    links.forEach((link,i) => {
      if (i === current && !link.hasAttribute("aria-current")) link.setAttribute("aria-current","location");
      else if (i !== current && link.hasAttribute("aria-current")) link.removeAttribute("aria-current");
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
