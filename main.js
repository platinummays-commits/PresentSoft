const { app, BrowserWindow, ipcMain, screen } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const ffmpeg = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
let ff = null;

function createWindow() {
  const w = new BrowserWindow({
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

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { stop(); app.quit(); });
