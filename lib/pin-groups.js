'use strict';
const {cleanTaskSnapshot}=require('./task-snapshot');

function pinGroupMenu({store,pins,toggle,service,notify,changed}) {
  const act=fn=>async()=>{
    try {await fn();} catch {notify('钉图分组操作失败，请稍后重试','warn');}
  };
  const groups=store.data.tasks.filter(t=>!t.archived && t.snapshot?.pins?.length)
    .sort((a,b)=>b.updatedAt-a.updatedAt);
  const save=act(async()=>{
    const live=pins.getSnapshots();
    if(!live.length) return notify('请先钉住图片或文字','warn');
    const snapshot=cleanTaskSnapshot({pins:live,capturedAt:Date.now()});
    if(!snapshot || snapshot.pins.length!==live.length) return notify('每组最多 16 张，请检查钉图大小或数量','warn');
    const name='钉图组 '+new Date().toLocaleString('zh-CN',{hour12:false});
    const task=store.createTask(name);
    try {
      store.updateTask(task.id,{snapshot});
      await store.save();
    } catch(error){store.deleteTask(task.id);throw error;}
    changed();
    notify('已保存 '+live.length+' 张钉图，可在任务匣重命名','success');
  });
  return {label:'钉图管理',submenu:[
    {label:'显示或隐藏全部钉图',click:toggle},
    {label:'将当前钉图保存为一组',click:save},
    ...(groups.length?[{type:'separator'}]:[]),
    ...groups.map(task=>({label:task.title.replaceAll('&','&&')+' · '+task.snapshot.pins.length+' 张',submenu:[
      {label:'恢复这组钉图',click:act(async()=>{
        const result=await service.restoreContext(task.id,{openDoc:false,openReferences:false});
        if(!result.ok) return notify(result.error,'warn');
        const failed=result.skipped.length;
        notify('已恢复 '+result.restoredPins+' 张'+(failed?'，跳过 '+failed+' 张':''),failed?'warn':'success');
      })},
      {label:'收起这组钉图',click:act(async()=>{
        const current=store.getTask(task.id)?.snapshot?.pins || [];
        const n=pins.closeSnapshots(current.map(p=>p.pinId).filter(Boolean));
        notify('已收起 '+n+' 张钉图','success');
      })}
    ]}))
  ]};
}
module.exports={pinGroupMenu};
