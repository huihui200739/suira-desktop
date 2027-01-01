'use strict';

/**
 * 钉图窗口专用 preload。
 *
 * 只暴露钉图操作，主题桥接与其他窗口保持一致。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pinApi', {
  actions:{list:item=>ipcRenderer.invoke('actions:list',item),run:(item,actionId)=>ipcRenderer.invoke('actions:run',typeof item==='object'?{item,actionId}:{itemId:item,actionId})},
  getData: () => ipcRenderer.invoke('pin:data'),
  copy: () => ipcRenderer.invoke('pin:copy'),
  copyImageData: (dataUrl) => ipcRenderer.invoke('pin:copy-data', { dataUrl }),
  save: () => ipcRenderer.invoke('pin:save'),
  saveImageData: (dataUrl) => ipcRenderer.invoke('pin:save-data', { dataUrl }),
  readClipboardImage: () => ipcRenderer.invoke('pin:clipboard-image'),
  toggleTop: () => ipcRenderer.invoke('pin:top'),
  move: point => ipcRenderer.send('pin:move', point),
  startDrag: () => ipcRenderer.sendSync('pin:drag-start'),
  endDrag: () => ipcRenderer.sendSync('pin:drag-end'),
  onDragMoved: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('pin:drag-moved', handler);
    return () => ipcRenderer.removeListener('pin:drag-moved', handler);
  },
  onDragEnded: (callback) => {
    const handler = (_event, moved) => callback(Boolean(moved));
    ipcRenderer.on('pin:drag-ended', handler);
    return () => ipcRenderer.removeListener('pin:drag-ended', handler);
  },
  resize: (width, height) => ipcRenderer.send('pin:resize', { width, height }),
  setMenuSpace: open => ipcRenderer.send('pin:menu-space', Boolean(open)),
  setOpacity: (value) => ipcRenderer.send('pin:opacity', value),
  collapse: (collapsed) => ipcRenderer.send('pin:collapse', Boolean(collapsed)),
  setPassthrough: (enabled, options) => ipcRenderer.invoke('pin:passthrough', { enabled: Boolean(enabled), hoverUnlock: Boolean(options?.hoverUnlock) }),
  onPassthrough: (callback) => {
    const handler = (_event, value) => callback(Boolean(value));
    ipcRenderer.on('pin:passthrough-changed', handler);
    return () => ipcRenderer.removeListener('pin:passthrough-changed', handler);
  },
  onPassthroughHover: (callback) => {
    const handler = (_event, hovered) => callback(Boolean(hovered));
    ipcRenderer.on('pin:passthrough-hover', handler);
    return () => ipcRenderer.removeListener('pin:passthrough-hover', handler);
  },
  ocrRegion: (dataUrl, options) => ipcRenderer.invoke('pin:ocr', { dataUrl, noCopy: Boolean(options?.noCopy) }),
  translate: (text, target) => ipcRenderer.invoke('pin:translate', { text, target }),
  bounds: () => ipcRenderer.sendSync('pin:bounds'),
  close: () => ipcRenderer.send('pin:close')
});
