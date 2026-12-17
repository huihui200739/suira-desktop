'use strict';

(() => {
  const render = () => {
    const page = document.querySelector('#page-settings');
    const api = window.suira?.settings;
    if (!page || !api || page.querySelector('#image-storage-settings')) return;

    const retention = [...page.querySelectorAll('.setting-card')].find(card =>
      card.querySelector('.setting-title')?.textContent.includes('保留策略'));
    if (!retention) return;

    const card = document.createElement('section');
    card.className = 'setting-card';
    card.id = 'image-storage-settings';
    card.dataset.category = retention.dataset.category || 'data';
    card.hidden = retention.hidden;
    card.setAttribute('aria-labelledby', 'image-storage-settings-title');
    card.innerHTML = `
      <div class="setting-title setting-title-row">
        <span class="setting-title-main">
          <span class="setting-badge" data-tone="slate" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h5l2 2H18.5A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z"/><path d="M3 9h18"/></svg>
          </span>
          <b id="image-storage-settings-title">图片存储位置</b>
        </span>
        <span>更换目录或恢复默认时，自动迁移随序管理的历史图片</span>
      </div>
      <div class="setting-row">
        <span><b>保存目录</b><small id="image-storage-path">默认数据目录/images</small></span>
        <div class="setting-actions">
          <button class="quiet-btn" id="image-storage-pick" type="button">选择目录</button>
          <button class="quiet-btn" id="image-storage-open" type="button">打开目录</button>
          <button class="quiet-btn" id="image-storage-reset" type="button">恢复默认</button>
        </div>
      </div>
      <p class="setting-hint" id="image-storage-status" role="status" aria-live="polite"></p>`;
    retention.insertAdjacentElement('afterend', card);

    const pathLabel = card.querySelector('#image-storage-path');
    const status = card.querySelector('#image-storage-status');
    const pick = card.querySelector('#image-storage-pick');
    const open = card.querySelector('#image-storage-open');
    const reset = card.querySelector('#image-storage-reset');

    const showSettings = settings => {
      const value = typeof settings?.imageStorageDir === 'string' ? settings.imageStorageDir.trim() : '';
      pathLabel.textContent = value || '默认数据目录/images';
    };
    const settingsFromResult = result => result?.settings && typeof result.settings === 'object' ? result.settings : result;
    const controls = [pick, open, reset];
    const setBusy = (busy, label = '') => {
      controls.forEach(button => {
        button.disabled = busy || (button === pick && typeof api.pickImageDir !== 'function') ||
          (button === open && typeof api.openImageDir !== 'function') ||
          (button === reset && typeof api.update !== 'function');
      });
      if (busy) status.textContent = label;
    };
    const reportError = error => {
      status.textContent = error?.message || '图片存储设置更新失败';
    };
    const migrationMessage = (migration, fallback) => {
      if (!migration || !Number.isFinite(migration.moved)) return fallback;
      const parts=['图片目录已更新', migration.moved ? '已迁移 '+migration.moved+' 张历史图片' : '没有需要移动的图片'];
      if (migration.skipped) parts.push('跳过或保留原文件 '+migration.skipped+' 项');
      if (migration.failed) parts.push('有 '+migration.failed+' 项旧文件未能清理');
      return parts.join('，');
    };

    api.get().then(showSettings).catch(reportError);
    api.onChanged?.(showSettings);

    pick.disabled = typeof api.pickImageDir !== 'function';
    open.disabled = typeof api.openImageDir !== 'function';
    reset.disabled = typeof api.update !== 'function';
    pick.addEventListener('click', async () => {
      setBusy(true, '正在迁移历史图片，请稍候…');
      try {
        const result = await api.pickImageDir();
        if (result?.canceled) {
          status.textContent = '';
          return;
        }
        if (result?.ok === false) throw new Error(result.error || '图片目录更新失败');
        showSettings(settingsFromResult(result));
        status.textContent = migrationMessage(result.migration, '图片目录已更新');
      } catch (error) {
        reportError(error);
      } finally {
        setBusy(false);
      }
    });
    open.addEventListener('click', async () => {
      setBusy(true, '正在打开图片目录…');
      try {
        const result = await api.openImageDir();
        if (result?.ok === false) throw new Error(result.error || '无法打开图片目录');
        status.textContent = '';
      } catch (error) {
        reportError(error);
      } finally {
        setBusy(false);
      }
    });
    reset.addEventListener('click', async () => {
      setBusy(true, '正在恢复默认目录并迁移图片…');
      try {
        const result = await api.update({ imageStorageDir: '' });
        if (result?.ok === false) throw new Error(result.error || '恢复默认图片目录失败');
        showSettings(settingsFromResult(result));
        status.textContent = migrationMessage(result.migration, '已恢复默认目录');
      } catch (error) {
        reportError(error);
      } finally {
        setBusy(false);
      }
    });
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render, { once: true });
  else render();
})();
