'use strict';

// Offsets refer to the original text, before any shelf cleanup.
function postMarkdown(item,resolve){
  const {collectionPhotos:ids=[],collectionOffsets:offsets,collectionUrl}=item.meta;
  const body=item.text===collectionUrl?'':item.text||'';
  const positioned=Array.isArray(offsets)&&offsets.length===ids.length&&
    offsets.every((n,i)=>Number.isInteger(n)&&n>=0&&n<=body.length&&(!i||n>=offsets[i-1]));
  const blocks=[];
  let cursor=0;
  ids.forEach((id,i)=>{
    const at=positioned?offsets[i]:body.length;
    const part=body.slice(cursor,at).trim();
    if(part)blocks.push(part);
    const url=resolve(id);
    if(url)blocks.push('![帖子配图]('+url+')');
    cursor=at;
  });
  if(body.slice(cursor).trim())blocks.push(body.slice(cursor).trim());
  return blocks.join('\n\n');
}
module.exports={postMarkdown};
