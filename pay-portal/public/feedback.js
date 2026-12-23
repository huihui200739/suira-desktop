(() => {
  const form = document.getElementById('feedback-form');
  const { category, message, email, version } = form.elements;
  const submit = form.querySelector('button');
  const error = document.getElementById('feedback-error');
  let previous, id;

  function update() {
    const idea = category.value === 'idea';
    document.getElementById('message-label').textContent = idea ? '你的建议' : '问题描述';
    message.placeholder = idea ? '在哪个场景下，你希望随序能帮你做什么？'
      : '你在使用哪个功能？做了哪些操作，遇到了什么情况？';
    document.getElementById('count').textContent = message.value.length + ' / 2000';
    error.hidden = true;
  }
  form.addEventListener('input', update);
  window.addEventListener('pageshow', update);
  update();
  submit.disabled = false;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = { category:category.value, message:message.value.trim(), email:email.value.trim(), version:version.value.trim() };
    const fail = text => { error.textContent = text; error.hidden = false; };
    if (data.message.length < 5) return fail('请至少写 5 个字，方便我们了解情况。');
    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) return fail('请检查邮箱格式，或留空。');
    if (data.version && !/^v?\d{1,4}(\.\d{1,4}){1,3}(-[a-z0-9.]{1,12})?$/i.test(data.version)) return fail('请填写版本号，例如 0.2.104，或留空。');
    const key = JSON.stringify(data);
    if (previous !== key) { id = crypto.randomUUID(); previous = key; }
    error.hidden = true;
    for (const field of form.elements) field.disabled = true;
    submit.textContent = '提交中…';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('/api/feedback', { method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({id, ...data}), signal:controller.signal, credentials:'omit' });
      if (response.status === 429) return fail('提交太频繁，请稍等一分钟再试。');
      if (!response.ok) throw Error();
      const result = await response.json();
      if (!result.ok || result.id !== id) throw Error();
      document.getElementById('receipt').textContent = result.id;
      form.reset();
      form.hidden = true;
      const sent = document.getElementById('feedback-sent');
      sent.hidden = false;
      sent.focus();
    } catch {
      fail('没能确认送达。填写的内容还在，请稍后重试。');
    } finally {
      clearTimeout(timer);
      for (const field of form.elements) field.disabled = false;
      submit.textContent = '提交反馈';
    }
  });
})();
