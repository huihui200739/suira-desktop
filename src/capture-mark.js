'use strict';

// Shared geometry for an interactive selection and a stitched long capture.
const SuiraCaptureMark = (() => {
  const limit = (value, low, high, fallback) => Number.isFinite(value)
    ? Math.round(Math.max(low, Math.min(high, value))) : fallback;
  function normalize(value) {
    const mark = value || {};
    return {
      enabled: mark.enabled === true,
      auto: mark.auto === true,
      text: typeof mark.text === 'string' ? mark.text.replace(/[\x00-\x1f]/g, '').slice(0,80) : '',
      layout: ['corner','left','center','tile'].includes(mark.layout) ? mark.layout : 'corner',
      opacity: limit(mark.opacity,10,100,60),
      size: limit(mark.size,10,48,18)
    };
  }
  function positions(mark,w,h) {
    const size = Math.min(mark.size, h * .35, w * .35);
    const pad = size * .65;
    const max = Math.max(1,w - pad*2);
    if (mark.layout === 'tile') {
      const cols = Math.max(1,Math.floor(w / (size * Math.max(10,mark.text.length+3))));
      const rows = Math.max(1, Math.min(Math.floor(4096/cols), Math.floor(h/(size*6))));
      const width = Math.min(max,w/cols*.85,h/rows*1.7);
      return Array.from({length:cols*rows},(_,i)=>({
        size,width,x:(i%cols+.5)*w/cols,y:(Math.floor(i/cols)+.5)*h/rows,angle:-25,align:'center'
      }));
    }
    const middle = mark.layout === 'center', left = mark.layout === 'left';
    return [{size,width:max,x:middle?w/2:left?pad:w-pad,y:middle?h/2:h-pad-size/2,
      angle:0,align:middle?'center':left?'left':'right'}];
  }
  function draw(ctx,mark,box,font,light,dark) {
    if (!mark.enabled || !mark.text.trim()) return;
    ctx.save();
    ctx.translate(box.x,box.y);
    ctx.beginPath();
    ctx.rect(0,0,box.w,box.h);
    ctx.clip();
    ctx.textBaseline='middle';
    ctx.lineJoin='round';
    ctx.fillStyle=light;
    ctx.strokeStyle=dark;
    for (const p of positions(mark,box.w,box.h)) {
      ctx.save();
      ctx.translate(p.x,p.y);
      ctx.rotate(p.angle*Math.PI/180);
      ctx.font='500 '+p.size+'px '+font;
      ctx.textAlign=p.align;
      ctx.lineWidth=p.size*.12;
      ctx.globalAlpha=mark.opacity/155;
      ctx.strokeText(mark.text.trim(),0,0,p.width);
      ctx.globalAlpha=mark.opacity/100;
      ctx.fillText(mark.text.trim(),0,0,p.width);
      ctx.restore();
    }
    ctx.restore();
  }
  return { normalize, positions, draw };
})();
if (typeof module !== 'undefined') module.exports = SuiraCaptureMark;
