 'use strict';
// Real Windows backdrop with a shared glass finish. No wallpaper or screenshots.
(() => {
 const root=document.documentElement,api=window.suira,modes=['clear','liquid','soft','solid'],labels=['轻透玻璃','实时玻璃','柔和磨砂','纯色'];let mode='liquid',reduced=false;
 const isPanel=/\/quickpanel\.html(?:$|[?#])/i.test(String(location.pathname||location.href||''));
 function syncPreview(nextMode){
  const preview=document.getElementById('appearance-live-preview');
  const matTag=document.getElementById('preview-material-tag');
  const idx=Math.max(0,modes.indexOf(nextMode));
  if(preview)preview.dataset.material=modes[idx];
  if(matTag)matTag.textContent=labels[idx];
 }
 function sync(settings={}){
  mode=['liquid','soft','clear','solid'].includes(settings.panelMaterial)?settings.panelMaterial:'liquid';
  const solid=!isPanel||(root.dataset.themeRevision?root.dataset.themeForcedSolid==='true':reduced);
  root.dataset.glassMode=solid?'solid':mode;
  document.querySelectorAll('[data-glass-setting]').forEach(input=>{const idx=Math.max(0,modes.indexOf(mode));input.value=String(idx);input.style.setProperty('--range-pct',Math.round((idx/(modes.length-1))*100)+'%');input.setAttribute('aria-valuetext',labels[idx]);if(input.nextElementSibling)input.nextElementSibling.textContent=labels[idx];});
  syncPreview(mode);
 }
 async function mount(){
  const surface=isPanel?document.querySelector('.panel'):document.querySelector('.app-shell,.bar,.note');if(!surface)return;
  root.classList.add('liquid-ui');surface.classList.add('glass-window');
  const scene=document.createElement('div');scene.className='glass-scene';scene.setAttribute('aria-hidden','true');surface.prepend(scene);
  let input=document.querySelector('[data-glass-setting]');
  if(!input){
   const card=document.getElementById('setting-theme')?.closest('.setting-card');
   if(card){
    const row=document.createElement('label');row.className='setting-row';row.innerHTML='<span><b>悬浮面板透明度</b><small>仅调整悬浮板，Markdown 首页跟随系统透明效果</small></span><span class="glass-density"><input class="suira-range" data-glass-setting type="range" min="0" max="3" step="1" value="1" aria-label="悬浮面板透明度"><output>实时玻璃</output></span>';
    card.append(row);input=row.querySelector('input');
   }
  }
  if(input){
   input.addEventListener('input',()=>{const idx=Math.max(0,Math.min(modes.length-1,Number(input.value)||0));input.style.setProperty('--range-pct',Math.round((idx/(modes.length-1))*100)+'%');input.setAttribute('aria-valuetext',labels[idx]);if(input.nextElementSibling)input.nextElementSibling.textContent=labels[idx];syncPreview(modes[idx]);});
   input.addEventListener('change',async event=>{const nextMode=modes[Math.max(0,Math.min(modes.length-1,Number(event.target.value)||0))];try{const result=await api.settings.update({panelMaterial:nextMode});sync(result?.settings||{panelMaterial:nextMode});}catch{sync({panelMaterial:mode});}});
  }
  // Solid utility windows have no material controls or settings:get permission.
  if (input) {
   api?.settings?.get?.().then(sync).catch(()=>sync());
   api?.settings?.onChanged?.(sync);
  }
  sync({panelMaterial:mode});
  try{const prefs=await api?.material?.preferences?.();root.dataset.glassBackend=prefs?.nativeGlass?'native':'alpha';reduced=Boolean(prefs?.reducedTransparency||prefs?.highContrast);sync({panelMaterial:mode});}catch{root.dataset.glassBackend='alpha';}
 }
 // quickpanel already owns its initial settings request and change subscription.
 if(isPanel)window.SuiraGlass={setPanelMaterial:panelMaterial=>sync({panelMaterial})};
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount,{once:true});else mount();
})();
