'use strict';

// Convert only missing titles and short excerpts. No database or filesystem access.
const { pinyinForms } = require('./search');
process.once('message', ({texts}) => {
  try {
    const result = texts.map(text => {
      // Keep uncommon code points (including 〇) in the full phrase. The
      // dictionary also recognizes characters outside our fast Han range.
      if (!/[0-9\s]/.test(text) || /[^\x00-\x7f\u3400-\u9fff]/.test(text)) return pinyinForms(text);
      const plain = text.toLowerCase();
      let full = '', initials = '';
      for (const part of text.match(/[0-9\s]+|[^0-9\s]+/g)) {
        if (/[\u3400-\u9fff]/.test(part)) {
          const forms = pinyinForms(part);
          full += forms.full;
          initials += forms.initials;
        } else {
          const literal = part.toLowerCase();
          full += literal;
          initials += literal;
        }
      }
      return {plain, full, initials};
    });
    process.send({result, peak:process.resourceUsage().maxRSS}, () => process.disconnect());
  } catch {
    process.send({error:'拼音检索未完成'}, () => process.disconnect());
  }
});
