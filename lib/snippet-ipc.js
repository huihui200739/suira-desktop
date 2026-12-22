'use strict';
const {cleanSnippet,expandSnippet}=require('./snippets-scripts');
const {FREE_AUTOMATION_LIMITS}=require('./license-service');

function registerSnippetIpc({windowIpc,store,snippetExpander,readClipboardText,writeClipboardText,isPro=()=>true}) {
  windowIpc.handle('snippets:list', () => store.data.snippets || []);
  windowIpc.handle('snippets:save', async (_event, payload) => {
    const cleaned = cleanSnippet(payload);
    if (!cleaned) return { ok: false, error: '请填写触发词与正文内容' };
    const list = store.data.snippets || [];
    const exists = list.some(s => s.id === cleaned.id);
    if (!exists && !isPro() && list.length >= FREE_AUTOMATION_LIMITS.snippets) {
      return {
        ok: false,
        proRequired: true,
        limit: FREE_AUTOMATION_LIMITS.snippets,
        error: `免费版最多保存 ${FREE_AUTOMATION_LIMITS.snippets} 条常用短语，解锁随序 Pro 可无限保存。`
      };
    }
    store.data.snippets = [cleaned, ...list.filter(s => s.id !== cleaned.id)].slice(0, 100);
    await store.save();
    snippetExpander.sync().catch(() => {});
    return { ok: true, snippet: cleaned, snippets: store.data.snippets };
  });
  windowIpc.handle('snippets:remove', async (_event, id) => {
    store.data.snippets = (store.data.snippets || []).filter(s => s.id !== id);
    await store.save();
    snippetExpander.sync().catch(() => {});
    return { ok: true, snippets: store.data.snippets };
  });
  windowIpc.handle('snippets:expand', async (_event, id) => {
    const item = (store.data.snippets || []).find(s => s.id === id);
    if (!item) return { ok: false, error: '短语不存在' };
    const clip = await readClipboardText().catch(() => '');
    const text = expandSnippet(item.body, { clipboard: clip });
    await writeClipboardText(text);
    return { ok: true, text };
  });
}
module.exports={registerSnippetIpc};
