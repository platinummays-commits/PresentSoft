const { contextBridge, ipcRenderer, webUtils } = require('electron');
let store = {};
try { store = ipcRenderer.sendSync('store:load') || {}; } catch (e) {}
const dirty = {};
contextBridge.exposeInMainWorld('native', {
  storeGet: k => store[k],
  storeSet: (k, v) => { store[k] = v; dirty[k] = true; return ipcRenderer.invoke('store:set', k, v).then(r => { if (r && r.ok && store[k] === v) delete dirty[k]; return r; }); },
  storeFlush: () => { for (const k of Object.keys(dirty)) { try { const r = ipcRenderer.sendSync('store:setSync', k, store[k]); if (r && r.ok) delete dirty[k]; } catch (e) {} } },
  pathFor: f => webUtils.getPathForFile(f),
  screens: () => ipcRenderer.invoke('screens'),
  relinkFiles: (m, d) => ipcRenderer.invoke('files:relink', m, d),
  backupSave: d => ipcRenderer.invoke('backup:save', d),
  backupList: () => ipcRenderer.invoke('backup:list'),
  backupRead: n => ipcRenderer.invoke('backup:read', n),
  backupOpen: () => ipcRenderer.invoke('backup:open'),
  importMedia: s => ipcRenderer.invoke('media:import', s),
  logAppend: l => ipcRenderer.send('log:append', l),
  logOpen: () => ipcRenderer.invoke('log:open'),
  missingFiles: p => ipcRenderer.invoke('files:missing', p),
  start: key => ipcRenderer.invoke('stream:start', key),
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
