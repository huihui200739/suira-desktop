'use strict';

/**
 * Probes local Ollama (11434) and LM Studio (1234) OpenAI-compatible endpoints.
 * 100% local loopback only; disables HTTP redirects and enforces strict schema + streaming size limits.
 */

const MAX_PROBE_BYTES = 512 * 1024;

const LOCAL_PROBES = [
  {
    id: 'ollama',
    label: 'Ollama（本地）',
    probeUrl: 'http://127.0.0.1:11434/api/tags',
    baseUrl: 'http://127.0.0.1:11434/v1',
    parse: (json) => {
      if (!json || typeof json !== 'object' || !Array.isArray(json.models)) return null;
      const models = [];
      for (const m of json.models) {
        if (!m || typeof m !== 'object' || typeof m.name !== 'string' || !m.name.trim()) return null;
        models.push(m.name.trim());
      }
      return models;
    }
  },
  {
    id: 'lmstudio',
    label: 'LM Studio（本地）',
    probeUrl: 'http://127.0.0.1:1234/v1/models',
    baseUrl: 'http://127.0.0.1:1234/v1',
    parse: (json) => {
      if (!json || typeof json !== 'object' || json.object !== 'list' || !Array.isArray(json.data)) return null;
      const models = [];
      for (const m of json.data) {
        if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id.trim()) return null;
        models.push(m.id.trim());
      }
      return models;
    }
  }
];

async function readBoundedText(res, maxBytes) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    throw new Error('non-streaming response body rejected');
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('response too large');
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function probeEndpoint(entry, fetchImpl, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (timer.unref) timer.unref();
  try {
    const res = await fetchImpl(entry.probeUrl, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal
    });
    if (!res || !res.ok || res.redirected) return null;
    const raw = await readBoundedText(res, MAX_PROBE_BYTES);
    const json = JSON.parse(raw);
    const models = entry.parse(json);
    if (models === null) return null;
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

module.exports = { detectLocalLlm, LOCAL_PROBES, MAX_PROBE_BYTES };
