'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('toastApi', {
  onShow: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('toast:show', handler);
    return () => ipcRenderer.removeListener('toast:show', handler);
  },
  trigger: (id, actionId) => ipcRenderer.invoke('toast:action', { id, actionId }),
  dismiss: (id) => ipcRenderer.send('toast:dismiss', { id }),
  startDrag: (id) => ipcRenderer.send('toast:drag', { id }),
  setHover: (id, hovering) => ipcRenderer.send('toast:hover', { id, hovering: Boolean(hovering) })
});
