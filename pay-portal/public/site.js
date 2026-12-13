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
  let currentPriceLabel = "¥9.90";
  let consultSeq = 0;

  // Keep the product preview operable with both pointer and keyboard input.
  const stageTabs = [...document.querySelectorAll(".stage-tab")];
  let stageTransitionTimer = null;

  function activateStageTab(tab, { moveFocus = false } = {}) {
    if (!tab) return;
    stageTabs.forEach((candidate) => {
      const selected = candidate === tab;
      candidate.classList.toggle("is-active", selected);
      candidate.setAttribute("aria-selected", String(selected));
      candidate.setAttribute("tabindex", selected ? "0" : "-1");
    });

    const nextSrc = tab.getAttribute("data-shot");
    const nextAlt = tab.getAttribute("data-alt") || tab.textContent.trim();
    const nextCaption = tab.getAttribute("data-caption") || "";
    stageFrame.setAttribute("aria-labelledby", tab.id);
    stageFrame.classList.toggle(
      "is-dark-shot",
      tab.getAttribute("data-dark") === "1",
    );
    stageImg.classList.add("is-fading");
    window.clearTimeout(stageTransitionTimer);
    stageTransitionTimer = window.setTimeout(() => {
      stageImg.src = nextSrc;
      stageImg.alt = nextAlt;
      stageCaption.textContent = nextCaption;
      stageImg.classList.remove("is-fading");
      syncShotDialog();
    }, 120);

    if (moveFocus) tab.focus();
  }

  function syncShotDialog() {
    if (!shotDialogImg) return;
    shotDialogImg.src = stageImg.currentSrc || stageImg.src;
    shotDialogImg.alt =
      stageImg.alt || "\u968f\u5e8f\u4ea7\u54c1\u754c\u9762\u9884\u89c8";
  }

  stageZoom?.addEventListener("click", () => {
    syncShotDialog();
    if (typeof shotDialog?.showModal === "function") shotDialog.showModal();
  });
  stageImg?.addEventListener("click", () => {
    syncShotDialog();
    if (typeof shotDialog?.showModal === "function") shotDialog.showModal();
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
        case "ArrowRight":
          nextIndex = (currentIndex + 1) % stageTabs.length;
          break;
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
      "支付宝官方核验通过！下方就是你的正式随序 Pro 许可证密钥，点「打开随序激活」或粘贴进客户端「许可证」弹窗即可激活。",
    );
    requestAnimationFrame(() => {
      if (certPanel.hidden) return;
      const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      certPanel.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    });
  }

  async function consultKey(key) {
    const cleanKey = normalizeKey(key);
    if (!cleanKey) return;
    activeKey = cleanKey;
    localStorage.setItem(STORAGE_KEY, cleanKey);

    const seq = ++consultSeq;
    btnGenerateQr.disabled = true;
    btnVerify.disabled = true;
    btnRefreshQr.disabled = true;
    setNotice("amber", "正在向支付宝即刻收请求实时核验与付款二维码…");

    try {
      const res = await fetch("/api/consult", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          externalBuyerId: cleanKey,
          createLinkIfNeeded: true,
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
        showPaidState(cleanKey);
        return;
      }

      // Unpaid: show crisp QR code bound to the current order key
      certPanel.hidden = true;
      startActions.hidden = true;
      unpaidActions.hidden = false;
      qrBindMeta.textContent = `订单识别码：${cleanKey.slice(0, 10)}••••`;

      const qrTarget = data.purchaseQrCode || "";
      const qrPayText = data.purchaseQrText || data.purchaseUrl || "";
      if (qrTarget || qrPayText) {
        renderQr(qrTarget, qrPayText);
        setNotice(
          "amber",
          `请使用手机支付宝扫描下方二维码完成 ${currentPriceLabel} 付款；支付完成后点击「我已完成支付，领取许可证密钥」。`,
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
        btnGenerateQr.disabled = false;
        btnVerify.disabled = false;
        btnRefreshQr.disabled = false;
      }
    }
  }

  async function loadProduct() {
    try {
      const res = await fetch("/api/product");
      const data = await res.json();
      if (data.ok && data.enabled) {
        productDot.className = "dot";
        productStatusText.textContent = "支付宝即刻收 · 销售中";
        const opt =
          data.product &&
          Array.isArray(data.product.charging_options) &&
          data.product.charging_options[0];
        if (opt && opt.price) {
          const formatted = `¥${opt.price}`;
          currentPriceLabel = formatted;
          document.querySelectorAll("[data-price]").forEach((el) => {
            el.textContent = formatted;
          });
          btnGenerateQr.textContent = `前往支付宝收银台付款（${formatted}）`;
        }
        verifyBadge.textContent = data.verified
          ? "支付宝 RSA2 验签通过"
          : "支付宝官方网关直连";
      } else {
        productDot.className = "dot dot--amber";
        productStatusText.textContent = data.configured
          ? data.capabilityStatus || "状态异常"
          : "待配置商户密钥";
      }
    } catch {
      productDot.className = "dot dot--amber";
      productStatusText.textContent = "网络暂不可用";
    }
  }

  function validateAndStart() {
    const savedKey = normalizeKey(localStorage.getItem(STORAGE_KEY) || "");
    const keyToUse = savedKey || generateLicenseKey();
    localStorage.setItem(STORAGE_KEY, keyToUse);
    sessionStorage.setItem(CHECKOUT_KEY, keyToUse);
    location.href = "/cashier.html";
  }

  btnGenerateQr.addEventListener("click", validateAndStart);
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
    } catch {}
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
        "已尝试唤起随序客户端并自动复制密钥；若浏览器弹窗询问，请点击「打开」即可自动完成 Pro 激活。如尚未安装客户端，请先下载安装后再粘贴密钥。";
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
      "1. 打开随序 SUIRA 桌面端，进入「设置」或点击左下角「许可证」",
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
      recoverMsg.textContent = "请输入许可证文件中的订单识别码或许可证密钥。邮箱找回暂不可用。";
      return;
    }
    recoverMsg.textContent = "正在向支付宝核验此订单识别码…";
    await consultKey(key);
    if (certPanel.hidden) recoverMsg.textContent = "未能核验订单。请确认密钥无误，或在原购买设备的浏览器中继续。";
  });

  // Retire the previous email flow and scrub credentials from legacy query links.
  localStorage.removeItem("suira_license_email_v3");
  const params = new URLSearchParams(location.search);
  const urlKey = normalizeKey(params.get("key") || params.get("buyerId") || "");
  if (urlKey) history.replaceState(null, "", `${location.pathname}${location.hash}`);

  loadProduct();
  if (urlKey) {
    consultKey(urlKey);
  }
})();

(() => {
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
})();

/* The homepage capture stage is deliberately a demo, not a fake screenshot tool. */
(() => {
  const surface = document.getElementById("stage-frame");
  const selection = document.getElementById("capture-selection");
  const measure = document.getElementById("selection-measure");
  const liveLabel = document.getElementById("capture-live-label");
  if (!surface || !selection || !measure) return;

  const MIN_WIDTH = 72;
  const MIN_HEIGHT = 54;
  let drag = null;

  const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
  const readRect = () => ({
    left: selection.offsetLeft,
    top: selection.offsetTop,
    width: selection.offsetWidth,
    height: selection.offsetHeight,
  });
  const setRect = ({ left, top, width, height }) => {
    const maxWidth = surface.clientWidth;
    const maxHeight = surface.clientHeight;
    const nextWidth = clamp(Math.round(width), MIN_WIDTH, maxWidth);
    const nextHeight = clamp(Math.round(height), MIN_HEIGHT, maxHeight);
    const nextLeft = clamp(Math.round(left), 0, maxWidth - nextWidth);
    const nextTop = clamp(Math.round(top), 0, maxHeight - nextHeight);
    selection.style.left = `${nextLeft}px`;
    selection.style.top = `${nextTop}px`;
    selection.style.width = `${nextWidth}px`;
    selection.style.height = `${nextHeight}px`;
    measure.textContent = `${nextWidth} × ${nextHeight}`;
  };
  const announce = (message) => {
    if (liveLabel) liveLabel.textContent = message;
  };

  surface.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest("button")) return;
    event.preventDefault();
    surface.setPointerCapture?.(event.pointerId);
    const bounds = surface.getBoundingClientRect();
    const point = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    const current = readRect();
    const inside = point.x >= current.left && point.x <= current.left + current.width && point.y >= current.top && point.y <= current.top + current.height;
    drag = { pointerId: event.pointerId, origin: point, start: current, mode: inside ? "move" : "draw" };
    if (!inside) setRect({ left: point.x, top: point.y, width: MIN_WIDTH, height: MIN_HEIGHT });
    announce(inside ? "正在移动选区 · 松开完成" : "正在框选 · 松开完成");
  });

  surface.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const bounds = surface.getBoundingClientRect();
    const point = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    if (drag.mode === "move") {
      setRect({ left: drag.start.left + point.x - drag.origin.x, top: drag.start.top + point.y - drag.origin.y, width: drag.start.width, height: drag.start.height });
    } else {
      setRect({ left: Math.min(drag.origin.x, point.x), top: Math.min(drag.origin.y, point.y), width: Math.abs(point.x - drag.origin.x), height: Math.abs(point.y - drag.origin.y) });
    }
  });

  const finish = (event) => {
    if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
    surface.releasePointerCapture?.(drag.pointerId);
    drag = null;
    announce("选区已就绪 · 可接着标注、识字或复制");
  };
  surface.addEventListener("pointerup", finish);
  surface.addEventListener("pointercancel", finish);
  surface.addEventListener("lostpointercapture", () => { if (drag) finish({ pointerId: drag.pointerId }); });

  surface.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const rect = readRect();
    const step = event.shiftKey ? 10 : 6;
    const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
    const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
    if (event.shiftKey) {
      setRect({ left: rect.left, top: rect.top, width: rect.width + dx, height: rect.height + dy });
    } else {
      setRect({ left: rect.left + dx, top: rect.top + dy, width: rect.width, height: rect.height });
    }
    announce(event.shiftKey ? "正在调整选区大小 · Shift + 方向键" : "正在移动选区 · 方向键");
  });

  window.addEventListener("resize", () => setRect(readRect()));
})();
