/**
 * Deterministic Kinetic Typography & Editorial Cinema HUD Controller
 * Zero CSS transitions — every single frame is 100% mathematically derived from `t`!
 */
import { TOTAL_DURATION, clamp, lerp, smoothstep, easeOutExpo } from './cinema_camera.js';

const CARDS = [
  {
    start: 0.70, end: 6.10,
    eyebrow: 'ONE KEY · ZERO FRICTION',
    headline: '按一下 Alt，接住桌面的一切',
    sub: '不切窗口、不打断专注，随序让常用工具在指尖自然衔接。',
    chips: ['点按唤出', '长按 0.32s 预览键位', '不抢前台焦点']
  },
  {
    start: 8.30, end: 13.80,
    eyebrow: 'QUICK PANEL · v0.2.91',
    headline: '38 键随手面板，触手可及',
    sub: '截图、剪贴板、翻译、浮引岛与高频应用，一键直达。',
    chips: ['Fluent 追光键帽', '隐藏空键', '浅金宝石 Pro 徽标']
  },
  {
    start: 14.00, end: 17.10,
    eyebrow: 'ADAPTIVE GLASS · 20+ TOOLS',
    headline: '墨夜与雾白，明暗实时切换',
    sub: '原生亚克力玻璃材质，覆盖全套桌面工具箱。',
    chips: ['多主题实时同步', '20 项集成工具']
  },
  {
    start: 18.00, end: 23.10,
    eyebrow: 'DXGI CAPTURE · PRECISION',
    headline: '毫秒级区域截屏与像素取色',
    sub: '选区原色高亮，十字线放大镜即时捕捉 HEX 与 RGB。',
    chips: ['DXGI 硬件捕获', '快捷标注工具栏', 'Ctrl+C 复制色值']
  },
  {
    start: 23.30, end: 26.85,
    eyebrow: 'WINRT OFFLINE OCR · TRANSLATE',
    headline: '离线识字，画面原地覆盖翻译',
    sub: '自动采样原图底色与高对比度字色，不离开当前画面即可对照阅读。',
    chips: ['100% 离线 OCR', '原位底色融合', '保留段落与图标']
  },
  {
    start: 27.60, end: 32.50,
    eyebrow: 'CLIPBOARD HISTORY · v0.2.91',
    headline: '剪贴板自定义标签与多选发图',
    sub: '图片、文字、链接一栏回看；校验通过直接复用原图，快到无感。',
    chips: ['＋ 自定义彩色标签', '多选批量发图', '顺序粘贴栈']
  },
  {
    start: 33.10, end: 38.30,
    eyebrow: 'MY TASKS · 6-COLOR FOLDERS',
    headline: '零散图文，收进同一个任务',
    sub: '六色立体文件夹一目了然，随时回来，接着上次进度继续。',
    chips: ['6 色任务文件夹', '卡片 / 列表视图', '工作现场胶囊']
  },
  {
    start: 39.20, end: 47.90,
    eyebrow: 'UNIFIED WORKSPACE · AI RADAR',
    headline: 'Markdown · AI 看板 · 日历',
    sub: '双栏沉浸写作、实时观测 Claude / 反重力 / GPT 会话动态，一切井然有序。',
    chips: ['Markdown 双栏预览', 'AI 看板实时状态', '农历日历与待办']
  },
  {
    start: 48.75, end: 53.85,
    eyebrow: 'NATIVE ARCHITECTURE · C++20',
    headline: '四个轻量 C++20 原生内核',
    sub: 'DXGI 截屏、SIMD 拼接、原生输入监听与 WinRT 识字，极简常驻、本地加密。',
    chips: ['4× C++20 DLL', '按需短命 Worker', 'SQLite 本地加密']
  }
];

export function createCinemaHUD() {
  const scrimBl = document.getElementById('scrim-bl');
  const topHud = document.getElementById('top-hud');
  const chNum = document.getElementById('ch-num');
  const chLabel = document.getElementById('ch-label');

  const lockup = document.getElementById('title-lockup');
  const elEyebrow = document.getElementById('tl-eyebrow');
  const elHeadline = document.getElementById('tl-headline');
  const elSub = document.getElementById('tl-sub');
  const elChips = document.getElementById('tl-chips');

  const finale = document.getElementById('finale-lockup');
  const fnBrand = document.getElementById('fn-brand');
  const fnSlogan = document.getElementById('fn-slogan');
  const fnMeta = document.getElementById('fn-meta');

  const progTrack = document.getElementById('progress-track');
  const progFill = document.getElementById('progress-fill');

  let activeCardIdx = -1;

  return function updateHUD(t, act) {
    // 1. Top Bar & Progress Hairline (visible Acts 1..6, fades smoothly out in Act 7)
    const chromeVis = smoothstep(0.4, 1.3, t) * (1.0 - smoothstep(54.0, 55.2, t));
    topHud.style.opacity = chromeVis.toFixed(4);
    progTrack.style.opacity = (chromeVis * 0.85).toFixed(4);
    progFill.style.width = `${clamp((t / TOTAL_DURATION) * 100, 0, 100).toFixed(3)}%`;
    chNum.textContent = act.num;
    chLabel.textContent = act.name;

    // 2. Active Kinetic Editorial Card
    let idx = -1;
    for (let i = 0; i < CARDS.length; i++) {
      if (t >= CARDS[i].start && t <= CARDS[i].end) {
        idx = i;
        break;
      }
    }

    if (idx === -1) {
      lockup.style.opacity = '0';
      scrimBl.style.opacity = '0';
    } else {
      const card = CARDS[idx];
      if (idx !== activeCardIdx) {
        activeCardIdx = idx;
        elEyebrow.textContent = card.eyebrow;
        elHeadline.textContent = card.headline;
        elSub.textContent = card.sub;
        elChips.innerHTML = card.chips.map(c => `<span class="tl-chip">${c}</span>`).join('');
      }

      const inP = easeOutExpo(clamp((t - card.start) / 0.72));
      const outP = 1.0 - smoothstep(card.end - 0.45, card.end, t);
      const alpha = clamp(inP * outP, 0, 1);

      lockup.style.opacity = alpha.toFixed(4);
      scrimBl.style.opacity = (alpha * 0.92).toFixed(4);

      const headY = lerp(42, 0, inP) - (1 - outP) * 14;
      const subP = easeOutExpo(clamp((t - card.start - 0.14) / 0.68));
      const chipP = easeOutExpo(clamp((t - card.start - 0.28) / 0.65));

      elEyebrow.style.transform = `translateY(${lerp(16, 0, inP).toFixed(2)}px)`;
      elHeadline.style.transform = `translateY(${headY.toFixed(2)}px)`;
      elSub.style.opacity = clamp(subP * outP, 0, 1).toFixed(4);
      elSub.style.transform = `translateY(${lerp(22, 0, subP).toFixed(2)}px)`;
      elChips.style.opacity = clamp(chipP * outP, 0, 1).toFixed(4);
      elChips.style.transform = `translateY(${lerp(18, 0, chipP).toFixed(2)}px)`;
    }

    // 3. Act 7 Centered Grand Finale Lockup (55.4s .. 63.4s)
    if (t >= 55.2) {
      const fOut = 1.0 - smoothstep(61.8, 63.3, t);
      const p1 = easeOutExpo(clamp((t - 55.45) / 1.05));
      const p2 = easeOutExpo(clamp((t - 56.10) / 1.00));
      const p3 = easeOutExpo(clamp((t - 56.75) / 0.95));

      finale.style.opacity = fOut.toFixed(4);
      fnBrand.style.opacity = p1.toFixed(4);
      fnBrand.style.transform = `translateY(${lerp(36, 0, p1).toFixed(2)}px) scale(${lerp(0.95, 1.0, p1).toFixed(4)})`;
      fnSlogan.style.opacity = p2.toFixed(4);
      fnSlogan.style.transform = `translateY(${lerp(24, 0, p2).toFixed(2)}px)`;
      fnMeta.style.opacity = p3.toFixed(4);
      fnMeta.style.transform = `translateY(${lerp(18, 0, p3).toFixed(2)}px)`;
    } else {
      finale.style.opacity = '0';
    }
  };
}
