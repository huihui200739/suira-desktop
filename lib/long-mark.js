'use strict';

const { normalize, positions } = require('../src/capture-mark');

// Composite a bounded label, not a full-height SVG, even on tall stitches.
module.exports = async function longMark(png,width,height,prefs) {
  const sharp = require('sharp');
  const mark = normalize(prefs);
  const cells = positions(mark,width,height);
  const p = cells[0];
  const text = mark.text.trim().replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const size = Math.max(1,Math.floor(Math.min(p.size,p.width/(mark.text.length+1))));
  const overlay = sharp({text:{text, font:'Microsoft YaHei '+size, rgba:true}})
    .ensureAlpha().extractChannel('alpha').png();
  const alpha = await overlay.toBuffer({resolveWithObject:true});
  const w = alpha.info.width, h = alpha.info.height;
  const layer = (color,opacity) => sharp({create:{width:w,height:h,channels:3,background:color}})
    .joinChannel(alpha.data).linear([1,1,1,opacity],[0,0,0,0]).png().toBuffer();
  const shadow = await layer('black',mark.opacity/155);
  const ink = await layer('white',mark.opacity/100);
  const tile = await sharp({create:{width:w+2,height:h+2,channels:4,background:'transparent'}})
    .composite([{input:shadow,top:2,left:2},{input:ink,top:0,left:0}]).png().toBuffer();
  const label = await sharp(tile).rotate(p.angle,{background:'transparent'}).png().toBuffer({resolveWithObject:true});
  const dx = label.info.width, dy = label.info.height;
  if (dx>width || dy>height) throw Error('选区太小，无法添加水印');
  return sharp(png).composite(cells.map(({x,y,align})=>({
    input:label.data,
    top:Math.max(0,Math.min(height-dy,Math.round(y-dy/2))),
    left:Math.max(0,Math.min(width-dx,Math.round(x-(align==='center'?dx/2:align==='right'?dx:0))))
  }))).png().toBuffer();
};
