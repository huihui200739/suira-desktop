'use strict';

async function render({filePath, maxSize, png, width, height, prefs}) {
  const sharp = require('sharp');
  sharp.cache(false);
  if (filePath) {
    return sharp(filePath,{limitInputPixels:100000000}).rotate()
      .resize(maxSize,maxSize,{fit:'inside',withoutEnlargement:true}).png().toBuffer();
  }
  return require('./long-mark')(png,width,height,prefs);
}

process.once('disconnect',()=>process.exit());
process.once('message',async payload=>{
  let reply;
  try { reply = {result:await render(payload)}; }
  catch { reply = {error:payload.filePath?'缩略图生成失败':'长图水印生成失败，请检查文字与选区大小'}; }
  if (process.connected) process.send(reply,()=>process.disconnect());
});
