'use strict';

/**
 * 剪贴板历史条渲染层。
 *
 * 契约：主进程适配唤出所在显示器工作区，创建宽幅底部内容架；
 * 页面只适配这个视口，不自己改窗口尺寸。隐藏与失焦由主进程负责，页面不额外处理。
 *
 * 职责：
 * - 从 window.suira.content 拉取素材库列表，按类型渲染卡片：
 *   图片用 thumbnail 缩略图，文字用前 180 字摘要，files 用文件名 + 文件数，link 用域名；
 * - 单击卡片或按 Enter 粘贴到输入窗口，左上角圆圈用于多选；
 * - 置顶时粘贴后保留窗口，主进程负责窗口状态和安全的焦点交接；
 * - clipboardBar.onShown 时重新拉取并重置选中项，content.onChanged 仅在可见时刷新。
 *
 * 所有接口先 feature-detect：缺接口时给出可读提示，不允许点了没反应。
 */

(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const actionHost = $('#bar-action-strip');

  const KIND_LABELS = { text: '文字', link: '链接', image: '图片', files: '文件' };
  const NOTICE_DURATION = 2000;
  const SUMMARY_LIMIT = 180;
  // At most eight 220px cards fit the 1600 DIP shelf. Keep one keyboard
  // jump and a margin on both sides, including in the vertical split view.
  const CARD_OVERSCAN = 6;
  const CARD_WINDOW_SIZE = 8 + 2 * CARD_OVERSCAN;
  const EMPTY_COPY = '还没有剪贴板记录，复制一段文字或一张图再试';

  const GLYPHS = {
    image: '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="m4.6 17 4.4-4.4 3.5 3.5 3-3 3.9 3.9"/></svg>',
    file: '<svg viewBox="0 0 24 24"><path d="M7 3.5h7l4 4v13H7z"/><path d="M14 3.5v4h4"/><path d="M9.5 12h5M9.5 15.5h3.5"/></svg>',
    link: '<svg viewBox="0 0 24 24"><path d="M10.5 13.5a3.5 3.5 0 0 0 5 0l2.5-2.5a3.5 3.5 0 0 0-5-5l-1 1"/><path d="M13.5 10.5a3.5 3.5 0 0 0-5 0L6 13a3.5 3.5 0 0 0 5 5l1-1"/></svg>'
  };

  const CARD_ACTIONS = {
    select: ['选中这条记录', '<circle cx="12" cy="12" r="8"/><path class="card-select-check" d="m8.5 12 2.4 2.4 4.6-4.8"/>'],
    preview: ['放大预览（Space）', '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4M11 8v6M8 11h6"/>'],
    share: ['分享', '<path d="M12 15V3m-4 4 4-4 4 4M8 10H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-2"/>'],
    open: ['在浏览器打开链接', '<path d="M10.5 13.5a3.5 3.5 0 0 0 5 0l2.5-2.5a3.5 3.5 0 0 0-5-5l-1 1M13.5 10.5a3.5 3.5 0 0 0-5 0L6 13a3.5 3.5 0 0 0 5 5l1-1"/>'],
    copy: ['复制（Ctrl+C）'],
    plain: ['纯文本粘贴（Shift+Enter）', '<path d="M5 7h14M12 7v11M8 18h8M4 19 20 5"/>'],
    tag: ['分组标签', '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L4 14V4h10l6.6 6.6a2 2 0 0 1 0 2.8z"/><circle cx="8.5" cy="8.5" r="1.2"/>'],
    edit: ['编辑', '<path d="m5 16-1 4 4-1L20 7l-3-3zM15 6l3 3"/>'],
    pin: ['钉在桌面'],
    save: ['下载原图', '<path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/>'],
    favorite: ['收藏'],
    more: ['更多操作（Ctrl+K）', '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>']
  };

  const IMAGE_ACTIONS = ['edit', 'pin', 'save'];
  const SOURCE_LABELS = { screenshot: '随序截图', clipboard: '剪贴板', derived: '随序', user: '手动添加' };
  const sizeFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
  const state = {
    barApi: null,
    contentApi: null,
    returnApi: null,
    items: [],
    allItems: [],
    query: '',
    excerpt: null,
    filter: 'all',
    pinning: false,
    tagging: false,
    shelfPinBusy: false,
    imageActionBusy: false,
    sharingImages: false,
    checkedImages: new Set(),
    lastCheckedIndex: -1,
    batchMode: false,
    viewMode: 'gallery',
    stackMode: false,
    pasteStack: window.SuiraSmartPaste ? new window.SuiraSmartPaste.PasteStack(20) : null,
    interactionRevision: 0,
    selected: -1,
    windowStart: 0,
    loading: true,
    refreshing: false,
    refreshError: '',
    loaded: false,
    error: '',
    offline: false,
    committing: false,
    previewItem: null,
    noticeTimer: 0,
    visible: true,
    hasOnShown: false,
    offShown: null,
    offChanged: null
  };

  /* ---------- 小工具 ---------- */

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
    }[char]));
  }

  function closestFrom(target, selector) {
    if (!target || typeof target.closest !== 'function') return null;
    return target.closest(selector);
  }

  function errorText(error, fallback) {
    const message = error && typeof error.message === 'string' ? error.message.trim() : '';
    const reason = message && message !== fallback && !/^(?:Error|TypeError|ReferenceError|Error invoking|Cannot |ENOENT|EACCES|EPERM)/i.test(message) ? message : '';
    if (reason) return `${fallback}：${reason}`;
    if (fallback === '复制失败') return '未能复制，请重试。若仍失败，请关闭占用剪贴板的应用。';
    return fallback.includes('重试') ? fallback : fallback + '，请重试。';
  }

  /** 与 src/app.js 的 relativeTime 保持一致，两处显示同一套相对时间。 */
  function relativeTime(timestamp) {
    const value = Number(timestamp || 0);
    if (!value) return '';
    const delta = Date.now() - value;
    if (delta < 60000) return '刚刚';
    if (delta < 3600000) return `${Math.floor(delta / 60000)} 分钟前`;
    if (delta < 86400000) return `${Math.floor(delta / 3600000)} 小时前`;
    return new Date(value).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  }

  function normalizeItem(raw, index) {
    if (!raw || typeof raw !== 'object') return null;
    const rawId = raw.id == null ? '' : String(raw.id);
    const kind = KIND_LABELS[raw.kind] ? raw.kind : 'text';
    const source = raw.source && typeof raw.source === 'object' ? raw.source : null;
    const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
    const tags = window.SuiraClipboardColor?.sanitizeTags?.(meta.tags) || [];
    const text = typeof raw.text === 'string' ? raw.text : '';
    const filePath = typeof raw.filePath === 'string' ? raw.filePath : '';
    const color = kind === 'text' ? (window.SuiraClipboardColor?.parseColor?.(text) || null) : null;
    const smart = !color && (kind === 'text' || kind === 'link' || kind === 'files')
      ? (window.SuiraSmartCard?.describeItem?.({ kind, text, title: raw.title, filePath, meta })
        || window.SuiraSmartPaste?.inspectContent?.(text) || null)
      : null;
    return {
      id: rawId || `item-${index}`,
      kind,
      title: typeof raw.title === 'string' ? raw.title : '',
      text,
      filePath,
      thumbnail: typeof raw.thumbnail === 'string' ? raw.thumbnail : '',
      appName: source && typeof source.appName === 'string' ? source.appName : '',
      sourceType: source?.type || '',
      textDetails: ['text', 'link'].includes(kind) && text ? textDetails(text) : '',
      createdAt: Number(raw.createdAt) || 0,
      pinned: Boolean(raw.pinned),
      tags,
      color,
      smart,
      meta
    };
  }

  function detectApis() {
    const suira = window.suira && typeof window.suira === 'object' ? window.suira : null;
    state.barApi = suira && suira.clipboardBar && typeof suira.clipboardBar === 'object' ? suira.clipboardBar : null;
    state.contentApi = suira && suira.content && typeof suira.content.list === 'function' ? suira.content : null;
    state.returnApi = suira && suira.returnTo && typeof suira.returnTo.commit === 'function' ? suira.returnTo : null;
    state.offline = !state.contentApi;
  }

  /* ---------- 内容摘要 ---------- */

  function fileLines(item) {
    return String(item.text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }

  function fileCount(item) {
    const lines = fileLines(item);
    if (lines.length > 1) return lines.length;
    return lines.length || (item.filePath ? 1 : 0) || 1;
  }

  function baseName(filePath) {
    const parts = String(filePath || '').replace(/\\/g, '/').split('/');
    return parts[parts.length - 1] || '';
  }

  function filesTitle(item) {
    if (window.SuiraFileName) {
      const desc = window.SuiraFileName.describeFileItem(item, 24, item.title);
      if (desc.full) return desc.full;
    }
    if (item.title) return item.title;
    const first = fileLines(item)[0] || item.filePath;
    return baseName(first) || '文件';
  }

  function firstUrl(text) {
    const match = String(text || '').match(/\bhttps?:\/\/[^\s<>"']+/i);
    return match ? match[0] : '';
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes >= 1024 ** 2) return `${sizeFormat.format(bytes / 1024 ** 2)} MB`;
    if (bytes >= 1024) return `${sizeFormat.format(bytes / 1024)} KB`;
    return `${sizeFormat.format(bytes)} B`;
  }

  function textDetails(text) {
    let characters = 0;
    for (const _ of text) characters++;
    const lines = text.split(/\r?\n/).length;
    return lines > 1 ? `${lines} 行 · ${characters} 字符` : `${characters} 字符`;
  }

  function cardDetails(item) {
    if (item.kind === 'image') {
      const { width, height, byteSize } = item.meta;
      return [width > 0 && height > 0 ? `${width}×${height}` : '', formatSize(byteSize)].filter(Boolean).join(' · ');
    }
    return item.kind === 'files' ? `${fileCount(item)} 个文件` : item.textDetails;
  }

  function linkDomain(item) {
    const candidate = firstUrl(item.text) || firstUrl(item.title);
    if (candidate) {
      try {
        const host = new URL(candidate).hostname.replace(/^www\./i, '');
        if (host) return host;
      } catch {
        /* 不是合法 URL 时退回标题 */
      }
    }
    return item.title || String(item.text || '').trim().slice(0, 40) || '链接';
  }

  function textSummary(item) {
    const flat = String(item.text || item.title || '').replace(/\s+/g, ' ').trim();
    return flat.slice(0, SUMMARY_LIMIT) || '（无文字内容）';
  }

  function selectionTitle(item) {
    if (item.kind === 'link') return linkDomain(item);
    if (item.kind === 'files') return filesTitle(item);
    if (item.title) return item.title;
    if (item.kind === 'image') return '图片';
    return textSummary(item);
  }

  /* ---------- 渲染 ---------- */

  function linkPath(url) {
    if (!url) return '';
    try {
      const parsed = new URL(url);
      const pathPart = (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '') + (parsed.search || '') + (parsed.hash || '');
      try { return decodeURI(pathPart); } catch { return pathPart; }
    } catch {
      return '';
    }
  }

  function imageVisual(item) {
    if (item.thumbnail) {
      const title = item.title || '图片';
      const details = cardDetails(item);
      return `<div class="card-image-slot"><img class="card-thumb" src="${escapeHtml(item.thumbnail)}" alt="" draggable="false" decoding="async"></div>`
        + `<div class="card-image-meta"><b class="card-image-title">${escapeHtml(title)}</b>${details ? `<span class="card-image-sub">${escapeHtml(details)}</span>` : ''}</div>`;
    }
    return `<span class="card-glyph">${GLYPHS.image}</span><em class="card-placeholder-text">图片</em>`;
  }

  function cardButton(action, item) {
    const [label, icon] = CARD_ACTIONS[action];
    const name = action === 'select' && item.kind === 'image' ? '多选图片'
      : action === 'more' && item.kind === 'image' ? '更多图片操作'
      : action === 'copy' && item.kind === 'image' ? '复制图片（Ctrl+C）'
      : action === 'favorite' && item.pinned ? '取消收藏'
      : action === 'edit' && item.kind === 'image' ? '改图 · 裁剪与标注' : label;
    const extra = action === 'favorite' ? ` aria-pressed="${item.pinned}"`
      : action === 'select' ? ' class="card-select" aria-pressed="false"'
      : action === 'tag' ? ` aria-haspopup="dialog" aria-controls="bar-tag-popover" aria-expanded="false"${item.tags?.length ? ' aria-pressed="true"' : ''}`
      : action === 'more' && item.kind === 'image' ? ' aria-haspopup="dialog" aria-controls="bar-share" aria-expanded="false"' : '';
    const glyph = icon ? `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>` : window.suiraIcons.svg(action);
    return `<button type="button" tabindex="-1" data-card-action="${action}"${extra} aria-label="${name}" title="${name}">${glyph}</button>`;
  }

  function cardMarkup(item, index, displayedTime) {
    const excerpt = state.excerpt;
    const highlight = value => excerpt ? excerpt.html(value) : escapeHtml(value);
    const label = item.color ? '颜色' : (KIND_LABELS[item.kind] || '内容');
    const time = displayedTime.replace(/前$/, '');
    let visual;
    let visualClass = 'card-visual';
    if (item.kind === 'image') {
      visual = imageVisual(item);
      if (!item.thumbnail) visualClass += ' is-placeholder';
    } else if (item.kind === 'files' || item.kind === 'link') {
      const isLink = item.kind === 'link';
      const domain = isLink ? linkDomain(item) : '';
      const url = isLink ? firstUrl(item.text) || firstUrl(item.title) : '';
      const pathPart = isLink ? linkPath(url) : '';
      const cleanTitle = isLink ? String(item.title || '').trim() : '';
      const normalizedTitle = cleanTitle.replace(/^https?:\/\//i, '').replace(/^www\./i, '').toLowerCase();
      const lowerDomain = domain.toLowerCase();
      const hasDistinctTitle = isLink && Boolean(cleanTitle)
        && !/^https?:\/\//i.test(cleanTitle)
        && normalizedTitle !== lowerDomain
        && !normalizedTitle.startsWith(`${lowerDomain}/`);
      const fileDesc = !isLink && window.SuiraFileName
        ? window.SuiraFileName.describeFileItem(item, 24, filesTitle(item))
        : null;
      const rawName = isLink ? (hasDistinctTitle ? cleanTitle : domain) : (fileDesc ? fileDesc.full : filesTitle(item));
      const displayName = isLink ? rawName : (fileDesc ? fileDesc.display : rawName);
      const details = isLink
        ? (hasDistinctTitle ? `${domain}${pathPart}` : pathPart)
        : `${fileCount(item)} 个文件`;
      visualClass += ' is-stack';
      visual = `<span class="card-glyph" aria-hidden="true">${isLink ? GLYPHS.link : GLYPHS.file}</span>
        <div class="card-stack"><b class="card-name" title="${escapeHtml(rawName)}">${highlight(displayName)}</b>
          ${details ? `<span class="${isLink ? 'card-caption' : 'card-count'}">${isLink && excerpt ? excerpt.html(details, 90, 7) : escapeHtml(details)}</span>` : ''}</div>`;
    } else if (item.color) {
      const c = item.color;
      visual = `<div class="card-color-wrap">
        <div class="card-color-swatch ${c.isLight ? 'is-light' : 'is-dark'}" style="background-color:${c.css}">
          <span class="card-color-code">${escapeHtml(c.hex)}</span>
        </div>
        <div class="card-color-formats" role="group" aria-label="复制颜色格式">
          <button type="button" class="card-color-fmt" tabindex="-1" data-color-fmt="HEX" data-color-copy="${escapeHtml(c.hex)}" title="复制 ${escapeHtml(c.hex)}">HEX</button>
          <button type="button" class="card-color-fmt" tabindex="-1" data-color-fmt="RGB" data-color-copy="${escapeHtml(c.rgb)}" title="复制 ${escapeHtml(c.rgb)}">RGB</button>
          <button type="button" class="card-color-fmt" tabindex="-1" data-color-fmt="HSL" data-color-copy="${escapeHtml(c.hsl)}" title="复制 ${escapeHtml(c.hsl)}">HSL</button>
        </div>
      </div>`;
    } else if (item.smart?.type === 'code' && !excerpt?.test(item.text)) {
      visualClass += ' is-code';
      visual = `<div class="card-code-host" data-code-lang="${escapeHtml(item.smart.lang || 'JS')}"></div>`;
    } else {
      visual = `<p class="card-snippet">${escapeHtml(textSummary(item))}</p>`;
    }

    const actions = ['preview'];
    if (item.kind === 'image') {
      if (state.returnApi) actions.push('copy');
      if (window.suira?.imageEditor?.open) actions.push('edit');
      if (window.suira?.actions?.run) actions.push('pin');
    } else if (item.kind === 'text' || item.kind === 'link') {
      if (item.kind === 'link' && window.suira?.actions?.run) actions.push('open');
      if (state.returnApi) actions.push('plain', 'copy');
      if (state.contentApi?.addText) actions.push('edit');
    } else if (state.returnApi) {
      actions.push('plain', 'copy');
    }
    if (item.kind !== 'image' && state.contentApi?.setTags) actions.push('tag');
    if (state.contentApi?.togglePin) actions.push('favorite');
    if (window.suira?.actions || (item.kind === 'image' && (state.barApi?.saveImage || state.contentApi?.setTags || state.returnApi))) actions.push('more');
    const appName = item.appName || SOURCE_LABELS[item.sourceType] || '本机';
    const ownSource = item.sourceType === 'screenshot' || /^(随序|suira)(?:截图|\.exe|$)/i.test(appName);
    const source = ownSource ? '<span class="card-source-icon" role="img" aria-label="随序" title="随序"><img alt="" src="../assets/suira-icon-runtime.png" draggable="false"></span>' : `<span class="card-source-icon"${item.appName ? ` data-source-app="${escapeHtml(item.appName)}"` : ''} role="img" aria-label="来源：${escapeHtml(appName)}" title="${escapeHtml(appName)}"><span>${escapeHtml(appName.slice(0, 1).toUpperCase())}</span></span>`;
    const details = item.color ? item.color.rgb : cardDetails(item);
    const summary = excerpt && excerpt.test(appName) ? appName : item.kind === 'image' ? details.split(' · ')[0] : details;
    const metadata = [time, details].filter(Boolean).join(' · ');
    const tagsHtml = item.tags?.length
      ? `<div class="card-tags" aria-label="分组标签">${item.tags.slice(0, 3).map(t => `<span class="card-tag-chip">${styledTag(t)}</span>`).join('')}${item.tags.length > 3 ? `<span class="card-tag-chip">+${item.tags.length - 3}</span>` : ''}</div>`
      : '';
    let smartHtml = '';
    if (item.smart) {
      if (item.smart.type === 'code') {
        const actionBtn = item.smart.actionLabel
          ? `<button type="button" class="card-smart-action" data-smart-copy="${escapeHtml(item.smart.actionText || item.text)}" data-smart-kind="code">${escapeHtml(item.smart.actionLabel)}</button>`
          : '';
        smartHtml = `<div class="card-smart-bar is-code-bar"><span class="card-smart-badge">${escapeHtml(item.smart.badge)}</span>${actionBtn}</div>`;
      } else if (item.smart.type === 'url') {
        if (item.smart.cleaned) {
          smartHtml = `<div class="card-smart-bar"><span class="card-smart-badge">净化</span><span class="card-smart-text">可去除追踪参数</span><button type="button" class="card-smart-action" data-smart-copy="${escapeHtml(item.smart.actionText || item.smart.cleanUrl)}" data-smart-kind="url">${escapeHtml(item.smart.actionLabel || '净化链接')}</button></div>`;
        }
      } else {
        const summaryText = item.smart.summary && item.smart.summary !== item.smart.badge ? item.smart.summary : '';
        smartHtml = `<div class="card-smart-bar"><span class="card-smart-badge">${escapeHtml(item.smart.badge)}</span>${summaryText ? `<span class="card-smart-text" title="${escapeHtml(summaryText)}">${escapeHtml(summaryText)}</span>` : ''}${item.smart.actionLabel ? `<button type="button" class="card-smart-action" data-smart-copy="${escapeHtml(item.smart.actionText || item.smart.decoded)}">${escapeHtml(item.smart.actionLabel)}</button>` : ''}</div>`;
      }
    }
    const stackPos = state.pasteStack ? state.pasteStack.indexOf(item.id) : -1;
    const stackBadge = stackPos >= 0 ? `<span class="card-stack-order" aria-label="队列第 ${stackPos + 1} 项">${stackPos + 1}</span>` : '';
    const name = [label, selectionTitle(item), appName, metadata].filter(Boolean).join('，');
    return `<article class="bar-card" id="bar-card-${index}" role="listitem" tabindex="-1" data-index="${index}" data-id="${escapeHtml(item.id)}" data-kind="${escapeHtml(item.kind)}"${item.color ? ' data-color-card="true"' : ''} aria-label="${escapeHtml(name)}">
      ${stackBadge}
      <div class="card-head">
        ${cardButton('select', item)}
        <span class="card-type">${label}${item.pinned ? ' <span class="card-favorite" aria-label="已收藏">♥</span>' : ''}</span>
        <div class="card-actions" role="group" aria-label="卡片操作">${actions.map(action => cardButton(action, item)).join('')}<span class="card-more-slot"></span></div>
      </div>
      <div class="${visualClass}">${visual}</div>
      ${smartHtml}
      ${tagsHtml}
      <div class="card-foot">${source}<span class="card-metadata" title="${escapeHtml(metadata)}">${escapeHtml([time, summary].filter(Boolean).join(' · '))}</span>${index < 9 ? `<kbd class="card-hotkey" aria-hidden="true" title="Alt+${index + 1} 快速粘贴">${index + 1}</kbd>` : ''}</div>
    </article>`;
  }

  const sourceIcons=new Map();let iconsPending=null, iconsDirty=false;
  function loadSourceIcons(){
    const nodes=$$('.card-source-icon[data-source-app]'),names=[...new Set(nodes.map(node=>node.dataset.sourceApp))];
    const paint=()=>nodes.forEach(node=>{const icon=sourceIcons.get(node.dataset.sourceApp);if(!icon||!node.isConnected||node.querySelector('img'))return;const img=document.createElement('img');img.alt='';img.src=icon;img.draggable=false;node.replaceChildren(img);});
    paint();const missing=names.filter(name=>!sourceIcons.has(name));
    if(!missing.length||!state.barApi?.sourceIcons)return;
    // A later render may add another source while this request is in flight.
    if(iconsPending){iconsDirty=true;return;}
    iconsPending=Promise.resolve(state.barApi.sourceIcons(missing)).then(result=>{
      for(const name of missing){const data=result?.[name];sourceIcons.set(name,typeof data==='string'&&/^data:image\/(?:png|jpeg|webp|x-icon|vnd.microsoft.icon);base64,/.test(data)?data:'');}
      paint();
    }).catch(()=>{missing.forEach(name=>sourceIcons.set(name,''));}).finally(()=>{
      iconsPending=null;
      if(iconsDirty){iconsDirty=false;loadSourceIcons();}
    });
  }

  function hydrateCodeCards() {
    $$('.bar-card .card-code-host').forEach((host) => {
      const card = host.closest('.bar-card');
      const item = state.items[card?.dataset.index];
      if (!item || item.smart?.type !== 'code') return;
      if (host._renderedText === item.text && host.firstElementChild) return;
      host._renderedText = item.text;
      const rendered = window.SuiraSmartCard?.renderHighlightedCode?.(item.text, {
        lang: item.smart.lang || 'JS',
        maxLines: 5,
        compact: true
      });
      if (rendered?.node) {
        host.replaceChildren(rendered.node);
        return;
      }
      const pre = document.createElement('pre');
      pre.className = 'smart-code-pre is-compact';
      pre.textContent = String(item.text || '').split(/\r?\n/).slice(0, 5).join('\n');
      host.replaceChildren(pre);
    });
  }

  // Virtual rows can move past the initial thumbnail page without a new list query.
  let previewObserver;
  const previewRetry = new WeakSet();
  function observeMissingImages() {
    if (!window.IntersectionObserver || !state.contentApi?.list) return;
    previewObserver ??= new IntersectionObserver(entries => {
      const ids=[];
      for (const {target,isIntersecting} of entries) {
        if (!isIntersecting || !target.isConnected || target.dataset.requestedPreview) continue;
        previewObserver.unobserve(target);
        target.dataset.requestedPreview='1';
        ids.push(target.dataset.id);
      }
      if (ids.length) Promise.resolve(state.contentApi.list({thumbnailsOnly:true,thumbnailIds:ids}))
        .catch(()=>entries.forEach(({target,isIntersecting})=>{
          if (!isIntersecting || !target.isConnected || previewRetry.has(target)) return;
          previewRetry.add(target);
          delete target.dataset.requestedPreview;
          setTimeout(()=>{ if (target.isConnected) previewObserver.observe(target); },500);
        }));
    }, {root:$('#bar-track'),rootMargin:'250px'});
    previewObserver.disconnect();
    for (const card of $$('.bar-card[data-id]')) {
      const item=state.items[Number(card.dataset.index)];
      if (item?.kind==='image' && !item.thumbnail && !card.dataset.requestedPreview) previewObserver.observe(card);
    }
  }

  function bindImageFallbacks() {
    $$('.card-thumb').forEach((img) => {
      if (img.dataset.fallbackBound) return;
      img.dataset.fallbackBound = 'true';
      const fallback = () => {
        const holder = img.closest('.card-visual') || img.parentElement;
        if (!holder) return;
        holder.classList.add('is-placeholder');
        holder.innerHTML = `<span class="card-glyph">${GLYPHS.image}</span><em class="card-placeholder-text">图片</em>`;
      };
      img.addEventListener('error', fallback, { once: true });
      if (img.complete && img.naturalWidth === 0) fallback();
    });
  }

  function configureEmpty() {
    const empty = $('#bar-empty');
    const title = $('#bar-empty-title');
    const hint = $('#bar-empty-hint');
    const retry = $('#bar-retry');
    if (!empty || !title || !hint || !retry) return;

    let mode = 'empty';
    if (state.offline) {
      mode = 'offline';
      title.textContent = '剪贴板历史暂不可用';
      hint.hidden = false;
      hint.textContent = '重启随序后再试。';
      retry.hidden = true;
    } else if (state.loading) {
      mode = 'loading';
      title.textContent = '正在读取剪贴板历史…';
      hint.hidden = true;
      retry.hidden = true;
    } else if (state.error) {
      mode = 'error';
      title.textContent = '暂时读不到剪贴板历史';
      hint.hidden = false;
      hint.textContent = state.error;
      retry.hidden = false;
    } else if (state.allItems.length && (state.query || state.filter !== 'all')) {
      mode = 'filtered';
      title.textContent = state.filter === 'favorite' && !state.query ? '还没有收藏内容' : '没有找到匹配的内容';
      hint.hidden = true;
      retry.hidden = true;
    } else {
      title.textContent = EMPTY_COPY;
      hint.hidden = true;
      retry.hidden = true;
    }
    empty.dataset.mode = mode;
    const reset = $('#bar-reset');
    reset.hidden = mode !== 'filtered';
    reset.textContent = state.query ? '清除搜索' : '查看全部记录';
  }

  function updateShareButton() {
    const count = state.checkedImages.size;
    const button = $('#bar-share-images');
    const sendBtn = $('#bar-send-images');
    const multiBtn = $('#bar-multi-image');
    const hasImages = state.allItems.some(item => item.kind === 'image');
    $('#bar-track').classList.toggle('has-checked-images', state.batchMode);
    $('#bar-done-selecting').hidden = !state.batchMode;
    if (multiBtn) {
      multiBtn.hidden = !state.barApi?.copyImages && !state.barApi?.sendImages;
      multiBtn.setAttribute('aria-pressed', String(state.batchMode));
      multiBtn.disabled = !hasImages && !state.batchMode;
    }
    if (sendBtn) {
      sendBtn.hidden = count === 0;
      sendBtn.disabled = state.sharingImages;
      if (!sendBtn.matches('.is-morph-progress')) sendBtn.textContent = `${state.barApi?.sendImages ? '粘贴' : '复制'} ${count} 张图片`;
    }
    if (count === 0 && shareAnchor === button) closeShare();
    button.hidden = count === 0;
    button.disabled = state.sharingImages;
    if (!button.matches('.is-morph-progress')) button.textContent = `分享 ${count} 张图片`;
  }

  function exitBatchMode(restoreFocus=false) {
    state.batchMode=false;state.lastCheckedIndex=-1;state.checkedImages.clear();syncSelection();
    if (restoreFocus) cardAt(state.selected)?.focus({ preventScroll: true });
  }

  function cardAt(index) {
    return document.getElementById(`bar-card-${index}`);
  }

  function syncCard(card) {
    const active = Number(card.dataset.index) === state.selected;
    const checked = state.checkedImages.has(card.dataset.id);
    card.classList.toggle('is-selected', active);
    card.classList.toggle('is-checked', checked);
    let badge = card.querySelector('.card-check-order');
    if (checked) {
      const order = [...state.checkedImages].indexOf(card.dataset.id) + 1;
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'card-check-order';
        badge.setAttribute('aria-hidden', 'true');
        card.querySelector('.card-select').append(badge);
      }
      badge.textContent = String(order);
    } else if (badge) {
      badge.remove();
    }
    card.tabIndex = active ? 0 : -1;
    if (active) card.setAttribute('aria-current', 'true');
    else card.removeAttribute('aria-current');
    for (const button of card.querySelectorAll('[data-card-action]')) {
      const action = button.dataset.cardAction;
      button.tabIndex = active ? 0 : -1;
      const busy = state.loading || ((action === 'copy' || action === 'plain') && state.committing) ||
        (action === 'favorite' && state.pinning) ||
        (action === 'tag' && state.tagging) ||
        (card.dataset.kind === 'image' && IMAGE_ACTIONS.includes(action) && state.imageActionBusy);
      if (busy) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
      if (action === 'select') {
        if (card.dataset.kind === 'image') button.setAttribute('aria-label', checked ? '取消勾选第 ' + badge.textContent + ' 张图片' : '多选图片');
        const batchSelectable = card.dataset.kind === 'image' && state.barApi?.copyImages;
        button.setAttribute('aria-pressed', String(batchSelectable ? checked : active && !state.checkedImages.size));
      }
      if (action === 'more' && card.dataset.kind === 'image') button.setAttribute('aria-expanded', String(button === shareAnchor || button === tagAnchor));
      if (action === 'tag') button.setAttribute('aria-expanded', String(button === tagAnchor));
    }
    for (const fmtBtn of card.querySelectorAll('.card-color-fmt')) {
      fmtBtn.tabIndex = active ? 0 : -1;
    }
  }

  function syncSelection(previous, focusedCard = document.activeElement?.closest('.bar-card')) {
    const selected = cardAt(state.selected);
    const position = $('#bar-position');
    position.hidden = !state.query.trim() || state.loading || !!state.error;
    const counter = position.hidden ? '' : selected ? `${state.selected + 1} / ${state.items.length}` : '0 条';
    position.toggleAttribute('data-navigable', state.items.length > 1);
    if (position.textContent !== counter) position.textContent = counter;
    if (previous === undefined) {
      $$('.bar-card').forEach(syncCard);
    } else {
      if (previous && previous !== selected && previous.isConnected) syncCard(previous);
      if (selected) syncCard(selected);
    }
    updateShareButton();
    renderSplitPreview();
    updateStackUi();
    const actionId = state.visible && !state.previewItem ? currentSelectedId() : '';
    const anchor = actionId ? selected?.querySelector('.card-more-slot') : null;
    const parent = anchor || $('.bar-body');
    if (actionHost.parentElement !== parent) {
      if (actionHost.contains(shareAnchor)) closeShare();
      parent.append(actionHost);
    }
    if (actionHost.dataset.itemId !== actionId) {
      actionHost.dataset.itemId = actionId;
      actionHost.dispatchEvent(new Event('bar-selection-change'));
    }
    if (focusedCard && selected && focusedCard !== selected) selected.focus({ preventScroll: true });
    $('#bar').setAttribute('aria-busy', String(state.committing));
  }

  function sameStringList(a, b) {
    const la = Array.isArray(a) ? a : [];
    const lb = Array.isArray(b) ? b : [];
    if (la.length !== lb.length) return false;
    for (let i = 0; i < la.length; i += 1) {
      if (la[i] !== lb[i]) return false;
    }
    return true;
  }

  function snapshotItemRecord(item) {
    return {
      id: item.id,
      kind: item.kind,
      title: item.title,
      text: item.text,
      filePath: item.filePath,
      thumbnail: item.thumbnail,
      appName: item.appName,
      sourceType: item.sourceType,
      createdAt: item.createdAt,
      pinned: Boolean(item.pinned),
      tags: Array.isArray(item.tags) ? [...item.tags] : [],
      color: item.color ? {
        hex: item.color.hex,
        rgb: item.color.rgb,
        hsl: item.color.hsl,
        css: item.color.css,
        isLight: Boolean(item.color.isLight)
      } : null,
      meta: item.meta ? {
        width: item.meta.width,
        height: item.meta.height,
        byteSize: item.meta.byteSize,
        fileCount: item.meta.fileCount,
        format: item.meta.format,
        files: Array.isArray(item.meta.files) ? [...item.meta.files] : null
      } : null
    };
  }

  function sameItemRecord(a, b) {
    if (!a || !b) return false;
    if (a.id !== b.id || a.kind !== b.kind || a.title !== b.title || a.text !== b.text
      || a.filePath !== b.filePath || a.thumbnail !== b.thumbnail
      || a.appName !== b.appName || a.sourceType !== b.sourceType
      || a.createdAt !== b.createdAt || Boolean(a.pinned) !== Boolean(b.pinned)) {
      return false;
    }
    if (!sameStringList(a.tags, b.tags)) return false;
    const ac = a.color, bc = b.color;
    if (Boolean(ac) !== Boolean(bc)) return false;
    if (ac && (ac.hex !== bc.hex || ac.rgb !== bc.rgb || ac.hsl !== bc.hsl || ac.css !== bc.css || Boolean(ac.isLight) !== Boolean(bc.isLight))) {
      return false;
    }
    const am = a.meta || {}, bm = b.meta || {};
    if (am.width !== bm.width || am.height !== bm.height || am.byteSize !== bm.byteSize
      || am.fileCount !== bm.fileCount || am.format !== bm.format) {
      return false;
    }
    return sameStringList(am.files, bm.files);
  }

  function render() {
    const track = $('#bar-track');
    const empty = $('#bar-empty');
    if (!track) return;

    const showItems = !state.offline && !state.loading && !state.error && state.items.length > 0;
    track.hidden = !showItems;
    if (empty) empty.hidden = showItems;
    if (showItems) {
      renderCardWindow(track);
    } else {
      closeShare();
      track.replaceChildren();
    }
    track.setAttribute('aria-busy', String(state.refreshing || state.loading));
    renderRefresh();
    renderTagFilters();
    $$('[data-filter]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.filter === state.filter)));
    const more = $('#bar-more-filters');
    const extra = $('#bar-extra-filters [aria-pressed="true"]');
    more.textContent = (extra?.textContent || '更多') + ' ▾';
    more.classList.toggle('is-active', Boolean(extra));
    configureEmpty();
    syncSelection();
    syncTrackFades();
  }

  function renderRefresh() {
    const retry = $('#bar-refresh-retry');
    if (!retry) return;
    retry.hidden = !state.refreshError;
    retry.disabled = state.refreshing;
    retry.title = state.refreshing ? '正在刷新' : state.refreshError;
    retry.setAttribute('aria-busy', String(state.refreshing));
    retry.setAttribute('aria-label', state.refreshing ? '正在刷新' : '刷新失败，重试');
  }

  function renderCardWindow(track, refresh = true) {
    const end = Math.min(state.windowStart + CARD_WINDOW_SIZE, state.items.length);
    const indices = Array.from({ length: end - state.windowStart }, (_, offset) => state.windowStart + offset);
    // 手动滚过选中项时仍保留焦点、操作条和键盘选中状态。
    if (state.selected >= 0 && state.selected < state.windowStart) indices.unshift(state.selected);
    else if (state.selected >= end) indices.push(state.selected);
    // 用条目 ID 复用同一个卡片，后台刷新不销毁正在浏览或聚焦的内容。
    const existing = new Map($$('.bar-card', track).map(card => [card.dataset.id, card]));
    const nodes = [];
    let nextIndex = 0;
    function fillGap(index) {
      const skipped = index - nextIndex;
      if (skipped <= 0) return;
      const spacer = document.createElement('div');
      spacer.className = 'bar-card-spacer';
      spacer.setAttribute('aria-hidden', 'true');
      spacer.style.setProperty('--bar-skipped', skipped);
      nodes.push(spacer);
    }
    for (const index of indices) {
      const item = state.items[index];
      fillGap(index);
      nextIndex = index + 1;
      let card = existing.get(item.id);
      if (card && !refresh) {
        existing.delete(item.id);
        nodes.push(card);
        continue;
      }
      const displayedTime = relativeTime(item.createdAt);
      const markup = cardMarkup(item,index,displayedTime);
      if (!card) {
        const template = document.createElement('template');
        template.innerHTML = markup;
        card = template.content.firstElementChild;
      } else if (card._contentMarkup !== markup) {
        const template = document.createElement('template');
        template.innerHTML = markup;
        const next = template.content.firstElementChild;
        // 外层不变，索引变化也不替换缩略图。
        const unchanged = sameItemRecord(card._recordSnapshot, item);
        // Searching changes the excerpt, not the record. Keep controls and decoded images alive.
        if (unchanged && card._query !== state.query && (item.kind === 'link' || item.kind === 'files' || item.smart?.type === 'code')) {
          card.querySelector('.card-visual').replaceWith(next.querySelector('.card-visual'));
        }
        if (!unchanged) {
          const active = document.activeElement;
          const action = card.contains(active) ? active.dataset.cardAction : '';
          const hadTagAnchor = tagAnchor && card.contains(tagAnchor);
          if (card.contains(shareAnchor)) closeShare();
          card.innerHTML = next.innerHTML;
          if (hadTagAnchor) {
            tagAnchor = card.querySelector('[data-card-action="tag"]') || card.querySelector('[data-card-action="more"]');
            tagAnchor?.setAttribute('aria-expanded', 'true');
          }
          if (action) card.querySelector(`[data-card-action="${action}"]`)?.focus({ preventScroll: true });
        } else {
          const footer = card.querySelector('.card-metadata');
          const nextFooter = next.querySelector('.card-metadata');
          footer.textContent = nextFooter.textContent;
          footer.title = nextFooter.title;
          const prevKey = card.querySelector('.card-hotkey');
          const nextKey = next.querySelector('.card-hotkey');
          if (prevKey && nextKey) prevKey.replaceWith(nextKey);
          else if (prevKey && !nextKey) prevKey.remove();
          else if (!prevKey && nextKey) card.querySelector('.card-foot')?.append(nextKey);
          const prevStack = card.querySelector('.card-stack-order');
          const nextStack = next.querySelector('.card-stack-order');
          if (prevStack && nextStack) prevStack.replaceWith(nextStack);
          else if (prevStack && !nextStack) prevStack.remove();
          else if (!prevStack && nextStack) card.prepend(nextStack);
        }
        card.id = next.id;
        card.dataset.index = String(index);
        card.setAttribute('aria-label', next.getAttribute('aria-label'));
      }
      // Replacing a short snippet avoids parsing the full action toolbar on every keystroke.
      if (item.kind === 'text' && (card._query !== state.query || card._contentMarkup !== markup)) {
        const snippet = card.querySelector('.card-snippet');
        if (snippet && state.excerpt) {
          const text = (item.text || item.title).replace(/\s+/g, ' ').trim();
          snippet.innerHTML = state.excerpt.html(text, SUMMARY_LIMIT, 6);
        } else if (snippet && card._query) snippet.textContent = textSummary(item);
      }
      card._displayTime = displayedTime;
      card._contentMarkup = markup;
      card._query = state.query;
      card._recordSnapshot = snapshotItemRecord(item);
      card.setAttribute('aria-posinset', String(index + 1));
      card.setAttribute('aria-setsize', String(state.items.length));
      existing.delete(item.id);
      if (!refresh) syncCard(card);
      nodes.push(card);
    }
    fillGap(state.items.length);
    // 清掉旧占位和离开窗口的卡片后，只移动位置变化的节点。
    $$('.bar-card-spacer', track).forEach(spacer => spacer.remove());
    existing.forEach(card => {
      if (card.contains(shareAnchor)) closeShare();
      if (tagAnchor && card.contains(tagAnchor)) closeTagPopover();
      card.remove();
    });
    nodes.forEach((node, index) => {
      if (track.children[index] !== node) track.insertBefore(node, track.children[index] || null);
    });
    bindImageFallbacks();
    observeMissingImages();
    hydrateCodeCards();
    loadSourceIcons();
  }

  const PRESET_TAGS = ['工作', '代码', '常用', '待办'];

  function allKnownTags() {
    const counts = new Map();
    for (const item of state.allItems) {
      for (const tag of item.tags || []) {
        counts.set(tag, (counts.get(tag) || 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
      .map(([tag]) => tag);
  }

  const tagPrefsKey = 'suira.clipboardTagStyles';
  const tagPrefs = new Map();
  const cleanTag = raw => window.SuiraClipboardColor?.sanitizeTags?.([raw])?.[0] || '';
  const designer = $('#tag-designer');
  function normalizeStyle(raw) {
    const choice = key => {
      const options = [...$('#tag-' + key).options];
      return options.find(o => o.value === raw?.[key])?.value || options[0].value;
    };
    return { color: choice('color'), icon: choice('icon'), shape: choice('shape'), pin: !!raw?.pin };
  }
  try {
    for (const [name, value] of JSON.parse(localStorage.getItem(tagPrefsKey) || '[]')) {
      if (cleanTag(name)) tagPrefs.set(cleanTag(name), normalizeStyle(value));
    }
  } catch {}
  function styledTag(tag, style = tagPrefs.get(tag)) {
    if (!style) return '#' + escapeHtml(tag);
    return '<span class="custom-tag" data-tone="' + style.color + '" data-shape="' + style.shape +
      '">' + escapeHtml(style.icon + ' ' + tag) + '</span>';
  }
  const knownTags = () => [...new Set([...tagPrefs.keys(), ...allKnownTags()])];

  function renderTagFilters() {
    const tags = knownTags();
    for (const pinned of [true, false]) {
      const host = $(pinned ? '#bar-pinned-filters' : '#bar-tag-filters');
      if (!host) continue;
      const list = tags.filter(tag => !!tagPrefs.get(tag)?.pin === pinned);
      host.hidden = !list.length;
      const key = JSON.stringify(list.map(tag => [tag, tagPrefs.get(tag)]));
      if (host.dataset.renderedTags === key) continue;
      host.dataset.renderedTags = key;
      host.innerHTML = list.map(tag => '<button type="button" data-filter="tag:' + escapeHtml(tag) +
        '" aria-pressed="false">' + (pinned ? styledTag(tag) : escapeHtml(tag)) + '</button>').join('');
    }
  }

  function setupDesigner() {
    if (!designer) return;
    const name = $('#tag-name'), existing = $('#tag-existing'), assign = $('#tag-assign');
    let item;
    const style = () => normalizeStyle({ color: $('#tag-color').value, icon: $('#tag-icon').value,
      shape: $('#tag-shape').value, pin: $('#tag-pin').checked });
    const preview = () => { $('#tag-demo').innerHTML = styledTag(cleanTag(name.value) || '标签', style()); };
    function load() {
      name.value = existing.value;
      name.readOnly = !!existing.value;
      const saved = tagPrefs.get(name.value);
      for (const key of ['color','icon','shape']) $('#tag-' + key).value = (saved || normalizeStyle())[key];
      $('#tag-pin').checked = saved?.pin ?? true;
      $('#tag-reset').disabled = !saved;
      assign.disabled = !item || !state.contentApi?.setTags || item.tags?.includes(name.value);
      assign.checked = false;
      preview();
    }
    designer.addEventListener('beforetoggle', event => {
      if (event.newState !== 'open') return;
      item = state.items[state.selected];
      existing.replaceChildren(new Option('新建标签', ''), ...knownTags().map(tag => new Option(tag, tag)));
      load();
      const rect = $('#bar-design-tag').getBoundingClientRect();
      designer.style.left = Math.max(8, Math.min(innerWidth - 326, rect.left)) + 'px';
    });
    existing.addEventListener('change', load);
    designer.addEventListener('input', preview);
    function save(tag, value) {
      const next = new Map(tagPrefs);
      if (value) next.set(tag, value); else next.delete(tag);
      try { localStorage.setItem(tagPrefsKey, JSON.stringify([...next])); }
      catch { showNotice('无法保存本机标签偏好', true); return; }
      if (value) tagPrefs.set(tag, value); else tagPrefs.delete(tag);
      designer.hidePopover();
      applyFilters(item?.id, { reset:false });
      if (value && assign.checked && item) saveItemTags(item.id, [...(item.tags || []), tag]);
    }
    $('#tag-reset').addEventListener('click', () => save(existing.value, null));
    designer.addEventListener('submit', event => {
      event.preventDefault();
      const requested = cleanTag(name.value);
      if (!requested) return name.focus();
      const tag = knownTags().find(t => t.toLowerCase() === requested.toLowerCase()) || requested;
      if (assign.checked && item?.tags?.length >= 5 && !item.tags.includes(tag)) {
        showNotice('每条记录最多设置 5 个标签', true);
        return;
      }
      save(tag, style());
    });
  }

  function syncTrackFades() {
    const track = $('#bar-track');
    if (!track || track.hidden) return;
    const overflow = track.scrollWidth - track.clientWidth;
    track.dataset.fadeLeft = String(overflow > 4 && track.scrollLeft > 4);
    track.dataset.fadeRight = String(overflow > 4 && track.scrollLeft < overflow - 4);
  }

  function scrollCardIntoView(index, behavior = 'smooth') {
    const card = cardAt(index);
    if (!card || typeof card.scrollIntoView !== 'function') return;
    try {
      card.scrollIntoView({ block: 'nearest', inline: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : behavior });
    } catch {
      /* 极旧内核不支持 options 时退回默认定位 */
      try { card.scrollIntoView(); } catch {}
    }
  }

  function resetScroll() {
    const track = $('#bar-track');
    if (!track) return;
    try {
      track.scrollTo({ left: 0, top: 0, behavior: 'instant' });
    } catch {
      track.scrollLeft = 0;
      track.scrollTop = 0;
    }
  }

  function selectIndex(index, options = {}) {
    const total = state.items.length;
    if (!total) return;
    state.interactionRevision++;
    const next = Math.max(0, Math.min(total - 1, Number(index) || 0));
    const previous = cardAt(state.selected);
    const focusedCard = document.activeElement?.closest('.bar-card');
    const jump = next < state.windowStart || next >= state.windowStart + CARD_WINDOW_SIZE;
    if (next !== state.selected) closePreview(false);
    state.selected = next;
    if (jump) {
      state.windowStart = clampWindowStart(next - CARD_OVERSCAN);
      renderCardWindow($('#bar-track'), false);
    }
    syncSelection(previous, focusedCard);
    scrollCardIntoView(next, options.behavior || (jump ? 'instant' : 'smooth'));
  }

  function clampWindowStart(index) {
    return Math.max(0, Math.min(index, state.items.length - CARD_WINDOW_SIZE));
  }

  function renderScrolledCards(track) {
    if (track.hidden || state.items.length <= CARD_WINDOW_SIZE) return;
    const split = state.viewMode === 'split';
    const card = $('.bar-card', track);
    if (!card) return;
    const gap = parseFloat(getComputedStyle(track).gap) || 0;
    const step = (split ? card.offsetHeight : card.offsetWidth) + gap;
    if (!step) return;
    const first = Math.floor((split ? track.scrollTop : track.scrollLeft) / step);
    const visible = Math.ceil((split ? track.clientHeight : track.clientWidth) / step) + 1;
    const end = state.windowStart + CARD_WINDOW_SIZE;
    if (first >= state.windowStart + (state.windowStart ? CARD_OVERSCAN / 2 : 0)
      && (end >= state.items.length || first + visible <= end - CARD_OVERSCAN / 2)) return;
    const start = clampWindowStart(first - CARD_OVERSCAN);
    if (start !== state.windowStart) {
      state.windowStart = start;
      renderCardWindow(track, false);
    }
  }

  function currentSelectedId() {
    const item = state.items[state.selected];
    return item ? item.id : '';
  }

  /* ---------- 提示行 ---------- */

  function showNotice(message, isError, copied = false) {
    const notice = $('#bar-notice');
    if (!notice) return;
    notice.textContent = String(message || '');
    if (!isError && copied) window.SuiraUI?.copyFeedback(notice);
    notice.hidden = false;
    notice.classList.toggle('is-error', Boolean(isError));
    clearTimeout(state.noticeTimer);
    state.noticeTimer = window.setTimeout(() => {
      state.noticeTimer = 0;
      notice.hidden = true;
      notice.textContent = '';
      notice.classList.remove('is-error');
    }, isError ? 5000 : Math.min(6000, Math.max(NOTICE_DURATION, notice.textContent.length * 110)));
  }

  function clearNotice() {
    if (state.noticeTimer) {
      clearTimeout(state.noticeTimer);
      state.noticeTimer = 0;
    }
    const notice = $('#bar-notice');
    if (notice) {
      notice.hidden = true;
      notice.textContent = '';
      notice.classList.remove('is-error');
    }
  }

  /* ---------- 数据加载 ---------- */

  let loadToken = 0;
  let firstShow = true;
  let changeFrame = 0;

  function applyFilters(keepId = '', { reset = true, animate = false, anchorId = '', afterRender = null } = {}) {
    const raw=state.query.trim().toLocaleLowerCase();
    const flag=raw.match(/^#(去重|代码|颜色|邮箱|今天)(?:\s+|$)/);
    if (!state.pro && flag && ['代码','邮箱','颜色'].includes(flag[1])) {
      state.items=[];
      state.selected=-1;
      state.excerpt=null;
      render();
      return showNotice('智能分类需要 Pro',true);
    }
    const query=flag?raw.slice(flag[0].length):raw;
    const excerpt = window.SuiraSearchExcerpt.create(query);
    const seen=new Set();
    const today=new Date().setHours(0,0,0,0);
    const activeTag = state.filter.startsWith('tag:') ? state.filter.slice(4) : '';
    if (activeTag && !tagPrefs.has(activeTag) && !state.allItems.some(item => (item.tags || []).includes(activeTag))) {
      state.filter = 'all';
    }
    const nextItems = state.allItems.filter(item => {
      const kindMatch = state.filter === 'all' || state.filter.startsWith('smart:')
        || (state.filter === 'favorite' ? item.pinned
          : state.filter.startsWith('tag:') ? (item.tags || []).includes(state.filter.slice(4))
          : item.kind === state.filter);
      if(!kindMatch || (query && ![item.title, item.text, item.filePath, item.appName, ...(item.tags || [])].join(' ').toLocaleLowerCase().includes(query))) return false;
      switch(flag?.[1] || (state.filter.startsWith('smart:') && state.filter.slice(6))) {
        case '颜色':return !!item.color;
        case '代码':return item.kind==='text' && /(?:^|\n)\s*(?:const |let |var |function |class |import |def |#include|select |<\w+|[\[{])/i.test(item.text);
        case '邮箱':return /[^\s@]+@[^\s@]+\.[^\s@]+/.test(item.text);
        case '今天':return item.createdAt>=today;
        case '去重': {
          const value=item.kind==='image'?item.meta?.hash:item.text.trim().replace(/\s+/g,' ');
          if(!value) return true;
          const key=item.kind+'|'+value;
          if(seen.has(key)) return false;
          seen.add(key);
        }
      }
      return true;
    });
    const mutate = () => {
      state.excerpt = excerpt;
      state.items = nextItems;
      const index = keepId ? state.items.findIndex(item => item.id === keepId) : -1;
      const selected = index >= 0 ? index : state.items.length ? 0 : -1;
      if (state.previewItem && state.previewItem.id !== state.items[selected]?.id) closePreview(false);
      state.selected = selected;
      const anchorIndex = anchorId ? state.items.findIndex(item => item.id === anchorId) : -1;
      const anchorOutsideWindow = anchorIndex >= 0
        && (anchorIndex < state.windowStart || anchorIndex >= state.windowStart + CARD_WINDOW_SIZE);
      const start = reset ? selected - CARD_OVERSCAN
        : anchorOutsideWindow ? anchorIndex - CARD_OVERSCAN : state.windowStart;
      state.windowStart = clampWindowStart(start);
      render();
      if (reset) {
        resetScroll();
        if (state.selected >= 0) scrollCardIntoView(state.selected, 'auto');
      }
      if (typeof afterRender === 'function') afterRender();
    };
    const track = $('#bar-track');
    if (animate && state.visible && track && window.SuiraUI?.runListTransition) {
      window.SuiraUI.runListTransition(track, mutate, {
        itemSelector: '.bar-card',
        idAttr: 'data-id',
        maxItems: 14
      });
    } else {
      mutate();
    }
  }

  async function load(options = {}) {
    const api = state.contentApi;
    const token = ++loadToken;
    const interactionAtStart = state.interactionRevision;
    const cached = state.loaded && state.allItems.length > 0;
    state.loading = !cached;
    state.refreshing = cached;
    state.error = '';
    if (!cached) state.refreshError = '';
    renderRefresh();
    if (cached && options.resetSelection) applyFilters();
    else if (cached) $('#bar-track').setAttribute('aria-busy', 'true');
    else render();

    if (!api) {
      state.loading = false;
      state.loaded = true;
      state.items = [];
      state.selected = -1;
      render();
      return;
    }

    const changeCounterAtStart = state.changeCounter || 0;
    try {
      const shelf=await api.list({limit:120,cardDetails:true,shelf:true,extended:state.extended===true});
      const payload=Array.isArray(shelf)?shelf:shelf.items;
      if (token===loadToken) state.pro=shelf?.pro===true;
      if (token !== loadToken) return;
      const interacted = state.interactionRevision !== interactionAtStart;
      const keepId = interacted ? currentSelectedId() : options.keepItemId || '';
      const track = $('#bar-track');
      const split = state.viewMode === 'split';
      const leading = split ? 'top' : 'left';
      const trailing = split ? 'bottom' : 'right';
      const bounds = track.getBoundingClientRect();
      const anchor = $$('.bar-card',track).find(card => {
        const rect = card.getBoundingClientRect();
        return rect[trailing] > bounds[leading] + 1 && rect[leading] < bounds[trailing] - 1;
      });
      const anchorOffset = anchor?.getBoundingClientRect()[leading];
      const anchorId = anchor?.dataset.id;
      const prevAllCount = state.allItems.length;
      const items = (Array.isArray(payload) ? payload : []).map(normalizeItem).filter(Boolean);
      const availableImages = new Set(items.filter(item => item.kind === 'image').map(item => item.id));
      for (const id of state.checkedImages) {
        if (!availableImages.has(id)) state.checkedImages.delete(id);
      }
      state.allItems = items;
      state.loading = false;
      state.refreshing = false;
      state.loaded = true;
      state.error = '';
      state.refreshError = '';
      if ((state.changeCounter || 0) === changeCounterAtStart) {
        state.dirty = false;
        if (typeof options.targetRevision === 'number') state.lastRevision = options.targetRevision;
      } else {
        state.dirty = true;
      }
      const reset = !cached || Boolean(options.resetSelection && !interacted);
      const animateRemoval = cached && !reset && state.visible && items.length < prevAllCount;
      const restoreAnchor = () => {
        if (cached && !reset && anchorId) {
          const preserved = $$('.bar-card',track).find(card => card.dataset.id === anchorId);
          if (preserved) {
            const delta = preserved.getBoundingClientRect()[leading] - anchorOffset;
            const position = split ? track.scrollTop : track.scrollLeft;
            track.scrollTo({ [leading]: position + delta, behavior: 'instant' });
            renderScrolledCards(track);
            syncTrackFades();
          }
        }
      };
      applyFilters(keepId, { reset, animate: animateRemoval, anchorId, afterRender: restoreAnchor });
    } catch (error) {
      if (token !== loadToken) return;
      state.loading = false;
      state.refreshing = false;
      state.loaded = true;
      state.dirty = true;
      if (cached) {
        state.refreshError = errorText(error, '刷新失败');
        render();
        return;
      }
      state.error = errorText(error, '读取剪贴板历史失败');
      state.items = [];
      state.allItems = [];
      state.selected = -1;
      render();
    }
  }

  /* ---------- 提交 ---------- */

  async function hideBar() {
    const api = state.barApi;
    if (!api || typeof api.hide !== 'function') return;
    try {
      await api.hide();
    } catch {
      /* 主进程窗口已隐藏/销毁时忽略 */
    }
  }

  async function submitSelected({ plainText = false, keepOpen = false } = {}) {
    if (state.committing || state.imageActionBusy || state.loading || state.batchMode) return false;
    const item = state.items[state.selected];
    if (!item) return false;
    if (plainText && item.kind === 'image') {
      showNotice('图片不支持纯文本粘贴', true);
      return false;
    }
    const api = state.returnApi;
    if (!api) {
      showNotice('当前版本不支持复制并返回', true);
      return false;
    }
    state.committing = true;
    syncSelection();
    try {
      const payload = {
        itemId: item.id,
        intent: 'paste-current',
        ...(plainText ? { plainText: true } : {}),
        ...(keepOpen ? { keepOpen: true } : {})
      };
      const result = await api.commit(payload);
      if (!result?.ok || !result.copied) {
        showNotice(result?.error || result?.message || '复制失败', true);
        return false;
      } else if (result.keptOpen && !result.pasted) {
        showNotice(result.message || (plainText ? '已复制纯文本，请按 Ctrl+V 粘贴' : '已复制，请按 Ctrl+V 粘贴'), false, Boolean(result.copied));
      } else if (plainText && result.copied && !result.pasted) {
        showNotice(result.message || '已复制纯文本，切回目标后粘贴', false, true);
      }
      return result;
    } catch (error) {
      showNotice(errorText(error, '复制失败'), true);
      return false;
    } finally {
      state.committing = false;
      syncSelection();
    }
  }

  async function copyColorFormat(fmt, value) {
    if (!value || state.committing) return;
    state.committing = true;
    syncSelection();
    try {
      if (typeof state.barApi?.copyText === 'function') {
        const res = await state.barApi.copyText(value);
        if (!res?.ok) throw new Error(res?.error || '复制颜色失败');
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        throw new Error('当前环境不支持复制颜色格式');
      }
      showNotice(`已复制 ${fmt}：${value}`, false, true);
    } catch (error) {
      showNotice(errorText(error, '复制颜色失败'), true);
    } finally {
      state.committing = false;
      syncSelection();
    }
  }

  let shelfPinRevision = 0;
  function setShelfPinBusy(busy) {
    state.shelfPinBusy = busy;
    const button = $('#bar-shelf-pin');
    for (const attr of ['aria-busy', 'aria-disabled']) {
      if (busy) button.setAttribute(attr, 'true');
      else button.removeAttribute(attr);
    }
  }

  function syncShelfPin(pinned) {
    const button = $('#bar-shelf-pin');
    button.setAttribute('aria-pressed', String(pinned));
    button.title = pinned ? '取消置顶' : '置顶剪贴板';
  }

  async function toggleShelfPin() {
    if (state.shelfPinBusy || typeof state.barApi?.setPinned !== 'function') return;
    const pinned = $('#bar-shelf-pin').getAttribute('aria-pressed') === 'true';
    const revision = ++shelfPinRevision;
    setShelfPinBusy(true);
    try {
      const result = await state.barApi.setPinned(!pinned);
      if (revision !== shelfPinRevision) return;
      if (!result?.ok) throw Error(result?.error || '无法切换剪贴板置顶');
      syncShelfPin(result.pinned === true);
      showNotice(result.pinned ? '剪贴板已置顶' : '已取消置顶');
    } catch (error) {
      if (revision === shelfPinRevision) showNotice(errorText(error, '无法切换剪贴板置顶'), true);
    } finally {
      if (revision === shelfPinRevision) setShelfPinBusy(false);
    }
  }

  // The virtualized card can be replaced or recycled while an IPC call is pending.
  function visibleAction(id, action) {
    return $$('.bar-card[data-id]').find(card => card.dataset.id === id)
      ?.querySelector(`[data-card-action="${action}"]`);
  }

  async function toggleSelectedPin() {
    const item = state.items[state.selected];
    if (!item || state.pinning || typeof state.contentApi?.togglePin !== 'function') return;
    state.interactionRevision++;
    state.pinning = true;
    syncSelection();
    try {
      const result = await state.contentApi.togglePin(item.id);
      if (!result?.ok) throw new Error(result?.error || '内容已不存在');
      // 与 content.onChanged 并发刷新时，以这次写入返回的状态为准。
      const stored = state.allItems.find(record => record.id === item.id);
      if (stored) stored.pinned = Boolean(result.pinned);
      applyFilters(item.id, {
        reset: true, animate: state.filter === 'favorite',
        afterRender() {
          visibleAction(item.id, 'favorite')?.querySelector('svg')?.classList.add(
            result.pinned ? 'icon-favorited' : 'icon-unfavorited');
        }
      });
      showNotice(result.pinned ? '已收藏，可在「收藏」中找到' : '已取消收藏', false);
    } catch (error) { showNotice(errorText(error, '收藏失败'), true); }
    finally { state.pinning = false; syncSelection(); }
  }

  /* ---------- 用户操作 ---------- */

  let shareAnchor = null;
  const sharePanel = $('#bar-share');
  let tagAnchor = null;
  let tagItemId = '';
  const tagPanel = $('#bar-tag-popover');

  function closeTagPopover() {
    if (!tagAnchor && !tagItemId) return;
    tagAnchor?.setAttribute('aria-expanded', 'false');
    tagAnchor = null;
    tagItemId = '';
    if (tagPanel?.matches(':popover-open')) tagPanel.hidePopover();
    tagPanel?.replaceChildren();
  }

  async function saveItemTags(itemId, nextTags, focusTarget = null) {
    if (state.tagging || typeof state.contentApi?.setTags !== 'function') return;
    const sanitized = window.SuiraClipboardColor?.sanitizeTags?.(nextTags) || [];
    state.interactionRevision++;
    state.tagging = true;
    syncSelection();
    try {
      const res = await state.contentApi.setTags(itemId, sanitized);
      if (!res?.ok) throw new Error(res?.error || '保存标签失败');
      const stored = state.allItems.find(record => record.id === itemId);
      if (stored) {
        stored.tags = Array.isArray(res.tags) ? res.tags : sanitized;
        stored.meta = { ...(stored.meta || {}), tags: stored.tags };
      }
      applyFilters(itemId, { reset: false });
      if (tagItemId === itemId && tagPanel?.matches(':popover-open')) {
        const refreshed = state.allItems.find(record => record.id === itemId);
        if (refreshed) {
          renderTagPopoverContent(refreshed);
          if (focusTarget?.type === 'input') {
            tagPanel.querySelector('input')?.focus({ preventScroll: true });
          } else if (focusTarget?.type === 'tag') {
            const match = [...tagPanel.querySelectorAll('[data-tag-toggle]')].find(b => b.dataset.tagToggle === focusTarget.tag);
            (match || tagPanel.querySelector('input'))?.focus({ preventScroll: true });
          }
        }
      }
      showNotice(stored?.tags?.length ? `已更新标签（${stored.tags.length} 个）` : '已清空标签', false);
    } catch (error) {
      showNotice(errorText(error, '标签更新失败'), true);
    } finally {
      state.tagging = false;
      syncSelection();
    }
  }

  function renderTagPopoverContent(item) {
    if (!tagPanel) return;
    const currentTags = item.tags || [];
    const candidates = [...new Set([...currentTags, ...PRESET_TAGS, ...knownTags()])];
    tagPanel.innerHTML = `<div class="bar-tag-popover-head"><span>分组标签</span><small>${currentTags.length} / 5</small></div>
      <form class="bar-tag-form"><input type="text" maxlength="16" placeholder="输入自定义标签后回车" aria-label="新增自定义标签"><button type="submit">添加</button></form>
      <div class="bar-tag-choices">${candidates.map(tag => {
        const active = currentTags.includes(tag);
        return `<button type="button" class="bar-tag-choice" data-tag-toggle="${escapeHtml(tag)}" aria-pressed="${active}">${styledTag(tag)}</button>`;
      }).join('')}</div>`;
    const form = tagPanel.querySelector('form');
    const input = tagPanel.querySelector('input');
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      if (currentTags.length >= 5 && !currentTags.some(t => t.toLowerCase() === val.toLowerCase())) {
        showNotice('每条记录最多设置 5 个标签', true);
        return;
      }
      input.value = '';
      saveItemTags(item.id, [...currentTags, val], { type: 'input' });
    });
    tagPanel.querySelectorAll('[data-tag-toggle]').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tagToggle;
        const exists = currentTags.includes(target);
        if (!exists && currentTags.length >= 5) {
          showNotice('每条记录最多设置 5 个标签', true);
          return;
        }
        const next = exists ? currentTags.filter(t => t !== target) : [...currentTags, target];
        saveItemTags(item.id, next, { type: 'tag', tag: target });
      });
    });
  }

  function openTagPopover(item, button) {
    if (!tagPanel || typeof state.contentApi?.setTags !== 'function') return;
    const wasOpen = tagAnchor === button && tagPanel.matches(':popover-open');
    closeShare();
    closeTagPopover();
    if (wasOpen) return;
    tagAnchor = button;
    tagItemId = item.id;
    button.setAttribute('aria-expanded', 'true');
    renderTagPopoverContent(item);
    const rect = button.getBoundingClientRect();
    tagPanel.style.top = `${Math.max(8, Math.min(innerHeight - 176, rect.bottom + 4))}px`;
    tagPanel.style.right = `${Math.max(8, Math.min(innerWidth - 252, innerWidth - rect.right))}px`;
    tagPanel.showPopover();
    tagPanel.querySelector('input')?.focus({ preventScroll: true });
  }

  function closeShare() {
    if (!shareAnchor) return;
    shareAnchor.setAttribute('aria-expanded', 'false');
    shareAnchor = null;
    if (sharePanel.matches(':popover-open')) sharePanel.hidePopover();
    sharePanel.replaceChildren();
  }

  function showShareMenu(button, choices, label = '选择操作') {
    const wasOpen = shareAnchor === button && sharePanel.matches(':popover-open');
    closeShare();
    if (wasOpen) return;
    shareAnchor = button;
    sharePanel.setAttribute('aria-label', label);
    button.setAttribute('aria-expanded', 'true');
    for (const [label, run, action] of choices) {
      const choice = document.createElement('button');
      choice.type = 'button';
      choice.textContent = label;
      if (action) choice.dataset.imageAction = action;
      choice.addEventListener('click', () => {
        closeShare();
        button.focus({ preventScroll: true });
        run();
      });
      sharePanel.append(choice);
    }
    const rect = button.getBoundingClientRect();
    sharePanel.style.top = `${rect.bottom + 4}px`;
    sharePanel.style.right = `${Math.max(8, innerWidth - rect.right)}px`;
    sharePanel.style.maxHeight = Math.max(64, innerHeight - rect.bottom - 12) + 'px';
    sharePanel.showPopover();
    sharePanel.style.right = Math.max(8, Math.min(innerWidth - rect.right, innerWidth - sharePanel.offsetWidth - 8)) + 'px';
    sharePanel.firstElementChild.focus({ preventScroll: true });
  }

  function openActionStrip() {
    const summary = actionHost.querySelector('summary');
    if (!summary) return;
    summary.focus({ preventScroll: true });
    const menu = actionHost.querySelector('[popover]');
    menu?.addEventListener('toggle', () => {
      if (menu.matches(':popover-open')) menu.querySelector('input')?.focus({ preventScroll: true });
    }, {once:true});
    summary.parentElement.open = true;
  }

  function openImageMenu(item, button) {
    // The selected card replaces its placeholder button with the shared action strip.
    const summary = actionHost.querySelector('summary');
    if (summary?.getClientRects().length) button = summary;
    const choices = [];
    if (state.barApi?.saveImage) choices.push(['保存原图…', () => runImageAction(item, 'save'), 'save']);
    if (state.returnApi) choices.push(['复制图片以分享', () => copySelected('share', item), 'share']);
    if (state.contentApi?.setTags) choices.push(['分组标签…', () => openTagPopover(item, button), 'tag']);
    if ($('#bar-action-strip summary')) choices.push(['全部操作（Ctrl+K）', openActionStrip, 'actions']);
    if (choices.length) showShareMenu(button, choices, '更多图片操作');
    else openActionStrip();
  }

  async function copyCheckedImages() {
    if (state.sharingImages || !state.checkedImages.size) return;
    const ids = [...state.checkedImages];
    state.sharingImages = true;
    updateShareButton();
    const morph = window.SuiraUI?.morphProgressButton?.($('#bar-share-images'), { activeText: '正在复制' });
    try {
      const result = await state.barApi.copyImages(ids);
      if (!result?.ok) throw new Error(result?.error || '剪贴板暂时不可用');
      showNotice(`已复制 ${result.count} 张原图，按 Ctrl+V 可一次粘贴到微信 / QQ / 文件夹`, false, true);
    } catch (error) {
      showNotice(errorText(error, '复制失败'), true);
    } finally {
      morph?.cancel();
      state.sharingImages = false;
      updateShareButton();
    }
  }

  async function processImages(mode,mark) {
    if (!state.pro) return showNotice('批量识别与图片处理需要 Pro',true);
    if (state.sharingImages || !state.checkedImages.size) return;
    const ids=[...state.checkedImages];
    state.sharingImages=true;
    updateShareButton();
    const morph = window.SuiraUI?.morphProgressButton?.($('#bar-share-images'), { activeText: '正在处理' });
    try {
      showNotice('按勾选顺序处理图片，原图会保留',false);
      const result=await state.barApi.batch({ids,mode,mark});
      if (result?.canceled) return clearNotice();
      if (!result?.ok) throw Error(result?.error || '处理失败');
      showNotice('已导出 '+result.count+' 项'+(result.failed?'，跳过 '+result.failed+' 项':''),!!result.failed);
    } catch (error) { showNotice(errorText(error,'处理失败'),true); }
    finally { morph?.cancel();state.sharingImages=false;updateShareButton(); }
  }
  function batchOptions() {
    const dialog=$('#bar-process');
    if (!state.pro) return showNotice('批量识别与图片处理需要 Pro',true);
    const mode=$('#bar-process-mode'),mark=$('#bar-mark');
    mode.onchange=()=>{mark.hidden=mode.value!=='watermark';mark.required=!mark.hidden;};
    mode.onchange();
    dialog.showModal();
    dialog.onclose=()=>{
      if (dialog.returnValue==='export') processImages(mode.value,mark.value);
      dialog.returnValue='';
    };
  }

  function playGatherCheckedCards() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return () => {};
    const cards = Array.from(document.querySelectorAll('.bar-card.is-checked'));
    cards.forEach((card, idx) => {
      card.style.setProperty('--gather-idx', String(Math.min(idx, 6)));
      card.classList.add('is-gathering');
    });
    return () => {
      cards.forEach((card) => {
        card.classList.remove('is-gathering');
        card.style.removeProperty('--gather-idx');
      });
    };
  }

  async function sendCheckedImages() {
    if (state.sharingImages || !state.checkedImages.size) return;
    if (typeof state.barApi?.sendImages !== 'function') {
      await copyCheckedImages();
      return;
    }
    const ids = [...state.checkedImages];
    state.sharingImages = true;
    updateShareButton();
    const clearGather = playGatherCheckedCards();
    const morph = window.SuiraUI?.morphProgressButton?.($('#bar-send-images'), { activeText: `打包 ${ids.length} 张` });
    try {
      const result = await state.barApi.sendImages(ids);
      if (!result?.ok) throw new Error(result?.error || '未能粘贴，请重试或选择复制原图');
      const count = result.count || ids.length;
      // Only clear the selection that was actually submitted.
      if (ids.length === state.checkedImages.size && ids.every(id => state.checkedImages.has(id))) {
        state.batchMode = false;
        state.checkedImages.clear();
        syncSelection();
      }
      if (result.pasted) {
        showNotice(`已粘贴 ${count} 张图片到输入框`, false, true);
      } else {
        showNotice(`已复制 ${count} 张原图到剪贴板，按 Ctrl+V 粘贴`, false, true);
      }
    } catch (error) {
      showNotice(errorText(error, '未能粘贴，请重试或选择复制原图'), true);
    } finally {
      clearGather();
      morph?.cancel();
      state.sharingImages = false;
      updateShareButton();
    }
  }

  async function shareCheckedImagesToLan() {
    if (state.sharingImages || !state.checkedImages.size) return;
    const ids = [...state.checkedImages];
    state.sharingImages = true;
    updateShareButton();
    const clearGather = playGatherCheckedCards();
    const morph = window.SuiraUI?.morphProgressButton?.($('#bar-share-images'), { activeText: '正在加入' });
    try {
      if (typeof window.suira?.lanTransfer?.open !== 'function') throw new Error('扫码互传暂不可用');
      const res = await window.suira.lanTransfer.open({ itemIds: ids });
      if (res?.ok === false) throw new Error(res.error || '打开扫码互传失败');
      const added = typeof res?.addedCount === 'number' ? res.addedCount : ids.length;
      const truncated = Number(res?.truncatedCount || 0);
      const limit = Number(res?.batchLimit || 30);
      if (added === 0) {
        showNotice('所选原图文件均不可用，未加入扫码互传', true);
      } else if (truncated > 0) {
        showNotice(`已加入 ${added} 张，另有 ${ids.length - added} 张未加入。每次最多 ${limit} 张，请分批分享。`, true);
      } else if (added < ids.length) {
        showNotice(`已加入 ${added} 张，另有 ${ids.length - added} 张原图不可用。请检查文件后重试。`, true);
      } else {
        showNotice(`已将 ${added} 张原图加入扫码互传`, false, true);
      }
    } catch (error) {
      showNotice(errorText(error, '无法推送到扫码互传'), true);
    } finally {
      clearGather();
      morph?.cancel();
      state.sharingImages = false;
      updateShareButton();
    }
  }

  function enterMultiImageMode() {
    const hasImages = state.allItems.some(item => item.kind === 'image');
    if (!hasImages) {
      showNotice('剪贴板里还没有图片记录，先截图或复制图片再试', true);
      return;
    }
    state.stackMode = false;
    state.batchMode = true;
    if (state.filter !== 'image') {
      state.filter = 'image';
      state.query = '';
      if ($('#bar-search')) $('#bar-search').value = '';
      applyFilters('', { reset: true, animate: true });
    } else {
      syncSelection();
    }
    showNotice('已开启多选，点击图片勾选后可' + (state.barApi?.sendImages ? '粘贴或复制' : '复制') + '。');
  }

  async function openLink(item) {
    try {
      const result = await window.suira.actions.run(item.id, 'output.open');
      if (!result?.ok) throw new Error(result?.error || '链接无法打开');
    } catch (error) {
      showNotice(errorText(error, '打开链接失败'), true);
    }
  }

  let previewRevision=0;
  let draftReported = false;
  function hasTextDraft() {
    const field = $('.bar-text-editor');
    return !!field && field.value !== field.defaultValue;
  }
  function reportDraft() {
    const dirty = hasTextDraft();
    if (draftReported === dirty) return;
    draftReported = dirty;
    state.barApi?.setDraftState?.(dirty)?.catch(() => { draftReported = !dirty; });
  }
  window.addEventListener('beforeunload', event => {
    if (!hasTextDraft()) return;
    event.preventDefault();
    event.returnValue = false;
  });
  function closePreview(focus = true, confirmed = false) {
    if (!confirmed && hasTextDraft()) {
      // Passive refreshes and window hides must never dismiss an active editor.
      if (!focus || $('#bar-edit-save').disabled) return;
      const dialog = $('#bar-discard');
      const revision = previewRevision;
      dialog.returnValue = 'keep';
      dialog.onclose = () => {
        if (revision !== previewRevision) return;
        if (dialog.returnValue === 'discard') closePreview(true, true);
        else $('.bar-text-editor')?.focus();
      };
      dialog.showModal();
      return;
    }
    previewRevision++;
    if (!state.previewItem) return;
    state.previewItem = null;
    $('#bar-preview').hidden = true;
    $('#bar-preview-label').textContent = '内容预览';
    $('#bar-edit-save').hidden = true;
    $('#bar-preview-content').replaceChildren();
    reportDraft();
    syncSelection();
    if (focus) cardAt(state.selected)?.focus({ preventScroll: true });
  }
  async function previewSelected(edit = false){
    if (hasTextDraft()) { $('.bar-text-editor').focus(); return; }
    const selected=state.items[state.selected];if(!selected)return;
    if (!edit && typeof state.barApi?.openPreview === 'function') {
      try {
        const result = await state.barApi.openPreview({
          itemId: selected.id,
          itemIds: state.items.map(entry => entry.id)
        });
        if (result?.ok) return;
        throw new Error(result?.error || '预览打开失败');
      } catch (error) {
        showNotice(errorText(error, '预览失败'), true);
        return;
      }
    }
    const revision=++previewRevision;
    try{
      const raw=typeof state.contentApi?.get==='function'?await state.contentApi.get(selected.id):selected;
      if (revision !== previewRevision || !state.visible || currentSelectedId() !== selected.id) return;
      const item=normalizeItem(raw,0);if(!item)throw Error('这条记录已不存在');
      state.previewItem=item;$('#bar-preview-title').textContent=selectionTitle(item);
      const body=$('#bar-preview-content');body.replaceChildren();
      if (edit && ['text', 'link'].includes(item.kind)) {
        const textarea = document.createElement('textarea');
        textarea.className = 'bar-text-editor';
        textarea.setAttribute('aria-label', '编辑剪贴板文字');
        textarea.maxLength = 200000;
        textarea.defaultValue = item.text.replace(/\r\n?/g, '\n');
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.addEventListener('input', reportDraft);
        body.append(textarea);
        $('#bar-preview-label').textContent = '编辑内容';
        $('#bar-edit-save').hidden = false;
      } else if(item.kind==='image'&&item.thumbnail){const image=document.createElement('img');image.src=item.thumbnail;image.alt=item.title||'图片预览';body.append(image);}
      else{const text=document.createElement('pre');text.textContent=item.text||item.filePath||item.title;body.append(text);}
      $('#bar-preview').hidden = false;
      syncSelection();
      (body.querySelector('textarea') || body).focus({ preventScroll: true });
    } catch (error) {
      if (revision === previewRevision) showNotice(errorText(error, '预览失败'), true);
    }
  }
  async function saveEditedText() {
    const button = $('#bar-edit-save');
    if (button.disabled) return;
    const field = $('.bar-text-editor');
    const text = field?.value;
    if (!text?.trim()) {
      showNotice('请输入要保存的文字', true);
      field?.focus();
      return;
    }
    if (!hasTextDraft()) { closePreview(); return; }
    const revision = previewRevision;
    field.readOnly = true;
    reportDraft();
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    $('#bar-preview-close').disabled = true;
    try {
      const result = await state.contentApi.addText({ text, source: 'clipboard' });
      if (!result?.ok) throw new Error(result?.error || '无法保存');
      if (revision !== previewRevision) return;
      closePreview(true, true);
      showNotice('已保存为新的历史记录', false);
      void load({ keepItemId: result.item?.id });
    } catch (error) {
      if (revision === previewRevision) showNotice(errorText(error, '保存失败'), true);
    } finally {
      field.readOnly = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
      $('#bar-preview-close').disabled = false;
      if (revision === previewRevision) field.focus();
    }
  }

  async function copySelected(source='selection', target = null){
    // 预览内的 Ctrl+C 优先复制正在预览的记录。
    const item=target || (source==='preview'?state.previewItem:state.items[state.selected]);if(!item||state.committing||!state.returnApi)return;
    state.committing=true;syncSelection();
    window.suiraIcons.copied(visibleAction(item.id, 'copy'), false);
    try {
      const result=await state.returnApi.commit({itemId:item.id,intent:'copy-only'});
      if(!result?.ok||!result.copied)throw Error(result?.error||'复制失败');
      window.suiraIcons.copied(visibleAction(item.id, 'copy'));
      showNotice(source === 'share' ? '已复制，可粘贴到要分享的应用' : '已复制，可继续浏览或按 Ctrl+V 粘贴',false,true);
    } catch(error) { showNotice(errorText(error,'复制失败'),true); }
    finally { state.committing=false;syncSelection(); }
  }

  function onKeyDown(event) {
    if (designer?.matches(':popover-open') || document.querySelector('dialog[open]')) return;
    if (event.defaultPrevented) return;
    if (event.isComposing || event.keyCode === 229) return;
    const key = event.key;
    if(event.repeat&&(key==='Escape'||key==='Esc')){event.preventDefault();return;}
    if (tagAnchor) {
      if (key === 'Escape') {
        event.preventDefault();
        const button = tagAnchor;
        closeTagPopover();
        button.focus({ preventScroll: true });
      }
      return;
    }
    if (shareAnchor) {
      if (['ArrowDown','ArrowUp','Home','End'].includes(key)) {
        event.preventDefault();
        const options = [...sharePanel.querySelectorAll('button')];
        const index = options.indexOf(document.activeElement);
        const next = key === 'Home' ? 0 : key === 'End' ? options.length - 1 :
          (index + (key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
        options[next]?.focus();
      }
      if (key === 'Escape') {
        event.preventDefault();
        const button = shareAnchor;
        closeShare();
        button.focus({ preventScroll: true });
      }
      return;
    }
    if(state.previewItem){
      if(key==='Escape'){event.preventDefault();closePreview();return;}
      if ($('#bar-preview-content textarea')) return;
      if((event.ctrlKey||event.metaKey)&&key.toLowerCase()==='a'){event.preventDefault();const range=document.createRange();range.selectNodeContents($('#bar-preview-content'));const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);return;}
      if((event.ctrlKey||event.metaKey)&&key.toLowerCase()==='c'&&!window.getSelection()?.toString()){event.preventDefault();copySelected('preview');return;}
      // 预览态刻意只响应上面三个键：其余按键若继续作用于列表，
      // 选中项会与正在预览的内容错位，Enter 还可能误提交。
      return;
    }
    // 按钮的 Enter / Space 交给原生点击，不能被全局 Enter 抢走去粘贴。
    if (event.target.closest?.('.relay-result, #bar-action-strip [popover]')) return;
    if (event.target.closest?.('button, summary') && (key === 'Enter' || key === ' ')) return;
    const search = $('#bar-search');
    if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'f') {
      event.preventDefault(); search?.focus(); search?.select(); return;
    }
    if (event.target instanceof HTMLInputElement && event.target !== search) return;
    const inSearch = event.target === search;
    if (inSearch) {
      if (key === 'Escape' || key === 'Esc') {
        event.preventDefault();
        if (search.value) clearSearch();
        else if (state.batchMode) exitBatchMode(true);
        else hideBar();
        return;
      }
    }
    // Keep caret movement, text selection and IME commands native in the search field.
    if ((key === 'ArrowDown' || key === 'ArrowUp') && !event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      selectIndex(state.selected + (key === 'ArrowDown' ? 1 : -1), {behavior: event.repeat ? 'instant' : 'auto'});
      if (!inSearch && event.target.closest?.('button')) cardAt(state.selected)?.focus({preventScroll:true});
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const codeMatch = /^Digit([1-9])$/.exec(event.code || '');
      const keyMatch = !event.shiftKey ? /^[1-9]$/.exec(key) : null;
      const digit = codeMatch ? Number(codeMatch[1]) : keyMatch ? Number(keyMatch[0]) : 0;
      if (digit >= 1 && digit <= state.items.length && !state.batchMode) {
        event.preventDefault();
        selectIndex(digit - 1, { behavior: 'instant' });
        if (!event.repeat) activateItem(event);
        return;
      }
    }
    if (inSearch && key !== 'Enter') return;
    if((event.ctrlKey||event.metaKey)&&key.toLowerCase()==='c'&&!window.getSelection()?.toString()){event.preventDefault();copySelected();return;}
    if(key===' '){event.preventDefault();previewSelected();return;}
    if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End') {
      event.preventDefault();
      const total = state.items.length;
      if (!total) return;
      let next = state.selected;
      if (key === 'ArrowLeft') next = Math.max(0, state.selected - 1);
      else if (key === 'ArrowRight') next = Math.min(total - 1, state.selected + 1);
      else if (key === 'Home') next = 0;
      else next = total - 1;
      selectIndex(next);
      return;
    }
    if (key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) {
        const item=state.items[state.selected];
        if (state.batchMode && (event.ctrlKey || event.metaKey) && state.checkedImages.size > 0) {
          sendCheckedImages();
        } else if (state.batchMode) toggleBatchImage(item);
        else activateItem(event);
      }
      return;
    }
    if (key === 'Escape' || key === 'Esc') {
      event.preventDefault();
      if (state.batchMode) {exitBatchMode(true);return;}
      clearNotice();
      hideBar();
    }
  }

  function onWheel(event) {
    // A top-layer popover still bubbles through the original card and track.
    if (closestFrom(event.target, '.action-strip-menu, [popover], [role="menu"]')) return;
    const track = $('#bar-track');
    if (!track) return;
    const menu = track.querySelector('.action-strip-menu:popover-open');
    if (menu) {
      const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? menu.clientHeight : 1;
      menu.scrollTop += (event.deltaY || event.deltaX) * unit;
      event.preventDefault();
      return;
    }
    // 双栏模式左侧为纵向列表，保留原生纵向滚动，不转为横向位移。
    if (state.viewMode === 'split') return;
    const deltaX = Number(event.deltaX) || 0;
    const deltaY = Number(event.deltaY) || 0;
    if (!deltaX && !deltaY) return;
    state.interactionRevision++;
    // 鼠标滚轮按像素/行/页归一化后加速；水平触控板保留原生精细滚动。
    if (Math.abs(deltaY) >= Math.abs(deltaX)) {
      const unit = event.deltaMode === 1 ? 36 : event.deltaMode === 2 ? track.clientWidth : 1;
      const distance = Math.sign(deltaY) * Math.min(Math.abs(deltaY) * unit * 2.8, track.clientWidth * .9);
      // 不让 CSS smooth 动画吞掉连续滚轮的位移；键盘选中仍保留平滑滚动。
      track.scrollTo({ left: track.scrollLeft + distance, behavior: 'instant' });
      event.preventDefault();
    }
  }

  function toggleBatchImage(item) {
    if (item?.kind !== 'image' || (!state.barApi?.copyImages && !state.barApi?.sendImages)) return false;
    state.stackMode = false;
    state.batchMode=true;
    if (state.checkedImages.has(item.id)) state.checkedImages.delete(item.id);
    else state.checkedImages.add(item.id);
    syncSelection();
    return true;
  }

  function activateItem(event) {
    if (state.committing) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && (state.stackMode || state.pasteStack?.size)) {
      if (!state.pasteStack.size) return showNotice('先按 Enter 将选中项加入队列');
      return popPasteStack();
    }
    if (!state.stackMode) return submitSelected({plainText:event.shiftKey});
    const item = state.items[state.selected];
    if (!item) return;
    const stack = state.pasteStack;
    if (stack.indexOf(item.id) < 0 && stack.size >= stack.max) {
      return showNotice(`最多可加入 ${stack.max} 条，请先粘贴或移除一条`, true);
    }
    const added = stack.toggle({ id: item.id });
    render();
    showNotice(added ? `已加入队列 · 第 ${stack.size} 条` : '已移出队列');
  }

  function updateStackUi() {
    const toggle = $('#bar-stack-toggle');
    const group = $('#bar-stack-group');
    const nextBtn = $('#bar-stack-next');
    const size = state.pasteStack?.size || 0;
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(state.stackMode));
      toggle.title = state.stackMode ? '暂停入队，保留已选内容' : '顺序粘贴（点击或按 Enter 加入队列）';
    }
    if (group) group.hidden = size === 0 || state.batchMode;
    if (nextBtn) {
      nextBtn.hidden = size === 0;
      nextBtn.textContent = `粘贴下一条 (${size})`;
      nextBtn.disabled = state.committing;
    }
  }

  function clearPasteStack(announce = true) {
    state.stackMode = false;
    state.pasteStack?.clear();
    render();
    updateStackUi();
    if (announce) showNotice('已清空顺序粘贴队列');
  }

  function renderSplitPreview() {
    const pane = $('#bar-split-preview');
    if (!pane) return;
    const isSplit = state.viewMode === 'split';
    const bar = $('#bar');
    bar.dataset.view = state.viewMode;
    bar.classList.toggle('is-split-view', isSplit);
    pane.hidden = !isSplit || !state.items.length;
    $('#bar-view-toggle')?.setAttribute('aria-pressed', String(isSplit));
    $('#bar-view-toggle').title = isSplit ? '切换到横向画廊' : '切换到双栏预览';
    const item = isSplit ? state.items[state.selected] : null;
    const title = $('#bar-split-title');
    const meta = $('#bar-split-meta');
    const body = $('#bar-split-body');
    if (!item) {
      if (!body._item) return;
      body._item = null;
      body._query = '';
      if (title) title.textContent = '选择左侧条目预览';
      if (meta) meta.textContent = '';
      if (body) body.textContent = '';
      return;
    }
    const autoTitle = item.kind === 'text' && (!item.title || item.text.trimStart().startsWith(item.title));
    if (title) title.textContent = autoTitle ? item.appName || '文字' : selectionTitle(item) || KIND_LABELS[item.kind] || '内容';
    if (meta) meta.textContent = [relativeTime(item.createdAt), cardDetails(item)].filter(Boolean).join(' · ');
    // State-only updates (copy, queue, focus) must not reset reading position or selected text.
    if (body._item === item && body._query === state.query && item.kind !== 'image') return;
    body._item = item;
    body._query = state.query;
    body.classList.toggle('is-image-preview', item.kind === 'image' && Boolean(item.thumbnail));
    if (item.kind === 'image' && item.thumbnail) {
      body.replaceChildren();
      const img = document.createElement('img');
      img.src = item.thumbnail;
      img.alt = '';
      img.title = state.stackMode ? '点击加入或移出队列' : state.batchMode ? '点击勾选或取消' : '点击粘贴到当前窗口';
      img.style.cursor = 'pointer';
      img.addEventListener('click', event => {
        if (state.batchMode) toggleBatchImage(item);
        else activateItem(event);
      });
      body.append(img);
      return;
    }
    const rich = window.SuiraSmartCard?.renderRichPreview?.(item, {
      onCopy: (val, label) => {
        if (!val || !state.contentApi?.addText) return;
        state.contentApi.addText({ text: val, title: label || '智能复制', source: 'derived' })
          .then(saved => saved?.ok && state.returnApi?.commit({ itemId: saved.item.id, intent: 'copy-only' }))
          .then(() => showNotice(`已复制 ${label || ''}`.trim()))
          .catch(err => showNotice(errorText(err, '复制失败'), true));
      },
      onOpenUrl: () => openLink(item),
      onRevealFile: () => {
        if (!window.suira?.actions?.run || !item.id) {
          showNotice('文件定位接口暂不可用', true);
          return;
        }
        window.suira.actions.run(item.id, 'files.reveal')
          .then(res => {
            if (res?.ok === false) showNotice(res.error || '无法定位文件', true);
            else showNotice('已在资源管理器中定位');
          })
          .catch(err => showNotice(errorText(err, '无法定位文件'), true));
      }
    });
    if (rich) {
      body.replaceChildren(rich);
      return;
    }
    const smartBlock = item.smart
      ? `<div class="bar-split-decode"><b>${escapeHtml(item.smart.badge)} · ${escapeHtml(item.smart.summary)}</b>\n${escapeHtml(item.smart.decoded || '')}</div>`
      : '';
    const text = item.text || item.filePath || '';
    body.innerHTML = (state.excerpt ? state.excerpt.html(text) : escapeHtml(text)) + smartBlock;
    body.scrollTop = 0;
    const hit = body.querySelector('.search-hit');
    if (hit) hit.scrollIntoView({block:'center', behavior:'instant', container:'nearest'});
  }

  async function popPasteStack() {
    if (!state.pasteStack || state.committing) return;
    // Prune deleted items first so stale queue entries can never jam the button
    const liveSet = new Set(state.allItems.map(entry => entry.id));
    for (const queued of state.pasteStack.items()) {
      if (!liveSet.has(queued.id)) state.pasteStack.remove(queued.id);
    }
    const next = state.pasteStack.peek();
    if (!next) {
      state.stackMode = false;
      render();
      updateStackUi();
      showNotice('粘贴队列已空');
      return;
    }
    if (state.batchMode) exitBatchMode(false);
    let idx = state.items.findIndex(entry => entry.id === next.id);
    if (idx < 0) {
      state.filter = 'all';
      state.query = '';
      if ($('#bar-search')) $('#bar-search').value = '';
      applyFilters(next.id);
      idx = state.items.findIndex(entry => entry.id === next.id);
    }
    if (idx < 0) {
      state.pasteStack.remove(next.id);
      render();
      updateStackUi();
      showNotice('队首条目已不可用，已自动移出队列', true);
      return;
    }
    state.selected = idx;
    render();
    // Even the last item may fall back to copy-only. Keep its retry action visible.
    const revision = state.interactionRevision;
    const result = await submitSelected({ plainText: false, keepOpen: true });
    if (result?.pasted) {
      state.pasteStack.remove(next.id);
      if (state.pasteStack.size === 0) state.stackMode = false;
      render();
      updateStackUi();
      if (state.pasteStack.size > 0) showNotice(`已粘贴，队列还剩 ${state.pasteStack.size} 条`, false, true);
      else if (result.keptOpen && revision === state.interactionRevision && !state.shelfPinBusy &&
               $('#bar-shelf-pin').getAttribute('aria-pressed') !== 'true') await hideBar();
      else showNotice('队列已全部粘贴', false, true);
    } else if (result?.copied) {
      showNotice('仅复制到剪贴板，队列已保留。请在目标窗口重试粘贴');
    }
  }

  function onTrackClick(event) {
    const card = closestFrom(event.target, '.bar-card');
    if (!card || event.detail > 1 || closestFrom(event.target, '#bar-action-strip, [popover]')) return;
    const index = Number(card.dataset.index);
    if (state.items[index]?.id !== card.dataset.id) return;
    const smartBtn = closestFrom(event.target, '[data-smart-copy]');
    if (smartBtn) {
      const cleanText = smartBtn.dataset.smartCopy || '';
      const isCode = smartBtn.dataset.smartKind === 'code';
      if (cleanText && state.barApi?.copyText && isCode) {
        Promise.resolve(state.barApi.copyText(cleanText))
          .then(res => { if (res?.ok === false) throw new Error(res.error || '复制失败'); showNotice('已复制代码', false, true); })
          .catch(err => showNotice(errorText(err, '复制失败'), true));
      } else if (cleanText && state.contentApi?.addText) {
        state.contentApi.addText({ text: cleanText, title: isCode ? '代码片段' : '净化链接', source: 'derived' }).then(saved => {
          if (saved?.ok && state.returnApi) return state.returnApi.commit({ itemId: saved.item.id, intent: 'copy-only' });
        }).then(() => showNotice(isCode ? '已复制代码' : '已净化并复制', false, true)).catch(err => showNotice(errorText(err, '复制失败'), true));
      }
      return;
    }
    const button = closestFrom(event.target, '[data-card-action]');
    if (button?.getAttribute('aria-disabled') === 'true') return;
    if (state.selected !== index) {
      state.interactionRevision++;
      const previous = cardAt(state.selected);
      closePreview(false);
      state.selected = index;
      syncSelection(previous);
    }
    const colorBtn = closestFrom(event.target, '[data-color-copy]');
    if (colorBtn) {
      copyColorFormat(colorBtn.dataset.colorFmt || 'HEX', colorBtn.dataset.colorCopy || '');
      return;
    }
    if (!button && state.stackMode) return activateItem(event);
    if (!button && (event.ctrlKey || event.metaKey) && state.items[index]?.kind === 'image') {
      card.focus({ preventScroll: true });
      if (toggleBatchImage(state.items[index])) state.lastCheckedIndex = index;
      return;
    }
    if (!button && event.shiftKey && state.batchMode && state.items[index]?.kind === 'image') {
      card.focus({ preventScroll: true });
      const prevIdx = state.lastCheckedIndex >= 0 ? state.lastCheckedIndex : index;
      const start = Math.min(prevIdx, index);
      const end = Math.max(prevIdx, index);
      for (let i = start; i <= end; i += 1) {
        if (state.items[i]?.kind === 'image') state.checkedImages.add(state.items[i].id);
      }
      state.lastCheckedIndex = index;
      syncSelection();
      return;
    }
    if (!button && !state.batchMode) {
      card.focus({ preventScroll: true });
      activateItem(event);
      return;
    }
    const action = button?.dataset.cardAction || 'select';
    if (action === 'select') {
      if (!button) card.focus({ preventScroll: true });
      if (toggleBatchImage(state.items[index])) state.lastCheckedIndex = index;
      else card.focus({ preventScroll: true });
    } else if (action === 'preview') previewSelected(false);
    else if (action === 'tag') openTagPopover(state.items[index], button);
    else if (action === 'plain') submitSelected({ plainText: true });
    else if (action === 'open') openLink(state.items[index]);
    else if (action === 'edit' && state.items[index].kind !== 'image') previewSelected(true);
    else if (action === 'copy') copySelected('selection');
    else if (action === 'favorite') toggleSelectedPin();
    else if (action === 'more') {
      if (state.items[index].kind === 'image') openImageMenu(state.items[index], button);
      else openActionStrip();
    } else if (IMAGE_ACTIONS.includes(action)) {
      runImageAction(state.items[index], action);
    }
  }

  async function runImageAction(item, action) {
    if (item?.kind !== 'image' || state.imageActionBusy) return;
    state.imageActionBusy = true;
    syncSelection();
    try {
      const result = action === 'edit'
        ? await window.suira.imageEditor.open({ itemId: item.id })
        : action === 'pin' ? await window.suira.actions.run(item.id, 'image.pin')
        : await state.barApi.saveImage(item.id);
      if (result?.canceled) return;
      if (!result?.ok) throw new Error(result?.error || `${CARD_ACTIONS[action][0]}失败`);
      if (action === 'save') showNotice('图片已保存', false);
      if (action === 'pin') {
        const icon = visibleAction(item.id, action)?.querySelector('svg');
        if (icon && !icon.classList.contains('icon-pinned')) {
          icon.classList.add('icon-pinned');
          const clear = () => icon.classList.remove('icon-pinned');
          const motion = icon.getAnimations().find(a => a.animationName === 'icon-pin');
          if (motion) motion.finished.then(clear, clear);
          else clear();
        }
        showNotice('已钉在桌面', false);
      }
    } catch (error) {
      showNotice(errorText(error, '图片操作失败'), true);
    } finally {
      state.imageActionBusy = false;
      syncSelection();
    }
  }

  /* ---------- 订阅 ---------- */

  function subscribe() {
    const barApi = state.barApi;
    if (barApi && typeof barApi.onShown === 'function') {
      try {
        const off = barApi.onShown(({ pinned = false, revision, pro } = {}) => {
          // The initial request starts after subscribing to changes. Its result can
          // serve the first reveal, even when the reply and shown event cross.
          const opening = firstShow && loadToken === 1 && typeof revision === 'number' &&
            !state.changeCounter && !state.dirty && !state.error && !state.refreshError &&
            (state.pro === undefined || pro === undefined || pro === state.pro);
          firstShow = false;
          if (opening) state.lastRevision = revision;
          if (!opening && typeof pro==='boolean' && pro!==state.pro) {
            state.pro=pro;
            state.dirty=true;
            state.loaded=false;
            state.extended=false;
            state.items=[];
            state.allItems=[];
          }
          state.interactionRevision++;
          const wasSelecting = state.batchMode || state.checkedImages.size > 0;
          shelfPinRevision++;
          setShelfPinBusy(false);
          syncShelfPin(pinned);
          closeShare();
          closeTagPopover();
          state.batchMode=false;
          state.checkedImages.clear();
          if ((state.pasteStack?.size || 0) === 0) state.stackMode = false;
          closePreview(false);
          state.hasOnShown = true;
          state.visible = true;
          clearNotice();
          // A plain re-open already has the correct first page. Preserve decoded images,
          // virtual spacers and controls unless a relative time or a filter changed.
          const atStart = !wasSelecting && !state.query && state.filter === 'all' && !state.windowStart &&
            state.selected === 0 && !state.refreshing && !state.stackMode && !state.pasteStack?.size;
          state.query = ''; state.filter = 'all';
          if ($('#bar-search')) $('#bar-search').value = '';
          const canReuse = typeof revision === 'number'
            && state.loaded
            && !state.dirty
            && !state.error
            && !state.refreshError
            && state.lastRevision === revision;
          if (!opening) {
            if (canReuse && atStart && cardAt(0) && state.items.slice(0,CARD_WINDOW_SIZE).every((item,i) =>
              cardAt(i)?._displayTime === relativeTime(item.createdAt))) {
              resetScroll();
              syncSelection(null);
              syncTrackFades();
            } else if (canReuse) applyFilters('', { reset: true });
            else load({ resetSelection: true, targetRevision: revision });
          }
          if (hasTextDraft()) {
            $('.bar-text-editor').focus({ preventScroll: true });
            showNotice($('#bar-edit-save').disabled ? '正在保存副本…' : '已恢复未保存的修改', false);
          } else if (document.activeElement !== document.body) document.activeElement.blur();
        });
        if (typeof off === 'function') state.offShown = off;
        // 主进程每次 show 都会发 clipboard-bar:shown，可见性变化不再重复拉取
        state.hasOnShown = true;
      } catch {
        /* 订阅失败不阻塞首屏，这里保留可见性兜底刷新 */
      }
    }

    const contentApi = state.contentApi;
    if (contentApi && typeof contentApi.onChanged === 'function') {
      try {
        const off = contentApi.onChanged(() => {
          state.changeCounter = (state.changeCounter || 0) + 1;
          state.dirty = true;
          // Thumbnail batches and clipboard changes can arrive in the same frame.
          if (state.visible && !changeFrame) changeFrame = requestAnimationFrame(() => {
            changeFrame = 0;
            if (state.visible && state.dirty) load({ keepItemId: currentSelectedId() });
          });
        });
        if (typeof off === 'function') state.offChanged = off;
      } catch {
        /* 订阅失败时静态列表仍然可用 */
      }
    }
  }

  function clearSearch() {
    const search = $('#bar-search');
    search.value = '';
    search.dispatchEvent(new Event('input', {bubbles:true}));
    search.focus();
  }

  function bindStaticEvents() {
    actionHost.addEventListener('click', event => {
      const summary = event.target.closest('summary');
      const item = state.items[state.selected];
      if (!summary || item?.kind !== 'image' || summary.parentElement.open) return;
      event.preventDefault();
      openImageMenu(item, summary);
    });
    const track = $('#bar-track');
    setupDesigner();
    document.addEventListener('keydown', onKeyDown);
    $('#bar-reset').addEventListener('click', () => {
      if (!state.query) state.filter = 'all';
      clearSearch();
    });
    $('#bar-search')?.addEventListener('input', event => {
      state.interactionRevision++;
      state.query = event.target.value; clearNotice(); applyFilters();
    });
    $('#bar-more-filters').addEventListener('click', event => {
      const choices = $$('#bar-extra-filters [data-filter]').map(option => [
        (option.dataset.filter === state.filter ? '✓ ' : '') +
          (option.dataset.filter.startsWith('tag:') ? '#' : '') + option.textContent,
        () => option.click()
      ]);
      choices.push([state.extended?'返回近期记录':'更多历史 (Pro)',()=>{
        if (!state.pro) return showNotice('免费版显示最近 100 条，Pro 可浏览最近 500 条',true);
        state.extended=!state.extended;
        void load({resetSelection:true});
      }]);
      showShareMenu(event.currentTarget, choices);
    });
    $('.bar-filters')?.addEventListener('click', event => {
      const button = closestFrom(event.target, '[data-filter]');
      if (!button) return;
      if (!state.pro && /^smart:(代码|邮箱|颜色)$/.test(button.dataset.filter)) return showNotice('智能分类需要 Pro',true);
      const changed = button.dataset.filter !== state.filter;
      state.interactionRevision++;
      state.filter = button.dataset.filter; clearNotice(); applyFilters('', { reset: true, animate: changed });
    });
    $('#bar-close')?.addEventListener('click', hideBar);
    const shelfPin = $('#bar-shelf-pin');
    shelfPin.hidden = typeof state.barApi?.setPinned !== 'function';
    shelfPin.addEventListener('click', toggleShelfPin);
    $('#bar-view-toggle')?.addEventListener('click', () => {
      state.viewMode = state.viewMode === 'split' ? 'gallery' : 'split';
      try { localStorage.setItem('suira.clipboardView', state.viewMode); } catch {}
      renderSplitPreview();
      scrollCardIntoView(state.selected, 'instant');
      renderScrolledCards(track);
      syncTrackFades();
    });
    $('#bar-stack-toggle')?.addEventListener('click', () => {
      if (state.stackMode) {
        state.stackMode = false;
        syncSelection();
        showNotice(state.pasteStack?.size ? '已暂停入队，已选内容仍在队列中' : '已退出顺序粘贴');
      } else {
        if (!state.pasteStack) return showNotice('顺序粘贴暂不可用', true);
        if (state.batchMode) exitBatchMode();
        state.stackMode = true;
        syncSelection();
        showNotice('点击或按 Enter 加入队列，Ctrl+Enter 粘贴下一条');
        cardAt(state.selected)?.focus({ preventScroll: true });
      }
    });
    $('#bar-stack-next')?.addEventListener('click', () => popPasteStack());
    $('#bar-stack-clear')?.addEventListener('click', () => clearPasteStack(true));
    $('#bar-preview-close')?.addEventListener('click',()=>closePreview());
    track?.addEventListener('contextmenu',event=>{const card=closestFrom(event.target,'.bar-card');if(!card)return;event.preventDefault();selectIndex(Number(card.dataset.index));previewSelected();});
    $('#bar-refresh-retry')?.addEventListener('click', () => load({ keepItemId: currentSelectedId() }));
    $('#bar-lan-share')?.addEventListener('click', async () => {
      try {
        if (typeof window.suira?.lanTransfer?.open !== 'function') throw new Error('扫码互传暂不可用');
        if (state.checkedImages.size > 0) {
          await shareCheckedImagesToLan();
          return;
        }
        const selectedId = currentSelectedId();
        const result = await window.suira.lanTransfer.open(selectedId ? { itemId: selectedId } : {});
        if (result?.ok === false) throw new Error(result.error || '打开扫码互传失败');
      } catch (error) { showNotice(errorText(error, '无法打开扫码互传'), true); }
    });
    $('#bar-library')?.addEventListener('click', async () => {
      try {
        if (typeof window.suira?.quick?.showMain !== 'function') throw new Error('素材库接口不可用');
        const result = await window.suira.quick.showMain('library');
        if (result?.ok === false) throw new Error(result.error || '打开失败');
        await hideBar();
      } catch (error) { showNotice(errorText(error, '无法打开素材库'), true); }
    });
    if (track) {
      track.addEventListener('scroll', () => {
        if (shareAnchor?.closest('.bar-card')) closeShare();
        if (tagAnchor?.closest('.bar-card')) closeTagPopover();
        renderScrolledCards(track);
        syncTrackFades();
      }, { passive: true });
      if (typeof ResizeObserver === 'function') {
        new ResizeObserver(() => {
          renderScrolledCards(track);
          syncTrackFades();
        }).observe(track);
      }
      track.addEventListener('click', onTrackClick);
      track.addEventListener('wheel', onWheel, { passive: false });
    }
    const retry = $('#bar-retry');
    if (retry) {
      retry.addEventListener('click', () => {
        clearNotice();
        load({ keepItemId: currentSelectedId() });
      });
    }

    $('#bar-multi-image')?.addEventListener('click', () => {
      if (state.batchMode) exitBatchMode(true);
      else enterMultiImageMode();
    });
    $('#bar-send-images')?.addEventListener('click', sendCheckedImages);
    $('#bar-done-selecting').addEventListener('click',()=>exitBatchMode(true));
    $('#bar-share-images').addEventListener('click', event => {
      if (!state.checkedImages.size) return;
      const choices = [
        [`复制 ${state.checkedImages.size} 张原图`, copyCheckedImages]
      ];
      if (typeof state.barApi?.sendImages === 'function') {
        choices.push([`粘贴 ${state.checkedImages.size} 张图片到当前窗口`, sendCheckedImages]);
      }
      if (typeof window.suira?.lanTransfer?.open === 'function') {
        choices.push([`扫码传给手机（${state.checkedImages.size} 张）`, shareCheckedImagesToLan]);
      }
      choices.push(['批量识别与图片处理 (Pro)',batchOptions]);
      choices.push(['取消全部勾选', () => {
        state.checkedImages.clear();
        syncSelection();
        cardAt(state.selected)?.focus({ preventScroll: true });
      }]);
      showShareMenu(event.currentTarget, choices);
    });
    $('#bar-edit-save').addEventListener('click', saveEditedText);
    sharePanel.addEventListener('toggle', () => {
      if (!sharePanel.matches(':popover-open')) closeShare();
    });
    tagPanel?.addEventListener('toggle', () => {
      if (!tagPanel.matches(':popover-open')) closeTagPopover();
    });
    window.addEventListener('blur', () => {
      closeShare();
      closeTagPopover();
    });
    document.addEventListener('visibilitychange', () => {
      const wasVisible = state.visible;
      state.visible = document.visibilityState === 'visible';
      if (!state.visible) {
        shelfPinRevision++;
        setShelfPinBusy(false);
        $('#bar-discard').close('keep');
        cancelAnimationFrame(changeFrame);
        changeFrame = 0;
        closeShare();
        closeTagPopover();
        const resetBatch = state.batchMode || state.checkedImages.size > 0;
        state.batchMode=false;
        state.checkedImages.clear();
        closePreview(false);
        document.getElementById('relay-result')?.close();
        syncSelection(resetBatch ? undefined : null);
      }
      if (state.visible && !wasVisible && !state.hasOnShown) {
        // 没有 onShown 接口时，靠可见性变化兜底刷新
        load({ resetSelection: true });
      }
    });

    window.addEventListener('pagehide', () => {
      clearTimeout(state.noticeTimer);
      if (typeof state.offShown === 'function') state.offShown();
      if (typeof state.offChanged === 'function') state.offChanged();
    });
  }

  function init() {
    detectApis();
    try {
      if (localStorage.getItem('suira.clipboardView') === 'split') state.viewMode = 'split';
    } catch { /* Storage may be unavailable in a temporary window. */ }
    renderSplitPreview();
    // 窗口可能先隐藏着预热（主进程 show:false 预创建），按真实可见性初始化
    state.visible = document.visibilityState === 'visible';
    bindStaticEvents();
    subscribe();
    if (state.offline) {
      state.loading = false;
      state.loaded = true;
      render();
      return;
    }
    load({ resetSelection: true });
  }

  window.ClipboardBarSelection = {
    item: () => state.previewItem || !state.visible ? null : state.items[state.selected],
    notice: showNotice
  };
  init();
})();
