'use strict';

const crypto = require('node:crypto');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { SENSITIVE_FIELDS, encryptText } = require('./crypto-store');

if (!isMainThread && workerData?.suiraStoreWriter) {
  // Memoize ciphertexts per unchanged (key, aad, plaintext) without keeping plaintext in RAM.
  const salt = crypto.randomBytes(16);
  let lastKeyDigest = '';
  let fieldCache = new Map();
  const digest = (value) => crypto.createHmac('sha256', salt).update(value).digest('base64');

  const encryptCached = (key, value, aad, nextCache) => {
    const plainDigest = digest(value);
    const prev = fieldCache.get(aad);
    if (prev && prev.d === plainDigest) {
      nextCache.set(aad, prev);
      return prev.e;
    }
    const env = encryptText(key, value, aad);
    nextCache.set(aad, { d: plainDigest, e: env });
    return env;
  };

  const encryptRecord = (key, item, nextCache) => {
    if (!item) return item;
    const output = { ...item };
    for (const field of SENSITIVE_FIELDS) {
      const value = item[field];
      if (typeof value === 'string' && value) {
        output[field] = encryptCached(key, value, `${item.id}:${field}`, nextCache);
      }
    }
    output.encrypted = true;
    return output;
  };

  parentPort.on('message', ({ data, key: receivedKey }) => {
    const key = receivedKey && Buffer.from(receivedKey.buffer, receivedKey.byteOffset, receivedKey.byteLength);
    try {
      if (key) {
        const keyDigest = digest(key);
        if (keyDigest !== lastKeyDigest) {
          lastKeyDigest = keyDigest;
          fieldCache.clear();
        }
        const nextCache = new Map();
        data.items = data.items.map(item => encryptRecord(key, item, nextCache));
        data.notes = data.notes.map(note => encryptRecord(key, note, nextCache));
        data.tasks = data.tasks.map(task => ({
          ...task,
          title: task.title ? encryptCached(key, task.title, `${task.id}:title`, nextCache) : '',
          ...(task.snapshot
            ? { snapshot: encryptCached(key, JSON.stringify(task.snapshot), `${task.id}:snapshot`, nextCache) }
            : {})
        }));
        fieldCache = nextCache;
      } else if (fieldCache.size) {
        fieldCache.clear();
      }
      const bytes = new TextEncoder().encode(JSON.stringify(data));
      parentPort.postMessage({ bytes }, [bytes.buffer]);
    } catch (error) {
      parentPort.postMessage({ error: error.name });
    } finally {
      key?.fill(0);
    }
  });
} else {
  module.exports = function createStoreWriter() {
    let worker;
    let pending;
    let disposed = false;
    let idle;
    function releaseWhenIdle(instance) {
      instance.unref();
      // Keep the encryption cache across bursts, not for the entire tray session.
      idle = setTimeout(() => {
        if (pending || worker !== instance) return;
        worker = null;
        void instance.terminate();
      }, 1800);
      idle.unref();
    }
    function start() {
      const instance = new Worker(__filename, { workerData: { suiraStoreWriter: true } });
      const fail = error => {
        if (instance !== worker) return;
        worker = null;
        const active = pending;
        pending = null;
        active?.reject(error);
      };
      instance.on('error', fail);
      instance.on('exit', code => fail(new Error(`Data writer exited (${code})`)));
      instance.on('message', ({ bytes, error }) => {
        if (instance !== worker || !pending) return;
        const active = pending;
        pending = null;
        releaseWhenIdle(instance);
        if (error) active.reject(new Error(`Data serialization failed (${error})`));
        else active.resolve(bytes);
      });
      return instance;
    }
    const serialize = (data, key) => new Promise((resolve, reject) => {
      if (disposed) { reject(new Error('Data writer is closed')); return; }
      if (pending) { reject(new Error('Data writer is busy')); return; }
      clearTimeout(idle);
      worker ||= start();
      pending = { resolve, reject };
      worker.ref();
      try { worker.postMessage({ data, key }); }
      catch (error) { pending = null; releaseWhenIdle(worker); reject(error); }
    });
    serialize.dispose = async () => {
      if (pending) throw new Error('Cannot close the data writer during serialization');
      disposed = true;
      clearTimeout(idle);
      const instance = worker;
      worker = null;
      await instance?.terminate();
    };
    return serialize;
  };
}
