'use strict';

/**
 * Zero-overhead-on-success network resilience helpers:
 *   - Transient-only retry with exponential backoff + jitter (408/429/5xx & transient socket errors)
 *   - Strict caller AbortSignal propagation (cancels immediately, never retries user aborts)
 *   - Lightweight per-key CircuitBreaker to avoid stalling UI against dead endpoints
 *   - Shared HTTP/HTTPS Keep-Alive agents for direct Node socket callers
 */

const http = require('node:http');
const https = require('node:https');

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_SOCKET_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET'
]);

function isTransientHttpStatus(status) {
  return TRANSIENT_STATUSES.has(Number(status));
}

function isTransientNetworkError(error) {
  if (!error) return false;
  if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return true;
  const code = String(error.code || error.cause?.code || '').toUpperCase();
  if (code && TRANSIENT_CODES.has(code)) return true;
  const msg = String(error.message || '').toLowerCase();
  if (/econnreset|etimedout|epipe|socket hang up|network error|fetch failed|timed out|timeout|eai_again/.test(msg)) {
    return true;
  }
  return false;
}

function parseRetryAfterMs(headerValue, maxDelayMs) {
  if (!headerValue) return null;
  const raw = String(headerValue).trim();
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxDelayMs, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxDelayMs, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

function computeBackoffMs(attempt, { baseDelayMs = 180, maxDelayMs = 2500, retryAfterHeader = null, random = Math.random } = {}) {
  const hinted = parseRetryAfterMs(retryAfterHeader, maxDelayMs);
  if (hinted !== null) return hinted;
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = 0.5 + 0.5 * Number(random());
  return Math.max(10, Math.round(exp * jitter));
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function createCircuitBreaker({ failureThreshold = 5, cooldownMs = 15000, now = () => Date.now() } = {}) {
  const entries = new Map();

  function getEntry(key) {
    let entry = entries.get(key);
    if (!entry) {
      entry = { failures: 0, openUntil: 0 };
      entries.set(key, entry);
    }
    return entry;
  }

  return {
    canRequest(key) {
      if (!key) return true;
      const entry = entries.get(key);
      if (!entry || entry.openUntil <= 0) return true;
      if (now() >= entry.openUntil) {
        // Half-open: allow one probe attempt.
        entry.openUntil = 0;
        entry.failures = Math.max(0, failureThreshold - 1);
        return true;
      }
      return false;
    },
    recordSuccess(key) {
      if (!key) return;
      entries.delete(key);
    },
    recordFailure(key) {
      if (!key) return;
      const entry = getEntry(key);
      entry.failures += 1;
      if (entry.failures >= failureThreshold) {
        entry.openUntil = now() + cooldownMs;
      }
    },
    state(key) {
      const entry = entries.get(key);
      if (!entry) return { status: 'closed', failures: 0, openUntil: 0 };
      if (entry.openUntil > now()) return { status: 'open', failures: entry.failures, openUntil: entry.openUntil };
      return { status: 'closed', failures: entry.failures, openUntil: 0 };
    },
    reset(key) {
      if (key) entries.delete(key);
      else entries.clear();
    }
  };
}

/**
 * Execute a fetch-compatible request with bounded transient retries and per-attempt timeout.
 * On the happy path (attempt 0 succeeds), executes a single fetch with zero extra delay.
 */
async function fetchWithRetry(fetchImpl, url, init = {}, options = {}) {
  const {
    maxRetries = 2,
    timeoutMs = 20000,
    baseDelayMs = 180,
    maxDelayMs = 2500,
    signal,
    circuitBreaker = null,
    circuitKey = '',
    shouldRetryStatus = isTransientHttpStatus,
    shouldRetryError = isTransientNetworkError,
    random = Math.random
  } = options;

  if (signal?.aborted) {
    throw Object.assign(new Error('Aborted'), { name: 'AbortError', userAborted: true });
  }
  if (circuitBreaker && circuitKey && !circuitBreaker.canRequest(circuitKey)) {
    throw Object.assign(new Error('Circuit open: endpoint temporarily cooling down'), { code: 'ERR_CIRCUIT_OPEN' });
  }

  const totalAttempts = Math.max(1, 1 + Math.max(0, Number(maxRetries) || 0));
  const deadlineMs = Date.now() + Math.max(500, Number(timeoutMs) || 20000);
  let lastError = null;
  let lastResponse = null;

  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError', userAborted: true });
    }
    const remaining = deadlineMs - Date.now();
    if (remaining <= 50 && attempt > 0) break;

    const perAttemptTimeout = Math.max(250, Math.min(remaining, timeoutMs));
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const onAbort = () => controller?.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = controller ? setTimeout(() => controller.abort(), perAttemptTimeout) : null;
    if (timer?.unref) timer.unref();

    try {
      const response = await fetchImpl(url, {
        ...init,
        signal: controller ? controller.signal : init.signal
      });
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);

      if (signal?.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError', userAborted: true });
      }

      if (response && response.ok) {
        circuitBreaker?.recordSuccess(circuitKey);
        return response;
      }

      lastResponse = response;
      const retryable = attempt < totalAttempts - 1 && response && shouldRetryStatus(response.status);
      if (!retryable) {
        if (response && shouldRetryStatus(response.status)) {
          circuitBreaker?.recordFailure(circuitKey);
        }
        return response;
      }

      const retryAfter = typeof response.headers?.get === 'function' ? response.headers.get('retry-after') : null;
      const delay = computeBackoffMs(attempt, { baseDelayMs, maxDelayMs, retryAfterHeader: retryAfter, random });
      if (Date.now() + delay >= deadlineMs) {
        circuitBreaker?.recordFailure(circuitKey);
        return response;
      }
      await sleepAbortable(delay, signal);
    } catch (error) {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);

      if (signal?.aborted || error?.userAborted) {
        throw Object.assign(error || new Error('Aborted'), { name: 'AbortError', userAborted: true });
      }

      lastError = error;
      const timedOut = Boolean(controller?.signal?.aborted) || error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
      const retryable = attempt < totalAttempts - 1 && (timedOut || shouldRetryError(error));
      if (!retryable) {
        circuitBreaker?.recordFailure(circuitKey);
        throw error;
      }

      const delay = computeBackoffMs(attempt, { baseDelayMs, maxDelayMs, random });
      if (Date.now() + delay >= deadlineMs) {
        circuitBreaker?.recordFailure(circuitKey);
        throw error;
      }
      await sleepAbortable(delay, signal);
    }
  }

  circuitBreaker?.recordFailure(circuitKey);
  if (lastResponse) return lastResponse;
  throw lastError || new Error('Request failed');
}

let cachedAgents = null;
function getKeepAliveAgents() {
  if (!cachedAgents) {
    cachedAgents = {
      httpAgent: new http.Agent({
        keepAlive: true,
        keepAliveMsecs: 15000,
        maxSockets: 16,
        maxFreeSockets: 6,
        timeout: 30000
      }),
      httpsAgent: new https.Agent({
        keepAlive: true,
        keepAliveMsecs: 15000,
        maxSockets: 16,
        maxFreeSockets: 6,
        timeout: 30000
      })
    };
  }
  return cachedAgents;
}

module.exports = {
  TRANSIENT_STATUSES,
  isTransientHttpStatus,
  isTransientNetworkError,
  computeBackoffMs,
  createCircuitBreaker,
  fetchWithRetry,
  getKeepAliveAgents
};
