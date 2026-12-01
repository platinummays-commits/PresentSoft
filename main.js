const { app, BrowserWindow, ipcMain, screen } = require('electron');
const { autoUpdater } = require('electron-updater');
const { spawn } = require('child_process');
const path = require('path');
const ffmpeg = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
let ff = null;
let mainWin = null;

function createWindow() {
  const w = mainWin = new BrowserWindow({
    width: 1400, height: 850, backgroundColor: '#14161a', icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js') }
  });
  w.setMenuBarVisibility(false);
  w.loadFile('presenter.html');
  // Output / Stage windows are opened by the page with window.open (position + size honoured)
  w.webContents.setWindowOpenHandler(() => ({
    action: 'allow',
    overrideBrowserWindowOptions: { icon: path.join(__dirname, 'build', 'icon.png'), autoHideMenuBar: true, backgroundColor: '#000' }
  }));
}

ipcMain.handle('screens', () => screen.getAllDisplays().map((d, i) => ({
  label: d.label || 'Screen ' + (i + 1), width: d.size.width, height: d.size.height,
  availLeft: d.workArea.x, availTop: d.workArea.y, availWidth: d.workArea.width, availHeight: d.workArea.height
})));

function stop() { if (ff) { try { ff.stdin.end(); } catch (e) {} ff = null; } }

ipcMain.handle('stream:start', (e, key) => {
  stop();
  try {
    const p = ff = spawn(ffmpeg, ['-i', 'pipe:0',
      '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2500k', '-maxrate', '2500k',
      '-bufsize', '5000k', '-g', '60', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
      '-f', 'flv', 'rtmps://live-api-s.facebook.com:443/rtmp/' + key]);
    p.stderr.on('data', d => process.stderr.write(d));
    p.stdin.on('error', () => {});
    p.on('exit', code => { if (ff === p) ff = null; e.sender.send('stream:end', code); });
    return true;
  } catch (err) { return false; }
});
ipcMain.on('stream:chunk', (e, buf) => { if (ff) ff.stdin.write(Buffer.from(buf)); });
ipcMain.on('stream:stop', stop);

// ---------- Auto-update (from GitHub Releases) ----------
// Checks on startup (and on demand), downloads in the background, never restarts by itself.
// It never checks or restarts while a stream is running.
function sendUpdate(m) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('update:status', m);
}
function initUpdates() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true; // installs when you close the app normally
  autoUpdater.on('update-available', i => sendUpdate({ state: 'available', version: i.version }));
  autoUpdater.on('update-not-available', () => sendUpdate({ state: 'none' }));
  autoUpdater.on('download-progress', p => sendUpdate({ state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', i => sendUpdate({ state: 'ready', version: i.version }));
  autoUpdater.on('error', e => { console.error('Update error:', e && e.message); sendUpdate({ state: 'error', message: String((e && e.message) || e).split('\n')[0].slice(0, 140) }); });
}
function checkUpdates() {
  if (!app.isPackaged) return sendUpdate({ state: 'dev' });
  if (ff) return sendUpdate({ state: 'busy' });
  autoUpdater.checkForUpdates().catch(() => {});
}
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('update:check', () => { checkUpdates(); });
ipcMain.handle('update:install', () => {
  if (ff) return false;                // never restart mid-stream
  autoUpdater.quitAndInstall(true, true);
  return true;
});

app.whenReady().then(() => {
  createWindow();
  initUpdates();
  setTimeout(checkUpdates, 5000);
});
app.on('window-all-closed', () => { stop(); app.quit(); });
