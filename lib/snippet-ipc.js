'use strict';
const {cleanSnippet,expandSnippet}=require('./snippets-scripts');

function registerSnippetIpc({windowIpc,store,proTrialBlock,snippetExpander,readClipboardText,writeClipboardText}) {
  windowIpc.handle('snippets:list', () => store.data.snippets || []);
  windowIpc.handle('snippets:save', async (_event, payload) => {
    const cleaned = cleanSnippet(payload);
    if (!cleaned) return { ok: false, error: '请填写触发词与正文内容' };
    const blocked = await proTrialBlock('snippets-snap', _event.sender);
    if (blocked) return blocked;
    const list = store.data.snippets || [];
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
    const blocked = await proTrialBlock('snippets-snap', _event.sender);
    if (blocked) return blocked;
    const clip = await readClipboardText().catch(() => '');
    const text = expandSnippet(item.body, { clipboard: clip });
    await writeClipboardText(text);
    return { ok: true, text };
  });
}
module.exports={registerSnippetIpc};
