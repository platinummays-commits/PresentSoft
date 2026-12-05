const { app, BrowserWindow, ipcMain, screen, protocol, net, systemPreferences, shell } = require('electron');
const { pathToFileURL } = require('url');
const media = require('./media');
const { relink } = require('./relink');
const { autoUpdater } = require('electron-updater');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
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

// which of these video files no longer exist (used for the missing-video warning)
ipcMain.handle('files:missing', (e, paths) => {
  if (!Array.isArray(paths)) return [];
  return paths.slice(0, 200).filter(p => typeof p === 'string' && path.isAbsolute(p) && media.OK.has(path.extname(p).toLowerCase()) && !require('fs').existsSync(p));
});

// look for moved video files by name (only a single clear match is returned)
ipcMain.handle('files:relink', async (e, missing, dirs) => {
  const hints = [];
  for (const n of ['videos', 'downloads', 'desktop', 'documents']) { try { hints.push(app.getPath(n)); } catch (_) {} }
  (Array.isArray(dirs) ? dirs : []).slice(0, 50).forEach(d => { if (typeof d === 'string') hints.unshift(d); });
  try { return await relink(missing, hints); } catch (_) { return {}; }
});

// ---------- Automatic backups of slides, library and templates ----------
const KEEP_BACKUPS = 40;
let lastBackupHash = '';
function backupDir() { return path.join(app.getPath('userData'), 'backups'); }
ipcMain.handle('backup:save', (e, data) => {
  try {
    if (!data || typeof data !== 'object') return { ok: false };
    const keys = ['pres', 'lib', 'tpls', 'pvtr'];
    const out = { app: 'Presenter', saved: new Date().toISOString() };
    for (const k of keys) if (typeof data[k] === 'string' && data[k].length < 60e6) out[k] = data[k];
    if (!out.pres && !out.lib) return { ok: false };
    const body = JSON.stringify(out);
    const h = crypto.createHash('sha1').update(JSON.stringify({ ...out, saved: '' })).digest('hex');
    if (h === lastBackupHash) return { ok: true, same: true };
    const dir = backupDir(); fs.mkdirSync(dir, { recursive: true });
    const d = new Date(), p2 = n => String(n).padStart(2, '0');
    const name = `presenter-backup-${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.json`;
    fs.writeFileSync(path.join(dir, name), body);
    lastBackupHash = h;
    const all = fs.readdirSync(dir).filter(f => /^presenter-backup-.*\.json$/.test(f)).sort();
    all.slice(0, Math.max(0, all.length - KEEP_BACKUPS)).forEach(f => { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} });
    return { ok: true, name };
  } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 120) }; }
});
ipcMain.handle('backup:list', () => {
  try {
    const dir = backupDir();
    return fs.readdirSync(dir).filter(f => /^presenter-backup-[\d-]+\.json$/.test(f)).sort().reverse().slice(0, KEEP_BACKUPS)
      .map(f => { const s = fs.statSync(path.join(dir, f)); return { name: f, time: s.mtimeMs, size: s.size }; });
  } catch (_) { return []; }
});
ipcMain.handle('backup:read', (e, name) => {
  try { if (typeof name !== 'string' || !/^presenter-backup-[\d-]+\.json$/.test(name)) return null; return fs.readFileSync(path.join(backupDir(), name), 'utf8'); } catch (_) { return null; }
});
ipcMain.handle('backup:open', async () => { try { fs.mkdirSync(backupDir(), { recursive: true }); await shell.openPath(backupDir()); return true; } catch (_) { return false; } });

// copy a chosen video into Presenter's own folder so it cannot go missing when files are moved
ipcMain.handle('media:import', async (e, src) => {
  try {
    if (typeof src !== 'string' || !path.isAbsolute(src) || !media.OK.has(path.extname(src).toLowerCase())) return { ok: false, error: 'Not a video file' };
    const st = await fs.promises.stat(src);
    const dir = path.join(app.getPath('userData'), 'media'); await fs.promises.mkdir(dir, { recursive: true });
    if (path.dirname(src) === dir) return { ok: true, path: src, same: true };
    const id = crypto.createHash('sha1').update(src + '|' + st.size + '|' + st.mtimeMs).digest('hex').slice(0, 8);
    const dest = path.join(dir, id + '-' + path.basename(src).replace(/[^\w.\- ]+/g, '_'));
    let have = false; try { have = (await fs.promises.stat(dest)).size === st.size; } catch (_) {}
    if (!have) { const tmp = dest + '.part'; await fs.promises.copyFile(src, tmp); await fs.promises.rename(tmp, dest); }
    return { ok: true, path: dest, mb: Math.round(st.size / 1e5) / 10 };
  } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 100) }; }
});

// ---------- Disk storage for slides, library, templates (replaces the browser's small storage) ----------
const STORE_KEYS = ['pres', 'lib', 'tpls', 'pvtr'];
function storeDir() { return path.join(app.getPath('userData'), 'store'); }
function storeSet(k, v) {
  if (!STORE_KEYS.includes(k) || typeof v !== 'string' || v.length > 200e6) return { ok: false, error: 'bad data' };
  if (k !== 'pvtr') { try { JSON.parse(v); } catch (_) { return { ok: false, error: 'not valid data' }; } }
  try {
    const dir = storeDir(); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, k + '.json'), tmp = f + '.tmp';
    fs.writeFileSync(tmp, v);
    try { if (fs.existsSync(f)) fs.copyFileSync(f, f + '.bak'); } catch (_) {}
    fs.renameSync(tmp, f);
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 100) }; }
}
ipcMain.on('store:load', e => {
  const out = {};
  for (const k of STORE_KEYS) {
    const f = path.join(storeDir(), k + '.json');
    for (const p of [f, f + '.bak']) {
      try { const s = fs.readFileSync(p, 'utf8'); if (k !== 'pvtr') JSON.parse(s); out[k] = s; break; } catch (_) {}
    }
  }
  e.returnValue = out;
});
ipcMain.handle('store:set', (e, k, v) => storeSet(k, v));
ipcMain.on('store:setSync', (e, k, v) => { e.returnValue = storeSet(k, v); });

// ---------- Stream log (drops and reconnects, kept for looking back after a service) ----------
function streamLogFile() { return path.join(app.getPath('userData'), 'stream-log.txt'); }
ipcMain.on('log:append', (e, lines) => {
  try {
    if (!Array.isArray(lines)) return;
    const txt = lines.slice(0, 50).map(l => String(l).replace(/[\r\n]+/g, ' ').slice(0, 300)).join('\n') + '\n';
    const f = streamLogFile();
    try { if (fs.statSync(f).size > 600000) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(-250000)); } catch (_) {}
    fs.appendFileSync(f, txt);
  } catch (_) {}
});
ipcMain.handle('log:open', async () => { try { const f = streamLogFile(); if (!fs.existsSync(f)) fs.writeFileSync(f, ''); shell.showItemInFolder(f); return true; } catch (_) { return false; } });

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

ipcMain.handle('stream:start', (e, key) => {
  stop();
  const send = (ch, ...a) => { try { if (!e.sender.isDestroyed()) e.sender.send(ch, ...a); } catch (_) {} };
  try {
    const p = ff = spawn(ffmpeg, ['-i', 'pipe:0', '-r', '30',
      '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2500k', '-maxrate', '2500k',
      '-bufsize', '5000k', '-g', '60', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
      '-f', 'flv', (process.env.PRESENTER_RTMP_BASE || 'rtmps://live-api-s.facebook.com:443/rtmp/') + key]); // env override is for testing only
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
          if (!NOISE.test(ln)) { tail.push(ln.split(key).join('***')); if (tail.length > 8) tail.shift(); }
          process.stderr.write(ln + '\n');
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
