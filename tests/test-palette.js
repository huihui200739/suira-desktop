'use strict';
const assert=require('node:assert/strict');
const p=require('../lib/palette');
const pixels=color=>Buffer.from(Array.from({length:64*64},()=>[...p.rgb(color),255]).flat());
for(const color of ['#4985af','#ff0000','#00ff00','#0000ff','#ffffff','#000000']){
  assert.equal(p.dominantColor(pixels(color)),color);
  const palette=p.generatePalette(p.dominantColor(pixels(color))),[,s,l]=p.hsl(palette.dominant);
  assert.ok(s>=.395&&s<=.755&&l>=.445&&l<=.605,'Clamped dominant '+color);
  for(const mode of ['light','dark']){
    const {slate,accent}=palette[mode];assert.equal(slate.length,12);assert.equal(accent.length,12);
    for(const ink of [slate[10],slate[11],accent[10],accent[11]])for(const bg of slate.slice(0,4))assert.ok(p.contrast(ink,bg)>=4.5,`${color} ${mode} ${ink}/${bg}`);
    assert.ok(p.contrast(accent[8],'#ffffff')>=4.5,'Generated primary supports white text');
    assert.ok(p.contrast(accent[9],p.solidInk(accent[8]))>=4.5,'Generated hover keeps readable ink');
    assert.ok(p.contrast(accent[8],p.solidInk(accent[8]))>=4.5);
  }
}
const {panelTone}=require('../lib/launchpad-background');
assert.equal(panelTone(), 'mixed');
assert.equal(panelTone({data:Buffer.alloc(4)}), 'mixed');
assert.equal(panelTone({data:pixels('#ffffff')}), 'light');
assert.equal(panelTone({data:pixels('#000000')}), 'dark');
assert.equal(panelTone({data:pixels('#ff5000'),order:'bgra'}), 'dark');
assert.equal(panelTone({data:pixels('#ff5000'),order:'rgba'}), 'mixed');
const split=Buffer.concat([pixels('#000000'),pixels('#ffffff')]);assert.deepEqual(p.generatePalette(p.dominantColor(split)),p.generatePalette(p.dominantColor(split)));
assert.equal(panelTone({data:split}), 'mixed');
const css=require('node:fs').readFileSync(require.resolve('../src/theme.css'),'utf8');
const colors=name=>Array.from(css.matchAll(new RegExp('--'+name+': (#[a-f0-9]{6});','gi')),m=>m[1]);
for(const state of ['ok','wait','result','error']){
  const ink=colors('state-'+state), wash=colors('state-'+state+'-bg');
  assert.equal(ink.length,2);
  for(const [i,fg] of ink.entries()){
    assert.ok(p.contrast(fg,wash[i])>=4.5,state+' on tint');
    assert.ok(p.contrast(fg,colors('paper-sheet')[i])>=4.5,state+' on paper');
  }
}
const mostly=Buffer.concat([pixels('#00ff00'),pixels('#00ff00'),pixels('#ff0000')]);assert.equal(p.dominantColor(mostly),'#00ff00','Median cut preserves the dominant cluster');
assert.equal(p.dominantColor(Buffer.alloc(64*64*4)),'#18181b','Transparent sample has a usable fallback');
assert.equal(p.dominantColor(Buffer.from([0,0,255,255]),{order:'bgra'}),'#ff0000');
assert.equal(p.presetPalette('paper').light.slate[1],'#f6f2ea');assert.equal(p.presetPalette('paper').light.slate[11],'#2a251f');
assert.equal(p.presetPalette('ink').dark.slate[1],'#111113');assert.equal(p.presetPalette('midnight').dark.slate[1],'#0f1722');
assert.equal(p.presetPalette('mist').light.accent[8], '#2563eb');
assert.equal(p.presetPalette('xuan').light.accent[8], '#ad422d');
for(const name of p.PRESET_NAMES)for(const mode of ['light','dark']){
  const palette=p.presetPalette(name)[mode];
  assert.ok(p.contrast(palette.accent[9],p.solidInk(palette.accent[8]))>=4.5,name+' '+mode+' hover');
  assert.ok(p.contrast(palette.accent[10],palette.accent[2])>=4.5,name+' '+mode+' selected');
  for(const ink of [palette.slate[10],palette.slate[11],palette.accent[10],palette.accent[11]])for(const bg of palette.slate.slice(0,3))assert.ok(p.contrast(ink,bg)>=4.5,`${name}/${mode}/${ink}/${bg}`);
  assert.ok(p.contrast(palette.accent[8],p.solidInk(palette.accent[8]))>=4.5);
}
// Verify theme-preload's inline contrast comparison matches solidInk() on boundary colors (e.g. #008909)
for (const sample of ['#008909', '#cc4e00', '#29a383', '#00a2c7', '#18181b', '#f4f4f5']) {
  const lum = [0, 2, 4].map((i) => { const c = parseInt(sample.slice(1 + i, 3 + i), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const inlineInk = (1.05 / (lum + 0.05)) >= ((lum + 0.05) / 0.05) ? '#ffffff' : '#000000';
  assert.equal(inlineInk, p.solidInk(sample), `preload ink must match solidInk for ${sample}`);
}
console.log('PASS median cut, solid/saturated/monochrome wallpapers, 12-step palettes, contrast and preset anchors');
