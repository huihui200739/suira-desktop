'use strict';
const picker = window.suira.taskPicker;
const search = document.getElementById('search');
const choices = document.getElementById('choices');
const create = document.getElementById('create');
let tasks = [], continuous = false;
let busy = false, currentId, editor, automatic;
async function choose(choice) {
  if (busy) return;
  busy = true;
  if(choice&&automatic)choice.auto=automatic.checked;
  if (!await picker.select(choice)) {
    busy = false;
    await refresh();
    search.placeholder = '任务已不存在，请重新选择';
  }
}
function render() {
  const query = search.value.trim();
  const matches = tasks.filter(t => [t.title,t.forms?.full,t.forms?.initials].some(x=>x?.toLowerCase().includes(query.toLowerCase())));
  const rows = matches.map(task => {
    const row = document.createElement('button');
    row.dataset.paint = task.tone;
    row.innerHTML = '<i class="task-folder-mark" aria-hidden="true"></i><b><span></span><small></small></b><small></small>';
    row.title = task.title;
    if(task.id===currentId)row.setAttribute('aria-current','true');
    row.querySelector('span').textContent = task.title;
    row.querySelector('small').textContent = (task.done ? '已完成 · ' : '更新于 ') +
      new Date(task.updatedAt).toLocaleString('zh-CN', { dateStyle:'short', timeStyle:'short' });
    row.lastChild.textContent = task.id===currentId?'✓ 当前':task.count + ' 项';
    row.onclick = () => choose({ id:task.id });
    return row;
  });
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.textContent = query ? '没有匹配的任务，可直接新建' : '输入名称，创建第一个任务';
    rows.push(empty);
  }
  if(!query&&matches.length>3){
    const heading=text=>{const el=document.createElement('small');el.textContent=text;return el;};
    rows.splice(3,0,heading('其他任务'));
    rows.unshift(heading('最近使用'));
  }
  choices.replaceChildren(...rows);
  choices.scrollTop = 0;
  const label = continuous ? '新建并开始收集' : '新建并加入';
  create.textContent = query ? '＋ ' + label + '「' + [...query].slice(0, 11).join('') + ([...query].length > 11 ? '…' : '') + '」' : '＋ 新建任务';
}
async function refresh() {
  const data = await picker.list();
  if(data.note!=null){
    document.querySelector('h1').textContent='任务备注';
    document.getElementById('duration').textContent=data.title;
    editor=document.createElement('textarea');
    editor.maxLength=20000;
    editor.value=data.note;
    editor.placeholder='写下想法，Shift + 回车换行，清空后保存可删除';
    editor.setAttribute('aria-label','任务备注');
    search.replaceWith(editor);
    choices.remove();
    create.textContent='保存备注 ↵';
    create.onclick=()=>choose({note:editor.value});
    editor.focus();
    return;
  }
  if(data.optional&&!automatic){
    const opt=document.createElement('label');
    automatic=document.createElement('input');
    automatic.type='checkbox';
    automatic.disabled=!data.recording;
    opt.append(automatic,data.recording?'同时收集外部复制内容（会跳过疑似敏感信息）':'复制自动收集需先开启剪贴板记录');
    choices.after(opt);
    document.body.classList.add('timed');
  }
  currentId=data.currentId===''?data.tasks.find(t=>t.title==='临时收集')?.id:data.currentId;
  tasks = data.tasks;
  continuous = data.minutes != null;
  document.querySelector('h1').textContent = continuous ? '连续收集' : data.moving ? '改放到任务' : '加入任务';
  search.placeholder = continuous ? '选择收集任务，或输入新任务名称' : '搜索任务，或输入新任务名称';
  const duration = document.getElementById('duration');
  duration.textContent = continuous ? (data.minutes ? data.minutes + ' 分钟' : '直到手动结束') : '';
  render();
}
search.oninput = render;
create.onclick = () => {
  const title = search.value.trim();
  if (title) choose({ title });
  else { search.placeholder = '输入任务名称后，点击下方新建按钮'; search.focus(); }
};
document.getElementById('cancel').onclick = () => choose(null);
document.onkeydown = e => {
  if (e.isComposing) return;
  if(editor&&e.target===editor&&e.key!=='Escape'){
    if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();create.click();}
    return;
  }
  if (e.key === 'Enter' && e.target === search) {
    e.preventDefault();
    (choices.querySelector('button') || create).click();
    return;
  }
  if (e.key === 'Escape') { e.preventDefault(); choose(null); }
  if (['ArrowDown','ArrowUp'].includes(e.key)) {
    e.preventDefault();
    const controls = [search, ...choices.querySelectorAll('button'), create];
    const next = controls.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
    controls[Math.max(0, Math.min(next, controls.length - 1))].focus();
  }
};
const theme=t=>{if(t?.theme)document.documentElement.dataset.theme=t.theme;};
window.suira.theme.state().then(theme);
window.suira.theme.onChanged(theme);
refresh();
