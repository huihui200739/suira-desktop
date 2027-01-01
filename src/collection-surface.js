'use strict';
// Reuse the station's vetted artwork. No user text is parsed as markup.
window.CollectionSurface=(()=>{
  const draw=window.suiraIcons.createSet({
    fold: '<path d="M4 6l6 6-6 6M20 6l-6 6 6 6"/>',
    expand: '<path d="M9 6l-6 6 6 6M15 6l6 6-6 6"/>',
    clock: '<path d="M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2"/>',
    pause: '<path d="M8 6v12M16 6v12"/>',
    play: '<path d="M7 5l11 7-11 7z"/>',
    stop: '<path d="M7 6h10q1 0 1 1v10q0 1-1 1H7q-1 0-1-1V7q0-1 1-1z"/>',
    enter: '<path d="M20 5v7q0 2-2 2H4m5-5-5 5 5 5"/>',
    note: '<path d="M15 5l4 4M4 20l4-1L21 6l-4-4L4 15zM14 20h6"/>',
    move: '<path d="M5 11v8h13v-5M10 14 20 4m-8 0h8v8"/>',
    inbox: '<path d="M3 14l3-9h12l3 9v5H3zM3 14h5l1 2h6l1-2h5"/>',
    text_lines: '<path d="M5 5h14M5 10h14M5 15h14M5 20h8"/>',
    link: '<path d="M9 15l6-6M7 11l-3 3a4.3 4.3 0 0 0 6 6l3-3M11 7l3-3a4.3 4.3 0 0 1 6 6l-3 3"/>',
    files: '<path d="M5 3h9l5 5v13H5zM14 3v6h5M9 14h6M9 17h4"/>',
  }, 'inbox');
  function icon(name){
    const template=document.createElement('template');
    template.innerHTML=draw(name);
    const svg=template.content.firstElementChild;
    svg.classList.replace('fluent-icon','collect-icon');
    if(/^[a-z_]+$/.test(name))svg.classList.add('icon-'+name);
    return svg;
  }
  function folder(node,art){
    const style=window.SuiraFolderCatalog.normalize(art);
    if(!style)return;
    const key=[style.tone,style.sticker,style.finish].join('/');
    if(node.dataset.cover===key)return;
    node.dataset.cover=key;
    node.dataset.paint=style.tone;
    node.innerHTML='<i class="insert"></i><i class="lip"></i>'+window.SuiraFolderStyle.pocket(style);
  }
  for(const el of document.querySelectorAll('[data-collect-icon]'))el.prepend(icon(el.dataset.collectIcon));
  return {icon,folder};
})();
