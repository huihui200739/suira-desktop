'use strict';
const {icon,folder}=window.CollectionSurface;
const picker = window.suira.taskPicker;
const search = document.getElementById('search');
const choices = document.getElementById('choices');
const create = document.getElementById('create');
let tasks = [], continuous = false;
let busy = false, currentId, editor, automatic;
const noteChanged = () => editor && editor.value !== editor.defaultValue;
window.addEventListener('beforeunload', event => {
  if (!noteChanged()) return;
  event.preventDefault();
  event.returnValue = false;
});
async function choose(choice) {
  if (busy) return;
  if (!choice && noteChanged() && !window.confirm('放弃修改任务备注？未保存的文字将丢失。')) {
    editor.focus();
    return;
  }
  busy = true;
  if (editor) editor.readOnly = true;
  const error = document.getElementById('picker-error');
  error.hidden = true;
  if (choice && automatic) choice.auto = automatic.checked;
  try {
    if (await picker.select(choice)) return;
    if (!editor) await refresh();
    error.textContent = '任务已不存在，请重新选择。';
  } catch {
    error.textContent = '操作失败，请重试或取消。';
  }
  busy = false;
  if (editor) editor.readOnly = false;
  error.hidden = false;
  (editor || search).focus();
}
const dates=new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
const rowCache=new WeakMap();
function render() {
  const query = search.value.trim();
  const term=query.toLowerCase();
  const matches=tasks.filter(t=>!term||[t.title,t.forms?.full,t.forms?.initials].some(x=>x?.toLowerCase().includes(term)));
  const rows = matches.map(task => {
    if(rowCache.has(task))return rowCache.get(task);
    const row = document.createElement('button');
    row.dataset.paint = task.art.tone;
    row.innerHTML='<i class="task-folder-mark" aria-hidden="true"></i><div class="copy"><b class="name"></b><small class="detail"></small></div><span class="trailing"></span>';
    folder(row.firstChild,task.art);
    row.title=task.title;
    row.querySelector('.name').textContent=task.title;
    row.querySelector('.detail').textContent=!task.id?'首次收进时创建':(task.done?'已完成 · ':'')+task.count+' 项 · '+dates.format(task.updatedAt);
    if(task.id===currentId){
      row.setAttribute('aria-current','true');
      row.lastChild.append(icon('check'),'当前');
    }else row.lastChild.append(icon('chevron_right'));
    row.onclick = () => choose(task.id?{id:task.id}:{title:task.title});
    rowCache.set(task,row);
    return row;
  });
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className='empty';
    empty.append(icon('inbox'),query?'没有匹配的任务，按回车新建':'输入名称，创建第一个任务');
    rows.push(empty);
  }
  if(!query&&matches.length>3){
    const heading=text=>{const el=document.createElement('small');el.textContent=text;return el;};
    rows.splice(3,0,heading('其他任务'));
    rows.unshift(heading('最近使用'));
  }
  choices.replaceChildren(...rows);
  choices.scrollTop = 0;
  create.classList.toggle('primary',!!query&&!matches.length);
  create.querySelector('span').textContent=query?'新建「'+query+'」':'新建任务';
  create.title=query?'新建「'+query+'」'+(continuous?'并开始收集':'并加入'):'新建任务';
  document.getElementById('hint').hidden=!!query&&!matches.length;
}
async function refresh() {
  const data = await picker.list();
  if(data.note!=null){
    document.querySelector('h1').textContent='任务备注';
    document.body.classList.add('editing');
    const duration=document.getElementById('duration'),mark=document.createElement('i'),name=document.createElement('span');
    mark.className='task-folder-mark';
    folder(mark,data.art);
    name.className='detail';
    name.textContent=name.title=data.title||'';
    duration.replaceChildren(mark,name);
    editor=document.createElement('textarea');
    editor.maxLength=20000;
    editor.defaultValue=data.note.replace(/\r\n?/g,'\n');
    editor.setSelectionRange(editor.value.length, editor.value.length);
    editor.placeholder='记下这条内容值得保留的原因…';
    editor.setAttribute('aria-label','任务备注');
    search.replaceWith(editor);
    choices.remove();
    document.getElementById('hint').innerHTML='<kbd>Shift</kbd> + <kbd>↵</kbd> 换行';
    create.className='primary';
    create.replaceChildren('保存备注',icon('enter'));
    create.onclick=()=>choose({note:editor.value});
    editor.focus();
    return;
  }
  if(data.optional&&!automatic){
    const opt=document.createElement('label');
    automatic=document.createElement('input');
    automatic.type='checkbox';
    automatic.disabled=!data.recording;
    opt.className='auto';
    const label=document.createElement('span'),help=document.createElement('small');
    label.textContent='复制时自动收集';
    help.textContent=data.recording?'仅本次生效，跳过疑似敏感内容':'需先在设置中开启剪贴板记录';
    label.append(help);
    opt.append(label,automatic);
    choices.after(opt);
    document.body.classList.add('timed');
  }
  currentId=data.currentId||undefined;
  if(!data.label&&data.currentId==='')currentId=data.tasks.find(t=>t.title==='临时收集')?.id;
  tasks = data.tasks;
  if(data.label)tasks.sort((a,b)=>Number(b.id===currentId)-Number(a.id===currentId));
  continuous = data.minutes != null;
  document.querySelector('h1').textContent = continuous ? '连续收集' : data.moving ? '改放到任务' : data.label ? data.label+' · 选择任务' : '加入任务';
  search.placeholder = '搜索任务或新建，支持拼音首字母';
  const duration = document.getElementById('duration');
  duration.textContent = continuous ? (data.minutes ? data.minutes + ' 分钟' : '直到手动结束') : '';
  if(continuous)duration.prepend(icon('clock'));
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
  if (e.isComposing || e.keyCode===229 || (e.repeat && e.key === 'Enter')) return;
  if(editor&&e.target===editor&&e.key!=='Escape'){
    if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();create.click();}
    return;
  }
  if (e.key === 'Enter' && e.target === search) {
    e.preventDefault();
    (choices.querySelector('button') || create).click();
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    if(!editor&&search.value){search.value='';render();search.focus();}
    else choose(null);
    return;
  }
  if (!editor&&['ArrowDown','ArrowUp'].includes(e.key)) {
    e.preventDefault();
    const controls = [search, ...choices.querySelectorAll('button'), create];
    const next = controls.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
    controls[Math.max(0, Math.min(next, controls.length - 1))].focus();
  }
};
refresh();
