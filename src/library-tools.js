'use strict';
(() => {
  const card = document.getElementById('library-tools');
  const api = window.suira?.settings?.maintenance;
  if (!card || !api) return;
  const buttons = [...card.querySelectorAll('[data-library-action]')];
  const status = card.querySelector('[role=status]');
  const metrics = card.querySelector('[data-library-metrics]');
  async function refresh() {
    const result = await api('status');
    if (!result.ok) throw Error(result.error);
    const [items,tasks,notes] = result.counts;
    const last = result.jobs.recent[0];
    metrics.textContent = [
      items+' 条内容',tasks+' 个任务',notes+' 条速记','应用进程约 '+result.memory+' MB',
      '运行中任务 '+result.jobs.active,
      last && (last.job.includes('gif')?'GIF':last.job.includes('voice')?'语音':'OCR')+' 上次耗时 '+last.duration+' ms，峰值 '+Math.round(last.peak/1024)+' MB'
    ].filter(Boolean).join(' · ');
    card.querySelector('[data-legacy-warning]').hidden = !result.legacyChanged;
  }
  for (const button of buttons) button.onclick = async () => {
    const action = button.dataset.libraryAction;
    buttons.forEach(b=>b.disabled=true);
    status.textContent = '正在处理…';
    try {
      const result = action === 'status' ? null : await api(action);
      if (result?.canceled) { status.textContent='已取消'; return; }
      if (result && !result.ok) throw Error(result.error);
      await refresh();
      status.textContent = action==='restore' ? '已补回 '+result.count+' 条记录' :
        action==='backup' ? '加密备份已保存' : '已刷新';
    } catch (error) { status.textContent=error.message || '操作失败，请重试'; }
    finally { buttons.forEach(b=>b.disabled=false); }
  };
  const observer = new IntersectionObserver(entries=>{
    if (!entries.some(entry=>entry.isIntersecting)) return;
    observer.disconnect();
    refresh().catch(error=>status.textContent=error.message);
  });
  observer.observe(card);
})();
