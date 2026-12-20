const { contextBridge, ipcRenderer, webUtils } = require('electron');
contextBridge.exposeInMainWorld('native', {
  pathFor: f => webUtils.getPathForFile(f),
  backupWrite: (t, tag) => ipcRenderer.invoke('backup:write', t, tag),
  backupList: () => ipcRenderer.invoke('backup:list'),
  backupRead: n => ipcRenderer.invoke('backup:read', n),
  backupOpen: () => ipcRenderer.invoke('backup:open'),
  screens: () => ipcRenderer.invoke('screens'),
  missingFiles: p => ipcRenderer.invoke('files:missing', p),
  start: (key, dest) => ipcRenderer.invoke('stream:start', key, dest),
  chunk: buf => ipcRenderer.send('stream:chunk', buf),
  stop: () => ipcRenderer.send('stream:stop'),
  onEnd: f => ipcRenderer.on('stream:end', (_, code, err) => f(code, err)),
  onStat: f => ipcRenderer.on('stream:stat', (_, s) => f(s)),
  version: () => ipcRenderer.invoke('app:version'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  remoteStart: () => ipcRenderer.invoke('remote:start'),
  remoteStop: () => ipcRenderer.invoke('remote:stop'),
  remoteState: s => ipcRenderer.send('remote:state', s),
  onRemote: f => ipcRenderer.on('remote:cmd', (_, c) => f(c)),
  onUpdate: f => ipcRenderer.on('update:status', (_, m) => f(m))
});
