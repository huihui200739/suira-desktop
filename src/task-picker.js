'use strict';
const picker = window.suira.taskPicker;
const search = document.getElementById('search');
const choices = document.getElementById('choices');
const create = document.getElementById('create');
let tasks = [], continuous = false;
let busy = false;
async function choose(choice) {
  if (busy) return;
  busy = true;
  if (!await picker.select(choice)) {
    busy = false;
    await refresh();
    search.placeholder = '任务已不存在，请重新选择';
  }
}
function render() {
  const query = search.value.trim();
  const matches = tasks.filter(t => t.title.toLowerCase().includes(query.toLowerCase()));
  const rows = matches.map(task => {
    const row = document.createElement('button');
    row.dataset.paint = task.tone;
    row.innerHTML = '<i class="task-folder-mark" aria-hidden="true"></i><b><span></span><small></small></b><small></small>';
    row.title = task.title;
    row.querySelector('span').textContent = task.title;
    row.querySelector('small').textContent = (task.done ? '已完成 · ' : '更新于 ') +
      new Date(task.updatedAt).toLocaleString('zh-CN', { dateStyle:'short', timeStyle:'short' });
    row.lastChild.textContent = task.count + ' 项';
    row.onclick = () => choose({ id:task.id });
    return row;
  });
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.textContent = query ? '没有匹配的任务，可直接新建' : '输入名称，创建第一个任务';
    rows.push(empty);
  }
  choices.replaceChildren(...rows);
  choices.scrollTop = 0;
  const label = continuous ? '新建并开始收集' : '新建并加入';
  create.textContent = query ? '＋ ' + label + '「' + [...query].slice(0, 11).join('') + ([...query].length > 11 ? '…' : '') + '」' : '＋ 新建任务';
}
async function refresh() {
  const data = await picker.list();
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
  if (e.key === 'Enter' && e.target === search) {
    e.preventDefault();
    (choices.querySelector('button') || create).focus();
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
window.suira.theme.state().then(t => { if (t?.theme) document.documentElement.dataset.theme = t.theme; });
refresh();
