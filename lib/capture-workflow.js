'use strict';
function createCaptureWorkflow({store,actions,broadcast,report,isPro=()=>true}) {
  const pending=new Set();
  let queue=Promise.resolve(),last='尚未执行',stopped=false;
  function enqueue(id,{attached=false}={}) {
    const mode=store.getSettings().captureWorkflow;
    if (stopped || !isPro() || !['archive','translate'].includes(mode) || pending.has(id)) return queue;
    if (pending.size>=8) { last='队列已满，截图已保留'; return queue; }
    pending.add(id);
    queue=queue.then(async()=>{
      let current=id;
      const steps=['ocr.local','text.merge-lines','text.clean'];
      if (mode==='translate') steps.push('text.translate');
      if(!attached) steps.push('output.shelf');
      for (const action of steps) {
        if (stopped || store.getSettings().captureWorkflow!==mode || !store.getItem(id)) {
          last='已停止';
          return;
        }
        last='正在处理 · '+action;
        const result=await actions.execute(current,action,{autoCollect:action==='output.shelf'});
        if (!result.ok || (action!=='output.shelf' && !result.output?.id)) throw Error(action);
        current=result.output?.id || current;
      }
      last=attached?'已整理截图文字':'已整理至临时收集';
      broadcast('tasks:changed',{});
      broadcast('content:changed',{itemId:current});
    }).catch(error=>{
      last='处理失败，原截图已保留';
      report(error);
      broadcast('app:toast',{type:'error',message:last});
    }).finally(()=>pending.delete(id));
    return queue;
  }
  return {enqueue,status:()=>({pending:pending.size,last}),stop:()=>{stopped=true;}};
}
module.exports={createCaptureWorkflow};
