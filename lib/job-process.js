'use strict';
const { fork } = require('node:child_process');
const path = require('node:path');
const active = new Set();
const recent = [];
function startJob(filename, options = {}) {
  const started = Date.now();
  const child = fork(filename, [], {
    serialization:'advanced', windowsHide:true, silent:true, execArgv:[],
    env:{...process.env, ELECTRON_RUN_AS_NODE:'1'}
  });
  child.jobName=path.basename(filename);
  active.add(child);
  child.stdout.resume();
  child.stderr.resume();
  let peak = 0;
  const exited = new Promise(resolve => {
    child.once('close',code => {
      active.delete(child);
      recent.unshift({ job:path.basename(filename), duration:Date.now()-started, peak, code });
      recent.length=Math.min(10,recent.length);
      resolve(code);
    });
  });
  child.on('message',msg => { peak = Math.max(peak, msg.peak || 0); });
  child.postMessage = message => child.send({...message,models:options.workerData?.models});
  child.terminate = () => {
    if (child.exitCode===null && !child.signalCode && !child.killed) child.kill();
    return exited;
  };
  return child;
}
function stopJobs() { return Promise.all([...active].map(job=>job.terminate())); }
function metrics() { return {active:active.size,running:[...active].map(child=>child.jobName),recent:recent.slice()}; }
async function runJob(filename, payload, {signal,timeoutMs=120000}={}) {
  if (signal?.aborted) throw Error('任务已取消');
  const worker=startJob(filename);
  let timer, abort;
  try {
    return await new Promise((resolve,reject)=>{
      abort=()=>reject(Error('任务已取消'));
      signal?.addEventListener('abort',abort,{once:true});
      timer=setTimeout(()=>reject(Error('任务超时，请重试')),timeoutMs);
      worker.once('error',reject);
      worker.once('exit',()=>reject(Error('任务进程提前退出，请重试')));
      worker.once('message',msg=>{
        if (msg.error || msg.result == null) reject(Error(msg.error || '任务未返回结果'));
        else resolve(msg.result);
      });
      worker.postMessage(payload);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',abort);
    await worker.terminate();
  }
}
async function transcribeVoice({pcm,format,baseUrl,model,apiKey,signal}) {
  try {
    return await runJob(require.resolve('./voice-worker'),{pcm,format,baseUrl,model,apiKey},{signal,timeoutMs:610000});
  } catch (error) {
    return {ok:false,cancelled:!!signal?.aborted,error:error.message};
  } finally {
    if (pcm instanceof ArrayBuffer) new Uint8Array(pcm).fill(0);
    else if (ArrayBuffer.isView(pcm)) new Uint8Array(pcm.buffer,pcm.byteOffset,pcm.byteLength).fill(0);
  }
}
module.exports = { startJob, stopJobs, runJob, transcribeVoice, metrics };
