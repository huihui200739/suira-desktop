'use strict';

// Work on the source pixels in the OCR worker. Small inline icons often sit
// just outside the text detector's box. Only inspect its two short ends.
function classify(width, height, pixel) {
  const ratio = width / height;
  if (width < 8 || height < 8 || ratio < .77 || ratio > 1.7) return '';
  let total = 0, red = 0, gold = 0, green = 0, blue = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const rgb = pixel(x, y);
      if (!rgb) continue;
      const [r,g,b] = rgb;
      total++;
      if (r > g + 35 && r > b + 15) red++;
      if (r > b + 65 && g > b + 30 && g > r * .55) gold++;
      if (g > r + 30 && g > b + 15) green++;
      if (b > r + 30 && b > g + 15) blue++;
    }
  }
  const density = total / (width * height);
  if (density < .18 || density > .94) return '';
  // Occupancy tests are relative to the ink bounds, not a fixed font or DPI.
  function fill(x0,y0,x1,y1) {
    let ink = 0, count = 0;
    for (let y = Math.round(y0*height); y < Math.round(y1*height); y++) {
      for (let x = Math.round(x0*width); x < Math.round(x1*width); x++) {
        if (pixel(x,y)) ink++;
        count++;
      }
    }
    return ink / Math.max(1,count);
  }
  if (ratio > 1.07 && density < .72) {
    // Paired rims, open upper corners and a raised frame. Thin rims need
    // sampling along the circumference instead of a rectangle average.
    function rim(cx) {
      let hits = 0;
      for (let i = 0; i < 16; i++) {
        const angle = i * Math.PI / 8;
        if ([.135,.17,.2].some(r => pixel(
          Math.floor(width * (cx + r*Math.cos(angle))),
          Math.floor(height * (1 - .175*ratio) + width*r*Math.sin(angle))))) hits++;
      }
      return hits >= 11;
    }
    if (fill(0,0,.2,.32) < .16 && fill(.8,0,1,.32) < .16 &&
        fill(.22,0,.77,.37) > .13 && fill(.35,.37,.65,.75) > .19 &&
        fill(.39,.86,.61,1) < .2 && rim(.19) && rim(.81) &&
        (red + blue > total * .1 || density < .49)) return '🚲';
  }
  if (ratio > 1.27 || density < .34) return '';
  if (red > total*.72 && density > .54 && fill(.29,.24,.71,.69) > .86 &&
      fill(0,.73,.24,1) < .12 && fill(.76,.73,1,1) < .12 &&
      fill(.4,.8,.6,1) > .42 && fill(.42,0,.58,.15) < .65 &&
      fill(.15,0,.33,.22) > .52 && fill(.67,0,.85,.22) > .52) return '❤️';
  if (gold > total*.76 && density < .66 && fill(.4,0,.6,.6) > .58 &&
      fill(0,0,.28,.25) < .08 && fill(.72,0,1,.25) < .08 &&
      fill(0,.32,.2,.49) > .45 && fill(.8,.32,1,.49) > .45 &&
      fill(.42,.8,.58,1) < .1 && fill(.16,.73,.33,.96) > .34 &&
      fill(.67,.73,.84,.96) > .34) return '⭐';
  if (green > total*.82 && density > .61 && fill(.12,.4,.24,.56) < .55 &&
      fill(.33,.61,.45,.74) < .45 && fill(.64,.33,.75,.46) < .52 &&
      fill(.23,.13,.45,.29) > .9 && fill(.62,.68,.86,.86) > .85) return '✅';
  return '';
}

function restoreSymbols(png, boxes) {
  const { width, height, data } = png;
  let budget = 1500000;
  for (const box of boxes) {
    const h = Math.round(box.h * height);
    if (h < 9 || h > 128 || !box.text) continue;
    const top = Math.max(0, Math.round(box.y * height));
    const bottom = Math.min(height, top+h);
    for (const before of [false,true]) {
      const code = before && /^[<（(《〈]\s*[/／]\s*[)》）>〉](?=\s*[\p{L}])/u.test(box.text);
      const edge = Math.round((before ? box.x : box.x+box.w)*width);
      const left = Math.max(0, edge - Math.round(h * (before ? 2.25 : .36)));
      const right = Math.min(width, edge + Math.round(h * (before && !code ? .36 : 2.25)));
      if ((budget -= (right-left)*h) < 0) return;
      if (right-left < 8) continue;
      const offset = (x,y) => (y*width+x)*4;
      const samples = [[],[],[]];
      for (let x=left; x<right; x+=2) {
        for (let y=top; y<bottom; y+=2) {
          const i = offset(x,y);
          for (let c=0;c<3;c++) samples[c].push(data[i+c]);
        }
      }
      const bg = samples.map(a => a.sort((a,b)=>a-b)[a.length>>1]);
      const ink = (x,y) => {
        const i = offset(x,y);
        return data[i+3] > 100 && Math.max(Math.abs(data[i]-bg[0]),
          Math.abs(data[i+1]-bg[1]), Math.abs(data[i+2]-bg[2])) > 64;
      };
      // Separate runs by blank columns. Do not attach distant badges or
      // symbols already covered by another recognized text line.
      let start = left, minY = bottom, maxY = top-1;
      for (let x=left; x<=right; x++) {
        let occupied = false;
        if (x < right) for (let y=top; y<bottom; y++) {
          if (!ink(x,y)) continue;
          minY = Math.min(minY,y); maxY = Math.max(maxY,y);
          occupied = true;
        }
        if (occupied) continue;
        // Ignore isolated specks from highlights/underlines below the baseline.
        if (x-start >= 8 && maxY > minY) {
          let isolated = true;
          for (let col=start; col<x; col++) {
            if (ink(col,maxY-1)) { isolated = false; break; }
          }
          if (isolated) maxY-=2;
        }
        const w = x-start, size = maxY-minY+1, cy = (minY+maxY)/2;
        const gap = before ? edge-x : start-edge;
        if (w >= 8 && size >= h*.46 && gap >= -h*.34 && gap < h*1.45 &&
            Math.abs(cy-top-h/2) < h*.24 && !boxes.some(other => other !== box &&
              (start+x)/2 >= other.x*width && (start+x)/2 <= (other.x+other.w)*width &&
              cy >= other.y*height && cy <= (other.y+other.h)*height)) {
          const symbol = classify(w, size, (dx,dy) => {
            if (dx<0 || dy<0 || dx>=w || dy>=size || !ink(start+dx,minY+dy)) return null;
            const i = offset(start+dx,minY+dy);
            return data.subarray(i,i+3);
          });
          if (symbol && !(before ? box.text.startsWith(symbol) : box.text.endsWith(symbol))) {
            box.text = before ? symbol + ' ' + box.text : box.text + ' ' + symbol;
            const end = Math.max(box.x+box.w,x/width);
            box.x = Math.min(box.x,start/width);
            box.w = end-box.x;
            break;
          }
        }
        start=x+1; minY=bottom; maxY=top-1;
      }
      if (code) {
        // Three blue strokes at the beginning of a link: <, /, >.
        const runs = [];
        for (let x=edge; x<Math.min(width,edge+h*1.35); x++) {
          let stroke = false;
          for (let y=top;y<bottom;y++) {
            const i = offset(x,y);
            if (data[i+2]-data[i]>100 && ink(x,y)) stroke=true;
          }
          if (stroke && runs.at(-1)!==x-1) runs.push(x);
          else if (stroke) runs[runs.length-1]=x;
        }
        if (runs.length >= 3 && runs[2]-edge <= h*1.12 && (runs.length === 3 || runs[3]-runs[2] > h*.35)) box.text = box.text.replace(/^[<（(《〈]\s*[/／]\s*[)》）>〉]\s*/u,'</> ');
      }
    }
  }
}

module.exports = { restoreSymbols };
