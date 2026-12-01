const { app, BrowserWindow, ipcMain, screen } = require('electron');
const { autoUpdater } = require('electron-updater');
const { spawn } = require('child_process');
const path = require('path');
const ffmpeg = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
let ff = null;
let mainWin = null;

// Keep streaming smooth even if the Presenter window is covered or minimised
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

function createWindow() {
  const w = mainWin = new BrowserWindow({
    width: 1400, height: 850, backgroundColor: '#14161a', icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false }
  });
  w.setMenuBarVisibility(false);
  w.loadFile('presenter.html');
  w.on('closed', () => { mainWin = null; app.quit(); }); // closing Presenter closes Output/Stage too
  w.webContents.setWindowOpenHandler(() => ({
    action: 'allow',
    overrideBrowserWindowOptions: {
      icon: path.join(__dirname, 'build', 'icon.png'), autoHideMenuBar: true, backgroundColor: '#000',
      webPreferences: { backgroundThrottling: false }
    }
  }));
}

ipcMain.handle('screens', () => screen.getAllDisplays().map((d, i) => ({
  label: d.label || 'Screen ' + (i + 1), width: d.size.width, height: d.size.height,
  availLeft: d.workArea.x, availTop: d.workArea.y, availWidth: d.workArea.width, availHeight: d.workArea.height
})));

// Stop ffmpeg: close its input so it can finish, then force-kill if it hangs.
function stop() {
  if (!ff) return;
  const p = ff; ff = null;
  try { p.stdin.end(); } catch (e) {}
  setTimeout(() => { try { p.kill(); } catch (e) {} }, 3000);
}

function friendly(tail) {
  const bad = [...tail].reverse().find(l => /error|fail|refused|denied|invalid|timed out|reset|not found|unauthor|I\/O/i.test(l));
  return String(bad || tail[tail.length - 1] || '').slice(0, 140);
}

ipcMain.handle('stream:start', (e, key) => {
  stop();
  const send = (ch, ...a) => { try { if (!e.sender.isDestroyed()) e.sender.send(ch, ...a); } catch (_) {} };
  try {
    const p = ff = spawn(ffmpeg, ['-i', 'pipe:0', '-r', '30',
      '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2500k', '-maxrate', '2500k',
      '-bufsize', '5000k', '-g', '60', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
      '-f', 'flv', 'rtmps://live-api-s.facebook.com:443/rtmp/' + key]);
    const tail = []; let lastStat = 0;
    p.stderr.on('data', d => {
      for (const ln of d.toString().split(/\r|\n/).filter(Boolean)) {
        const m = ln.match(/bitrate=\s*([\d.]+)kbits\/s/);
        if (/^frame=/.test(ln) || m) {
          const now = Date.now();
          if (now - lastStat > 1000) {
            lastStat = now;
            const sp = ln.match(/speed=\s*([\d.]+)x/);
            send('stream:stat', { kbps: m ? Math.round(+m[1]) : 0, speed: sp ? +sp[1] : 0 });
          }
        } else {
          tail.push(ln.split(key).join('***')); if (tail.length > 8) tail.shift();
          process.stderr.write(ln + '\n');
        }
      }
    });
    p.stdin.on('error', () => {});
    // Only report ends of the CURRENT ffmpeg (a deliberate stop/restart stays silent)
    p.on('error', err => { if (ff === p) { ff = null; send('stream:end', -1, 'Could not run ffmpeg: ' + err.message); } });
    p.on('exit', code => { if (ff === p) { ff = null; send('stream:end', code, friendly(tail)); } });
    return true;
  } catch (err) { return false; }
});
ipcMain.on('stream:chunk', (e, buf) => {
  if (ff && ff.stdin.writable && ff.stdin.writableLength < 32 * 1024 * 1024) ff.stdin.write(Buffer.from(buf));
});
ipcMain.on('stream:stop', stop);

// ---------- Auto-update (from GitHub Releases) ----------
function sendUpdate(m) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('update:status', m);
}
function initUpdates() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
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
  if (ff) return false;
  autoUpdater.quitAndInstall(true, true);
  return true;
});

app.whenReady().then(() => {
  createWindow();
  initUpdates();
  setTimeout(checkUpdates, 5000);
});
app.on('before-quit', stop);
app.on('window-all-closed', () => { stop(); app.quit(); });
