'use strict';
// Local documents share the existing encrypted content store and retention rules.
const TYPES = new Set(['calendar','markdown']);
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return false;
  const date = new Date(value+'T12:00:00');
  return !Number.isNaN(+date) && date.getFullYear() === +value.slice(0,4) && date.getMonth()+1 === +value.slice(5,7) && date.getDate() === +value.slice(8,10);
}
function createWorkspace(store) {
  const list = type => store.data.items.filter(item=>item.meta?.workspace===type).sort((a,b)=>b.updatedAt-a.updatedAt);
  function save(type, payload={}) {
    if (!TYPES.has(type)) throw Error('未知的工作台类型');
    const previous=payload.id ? store.getItem(String(payload.id)) : null;
    if (payload.id && previous?.meta?.workspace!==type) throw Error('内容不存在或类型不符');
    if (!previous && list(type).length>=1000) throw Error('已达到 1000 条上限，请先整理旧内容');
    const title=String(payload.title||'').trim().slice(0,120);
    if (!title) throw Error('请填写标题');
    const text=String(payload.text||'');
    if(text.length>200000) throw Error('正文不能超过 20 万字符');
    const meta={workspace:type};
    if (type === 'markdown' && previous?.meta?.sourceNoteIds) meta.sourceNoteIds = previous.meta.sourceNoteIds;
    if (type === 'markdown' && previous?.meta?.recentHidden) meta.recentHidden = true;
    if (type === 'markdown' && Number.isFinite(previous?.meta?.openedAt)) meta.openedAt = previous.meta.openedAt;
    if(type==='markdown' && previous?.meta?.externalPath) {
      for(const key of ['externalPath','externalHash','externalTextHash']) meta[key]=previous.meta[key];
      // If renderer edited a stale snapshot before an external refresh finished,
      // keep the renderer's base hash so explicit Ctrl+S detects the disk conflict.
      if(typeof payload.baseExternalHash==='string' && payload.baseExternalHash && payload.baseExternalHash!==previous.meta.externalHash) {
        meta.externalHash=payload.baseExternalHash;
      }
    }
    if(type==='calendar') {
      if(!validDate(payload.date)) throw Error('请选择有效日期');
      if(payload.time&&!/^([01]\d|2[0-3]):[0-5]\d$/.test(payload.time)) throw Error('时间格式应为 HH:mm');
      const rawCat = payload.category ?? previous?.meta?.category;
      const category = ['work', 'personal', 'study'].includes(rawCat) ? rawCat : 'work';
      const rawPri = payload.priority ?? previous?.meta?.priority;
      const sourceSubId = String(payload.sourceSubId || previous?.meta?.sourceSubId || '').trim().slice(0, 80);
      const { normalizeIcsUidKey } = require('./calendar-sync');
      const icsUid = normalizeIcsUidKey(payload.icsUid || previous?.meta?.icsUid || '');
      Object.assign(meta, { date: payload.date, time: payload.time || '', done: Boolean(payload.done), category, priority: rawPri === 'high' ? 'high' : 'normal', location: String(payload.location || '').trim().slice(0, 200), ...(sourceSubId ? { sourceSubId } : {}), ...(icsUid ? { icsUid } : {}) });
    }
    return store.addItem({...previous,kind:'text',title,text,pinned:true,source:{type:'user',acquisitionMethod:type,confidence:'certain'},meta});
  }
  function remove(type,id) {
    if(!TYPES.has(type)||store.getItem(id)?.meta?.workspace!==type) throw Error('内容不存在');
    return store.removeItem(id);
  }
  return {list,save,remove};
}
function extractEventMeetingUrl(entry) {
  const location = entry?.meta?.location ?? entry?.location ?? '';
  const text = entry?.text ?? '';
  const source = `${location}\n${text}`;
  const match = source.match(/https:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/i);
  if (!match) return '';
  return match[0].replace(/[.,;:!?()[\]]+$/, '');
}
module.exports={createWorkspace,validDate,extractEventMeetingUrl};
