'use strict';

// Work on the source pixels in the OCR worker. Test silhouettes at the
// original resolution, independent of the preview zoom.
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
  if (density < .15 || density > .94) return '';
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
  // A free-standing check (including a rasterized SVG) has an asymmetric
  // low vertex. Reject symmetric V shapes and filled or rectangular badges.
  if (green > total*.84 && ratio > 1.04 && density < .49 &&
      fill(0,0,.55,.3) < .04 && fill(.7,.65,1,1) < .04 &&
      fill(0,.34,.19,.63) > .24 && fill(.25,.78,.48,1) > .27 &&
      fill(.5,.46,.72,.68) > .25 && fill(.78,0,1,.24) > .22) return '✓';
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
  if (green > total*.82 && density > .61 && fill(.23,.13,.45,.29) > .9 &&
      fill(.62,.68,.86,.86) > .85) {
    // The short arm can lose a pixel after resampling. Require all three
    // parts of the cutout, with a shared tolerance for the thinner strokes.
    const arm = fill(.12,.4,.24,.56);
    const bend = fill(.33,.61,.45,.74);
    const stem = fill(.64,.33,.75,.46);
    if (arm < .73 && bend < .55 && stem < .52 && arm+bend+stem < 1.38) return '✅';
  }
  return '';
}

// Measure the lengths of visible words, discounting wide table gutters.
function inkWidth(columns, start, end, height) {
  let last = -1, width = 0;
  for (let x=start; x<end; x++) {
    if (!columns[x]) continue;
    width += last < 0 || x-last > height*.65 ? 1 : x-last;
    last = x;
  }
  return width;
}

// Punctuation before an icon is sometimes dropped or combined with it.
// A narrow, separated stroke over a small dot is strong evidence of "!".
function hasExclamation(mask, stride, height, iconLeft) {
  let x = iconLeft-1;
  const limit = Math.max(0,iconLeft-Math.round(height*1.35));
  const present = col => {
    for (let y=0;y<height;y++) if (mask[y*stride+col]>100) return true;
    return false;
  };
  while (x>=limit) {
    if (!present(x)) { x--; continue; }
    const end=x+1;
    while (x>=limit && present(x)) x--;
    const start=x+1;
    if (end-start > height*.23) return false;
    const runs=[];
    for (let y=0;y<height;y++) {
      let on=false;
      for (let i=start;i<end;i++) if (mask[y*stride+i]>100) { on=true; break; }
      if (!on) continue;
      if (!runs.length || runs.at(-1).end!==y) runs.push({start:y});
      runs.at(-1).end=y+1;
    }
    if (runs.length===1 && runs[0].end-runs[0].start>=height*.96) continue;
    if (runs.length!==2) return false;
    const [bar,dot]=runs;
    return bar.start<height*.28 && bar.end-bar.start>height*.34 &&
      dot.start>height*.56 && dot.end>height*.7 && dot.end-dot.start<=height*.24 &&
      dot.start-bar.end>=height*.05 && dot.start-bar.end<height*.26;
  }
  return false;
}

// Map the visual gap back to a text boundary. Prefer the OCR engine's
// original word/cell separators, which may have disappeared in CJK cleanup.
function insertionPoint(box, leftWidth, rightWidth, h) {
  if (leftWidth < h*.16) return 0;
  if (rightWidth < h*.16) return box.text.length;
  const fraction = leftWidth / (leftWidth + rightWidth);
  const text = box.text;
  const units = Array.from(text);
  const advance = ch => /\s/u.test(ch) ? 0 : /[a-z0-9]/i.test(ch) ? .57 : /[.,!:/-]/.test(ch) ? .32 : 1;
  const total = units.reduce((sum,ch) => sum+advance(ch),0);
  const raw = box.rawText || text;
  const breaks = new Set();
  let count = 0;
  for (const ch of raw) {
    if (/\s/u.test(ch)) breaks.add(count);
    else count++;
  }
  let width = 0, index = 0, best = -1, error = Infinity;
  count = 0;
  for (const ch of units) {
    width += advance(ch);
    index += ch.length;
    if (/\s/u.test(ch)) continue;
    count++;
    if (index === text.length || /[\u200d\ufe0f]/u.test(text[index])) continue;
    const delta = Math.abs(width-total*fraction);
    const score = delta - (breaks.has(count) ? .65 : 0);
    if (delta <= 1.15 && score < error) { best=index; error=score; }
  }
  return best;
}

// PP-OCR may include a list marker in the line, drop it, or start the
// box after a file icon. Look for an isolated disk near the line's midline.
function leadingBullet(png, mask, stride, left, top, h, start, end) {
  const rows = mask.length / stride;
  const limit = Math.min(end - left, start - left + Math.ceil(h * 1.1));
  let first = 0, previous = -Infinity, lo = rows, hi = -1, count = 0;
  for (let x = 0; x < limit; x++) {
    let occupied = false;
    for (let y = 0; y < rows; y++) {
      if (mask[y * stride + x] < 100) continue;
      const i = ((top + y) * png.width + left + x) * 4;
      const r = png.data[i], g = png.data[i+1], b = png.data[i+2];
      if (Math.max(r,g,b) - Math.min(r,g,b) > 64) continue;
      lo = Math.min(lo, y);
      hi = Math.max(hi, y);
      count++;
      occupied = true;
    }
    if (occupied) continue;
    const a = first;
    first = x + 1;
    if (!count) continue;
    const w = x - a, size = hi - lo + 1;
    const cy = (lo + hi + 1) / 2, density = count / (w * size);
    lo = rows;
    hi = -1;
    count = 0;
    const gap = a - previous;
    previous = x;
    const x0 = left + a, x1 = left + x;
    // Don't turn small punctuation within prose or a baseline period into a list.
    if (x0 > start + h * .55) break;
    if (gap < h * .45 || Math.abs(cy - h / 2) > h * .16 ||
        Math.min(w,size) < Math.max(3,h * .17) || Math.max(w,size) > h * .46 ||
        Math.abs(w-size) > Math.max(1, .2 * Math.max(w,size)) ||
        density < .62 || density > .94) continue;
    let next = x;
    while (next < end - left && next - x <= h * 2.4) {
      let ink = false;
      for (let y = Math.floor(h * .2); y < rows * .8; y++) {
        if (mask[y * stride + next] >= 100) { ink = true; break; }
      }
      if (ink) break;
      next++;
    }
    if (next < end - left && next - x >= h * .22 && next - x <= h * 2.4) {
      return { x0, x1, cy: top + cy };
    }
  }
}

function restoreSymbols(png, boxes) {
  const { width, height, data } = png;
  // Bound work even for pathological overlapping detector results.
  let budget = 6000000;
  for (const box of boxes) {
    const h = Math.round(box.h * height);
    if (h < 9 || h > 128 || !box.text) continue;
    const top = Math.max(0, Math.round(box.y * height));
    const bottom = Math.min(height, top+h);
    const start = Math.round(box.x*width);
    const end = Math.min(width, Math.round((box.x+box.w)*width));
    const left = Math.max(0, start-Math.ceil(h*2.6));
    const right = Math.min(width, end+Math.ceil(h*2.6));
    const stride = right-left;
    const area = stride*(bottom-top);
    if (area <= 0 || area > budget) continue;
    budget -= area;
    const offset = (x,y) => (y*width+x)*4;
    const samples = [[],[],[]];
    const step = Math.max(2, Math.floor(Math.sqrt(area/512)));
    for (let y=top; y<bottom; y+=step) {
      for (let x=left; x<right; x+=step) {
        const i = offset(x,y);
        for (let c=0;c<3;c++) samples[c].push(data[i+c]);
      }
    }
    const bg = samples.map(a => a.sort((a,b)=>a-b)[a.length>>1]);
    const contrast = new Uint8Array(area);
    const columns = new Uint8Array(stride);
    for (let y=top; y<bottom; y++) {
      const row = (y-top)*stride;
      let solid = 0;
      for (let x=left; x<=right; x++) {
        const i = offset(x,y);
        const diff = x===right || data[i+3]<=100 ? 0 : Math.max(Math.abs(data[i]-bg[0]),
          Math.abs(data[i+1]-bg[1]),Math.abs(data[i+2]-bg[2]));
        if (x<right) contrast[row+x-left]=diff;
        // A thin rule or selection underline must not join every glyph.
        if (diff>38) { solid++; continue; }
        if (solid>h*3) contrast.fill(0,row+x-left-solid,row+x-left);
        solid=0;
      }
      for (let x=0;x<stride;x++) if (contrast[row+x]>64) columns[x]++;
    }
    const found = [];
    // Anti-aliasing changes the apparent size of thin rims and white ticks.
    // Re-segment at several contrasts and deduplicate by position.
    for (const threshold of [64,40,88]) {
      let first=0, lo=bottom, hi=top-1, vivid=0;
      for (let x=0;x<=stride;x++) {
        let occupied=false;
        if (x<stride) for (let y=top;y<bottom;y++) {
          if (contrast[(y-top)*stride+x]<=threshold) continue;
          const i=offset(left+x,y);
          if (Math.max(data[i],data[i+1],data[i+2])-Math.min(data[i],data[i+1],data[i+2])>48) vivid++;
          lo=Math.min(lo,y); hi=Math.max(hi,y);
          occupied=true;
        }
        if (occupied) continue;
        const a=first, b=x, w=b-a, y0=lo, colorful=vivid>=5;
        let y1=hi;
        first=x+1; lo=bottom; hi=top-1; vivid=0;
        if (w<8 || w>h*1.65) continue;
        if (y1>y0 && !contrast.subarray((y1-top-1)*stride+a,(y1-top-1)*stride+b).some(v=>v>threshold)) y1-=2;
        const size=y1-y0+1, cy=(y0+y1)/2;
        const x0=left+a, x1=left+b, cx=(x0+x1)/2;
        if (size<h*.42 || Math.abs(cy-top-h/2)>h*.28 || start-x1>h*1.45 || x0-end>h*1.45) continue;
        if (!colorful && (threshold!==64 || (cx>start && cx<end))) continue;
        if (found.some(f=>f.x0<x1 && f.x1>x0)) continue;
        const symbol=classify(w,size,(dx,dy)=>{
          if (dx<0 || dy<0 || dx>=w || dy>=size || contrast[(y0+dy-top)*stride+a+dx]<=threshold) return null;
          const i=offset(x0+dx,y0+dy);
          return data.subarray(i,i+3);
        });
        if (!symbol || boxes.some(other => other!==box && cx>=other.x*width && cx<=(other.x+other.w)*width &&
            cy>=other.y*height && cy<=(other.y+other.h)*height)) continue;
        const at=cx<start ? 0 : cx>end ? box.text.length : insertionPoint(box,
          inkWidth(columns,start-left,a,h),inkWidth(columns,b,end-left,h),h);
        if (at<0 || box.text.slice(0,at).trimEnd().endsWith(symbol) ||
            box.text.slice(at).trimStart().startsWith(symbol)) continue;
        const trailing = at===box.text.length && hasExclamation(contrast,stride,bottom-top,a);
        found.push({symbol,at,x0,x1,trailing});
      }
    }
    for (const {symbol,at,x0,x1,trailing} of found.sort((a,b)=>b.at-a.at || b.x0-a.x0)) {
      let prefix = box.text.slice(0,at).trimEnd();
      if (trailing) {
        // PP-OCR can read the bicycle's rims as an isolated "g". Only
        // discard this known artifact when the box includes the bicycle.
        if (symbol==='🚲' && x1<=end+h*.2) prefix=prefix.replace(/(\p{Script=Han})\s+g$/u,'$1');
        if (/[\p{L}\d]$/u.test(prefix)) prefix+=/\p{Script=Han}$/u.test(prefix) ? '！' : '!';
      }
      let suffix = box.text.slice(at).trimStart();
      if (symbol==='✅') suffix=suffix.replace(/^[<〈]\s+(?=\p{L})/u,'');
      box.text=[prefix,symbol,suffix].filter(Boolean).join(' ');
      const far=Math.max(box.x+box.w,x1/width);
      box.x=Math.min(box.x,x0/width);
      box.w=far-box.x;
    }
    // Three blue strokes at the beginning of a link: <, /, >.
    const code = /^[<（(《〈]\s*[/／]\s*[)》）>〉]\s*(?=\p{L})/u;
    if (code.test(box.text)) {
      const runs = [];
      for (let x=start; x<Math.min(right,start+h*1.35); x++) {
        let stroke=false;
        for (let y=top;y<bottom;y++) {
          const i=offset(x,y);
          if (data[i+2]-data[i]>100 && contrast[(y-top)*stride+x-left]>64) stroke=true;
        }
        if (stroke && runs.at(-1)!==x-1) runs.push(x);
        else if (stroke) runs[runs.length-1]=x;
      }
      if (runs.length>=3 && runs[2]-start<=h*1.12 && (runs.length===3 || runs[3]-runs[2]>h*.35)) {
        box.text=box.text.replace(code,'</> ');
      }
    }
    if (!/[\p{L}\p{N}]/u.test(box.text)) continue;
    const dot = leadingBullet(png, contrast, stride, left, top, h, start, end);
    if (!dot) continue;
    const cx = (dot.x0 + dot.x1) / 2;
    // A neighbouring box may already own this marker or the text before
    // an inline separator. Never attach it to a second word on that row.
    const owner = boxes.find(other => other !== box && other.x * width <= Math.max(cx, start) &&
      (other.x + other.w) * width >= dot.x0 - h && other.y * height <= dot.cy &&
      (other.y + other.h) * height >= dot.cy);
    if (owner) {
      if (/^[·•●‧.]$/u.test(owner.text) && owner.x * width <= cx && (owner.x + owner.w) * width >= cx) {
        owner.text = '•';
        box.text = box.text.replace(/^[·•●‧]\s*/u, '');
      }
      continue;
    }
    box.text = '• ' + box.text.replace(/^[·•●‧]\s*/u, '');
    const far = box.x + box.w;
    box.x = Math.min(box.x, dot.x0 / width);
    box.w = far - box.x;
  }
}

module.exports = { restoreSymbols };
