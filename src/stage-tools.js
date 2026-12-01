'use strict';
(() => {
 if (document.documentElement.dataset.tool) return;
 const api=window.suira,$=id=>document.getElementById(id);if(!$('recipe-settings')||!api.recipes?.catalog)return;
 let catalog={},recipes=[],currentId='',steps=[{action:'text.clean',onError:'stop'}];
 const message=(text,error=false)=>{$('recipe-status').textContent=text;$('recipe-status').dataset.error=String(error);};
 function renderSteps(){
  const host=$('recipe-steps');host.replaceChildren();
  steps.forEach((step,index)=>{
   const row=document.createElement('div');row.className='recipe-step';
   const num=document.createElement('span');num.className='recipe-step-num';num.textContent=String(index+1);
   const action=document.createElement('select'),policy=document.createElement('select'),controls=document.createElement('div');
   controls.className='recipe-step-controls';
   action.setAttribute('aria-label','第 '+(index+1)+' 步动作');
   policy.setAttribute('aria-label','第 '+(index+1)+' 步失败处理');
   for(const [id,label] of Object.entries(catalog))action.add(new Option(label,id));
   action.value=step.action;action.onchange=()=>{step.action=action.value;};
   policy.add(new Option('失败时停止','stop'));policy.add(new Option('失败时继续','continue'));
   policy.value=step.onError;policy.onchange=()=>step.onError=policy.value;
   for (const [label, delta] of [['上移', -1], ['下移', 1], ['移除', 0]]) {
    const button = document.createElement('button');
    button.className = 'quiet-btn';
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('aria-label', '第 ' + (index + 1) + ' 步' + label);
    const next = index + delta;
    button.disabled = delta ? next < 0 || next >= steps.length : steps.length === 1;
    button.onclick = () => {
     if (delta) [steps[index], steps[next]] = [steps[next], steps[index]];
     else steps.splice(index, 1);
     renderSteps();
    };
    controls.append(button);
   }
   row.append(num,action,policy,controls);host.append(row);
  });$('recipe-add-step').disabled=steps.length>=12;
 }
 const RECIPE_TPLS = {
  'ocr-clean': { name: '提字整理并复制', commit: 'output.copy', steps: [{ action: 'ocr.local', onError: 'stop' }, { action: 'text.merge-lines', onError: 'stop' }, { action: 'text.clean', onError: 'continue' }] },
  json: { name: 'JSON 美化并复制', commit: 'output.copy', steps: [{ action: 'text.convert.json', onError: 'stop' }] },
  links: { name: '提取链接去重', commit: 'output.copy', steps: [{ action: 'text.convert.links', onError: 'stop' }, { action: 'text.convert.lines.unique-sort', onError: 'continue' }] },
  simplified: { name: '去空行并转简体', commit: 'output.copy', steps: [{ action: 'text.merge-lines', onError: 'stop' }, { action: 'text.convert.simplified', onError: 'continue' }] }
 };
 document.querySelectorAll('[data-recipe-tpl]').forEach((btn) => {
  btn.onclick = () => {
   const tpl = RECIPE_TPLS[btn.dataset.recipeTpl];
   if (!tpl) return;
   currentId = '';
   $('recipe-existing').value = '';
   $('recipe-name').value = tpl.name;
   $('recipe-commit').value = tpl.commit;
   steps = tpl.steps.map(s => ({ ...s }));
   $('recipe-delete').disabled = true;
   renderSteps();
   message('已载入模板，可直接点击右侧「立即试跑」或保存。');
  };
 });
 if ($('recipe-sandbox-run')) {
  $('recipe-sandbox-run').onclick = async () => {
   const input = $('recipe-sandbox-input')?.value || '';
   const out = $('recipe-sandbox-output');
   if (!out) return;
   if (!input.trim()) { out.textContent = '请先粘贴一段测试文字再试跑。'; return; }
   out.textContent = '正在试跑…';
   try {
    const res = await api.recipes.preview?.({ text: input, steps });
    const traceList = Array.isArray(res?.trace) ? res.trace : [];
    const traceLines = traceList.map((t, i) => {
      const name = catalog[t.action] || t.action;
      if (t.ok === false) {
        const stoppedHere = t.stopped === true || (t.continued !== true && res?.ok === false && i === traceList.length - 1);
        const suffix = stoppedHere ? '失败，已停止' : '失败，已继续';
        return `${i + 1}. ${name}（${suffix}：${t.error || '未知错误'}）`;
      }
      if (t.note) return `${i + 1}. ${name}（${t.note}）`;
      if (t.skipped) return `${i + 1}. ${name}（图片步骤已跳过）`;
      return `${i + 1}. ${name}`;
    }).join('\n');
    if (!res?.ok) {
      out.textContent = traceLines
        ? `${traceLines}\n---\n试跑中止：${res?.error || '未知错误'}`
        : ('试跑失败：' + (res?.error || '未知错误'));
      return;
    }
    out.textContent = `${traceLines}\n---\n${res.output}`;
   } catch (error) {
    out.textContent = '试跑失败：' + error.message;
   }
  };
 }
 function load(id=''){const recipe=recipes.find(recipe=>recipe.id===id);currentId=recipe?.id||'';$('recipe-existing').value=currentId;$('recipe-name').value=recipe?.title||'';$('recipe-commit').value=recipe?.commit?.action||'';steps=(recipe?.steps||[{action:'text.clean',onError:'stop'}]).map(step=>({...step}));$('recipe-delete').disabled=!currentId;renderSteps();message('可以将已保存的组合动作绑定到面板空键。');}
 async function refresh(){recipes=(await api.recipes.list()).filter(recipe=>recipe.id.startsWith('user.'));const selected=$('recipe-existing').value;$('recipe-existing').replaceChildren(new Option('新建组合动作',''),...recipes.map(recipe=>new Option(recipe.title,recipe.id)));$('recipe-existing').value=selected;}
 async function refreshColors() {
  try {
   const colors = await api.colors.list();
   const host = $('color-history');
   host.replaceChildren();
   if (!colors.length) {
    host.textContent = '截图时按 Ctrl+C 复制色值，最近 24 种颜色显示在这里。';
    return;
   }
   for (const { hex } of colors) {
    const button = document.createElement('button');
    const swatch = document.createElement('i');
    const label = document.createElement('span');
    button.type = 'button';
    swatch.style.setProperty('--sample-color', hex);
    label.textContent = hex;
    const rgb = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
    button.title = 'RGB ' + rgb.join(', ') + ' · 点击复制';
    button.onclick = async () => {
     try {
      const result = await api.colors.pick(hex);
      if (!result.ok) throw Error(result.error);
      $('color-status').textContent = hex + ' 已复制';
     } catch (error) {
      $('color-status').textContent = error.message;
     }
    };
    button.append(swatch, label);
    host.append(button);
   }
  } catch (error) {
   $('color-status').textContent = error.message;
  }
 }
 $('recipe-existing').onchange=()=>load($('recipe-existing').value);$('recipe-new').onclick=()=>load();$('recipe-add-step').onclick=()=>{if(steps.length<12){steps.push({action:'text.clean',onError:'stop'});renderSteps();}};
 $('recipe-save').onclick=async()=>{try{const id=currentId||'user.'+crypto.randomUUID();const result=await api.recipes.save({id,title:$('recipe-name').value,steps,commit:{action:$('recipe-commit').value}});if(!result.ok)throw Error(result.error);await refresh();load(result.recipe.id);message('已保存。面板右键 → 组合动作，即可绑定。');}catch(error){message(error.message,true);}};
 $('recipe-delete').onclick=()=>{const recipe=recipes.find(recipe=>recipe.id===currentId);if(!recipe)return;openModal('删除组合动作','输入「'+recipe.title+'」确认删除',async()=>{await api.recipes.remove(recipe.id);await refresh();load();},{expect:recipe.title,confirmLabel:'删除'});};
 $('setting-currency').onchange=async event=>{const result=await api.settings.update({currencyEnabled:event.target.checked});if(!result?.ok){event.target.checked=!event.target.checked;$('currency-status').textContent=result?.error||'设置失败';}};
 api.settings.get().then(settings=>$('setting-currency').checked=settings.currencyEnabled===true).catch(()=>{});api.settings.onChanged?.(settings=>$('setting-currency').checked=settings.currencyEnabled===true);
 api.colors.onChanged?.(refreshColors);$('color-refresh').onclick=refreshColors;
 Promise.all([api.recipes.catalog(),refresh()]).then(([values])=>{catalog=values;load();}).catch(error=>message(error.message,true));refreshColors();
})();
