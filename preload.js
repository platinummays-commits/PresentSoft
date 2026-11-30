const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('native', {
  screens: () => ipcRenderer.invoke('screens'),
  start: key => ipcRenderer.invoke('stream:start', key),
  chunk: buf => ipcRenderer.send('stream:chunk', buf),
  stop: () => ipcRenderer.send('stream:stop'),
  onEnd: f => ipcRenderer.on('stream:end', (_, code) => f(code))
});
