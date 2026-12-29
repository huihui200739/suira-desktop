'use strict';
// Reuse the station's vetted artwork. No user text is parsed as markup.
window.CollectionSurface=(()=>{
  const paths={
    close:'M6 6l12 12M18 6 6 18',down:'M6 9l6 6 6-6',right:'M9 6l6 6-6 6',
    fold:'M4 6l6 6-6 6M20 6l-6 6 6 6',expand:'M9 6l-6 6 6 6M15 6l6 6-6 6',
    clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2',
    plus:'M5 12h14M12 5v14',pause:'M8 6v12M16 6v12',play:'M7 5l11 7-11 7z',
    stop:'M7 6h10q1 0 1 1v10q0 1-1 1H7q-1 0-1-1V7q0-1 1-1z',
    search:'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6',
    check:'M4 12l5 5L20 6',enter:'M20 5v7q0 2-2 2H4m5-5-5 5 5 5',
    note:'M15 5l4 4M4 20l4-1L21 6l-4-4L4 15zM14 20h6',
    move:'M5 11v8h13v-5M10 14 20 4m-8 0h8v8',
    undo:'M8 4l-5 5 5 5M3 9h11a6 6 0 0 1 0 12h-3',
    inbox:'M3 14l3-9h12l3 9v5H3zM3 14h5l1 2h6l1-2h5',
    text:'M5 5h14M5 10h14M5 15h14M5 20h8',
    link:'M9 15l6-6M7 11l-3 3a4.3 4.3 0 0 0 6 6l3-3M11 7l3-3a4.3 4.3 0 0 1 6 6l-3 3',
    files:'M5 3h9l5 5v13H5zM14 3v6h5M9 14h6M9 17h4'
  };
  function icon(name){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    svg.classList.add('collect-icon','icon-'+name);
    const path=document.createElementNS(svg.namespaceURI,'path');
    path.setAttribute('d',paths[name]||paths.inbox);
    svg.append(path);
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
  for(const el of document.querySelectorAll('[data-icon]'))el.prepend(icon(el.dataset.icon));
  return {icon,folder};
})();
