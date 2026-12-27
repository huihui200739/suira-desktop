'use strict';

// Convert only missing titles and short excerpts. No database or filesystem access.
const { pinyinForms } = require('./search');
process.once('message', ({texts}) => {
  try {
    const result = texts.map(pinyinForms);
    process.send({result, peak:process.resourceUsage().maxRSS}, () => process.disconnect());
  } catch {
    process.send({error:'拼音检索未完成'}, () => process.disconnect());
  }
});
