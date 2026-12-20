const { app, BrowserWindow, ipcMain, screen, protocol, net, systemPreferences, shell } = require('electron');
const { pathToFileURL } = require('url');
const media = require('./media');
const { autoUpdater } = require('electron-updater');
const { spawn } = require('child_process');
const path = require('path');
const remote = require('./remote');
const ffmpeg = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
let ff = null;
let mainWin = null;

// Keep streaming smooth even if the Presenter window is covered or minimised
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// private address for local video backgrounds (must be registered before the app is ready)
protocol.registerSchemesAsPrivileged([{ scheme: 'pmedia', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

function createWindow() {
  const w = mainWin = new BrowserWindow({
    width: 1400, height: 850, backgroundColor: '#14161a', icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' }
  });
  w.setMenuBarVisibility(false);
  w.loadFile('presenter.html');
  w.on('closed', () => { mainWin = null; app.quit(); }); // closing Presenter closes Output/Stage too
  w.webContents.setWindowOpenHandler(() => ({
    action: 'allow',
    overrideBrowserWindowOptions: {
      icon: path.join(__dirname, 'build', 'icon.png'), autoHideMenuBar: true, backgroundColor: '#000',
      webPreferences: { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' }
    }
  }));
}

// which of these video files no longer exist (used for the missing-video warning)
ipcMain.handle('files:missing', (e, paths) => {
  if (!Array.isArray(paths)) return [];
  return paths.slice(0, 200).filter(p => typeof p === 'string' && path.isAbsolute(p) && media.OK.has(path.extname(p).toLowerCase()) && !require('fs').existsSync(p));
});

// ---- backups: plain JSON files in Documents/Presenter Backups (slides, saved styles, library)
const fsx = require('fs'), crypto = require('crypto');
const backupDir = () => path.join(app.getPath('documents'), 'Presenter Backups');
const BK = /^presenter-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(-[a-z]+)?\.json$/;
const listBackups = () => { try { return fsx.readdirSync(backupDir()).filter(n => BK.test(n)).sort().reverse(); } catch (e) { return []; } };
ipcMain.handle('backup:write', (e, text, tag) => {
  try {
    if (typeof text !== 'string' || text.length > 200e6) return { ok: false, error: 'bad data' };
    const dir = backupDir(); fsx.mkdirSync(dir, { recursive: true });
    const hash = s => crypto.createHash('sha1').update(s).digest('hex');
    const last = listBackups()[0];
    if (last && tag !== 'manual') { try { if (hash(fsx.readFileSync(path.join(dir, last), 'utf8')) === hash(text)) return { ok: true, name: last, same: true }; } catch (x) {} }
    const d = new Date(), z = n => String(n).padStart(2, '0');
    const name = 'presenter-' + d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()) + '_' + z(d.getHours()) + '-' + z(d.getMinutes()) + '-' + z(d.getSeconds()) + (/^[a-z]{1,10}$/.test(tag || '') ? '-' + tag : '') + '.json';
    fsx.writeFileSync(path.join(dir, name), text);
    listBackups().slice(40).forEach(n => { try { fsx.unlinkSync(path.join(dir, n)); } catch (x) {} });   // keep the newest 40
    return { ok: true, name };
  } catch (err) { return { ok: false, error: String(err.message || err) }; }
});
ipcMain.handle('backup:list', () => listBackups());
ipcMain.handle('backup:read', (e, name) => { if (!BK.test(String(name))) return null; try { return fsx.readFileSync(path.join(backupDir(), name), 'utf8'); } catch (x) { return null; } });
ipcMain.handle('backup:open', () => { fsx.mkdirSync(backupDir(), { recursive: true }); return shell.openPath(backupDir()); });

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

// ffmpeg prints a lot of harmless info about its input and encoder; keep that out of the error text
const NOISE = /^\s*(Stream #|Input #|Output #|Stream mapping|Metadata|encoder|Duration|Side data|major_brand|minor_version|compatible_brands|handler_name|vendor_id|Press \[|Last message repeated)|^\[(libx264|aac|vost|out#)[^\]]*\]\s*(using|profile|frame|kb\/s|consecutive|coded|i16|i4|mb |ref |PSNR|SSIM|final|encoded|264 - core|Weighted)/i;
function friendly(tail) {
  const bad = [...tail].reverse().find(l => /error|fail|refused|denied|invalid|timed out|reset|not found|unauthor|I\/O/i.test(l));
  return String(bad || tail[tail.length - 1] || '').slice(0, 140);
}

// where the stream goes: Facebook (default), YouTube, or any RTMP/RTMPS address
function rtmpTarget(key, dest) {
  const kind = dest && dest.kind;
  key = String(key || '').trim();
  if (kind === 'youtube') return key ? 'rtmps://a.rtmps.youtube.com:443/live2/' + key : null;
  if (kind === 'custom') {
    const u = String((dest && dest.url) || '').trim();
    if (!/^rtmps?:\/\/[^\s]+$/i.test(u)) return null;
    return key ? u.replace(/\/+$/, '') + '/' + key : u;
  }
  return key ? (process.env.PRESENTER_RTMP_BASE || 'rtmps://live-api-s.facebook.com:443/rtmp/') + key : null; // env override is for testing only
}
ipcMain.handle('stream:start', (e, key, dest) => {
  stop();
  const target = rtmpTarget(key, dest);
  if (!target) return false;
  const secrets = [String(key || '').trim(), target].filter(Boolean);
  const redact = ln => secrets.reduce((s, x) => s.split(x).join('***'), ln);
  const send = (ch, ...a) => { try { if (!e.sender.isDestroyed()) e.sender.send(ch, ...a); } catch (_) {} };
  try {
    const p = ff = spawn(ffmpeg, ['-i', 'pipe:0', '-r', '30',
      '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2500k', '-maxrate', '2500k',
      '-bufsize', '5000k', '-g', '60', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
      '-f', 'flv', target]);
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
          if (!NOISE.test(ln)) { tail.push(redact(ln)); if (tail.length > 8) tail.shift(); }
          process.stderr.write(redact(ln) + '\n');
        }
      }
    });
    p.stdin.on('error', () => {});
    // Only report ends of the CURRENT ffmpeg (a deliberate stop/restart stays silent)
    p.on('error', err => { if (ff === p) { ff = null; send('stream:end', -1, 'Could not run ffmpeg: ' + err.message); } });
    p.on('exit', (code, sig) => { if (ff === p) { ff = null; send('stream:end', code, friendly(tail) || (sig ? 'ffmpeg stopped unexpectedly (' + sig + ')' : 'ffmpeg exited with code ' + code)); } });
    return true;
  } catch (err) { return false; }
});
ipcMain.on('stream:chunk', (e, buf) => {
  if (ff && ff.stdin.writable && ff.stdin.writableLength < 32 * 1024 * 1024) ff.stdin.write(Buffer.from(buf));
});
ipcMain.on('stream:stop', stop);

// ---------- Phone / tablet remote ----------
ipcMain.handle('remote:start', async () => remote.start(cmd => {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('remote:cmd', cmd);
}, { dir: app.getPath('userData') }));
ipcMain.handle('remote:stop', () => { remote.stop(); return true; });
ipcMain.on('remote:state', (e, s) => remote.setState(s));

// ---------- Auto-update (from GitHub Releases) ----------
function sendUpdate(m) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('update:status', m);
}
function initUpdates() {
  // Unsigned Mac apps cannot install updates themselves, so on a Mac we only tell the person a new version exists.
  const mac = process.platform === 'darwin';
  autoUpdater.autoDownload = !mac;
  autoUpdater.autoInstallOnAppQuit = !mac;
  autoUpdater.on('update-available', i => sendUpdate({ state: mac ? 'manual' : 'available', version: i.version }));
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
  protocol.handle('pmedia', media.makeHandler((u, i) => net.fetch(u, i), p => pathToFileURL(p).toString()));
  // macOS only shows the microphone prompt if the app asks for it
  if (process.platform === 'darwin') { try { systemPreferences.askForMediaAccess('microphone'); } catch (e) {} }
  createWindow();
  initUpdates();
  setTimeout(checkUpdates, 5000);
});
app.on('before-quit', () => { stop(); remote.stop(); });
app.on('window-all-closed', () => { stop(); app.quit(); });
