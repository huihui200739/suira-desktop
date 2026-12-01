'use strict';

/**
 * Probes local Ollama (11434) and LM Studio (1234) OpenAI-compatible endpoints.
 * 100% local loopback only; never sends external requests.
 */

const LOCAL_PROBES = [
  {
    id: 'ollama',
    label: 'Ollama（本地）',
    probeUrl: 'http://127.0.0.1:11434/api/tags',
    baseUrl: 'http://127.0.0.1:11434/v1',
    extract: (json) => (Array.isArray(json?.models) ? json.models.map(m => String(m?.name || '')).filter(Boolean) : [])
  },
  {
    id: 'lmstudio',
    label: 'LM Studio（本地）',
    probeUrl: 'http://127.0.0.1:1234/v1/models',
    baseUrl: 'http://127.0.0.1:1234/v1',
    extract: (json) => (Array.isArray(json?.data) ? json.data.map(m => String(m?.id || '')).filter(Boolean) : [])
  }
];

async function probeEndpoint(entry, fetchImpl, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (timer.unref) timer.unref();
  try {
    const res = await fetchImpl(entry.probeUrl, { method: 'GET', signal: controller.signal });
    if (!res.ok) return null;
    const json = await res.json();
    const models = entry.extract(json);
    return {
      id: entry.id,
      label: entry.label,
      baseUrl: entry.baseUrl,
      models
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function detectLocalLlm({ fetchImpl = globalThis.fetch, timeoutMs = 2000 } = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, services: [], error: '当前环境不支持本地探测' };
  }
  const results = await Promise.all(LOCAL_PROBES.map(entry => probeEndpoint(entry, fetchImpl, timeoutMs)));
  const services = results.filter(Boolean);
  if (!services.length) {
    return {
      ok: false,
      services: [],
      error: '未检测到本地运行的 Ollama（11434）或 LM Studio（1234），请先启动服务后再试。'
    };
  }
  return {
    ok: true,
    services,
    recommended: services.find(s => s.models.length > 0) || services[0]
  };
}

module.exports = { detectLocalLlm, LOCAL_PROBES };
