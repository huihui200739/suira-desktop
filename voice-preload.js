'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// No file access or model privileges here. Only the three startup booleans
// needed to begin microphone capture before the page and its styles load.
const flags = process.argv.find(arg=>/^--suira-voice=[01]{3}$/.test(arg))?.slice(-3);
contextBridge.exposeInMainWorld('suiraVoice', {
  ready: () => ipcRenderer.invoke('voice:ready'),
  status: () => ipcRenderer.invoke('voice:status'),
  initial: flags ? {configured:flags[0]==='1',soft:flags[1]==='1',toggle:flags[2]==='1'} : null,
  onStop: callback => ipcRenderer.on('voice:stop', () => callback()),
  prime: (pcm, tail=false) => ipcRenderer.invoke('voice:prime', { pcm, tail }),
  transcribe: pcm => ipcRenderer.invoke('voice:transcribe', { pcm }),
  close: () => ipcRenderer.invoke('voice:close'),
  openSettings: () => ipcRenderer.invoke('voice:open-settings')
});
