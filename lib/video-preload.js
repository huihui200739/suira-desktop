'use strict';

const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('videoJob', {
  take: () => ipcRenderer.invoke('video:take'),
  update: result => ipcRenderer.invoke('video:update', result)
});
