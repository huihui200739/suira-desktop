(function () {
  const STORAGE_KEY = "suira_license_key_v3";
  const CHECKOUT_KEY = "suira_checkout_key_v1";
  const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test(
    navigator.userAgent || "",
  );

  const $ = (id) => document.getElementById(id);
  const stageFrame = $("stage-frame");
  const stageImg = $("stage-img");
  const stageCaption = $("stage-caption");
  const stageZoom = $("stage-zoom");
  const shotDialog = $("shot-dialog");
  const shotDialogImg = $("shot-dialog-img");
  const shotDialogClose = $("shot-dialog-close");
  const sheet = $("pay-sheet");
  const statusNotice = $("status-notice");
  const startActions = $("start-actions");
  const btnGenerateQr = $("btn-generate-qr");
  const qrPanel = $("qr-panel");
  const qrImg = $("qr-img");
  const qrBindMeta = $("qr-bind-meta");
  const unpaidActions = $("unpaid-actions");
  const btnVerify = $("btn-verify");
  const btnRefreshQr = $("btn-refresh-qr");
  const mobilePayWrap = $("mobile-pay-wrap");
  const btnMobileAlipay = $("btn-mobile-alipay");
  const certPanel = $("cert-panel");
  const certEmailDisplay = $("cert-email-display");
  const certKeyDisplay = $("cert-key-display");
  const btnCertCopy = $("btn-cert-copy");
  const btnCertDownload = $("btn-cert-download");
  const btnCertLaunch = $("btn-cert-launch");
  const recoverInput = $("recover-input");
  const btnRecover = $("btn-recover");
  const recoverMsg = $("recover-msg");
  const productStatusText = $("product-status-text");
  const productDot = $("product-dot");
  const verifyBadge = $("verify-badge");

  let activeKey = "";
  let available = false;
  let loadingProduct = false;
  let currentPriceLabel = "¥9.90";
  let consultSeq = 0;

  // Keep the product preview operable with both pointer and keyboard input.
  const stageTabs = [...document.querySelectorAll(".stage-tab")];
  let previewRequest = 0;
  const darkPreview = matchMedia("(prefers-color-scheme:dark)");
  const stageTheme = $("stage-theme");
  let manualTheme = false;
  let dialogSource;
  const activeTab = () => document.querySelector(".stage-tab.is-active");
  const sourceFor = control => stageTheme.getAttribute("aria-pressed") === "true"
    ? control.dataset.darkShot : control.dataset.shot;
  function setPreviewTheme(dark) {
    stageTheme.setAttribute("aria-pressed", String(dark));
    activateStageTab(activeTab());
    if (shotDialog.open) showScreenshot(dialogSource);
  }
  if (stageTheme) {
    stageTheme.setAttribute("aria-pressed", String(darkPreview.matches));
    // Keep the initial screenshot lazy, even on a dark desktop.
    stageImg.src = sourceFor(activeTab());
    stageTheme.addEventListener("click", () => {
      manualTheme = true;
      setPreviewTheme(stageTheme.getAttribute("aria-pressed") !== "true");
    });
    darkPreview.addEventListener("change", () => {
      if (!manualTheme) setPreviewTheme(darkPreview.matches);
    });
  }

  async function activateStageTab(tab, { moveFocus = false } = {}) {
    if (!tab) return;
    stageTabs.forEach((candidate) => {
      const selected = candidate === tab;
      candidate.classList.toggle("is-active", selected);
      candidate.setAttribute("aria-selected", String(selected));
      candidate.setAttribute("tabindex", selected ? "0" : "-1");
    });

    const nextSrc = sourceFor(tab);
    const nextAlt = tab.getAttribute("data-alt") || tab.textContent.trim();
    const nextCaption = tab.querySelector("b").textContent;
    stageFrame.setAttribute("aria-labelledby", tab.id);
    const request = ++previewRequest;
    if (moveFocus) tab.focus({ preventScroll:true });
    $("tour-description").textContent = tab.dataset.description;
    const preview = new Image();
    preview.src = nextSrc;
    stageFrame.setAttribute("aria-busy", "true");
    stageCaption.textContent = nextCaption + " · 加载中…";
    stageZoom.disabled = true;
    try {
      await preview.decode();
    } catch {
      if (request !== previewRequest) return;
      stageFrame.removeAttribute("aria-busy");
      stageCaption.textContent = "图片未加载，点页签重试";
      stageImg.style.visibility = "hidden";
      return;
    }
    if (request !== previewRequest) return;
    stageFrame.removeAttribute("aria-busy");
    stageImg.style.visibility = "";
    stageImg.src = nextSrc;
    stageImg.alt = nextAlt;
    stageCaption.textContent = nextCaption;
    stageZoom.disabled = false;
    if (matchMedia("(prefers-reduced-motion:no-preference)").matches) {
      stageImg.animate([{opacity:.65, transform:"translateY(4px)"}, {opacity:1, transform:"none"}], {duration:190, easing:"ease-out"});
    }
  }

  function showScreenshot(control) {
    dialogSource = control;
    $("shot-scroll").classList.remove("full");
    shotDialogImg.setAttribute("aria-pressed", "false");
    $("shot-error").hidden = true;
    shotDialogImg.alt = control.dataset.alt;
    shotDialogImg.setAttribute("aria-label", control.dataset.alt + "，查看原始尺寸");
    shotDialogImg.src = sourceFor(control);
    if (!shotDialog.open) shotDialog.showModal();
  }
  shotDialogImg?.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      shotDialogImg.click();
    }
  });
  shotDialogImg?.addEventListener("click", event => {
    const view = $("shot-scroll");
    const x = event.detail ? event.offsetX / shotDialogImg.width : .5;
    const y = event.detail ? event.offsetY / shotDialogImg.height : .5;
    const full = view.classList.toggle("full");
    shotDialogImg.setAttribute("aria-pressed", String(full));
    if (full) {
      view.scrollLeft = x * shotDialogImg.width - view.clientWidth / 2;
      view.scrollTop = y * shotDialogImg.height - view.clientHeight / 2;
    }
  });
  shotDialogImg?.addEventListener("error", () => { $("shot-error").hidden = false; });
  stageZoom?.addEventListener("click", () => showScreenshot(activeTab()));
  stageImg?.addEventListener("click", () => stageZoom.click());
  document.querySelectorAll(".shot-link").forEach(button => {
    button.addEventListener("click", () => showScreenshot(button));
  });
  shotDialogClose?.addEventListener("click", () => shotDialog?.close());
  shotDialog?.addEventListener("click", (event) => {
    if (event.target === shotDialog) shotDialog.close();
  });

  stageTabs.forEach((tab) => {
    tab.addEventListener("click", () => activateStageTab(tab));
    tab.addEventListener("keydown", (event) => {
      const currentIndex = stageTabs.indexOf(tab);
      let nextIndex;
      switch (event.key) {
        case "ArrowDown":
        case "ArrowRight":
          nextIndex = (currentIndex + 1) % stageTabs.length;
          break;
        case "ArrowUp":
        case "ArrowLeft":
          nextIndex = (currentIndex - 1 + stageTabs.length) % stageTabs.length;
          break;
        case "Home":
          nextIndex = 0;
          break;
        case "End":
          nextIndex = stageTabs.length - 1;
          break;
        default:
          return;
      }
      event.preventDefault();
      activateStageTab(stageTabs[nextIndex], { moveFocus: true });
    });
  });

  function generateLicenseKey() {
    const bytes = new Uint8Array(12);
    if (window.crypto && crypto.getRandomValues) {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++)
        bytes[i] = Math.floor(Math.random() * 256);
    }
    let raw = "";
    for (let i = 0; i < bytes.length; i++)
      raw += ALPHABET[bytes[i] % ALPHABET.length];
    return `SUIRA-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  }

  function normalizeKey(val) {
    let s = String(val || "").trim();
    if (/^suira-/i.test(s)) s = s.toUpperCase();
    return s;
  }

  function setNotice(kind, message) {
    if (!message) {
      statusNotice.hidden = true;
      return;
    }
    statusNotice.hidden = false;
    statusNotice.className =
      "notice" +
      (kind === "ok"
        ? " notice--ok"
        : kind === "err"
          ? " notice--err"
          : kind === "amber"
            ? " notice--amber"
            : "");
    const dotClass = kind === "ok" ? "dot" : "dot dot--amber";
    statusNotice.innerHTML = `<span class="${dotClass}" aria-hidden="true" style="margin-top:6px;"></span><span></span>`;
    statusNotice.lastElementChild.textContent = message;
  }

  function renderQr(qrImageUrl, qrPayText) {
    if (
      qrImageUrl &&
      /^https?:\/\/[^/]*mobilecodec\.alipay\.com/i.test(qrImageUrl)
    ) {
      qrImg.onerror = () => {
        const qrApi = window.SuiraQR || window.QRCode;
        if (qrPayText && qrApi && typeof qrApi.toDataURL === "function") {
          qrApi.toDataURL(
            qrPayText,
            { width: 324, margin: 1, errorCorrectionLevel: "M" },
            (err, dataUrl) => {
              if (!err && dataUrl) {
                qrImg.onerror = null;
                qrImg.src = dataUrl;
                qrPanel.hidden = false;
              }
            },
          );
        }
      };
      qrImg.src = qrImageUrl;
      qrPanel.hidden = false;
      return;
    }
    const qrApi = window.SuiraQR || window.QRCode;
    const target = qrPayText || qrImageUrl;
    if (!target || !qrApi || typeof qrApi.toDataURL !== "function") {
      qrPanel.hidden = true;
      return;
    }
    qrApi.toDataURL(
      target,
      { width: 324, margin: 1, errorCorrectionLevel: "M" },
      (err, dataUrl) => {
        if (err || !dataUrl) {
          qrPanel.hidden = true;
          return;
        }
        qrImg.src = dataUrl;
        qrPanel.hidden = false;
      },
    );
  }

  function showPaidState(key) {
    activeKey = key;
    localStorage.setItem(STORAGE_KEY, key);

    startActions.hidden = true;
    qrPanel.hidden = true;
    unpaidActions.hidden = true;
    mobilePayWrap.hidden = true;
    certPanel.hidden = false;
    certKeyDisplay.textContent = key;
    certEmailDisplay.textContent = "已通过支付宝官方核验 · 请立即保存许可证凭证";
    setNotice(
      "ok",
      "付款已确认。打开随序激活，或复制密钥到随序设置里激活。",
    );
    requestAnimationFrame(() => {
      if (certPanel.hidden) return;
      const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      certPanel.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    });
  }

  async function consultKey(key, createLinkIfNeeded = true) {
    const cleanKey = normalizeKey(key);
    if (!cleanKey) return;
    if (createLinkIfNeeded) {
      activeKey = cleanKey;
      localStorage.setItem(STORAGE_KEY, cleanKey);
    }
    certPanel.hidden = qrPanel.hidden = mobilePayWrap.hidden = true;
    unpaidActions.hidden = true;
    startActions.hidden = !createLinkIfNeeded;
    recoverMsg.hidden = createLinkIfNeeded;
    btnRecover.disabled = true;

    const seq = ++consultSeq;
    btnGenerateQr.disabled = true;
    btnVerify.disabled = true;
    btnRefreshQr.disabled = true;
    setNotice("amber", "正在核验订单…");

    try {
      const res = await fetch("/api/consult", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          externalBuyerId: cleanKey,
          createLinkIfNeeded,
        }),
      });
      const data = await res.json();
      if (seq !== consultSeq) return;

      if (!res.ok || !data.ok) {
        qrPanel.hidden = true;
        certPanel.hidden = true;
        setNotice(
          "err",
          data.message || data.subMsg || "核验失败，请稍后重试。",
        );
        return;
      }

      if (data.allowed) {
        recoverMsg.hidden = true;
        showPaidState(cleanKey);
        return;
      }

      if (!createLinkIfNeeded) {
        setNotice("amber", "暂未确认付款，请检查识别码或稍后再试。");
        return;
      }

      // Unpaid: show crisp QR code bound to the current order key
      certPanel.hidden = true;
      unpaidActions.hidden = false;
      qrBindMeta.textContent = `订单识别码：${cleanKey}`;

      const qrTarget = data.purchaseQrCode || "";
      const qrPayText = data.purchaseQrText || data.purchaseUrl || "";
      if (qrTarget || qrPayText) {
        renderQr(qrTarget, qrPayText);
        setNotice(
          "amber",
          `请用支付宝扫码支付 ${currentPriceLabel}，再点击「我已完成支付，领取密钥」。`,
        );
      } else {
        qrPanel.hidden = true;
        setNotice(
          "err",
          "暂未获取到支付宝付款二维码，请点击「刷新二维码」重试。",
        );
      }

      // Only show deep-link button on mobile browsers where alipays:// actually works
      if (IS_MOBILE && data.purchaseUrl) {
        btnMobileAlipay.href = data.purchaseUrl;
        mobilePayWrap.hidden = false;
      } else {
        mobilePayWrap.hidden = true;
      }
    } catch {
      if (seq !== consultSeq) return;
      setNotice("err", "网络连接失败，请稍后重试。");
    } finally {
      if (seq === consultSeq) {
        btnGenerateQr.disabled = loadingProduct;
        btnRecover.disabled = false;
        btnVerify.disabled = false;
        btnRefreshQr.disabled = false;
      }
    }
  }

  async function loadProduct() {
    loadingProduct = true;
    try {
      const res = await fetch("/api/product", { signal: AbortSignal.timeout(10000) });
      const data = await res.json();
      if (data.ok && data.enabled) {
        productDot.className = "dot";
        productStatusText.textContent = "支付宝付款";
        const opt =
          data.product &&
          Array.isArray(data.product.charging_options) &&
          data.product.charging_options[0];
        if (opt && opt.price) {
          const formatted = `¥${opt.price}`;
          available = true;
          currentPriceLabel = formatted;
          btnGenerateQr.disabled = false;
          document.querySelectorAll("[data-price]").forEach((el) => {
            el.textContent = formatted;
          });
          btnGenerateQr.textContent = `购买随序 Pro`;
        }
        verifyBadge.textContent = data.verified
          ? "支付宝 RSA2 验签通过"
          : "支付宝官方网关直连";
      } else {
        productDot.className = "dot dot--amber";
        productStatusText.textContent = data.configured
          ? data.capabilityStatus || "状态异常"
          : "暂时无法购买";
      }
    } catch {
      productDot.className = "dot dot--amber";
      productStatusText.textContent = "网络暂不可用";
    }
    loadingProduct = false;
    if (!available) {
      verifyBadge.textContent = "仍可查询已有订单";
      btnGenerateQr.disabled = false;
      btnGenerateQr.textContent = "未获取到价格，点此重试";
    }
  }

  const free = $("plan-free");
  const pro = $("plan-pro");
  function selectPlan(isPro) {
    free.setAttribute("aria-pressed", String(!isPro));
    pro.setAttribute("aria-pressed", String(isPro));
    $("plan-basic").hidden = isPro;
    $("plan-plus").hidden = !isPro;
  }
  // A repeated link to the current fragment does not fire hashchange.
  document.querySelector('header a[href="#checkout"]').addEventListener("click", () => selectPlan(true));
  free.onclick = () => selectPlan(false);
  pro.onclick = () => selectPlan(true);
  function followPlanAnchor() {
    if (location.hash === "#checkout") selectPlan(true);
    if (location.hash === "#allowances") $("allowances").open = true;
  }
  followPlanAnchor();
  window.addEventListener("hashchange", followPlanAnchor);
  document.querySelector('a[href="#allowances"]').onclick = () => { $("allowances").open = true; };

  function validateAndStart() {
    const savedKey = normalizeKey(localStorage.getItem(STORAGE_KEY) || "");
    const keyToUse = activeKey || savedKey || generateLicenseKey();
    localStorage.setItem(STORAGE_KEY, keyToUse);
    sessionStorage.setItem(CHECKOUT_KEY, keyToUse);
    location.href = "/cashier.html";
  }

  $("open-cashier").addEventListener("click", validateAndStart);
  $("close-pay").addEventListener("click", () => sheet.close());
  sheet.addEventListener("close", () => {
    ++consultSeq;
    activeKey = "";
    qrPanel.hidden = certPanel.hidden = mobilePayWrap.hidden = true;
    unpaidActions.hidden = startActions.hidden = statusNotice.hidden = recoverMsg.hidden = true;
    $("recover").open = false;
    recoverInput.value = "";
    btnGenerateQr.disabled = loadingProduct;
    btnRecover.disabled = false;
    if (location.hash === "#recover") history.replaceState(null, "", location.pathname + location.search);
  });
  btnGenerateQr.addEventListener("click", () => {
    if (loadingProduct) return;
    if (!available) {
      btnGenerateQr.disabled = true;
      btnGenerateQr.textContent = "正在查询价格…";
      loadProduct();
      return;
    }
    sheet.showModal();
    sheet.scrollTop = 0;
    consultKey(normalizeKey(localStorage.getItem(STORAGE_KEY) || "") || generateLicenseKey());
  });
  btnVerify.addEventListener("click", () => {
    if (!activeKey) return validateAndStart();
    consultKey(activeKey);
  });
  btnRefreshQr.addEventListener("click", () => {
    if (!activeKey) return validateAndStart();
    consultKey(activeKey);
  });

  btnCertCopy.addEventListener("click", async () => {
    if (!activeKey) return;
    try {
      await navigator.clipboard.writeText(activeKey);
      btnCertCopy.textContent = "✓ 已复制密钥";
      setTimeout(() => {
        btnCertCopy.textContent = "复制许可证密钥";
      }, 1600);
    } catch {
      btnCertCopy.textContent = "请选中上方密钥手动复制";
    }
  });

  btnCertLaunch.addEventListener("click", async () => {
    if (!activeKey) return;
    try {
      await navigator.clipboard.writeText(activeKey);
    } catch {}
    const tip = $("cert-launch-tip");
    if (tip) {
      tip.hidden = false;
      tip.textContent =
        "请在浏览器中选择「打开」。若未启动随序，可复制密钥到随序设置中激活。";
    }
    window.location.href = `suira://activate?key=${encodeURIComponent(activeKey)}`;
  });

  btnCertDownload.addEventListener("click", () => {
    if (!activeKey) return;
    const lines = [
      "========================================",
      "随序 SUIRA Pro · 正式许可证凭证",
      "========================================",
      "",
      `许可证密钥：${activeKey}`,
      "保存提醒：付款后请下载并妥善保存此许可证凭证",
      "授权类型：一次性买断（永久有效，最多可用于 2 台电脑）",
      "收款托管：支付宝即刻收（DIRECT_afb4dc262986303788566930c717598c）",
      `保存时间：${new Date().toLocaleString("zh-CN")}`,
      "",
      "激活步骤：",
      "1. 打开随序 SUIRA 桌面端，进入「设置」或点击面板下方的授权状态",
      "2. 粘贴上方许可证密钥并点击「激活」",
      "3. 换机或重装系统时，可在旧电脑解绑后继续使用此密钥恢复",
      "",
    ].join("\r\n");
    const blob = new Blob([lines], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `suira-pro-license-${activeKey.slice(-4).toLowerCase()}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  btnRecover.addEventListener("click", async () => {
    const key = normalizeKey(recoverInput.value);
    recoverMsg.hidden = false;
    if (!key) {
      recoverMsg.textContent = "请输入许可证文件中的订单识别码或许可证密钥。";
      return;
    }
    recoverMsg.textContent = "正在向支付宝核验此订单识别码…";
    await consultKey(key, false);
    if (!sheet.open || !certPanel.hidden) recoverMsg.hidden = true;
    else recoverMsg.textContent = "未能核验订单。请确认密钥无误，或在原购买设备的浏览器中继续。";
  });

  // Retire the previous email flow and scrub credentials from legacy query links.
  localStorage.removeItem("suira_license_email_v3");
  const params = new URLSearchParams(location.search);
  const urlKey = normalizeKey(params.get("key") || params.get("buyerId") || "");
  if (urlKey) history.replaceState(null, "", `${location.pathname}${location.hash}`);

  function openRecovery() {
    if (location.hash !== "#recover") return;
    if (!sheet.open) sheet.showModal();
    $("recover").open = true;
    recoverInput.value = normalizeKey(localStorage.getItem(STORAGE_KEY) || "");
    recoverInput.focus({ preventScroll:true });
    $("recover").scrollIntoView({block:"center"});
  }
  window.addEventListener("hashchange", openRecovery);
  document.querySelectorAll('a[href="#recover"]').forEach(link => link.addEventListener("click", () => {
    if (location.hash === "#recover") openRecovery();
  }));
  recoverInput.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) btnRecover.click();
  });
  openRecovery();
  loadProduct();
  if (urlKey) {
    if (!sheet.open) sheet.showModal();
    consultKey(urlKey, false);
  }
})();

// The crop tool reads only the local landscape asset.
(() => {
  const byId = id => document.getElementById(id);
  const surface = byId("demo");
  const photo = byId("lake");
  const selection = byId("capture-selection");
  const controls = surface.querySelector(".crop-actions");
  const archive = byId("print-photo").closest("a");
  const measure = byId("selection-measure");
  const live = byId("capture-live-label");
  const hint = live.textContent;
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  let width, height, box, gesture, timer, imageWidth, imageHeight, imageX, imageY, controlsWidth, controlsHeight;

  function announce(text) {
    live.textContent = text;
    clearTimeout(timer);
    timer = setTimeout(() => { live.textContent = hint; }, 3500);
  }

  function pixels() {
    // Read dimensions only on resize, before writing selection styles.
    const sx = photo.naturalWidth / imageWidth;
    const sy = photo.naturalHeight / imageHeight;
    return [Math.round((box.x + imageX) * sx),
      Math.round((box.y + imageY) * sy),
      Math.round(box.w * sx), Math.round(box.h * sy)];
  }

  function paint({x,y,w,h}) {
    w = clamp(w, 82, width-24);
    h = clamp(h, 55, height-132);
    x = clamp(x, 12, width-w-12);
    y = clamp(y, 42, height-h-12);
    box = {x,y,w,h};
    Object.assign(selection.style, {left:x+"px", top:y+"px", width:w+"px", height:h+"px"});
    controls.style.left = clamp(x+w-controlsWidth, 8, width-controlsWidth-8)+"px";
    const above = y + h + controlsHeight + 20 > height;
    controls.style.top = (above ? y - controlsHeight - 12 : y + h + 12) + "px";
    selection.classList.toggle("above", above);
    selection.classList.toggle("inset", above && y < 106);
    measure.style.left = Math.min(above && y < 106 ? 6 : 0, width-x-110) + "px";
    const [, , pw, ph] = pixels();
    const size = pw ? pw+" × "+ph : "";
    if (measure.textContent !== size) measure.textContent = size;
  }

  function reset() {
    width = surface.clientWidth;
    height = surface.clientHeight;
    const image = photo.getBoundingClientRect();
    imageWidth = image.width;
    imageHeight = image.height;
    const bounds = surface.getBoundingClientRect();
    imageX = bounds.left - image.left;
    imageY = bounds.top - image.top;
    controlsWidth = controls.offsetWidth;
    controlsHeight = controls.offsetHeight;
    const w = Math.min(width * .68, imageWidth * .24, 425);
    const h = Math.min(w * .5, height * .29);
    paint({x:(width-w)/2, y:height-h-32, w, h});
  }
  const observer = new ResizeObserver(reset);
  observer.observe(surface);
  observer.observe(controls);
  photo.addEventListener("load", reset);
  byId("reset").addEventListener("click", reset);
  reset();

  surface.addEventListener("pointerdown", e => {
    if (e.button || !e.isPrimary || controls.contains(e.target)) return;
    const inside = selection.contains(e.target);
    if (!inside && e.pointerType === "touch") return;
    surface.focus({preventScroll:true});
    surface.setPointerCapture(e.pointerId);
    const bounds = surface.getBoundingClientRect();
    gesture = {id:e.pointerId, startX:e.clientX, startY:e.clientY,
      action:e.target.dataset.corner || (inside ? "move" : "draw"),
      origin:inside ? box : {x:clamp(e.clientX-bounds.left,12,width-12), y:clamp(e.clientY-bounds.top,42,height-12),w:0,h:0}};
  });
  surface.addEventListener("pointermove", e => {
    if (e.pointerId !== gesture?.id) return;
    const {startX,startY,action,origin:{x,y,w,h}} = gesture;
    const dx=e.clientX-startX, dy=e.clientY-startY;
    if (action === "move") return paint({x:x+dx,y:y+dy,w,h});
    if (action === "draw") {
      const right=clamp(x+dx,12,width-12), bottom=clamp(y+dy,42,height-12);
      return paint({x:Math.min(x,right),y:Math.min(y,bottom),w:Math.abs(right-x),h:Math.abs(bottom-y)});
    }
    const left = action.endsWith("w") ? clamp(x+dx,12,x+w-82) : x;
    const top = action.startsWith("n") ? clamp(y+dy,42,y+h-55) : y;
    const right = action.endsWith("e") ? clamp(x+w+dx,x+82,width-12) : x+w;
    const bottom = action.startsWith("s") ? clamp(y+h+dy,y+55,height-12) : y+h;
    paint({x:left,y:top,w:right-left,h:bottom-top});
  });
  surface.addEventListener("lostpointercapture", () => { gesture=null; });
  surface.addEventListener("keydown", e => {
    if (e.key === "Escape") return reset();
    if (e.target !== surface) return;
    const delta = {ArrowUp:[0,-4],ArrowDown:[0,4],ArrowLeft:[-4,0],ArrowRight:[4,0]}[e.key];
    if (!delta) return;
    e.preventDefault();
    const {x,y,w,h}=box, [dx,dy]=delta;
    paint(e.shiftKey ? {x,y,w:w+dx,h:h+dy} : {x:x+dx,y:y+dy,w,h});
  });

  async function exportCrop(action) {
    try {
      const [x,y,w,h] = pixels();
      if (!w || !h) return announce("图片尚未载入，请稍后重试");
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d").drawImage(photo,x,y,w,h,0,0,w,h);
      if (action === "collect") {
        const print = byId("print-photo");
        print.src = canvas.toDataURL("image/png");
        print.classList.add("collected");
        byId("folder-label").textContent = "已收进「江南短片」 · 再截一张 ↘";
        archive.focus({preventScroll:true});
        const observer = new IntersectionObserver(([entry]) => {
          if (!entry.isIntersecting) return;
          observer.disconnect();
          archive.classList.add("filed");
          setTimeout(() => archive.classList.remove("filed"), 750);
        });
        observer.observe(archive);
        if (location.hash === "#play") history.replaceState(null, "", location.pathname + location.search);
        byId("top").scrollIntoView();
        return;
      }
      const data = new Promise(resolve => canvas.toBlob(resolve,"image/png"));
      if (action === "copy") {
        try {
          await navigator.clipboard.write([new ClipboardItem({"image/png":data})]);
          return announce("选区已复制，试试粘贴到聊天窗口");
        } catch {
          return announce("浏览器未允许复制，请点下载图标保存");
        }
      }
      const a=document.createElement("a");
      a.href=URL.createObjectURL(await data);
      a.download="Suira-"+w+"x"+h+".png";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      announce("已开始下载选区图片");
    } catch {
      announce("图片导出失败，请刷新后重试");
    }
  }
  for (const action of ["collect", "save", "copy"]) {
    byId(action).onclick = () => exportCrop(action);
  }
})();
