'use strict';
// Keep geometry for the current process only. A display change invalidates the selection.
function createRegionMemory() {
  let last;
  const layout=session=>JSON.stringify([session.bounds,session.scaleFactor,session.displays]);
  return {
    remember(session,rect) {
      if (!session || session.reedit || !rect) return;
      const {x,y,w,h}=rect;
      if (![x,y,w,h].every(Number.isFinite) || x<0 || y<0 || w<4 || h<4 ||
          x+w>session.bounds?.width || y+h>session.bounds?.height) return;
      last={layout:layout(session),rect:{x,y,w,h}};
    },
    get(session) {
      if (!session || session.reedit || !last || last.layout!==layout(session)) return null;
      return {...last.rect};
    }
  };
}
module.exports={createRegionMemory};
