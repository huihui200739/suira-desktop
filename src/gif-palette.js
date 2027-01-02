'use strict';

(() => {
/**
 * Build a deterministic 256-color global palette:
 * - Indices 0..215: 6x6x6 RGB cube
 * - Indices 216..255: 40-step grayscale ramp
 */
function buildGlobalPalette() {
  const palette = new Uint8Array(256 * 3);
  let idx = 0;
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        palette[idx++] = Math.round((r * 255) / 5);
        palette[idx++] = Math.round((g * 255) / 5);
        palette[idx++] = Math.round((b * 255) / 5);
      }
    }
  }
  for (let i = 0; i < 40; i++) {
    const v = Math.round((i * 255) / 39);
    palette[idx++] = v;
    palette[idx++] = v;
    palette[idx++] = v;
  }
  return palette;
}

const GLOBAL_PALETTE = buildGlobalPalette();

function quantizeRgbaToIndices(rgba, pixelCount) {
  const out = new Uint8Array(pixelCount);
  for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (maxC - minC <= 10) {
      const lum = (r * 77 + g * 150 + b * 29) >> 8;
      out[i] = 216 + Math.min(39, Math.round((lum * 39) / 255));
    } else {
      const ri = Math.round((r * 5) / 255);
      const gi = Math.round((g * 5) / 255);
      const bi = Math.round((b * 5) / 255);
      out[i] = ri * 36 + gi * 6 + bi;
    }
  }
  return out;
}

// Fit a stable palette to the first desktop frame. Keep neutral UI tones and
// a coarse colour cube available when a new application appears mid-recording.
function desktopPalette(rgba) {
  const hist = new Uint32Array(32768);
  const stride = Math.max(1, Math.floor(rgba.length / (4 * 90000))) * 4;
  for (let p=0; p<rgba.length; p+=stride) {
    hist[((rgba[p]&248)<<7) | ((rgba[p+1]&248)<<2) | (rgba[p+2]>>3)]++;
  }
  const colors = [];
  for (let i=0; i<32; i++) {
    const v=Math.round(i*255/31);
    colors.push(v,v,v);
  }
  for (let r=0;r<256;r+=85) for(let g=0;g<256;g+=85) for(let b=0;b<256;b+=85) {
    if (r!==g || g!==b) colors.push(r,g,b);
  }
  const points=[];
  for(let i=0;i<hist.length;i++) if (hist[i]) {
    const r=i>>10, g=(i>>5)&31, b=i&31;
    if (r!==g || g!==b) points.push([r*8+4,g*8+4,b*8+4,Math.sqrt(hist[i])]);
  }
  function box(items) {
    const lo=[255,255,255], hi=[0,0,0];
    let weight=0;
    for(const point of items) {
      weight+=point[3];
      for(let c=0;c<3;c++) {
        lo[c]=Math.min(lo[c],point[c]);
        hi[c]=Math.max(hi[c],point[c]);
      }
    }
    const spans=hi.map((v,c)=>v-lo[c]);
    const range=Math.max(...spans);
    return {items,weight,axis:spans.indexOf(range),score:weight*range*range};
  }
  const boxes=points.length ? [box(points)] : [];
  while(boxes.length && boxes.length<164) {
    let idx=0;
    for(let i=1;i<boxes.length;i++) if(boxes[i].score>boxes[idx].score) idx=i;
    const {items,axis,weight,score}=boxes[idx];
    if(!score) break;
    items.sort((a,b)=>a[axis]-b[axis]);
    let half=weight/2, split=0;
    while(half>0 && split<items.length-1) half-=items[split++][3];
    boxes[idx]=box(items.slice(0,split));
    boxes.push(box(items.slice(split)));
  }
  for(const {items,weight} of boxes) for(let c=0;c<3;c++) {
    colors.push(Math.round(items.reduce((n,p)=>n+p[c]*p[3],0)/weight));
  }
  const table=new Uint8Array(768);
  table.set(colors);
  // Cache only encountered colours. The pixel loop never searches the palette twice.
  const lookup=new Int16Array(32768).fill(-1);
  for (let i=0;i<32;i++) lookup[(i<<10)|(i<<5)|i]=i;
  function nearest(i) {
    const r=(i>>10)*8+4, g=((i>>5)&31)*8+4, b=(i&31)*8+4;
    let best=Infinity, index=0;
    for(let j=0;j<colors.length;j+=3) {
      const dr=r-table[j], dg=g-table[j+1], db=b-table[j+2];
      const distance=dr*dr*3+dg*dg*4+db*db*2;
      if(distance<best) { best=distance; index=j/3; }
    }
    return lookup[i]=index;
  }
  function quantize(data) {
    const out=new Uint8Array(data.length/4);
    for(let p=0,i=0;p<data.length;p+=4,i++) {
      const key=((data[p]&248)<<7) | ((data[p+1]&248)<<2) | (data[p+2]>>3);
      out[i]=lookup[key]<0 ? nearest(key) : lookup[key];
    }
    return out;
  }
  return {table,quantize};
}

// Store changed runs between indexed frames. A full-length packet is a keyframe.
// Small gaps cost less to copy than another pair of uint32 offsets.
function packChanges(previous, frame, scratch) {
  if (!previous) return frame;
  const view=new DataView(scratch.buffer,scratch.byteOffset,scratch.length);
  const n=frame.length;
  let i=0, pos=0;
  while(i<n) {
    while(i<n && frame[i]===previous[i]) i++;
    if(i===n) break;
    const start=i;
    let end=++i;
    while(i<n && i-end<10) {
      if(frame[i]!==previous[i]) end=i+1;
      i++;
    }
    if(pos+8+end-start>=n) return frame;
    view.setUint32(pos,start,true);
    view.setUint32(pos+4,end-start,true);
    scratch.set(frame.subarray(start,end),pos+8);
    pos+=8+end-start;
  }
  return pos ? scratch.slice(0,pos) : new Uint8Array(1);
}

function applyChanges(frame, packet) {
  if(packet.length===frame.length) { frame.set(packet); return; }
  if(packet.length===1 && packet[0]===0) return;
  const view=new DataView(packet.buffer,packet.byteOffset,packet.length);
  let pos=0, end=0;
  while(pos<packet.length) {
    if(pos+8>packet.length) throw Error('GIF 变化帧不完整');
    const start=view.getUint32(pos,true), length=view.getUint32(pos+4,true);
    pos+=8;
    if(!length || start<end || start+length>frame.length || pos+length>packet.length) throw Error('GIF 变化区域无效');
    frame.set(packet.subarray(pos,pos+length),start);
    pos+=length;
    end=start+length;
  }
}

function expand(indices, rgba, table=GLOBAL_PALETTE) {
  for (let i = 0, p = 0; i < indices.length; i++, p += 4) {
    const offset = indices[i] * 3;
    rgba[p] = table[offset];
    rgba[p+1] = table[offset+1];
    rgba[p+2] = table[offset+2];
    rgba[p+3] = 255;
  }
}

const palette = { GLOBAL_PALETTE, quantizeRgbaToIndices, expand, desktopPalette, packChanges, applyChanges };
if (typeof module === 'object') module.exports = palette;
else window.SuiraGifPalette = palette;
})();
