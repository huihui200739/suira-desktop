'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('suiraVoice', {
  ready: () => ipcRenderer.invoke('voice:ready'),
  status: () => ipcRenderer.invoke('voice:status'),
  onStop: callback => ipcRenderer.on('voice:stop', () => callback()),
  prime: pcm => ipcRenderer.invoke('voice:prime', { pcm }),
  transcribe: pcm => ipcRenderer.invoke('voice:transcribe', { pcm }),
  close: () => ipcRenderer.invoke('voice:close'),
  openSettings: () => ipcRenderer.invoke('voice:open-settings')
});
