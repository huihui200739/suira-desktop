'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');

function registerBatch({handle,isPro,store,dialog,shell,ocr,windowFor}) {
  let running=false;
  handle('clipboard-bar:batch',async(event,payload)=>{
    if (!isPro()) return {ok:false,error:'批量识别与图片处理需要 Pro'};
    const win=windowFor(event);
    if (!win || running) return {ok:false,error:'请稍后再试'};
    const {ids,mode,mark}=payload || {};
    if (!['ocr','jpeg','png','watermark'].includes(mode) || !Array.isArray(ids) || !ids.length || ids.length>120 ||
        ids.some(id=>typeof id!=='string') || (mode==='watermark' &&
        (typeof mark!=='string'||!mark.trim()||mark.length>48))) return {ok:false,error:'请检查所选图片和水印'};
    const items=[...new Set(ids)].map(id=>store.getItem(id));
    if (items.some(item=>item?.kind!=='image'||!item.filePath||!path.isAbsolute(item.filePath))) {
      return {ok:false,error:'部分图片已失效，请重新选择'};
    }
    running=true;
    try {
      const dest=await dialog.showOpenDialog(win,{title:'选择批量导出位置',properties:['openDirectory','createDirectory']});
      if (dest.canceled || !dest.filePaths.length) return {canceled:true};
      const dir=await fs.mkdtemp(path.join(dest.filePaths[0],'Suira-'));
      const sharp=require('sharp');
      let count=0;
      const lines=[];
      for (const [index,item] of items.entries()) {
        const key=String(index+1).padStart(3,'0');
        try {
          const image=sharp(item.filePath,{limitInputPixels:40000000}).rotate();
          if (mode==='ocr') {
            const result=await ocr.recognizeBuffer(await image.png().toBuffer(),store.getSettings().ocrLangs || 'chi_sim+eng');
            if (!result?.text?.trim()) throw Error();
            lines.push(key+'　'+result.text.trim());
          } else if (mode==='jpeg') {
            await image.flatten({background:'white'}).jpeg({quality:80}).toFile(path.join(dir,key+'.jpg'));
          } else {
            if (mode==='watermark') {
              const escaped=mark.trim().replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
              const {width,height}=await image.metadata();
              const size=Math.max(1,Math.min(width,height));
              const w=Math.min(size,Math.max(80,Math.round(size*.48))), h=Math.min(size,Math.max(18,Math.round(w/6)));
              const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'">'+
                '<rect width="100%" height="100%" fill="black" opacity=".38"/>'+
                '<text x="50%" y="69%" text-anchor="middle" font-family="Microsoft YaHei" fill="white" font-size="'+
                Math.min(h*.56,w/(mark.length+1))+'">'+escaped+'</text></svg>';
              image.composite([{input:Buffer.from(svg),gravity:'southeast'}]);
            }
            await image.png({compressionLevel:9}).toFile(path.join(dir,key+'.png'));
          }
          count++;
        } catch { if (mode==='ocr') lines.push(key+'　未识别到文字或读取失败'); }
      }
      if (mode==='ocr') await fs.writeFile(path.join(dir,'识别结果.txt'),'\uFEFF'+lines.join('\r\n\r\n'),{flag:'wx'});
      await shell.openPath(dir);
      return {ok:true,count,failed:items.length-count};
    } catch { return {ok:false,error:'导出未完成，请检查目录和磁盘空间'}; }
    finally {running=false;}
  });
}
module.exports={registerBatch};
