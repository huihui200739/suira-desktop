'use strict';
(() => {
  const card=document.getElementById('library-tools');
  const api=window.suira?.settings?.maintenance;
  if (!card || !api) return;
  const find=selector=>card.querySelector(selector);
  const status=find('[role=status]');
  const labelJob=name=>name.includes('gif')?'GIF':name.includes('voice')?'语音':'OCR';
  const mb=bytes=>(bytes/1048576).toFixed(1)+' MB';
  const button=(text,click)=>{
    const el=document.createElement('button');
    el.textContent=text;
    el.type='button';
    el.className='quiet-btn';
    el.onclick=click;
    return el;
  };
  const pass=find('[data-pass]'), confirmPass=find('[data-confirm]');
  const backupError=find('#backup-error');
  function resetBackup(clear=false) {
    backupError.hidden=true;
    backupError.textContent='';
    for (const input of [pass,confirmPass]) {
      input.removeAttribute('aria-invalid');
      if (clear) input.value='';
    }
  }
  for (const input of [pass,confirmPass]) input.addEventListener('input',()=>resetBackup());
  // Keep failed attempts only in the open form. Never persist the password.
  const panel=pass.closest('details');
  const clearHidden=()=>{ if (!panel.open || !pass.getClientRects().length) resetBackup(true); };
  panel.addEventListener('toggle',clearHidden);
  const visibility=new MutationObserver(clearHidden);
  for (const node of [card,card.closest('.page')]) {
    visibility.observe(node,{attributes:true,attributeFilter:['class','hidden','style']});
  }
  document.addEventListener('visibilitychange',()=>{ if (document.hidden) resetBackup(true); });
  let busy=false;
  async function request(action,options) {
    const result=await api(action,options);
    if (!result?.ok) throw Error(result?.canceled?'已取消':result?.error || '操作失败，请重试');
    return result;
  }
  async function trash() {
    const {entries}=await request('trash');
    const host=find('[data-trash-list]');
    host.replaceChildren();
    if (!entries.length) host.textContent='暂无可恢复记录';
    const names={items:'历史',notes:'速记',tasks:'任务',calendar:'日程',markdown:'文档'};
    for (const row of entries) {
      const div=document.createElement('div'),title=document.createElement('span');
      title.textContent=names[row.kind]+' · '+new Date(row.at).toLocaleDateString()+' · '+row.title;
      div.append(title,button('恢复',()=>act('recover',row.token)),button('永久删除',()=>act('purge',row.token)));
      host.append(div);
    }
  }
  function renderRecovery({enabled,points,interrupted,rolledBack}) {
    find('[data-library-action="daily-on"]').hidden=enabled;
    find('[data-library-action="daily-off"]').hidden=!enabled;
    const notice=find('[data-recovery-notice]');
    notice.hidden=!interrupted&&!rolledBack;
    notice.textContent=[
      interrupted?'上次退出异常，已完成数据库检查。':'',
      rolledBack?'上次更新未完成，当前仍在使用原版本。':'',
      points.length?'可在「备份与恢复」中校验恢复点，按需补回缺失记录。':'暂无本机恢复点。'
    ].join('');
    const host=find('[data-recovery-list]');
    host.replaceChildren();
    if(!points.length)host.textContent='暂无本机恢复点';
    for(const {name,at,kind} of points) {
      const row=document.createElement('div'),label=document.createElement('span');
      label.textContent=(kind==='daily'?'每日备份':'升级前')+' · '+new Date(at).toLocaleString();
      row.append(label,button('校验',()=>act('verify-point',name)),button('补回记录',()=>act('restore-point',name)));
      host.append(row);
    }
  }
  async function refresh() {
    const [result,settings]=await Promise.all([request('status'),window.suira.settings.get()]);
    if(result.recovery)renderRecovery(result.recovery);
    const [items,tasks,notes]=result.counts;
    const {jobs,cache,workflow}=result;
    find('[data-library-metrics]').textContent=items+' 条内容 · '+tasks+' 个任务 · '+notes+' 条速记';
    find('[data-legacy-warning]').hidden=!result.legacyChanged;
    find('[data-privacy]').textContent=[
      settings.recordClipboard?'记录剪贴板文字与图片':'剪贴板历史已关闭',
      '普通历史保留 '+settings.retentionDays+' 天，上限 '+settings.maxItems+' 条',
      settings.encryptContent===false?'本地内容未加密':'本地内容已加密',
      settings.selectionEnabled?'划词开启，排除 '+(settings.selectionExcludedApps||[]).length+' 个应用':'划词已关闭'
    ].join(' · ');
    const flow=card.querySelector('input[name=capture-flow][value="'+(settings.captureWorkflow||'off')+'"]');
    if (flow) flow.checked=true;
    find('[data-jobs]').textContent=[
      '应用进程约 '+result.memory+' MB','图片缓存 '+mb(cache.nativeBytes+cache.previewBytes),'识字缓存 '+mb(cache.ocrBytes),
      '运行中 '+jobs.active+' 项 '+jobs.running.map(labelJob).join('、'),
      '截图队列 '+workflow.pending+' 项，'+workflow.last,
      ...jobs.recent.slice(0,3).map(job=>labelJob(job.job)+' '+job.duration+' ms，峰值 '+mb(job.peak*1024))
    ].join(' · ');
    find('[data-errors]').textContent=result.warnings.length
      ? '近期异常 · '+result.warnings.map(row=>new Date(row.at).toLocaleString()+' '+row.event).join(' / ')
      : '近期日志无异常记录';
    if (find('[data-trash]').open) await trash();
  }
  async function act(action,token) {
    if (busy) return;
    const portable=action.startsWith('portable-');
    let invalid;
    busy=true;
    card.setAttribute('aria-busy','true');
    card.querySelectorAll('button').forEach(b=>b.disabled=true);
    status.textContent='正在处理…';
    try {
      let message='已刷新';
      if (action==='workflow') {
        const captureWorkflow=find('input[name=capture-flow]:checked')?.value || 'off';
        const result=await window.suira.settings.update({captureWorkflow});
        if (!result?.ok || result.settings?.captureWorkflow!==captureWorkflow) {
          if (result?.proRequired) {
            window.suiraShowProBlock?.(result);
            await refresh();
          }
          throw Error(result?.error || '保存失败');
        }
        message='已保存处理方式';
      } else if (portable) {
        resetBackup();
        const password=pass.value;
        if (password.length<12) {
          invalid=pass;
          throw Error('请输入至少 12 位口令');
        }
        if (action==='portable-save' && password!==confirmPass.value) {
          invalid=confirmPass;
          throw Error('两次口令不一致，请重新输入确认口令');
        }
        pass.readOnly=confirmPass.readOnly=true;
        const result=await request(action,{password,external:find('[data-external]').checked});
        resetBackup(true);
        message=(action==='portable-save'?'已导出 ':'已补回 ')+result.count+' 条记录，'+result.files+' 个附件，未打包 '+result.skipped+' 个文件引用';
      } else if (action!=='status') {
        const result=await request(action,{token});
        message=({'daily-on':'已开启每日备份','daily-off':'已关闭每日备份','verify-point':'校验通过','restore-point':'已补回 '+result.count+' 条记录',restore:'已补回 '+result.count+' 条记录',backup:'已保存本机备份',recover:'已恢复',purge:'已永久删除','clear-cache':'已清理缩略图和识字缓存'})[action];
      }
      status.textContent=message;
      await refresh();
    } catch (error) {
      status.textContent=error.message;
      if (portable && panel.open && error.message!=='已取消') {
        backupError.textContent=error.message || '备份操作失败，请重试';
        backupError.hidden=false;
        invalid?.setAttribute('aria-invalid','true');
        invalid?.focus();
      }
    } finally {
      if (portable) pass.readOnly=confirmPass.readOnly=false;
      busy=false;
      card.removeAttribute('aria-busy');
      card.querySelectorAll('button').forEach(b=>b.disabled=false);
    }
  }
  card.querySelectorAll('[data-library-action]').forEach(b=>b.onclick=()=>act(b.dataset.libraryAction));
  find('[data-trash]').ontoggle=()=>{
    if (find('[data-trash]').open) trash().catch(error=>status.textContent=error.message);
  };
  const observer=new IntersectionObserver(entries=>{
    if (!entries.some(entry=>entry.isIntersecting)) return;
    observer.disconnect();
    refresh().catch(error=>status.textContent=error.message);
  });
  observer.observe(card);

  const scene=document.getElementById('scene-tools');
  const inside=selector=>scene.querySelector(selector);
  const notice=inside('[role=status]');
  let chosen,lesson=0;
  async function guide() {
    const [plans,settings,shortcuts]=await Promise.all([window.suira.onboarding.presets(),window.suira.settings.get(),window.suira.shortcuts.get()]);
    const host=inside('[data-scenes]');
    host.replaceChildren();
    function select(plan) {
      chosen=plan.id;
      for (const el of host.children) el.setAttribute('aria-pressed',String(el.dataset.scene===chosen));
      inside('[data-scene-description]').textContent=plan.summary;
    }
    for (const plan of plans.presets) {
      const el=button(plan.id==='balanced'?'日常办公':plan.name,()=>select(plan));
      el.dataset.scene=plan.id;
      host.append(el);
    }
    select(plans.presets.find(p=>p.id===settings.onboardingPreset)||plans.presets[0]);
    const lessons=[['quick','打开随手面板，输入关键词查找应用或文档'],['capture','框选屏幕区域，按 Enter 复制截图'],['clipboardBar','选择一条历史记录，粘贴到当前应用']];
    const show=()=>{
      const [key,tip]=lessons[lesson];
      const binding=shortcuts.bindings[key];
      const prefix=!shortcuts.globalEnabled?'全局快捷键未开启':!binding?'尚未绑定':shortcuts.status[key]?.ok===false?'快捷键冲突，请在快捷键页调整':binding;
      inside('[data-lesson]').textContent=(lesson+1)+'/3 · '+prefix+' · '+tip;
      inside('[data-next-lesson]').textContent=lesson===2?'重新练习':'下一步';
    };
    inside('[data-next-lesson]').onclick=()=>{ lesson=(lesson+1)%3; show(); };
    show();
  }
  inside('details').ontoggle=()=>{
    if (inside('details').open) guide().catch(()=>notice.textContent='加载失败，请重新展开');
  };
  inside('[data-apply-scene]').onclick=async event=>{
    if (!chosen) return;
    const target=event.currentTarget;
    target.disabled=true;
    try {
      const result=await window.suira.onboarding.apply({presetId:chosen});
      notice.textContent=result.ok?'场景已应用，已保留自定义键位':result.error || '应用失败';
    } catch { notice.textContent='应用失败，请重试'; }
    finally { target.disabled=false; }
  };
})();
