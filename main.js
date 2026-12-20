const { app, BrowserWindow, ipcMain, screen, protocol, net, systemPreferences, shell, dialog } = require('electron');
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

// look for moved video files by name (only a single clear match is returned)
ipcMain.handle('files:relink', async (e, missing, dirs) => {
  const hints = [];
  for (const n of ['videos', 'downloads', 'desktop', 'documents']) { try { hints.push(app.getPath(n)); } catch (_) {} }
  (Array.isArray(dirs) ? dirs : []).slice(0, 50).forEach(d => { if (typeof d === 'string') hints.unshift(d); });
  try { return await relink(missing, hints); } catch (_) { return {}; }
});

// ---------- Automatic backups of slides, library, templates and song log ----------
// Saved as plain JSON files in Documents/Presenter Backups (easy to find, and they survive reinstalling the app).
// Older backups from the app's own data folder, and backups made by other Presenter builds, are listed too.
const KEEP_BACKUPS = 40;
const BK_RE = /^presenter-(backup-[\d-]+|\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(-[a-z]{1,10})?)\.json$/;
let lastBackupHash = '';
function backupDir() { try { return path.join(app.getPath('documents'), 'Presenter Backups'); } catch (_) { return path.join(app.getPath('userData'), 'backups'); } }
function oldBackupDir() { return path.join(app.getPath('userData'), 'backups'); }
function backupFiles() {
  const out = [], seen = new Set();
  for (const dir of [backupDir(), oldBackupDir()]) {
    let names = []; try { names = fs.readdirSync(dir); } catch (_) {}
    for (const f of names) { if (!BK_RE.test(f) || seen.has(f)) continue; try { const s = fs.statSync(path.join(dir, f)); seen.add(f); out.push({ name: f, dir, time: s.mtimeMs, size: s.size }); } catch (_) {} }
  }
  return out.sort((a, b) => b.time - a.time);
}
function backupSave(data, manual) {
  try {
    if (!data || typeof data !== 'object') return { ok: false };
    const keys = ['pres', 'lib', 'tpls', 'pvtr', 'prefs', 'songlog'];
    const out = { app: 'Presenter', saved: new Date().toISOString() };
    for (const k of keys) if (typeof data[k] === 'string' && data[k].length < 60e6) out[k] = data[k];
    if (!out.pres && !out.lib) return { ok: false };
    const body = JSON.stringify(out);
    const h = crypto.createHash('sha1').update(JSON.stringify({ ...out, saved: '' })).digest('hex');
    if (h === lastBackupHash && !manual) return { ok: true, same: true };
    const dir = backupDir(); fs.mkdirSync(dir, { recursive: true });
    const d = new Date(), p2 = n => String(n).padStart(2, '0');
    const name = `presenter-backup-${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.json`;
    fs.writeFileSync(path.join(dir, name), body);
    lastBackupHash = h;
    backupFiles().filter(f => f.dir === dir).slice(KEEP_BACKUPS).forEach(f => { try { fs.unlinkSync(path.join(f.dir, f.name)); } catch (_) {} });
    return { ok: true, name, dir };
  } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 120) }; }
}
ipcMain.handle('backup:save', (e, data, manual) => backupSave(data, !!manual));
ipcMain.on('backup:saveSync', (e, data) => { e.returnValue = backupSave(data, false); });   // used as the window closes
ipcMain.handle('backup:list', () => backupFiles().slice(0, KEEP_BACKUPS).map(f => ({ name: f.name, time: f.time, size: f.size })));
ipcMain.handle('backup:read', (e, name) => {
  try { if (typeof name !== 'string' || !BK_RE.test(name)) return null; const f = backupFiles().find(x => x.name === name); return f ? fs.readFileSync(path.join(f.dir, f.name), 'utf8') : null; } catch (_) { return null; }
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
const STORE_KEYS = ['pres', 'lib', 'tpls', 'pvtr', 'prefs', 'songlog', 'bibles'];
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

// ---------- Recording the stream to a file on this computer ----------
let recW = null, recInfo = null;
function defaultRecDir() { try { return path.join(app.getPath('videos'), 'Presenter recordings'); } catch (_) { return path.join(app.getPath('userData'), 'recordings'); } }
ipcMain.handle('rec:start', (e, dir, h264) => {
  try {
    if (recW) { try { recW.end(); } catch (_) {} recW = null; }
    if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) dir = defaultRecDir();
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date(), p2 = n => String(n).padStart(2, '0');
    const file = path.join(dir, `Presenter-${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.webm`);
    const w = recW = fs.createWriteStream(file);
    recInfo = { file, h264: !!h264, err: '' };
    w.on('error', err => { recInfo && (recInfo.err = String(err.message || err).slice(0, 100)); try { e.sender.isDestroyed() || e.sender.send('rec:err', recInfo.err); } catch (_) {} });
    return { ok: true, file };
  } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 100) }; }
});
ipcMain.on('rec:chunk', (e, buf) => { if (recW && recW.writable && recW.writableLength < 64 * 1024 * 1024) recW.write(Buffer.from(buf)); });
ipcMain.handle('rec:stop', async () => {
  const w = recW, info = recInfo; recW = null; recInfo = null;
  if (!w || !info) return { ok: false };
  await new Promise(r => w.end(r));
  const mp4 = info.file.replace(/\.webm$/, '.mp4');
  try {
    if (fs.statSync(info.file).size < 1000) { fs.unlinkSync(info.file); return { ok: false, error: 'nothing was recorded' }; }
    // convert to a normal .mp4 (video copied when it is already H.264, so this is quick)
    const args = ['-y', '-fflags', '+genpts', '-i', info.file, '-c:v', info.h264 ? 'copy' : 'libx264', ...(info.h264 ? [] : ['-preset', 'veryfast', '-crf', '23']), '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', mp4];
    const code = await new Promise(res => { const p = spawn(ffmpeg, args, { stdio: 'ignore' }); p.on('error', () => res(-1)); p.on('exit', c => res(c)); });
    if (code === 0 && fs.existsSync(mp4) && fs.statSync(mp4).size > 1000) { try { fs.unlinkSync(info.file); } catch (_) {} return { ok: true, file: mp4, converted: true }; }
    return { ok: true, file: info.file, converted: false };
  } catch (err) { return { ok: !!fs.existsSync(info.file), file: info.file, converted: false, error: String(err.message || err).slice(0, 100) }; }
});
ipcMain.handle('rec:dir', async () => {
  try { const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: 'Where should recordings be saved?' }); return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]; } catch (_) { return null; }
});
ipcMain.handle('rec:open', async (e, dir) => { try { const d = typeof dir === 'string' && path.isAbsolute(dir) ? dir : defaultRecDir(); fs.mkdirSync(d, { recursive: true }); await shell.openPath(d); return d; } catch (_) { return ''; } });
ipcMain.handle('rec:defdir', () => defaultRecDir());

// ---------- Import slide text from PowerPoint / ProPresenter files ----------
ipcMain.handle('import:buffer', async (e, name, buf) => {
  try {
    if (typeof name !== 'string' || !/\.(pptx|pro6|pro)$/i.test(name) || !buf || buf.byteLength > 150e6) return { ok: false, error: 'Unsupported file' };
    const slides = await require('./importers').importFile(name, Buffer.from(buf));
    return { ok: true, name: path.basename(name, path.extname(name)).slice(0, 60), slides };
  } catch (err) {
    const msg = String(err.message || err);
    return { ok: false, error: /zip|central directory|corrupt/i.test(msg) ? 'That file could not be read. Is it a real .pptx?' : msg.slice(0, 140) };
  }
});
ipcMain.handle('import:file', async () => {
  try {
    const r = await dialog.showOpenDialog({ title: 'Import slides', properties: ['openFile'], filters: [{ name: 'PowerPoint or ProPresenter', extensions: ['pptx', 'pro6', 'pro'] }] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const f = r.filePaths[0];
    if ((await fs.promises.stat(f)).size > 150e6) return { ok: false, error: 'That file is too large (over 150 MB).' };
    const slides = await require('./importers').importFile(f, await fs.promises.readFile(f));
    return { ok: true, name: path.basename(f, path.extname(f)).slice(0, 60), slides };
  } catch (err) {
    const msg = String(err.message || err);
    return { ok: false, error: /zip|central directory|corrupt/i.test(msg) ? 'That file could not be read. Is it a real .pptx? (Old .ppt files are not supported: in PowerPoint use Save As .pptx.)' : msg.slice(0, 140) };
  }
});

// ---------- Background library (pictures and videos kept for reuse) ----------
function bgDir() { return path.join(app.getPath('userData'), 'backgrounds'); }
const BG_ID = /^[0-9a-f]{12}$/;
const dataUrlOk = s => typeof s === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s);
ipcMain.handle('bg:list', () => {
  try {
    const dir = bgDir(); if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => /^[0-9a-f]{12}\.json$/.test(f)).map(f => {
      try {
        const id = f.slice(0, 12), meta = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const th = fs.readFileSync(path.join(dir, id + '.thumb.jpg')).toString('base64');
        return { id, name: String(meta.name || '').slice(0, 60), kind: meta.kind === 'vid' ? 'vid' : 'img', added: meta.added || 0, thumb: 'data:image/jpeg;base64,' + th };
      } catch (_) { return null; }
    }).filter(Boolean).sort((a, b) => b.added - a.added).slice(0, 300);
  } catch (_) { return []; }
});
ipcMain.handle('bg:save', (e, it) => {
  try {
    if (!it || typeof it !== 'object' || !dataUrlOk(it.thumb) || it.thumb.length > 400000) return { ok: false, error: 'bad data' };
    const dir = bgDir(); fs.mkdirSync(dir, { recursive: true });
    const id = crypto.randomBytes(6).toString('hex'), meta = { name: String(it.name || 'Background').slice(0, 60), kind: it.kind === 'vid' ? 'vid' : 'img', added: Date.now() };
    if (meta.kind === 'img') {
      if (!dataUrlOk(it.data) || it.data.length > 40e6) return { ok: false, error: 'bad picture' };
      fs.writeFileSync(path.join(dir, id + '.img'), Buffer.from(it.data.split(',')[1], 'base64'));
      meta.mime = it.data.slice(5, it.data.indexOf(';'));
    } else {
      if (typeof it.path !== 'string' || !path.isAbsolute(it.path) || !media.OK.has(path.extname(it.path).toLowerCase())) return { ok: false, error: 'bad video' };
      meta.path = it.path;
    }
    fs.writeFileSync(path.join(dir, id + '.thumb.jpg'), Buffer.from(it.thumb.split(',')[1], 'base64'));
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(meta));
    return { ok: true, id };
  } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 100) }; }
});
ipcMain.handle('bg:get', (e, id) => {
  try {
    if (typeof id !== 'string' || !BG_ID.test(id)) return null;
    const dir = bgDir(), meta = JSON.parse(fs.readFileSync(path.join(dir, id + '.json'), 'utf8'));
    if (meta.kind === 'vid') return { kind: 'vid', path: meta.path, exists: fs.existsSync(meta.path) };
    return { kind: 'img', data: 'data:' + (meta.mime || 'image/jpeg') + ';base64,' + fs.readFileSync(path.join(dir, id + '.img')).toString('base64') };
  } catch (_) { return null; }
});
ipcMain.handle('bg:del', (e, id) => {
  try { if (typeof id !== 'string' || !BG_ID.test(id)) return false; const dir = bgDir(); for (const x of ['.json', '.thumb.jpg', '.img']) { try { fs.unlinkSync(path.join(dir, id + x)); } catch (_) {} } return true; } catch (_) { return false; }
});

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

// Build the address to stream to. Only rtmp:// and rtmps:// are allowed, and the key may not contain characters that
// would confuse ffmpeg's output list.
function destUrl(d) {
  if (!d || typeof d.key !== 'string' || !d.key.trim()) return null;
  const key = d.key.trim();
  let base;
  if (d.plat === 'fb') base = process.env.PRESENTER_RTMP_BASE || 'rtmps://live-api-s.facebook.com:443/rtmp/'; // env override is for testing only
  else if (d.plat === 'yt') base = process.env.PRESENTER_RTMP_BASE_YT || 'rtmps://a.rtmps.youtube.com:443/live2/';
  else if (d.plat === 'custom') base = String(d.base || '').trim();
  else return null;
  if (!/^rtmps?:\/\/[^\s|\[\]'"]+$/i.test(base)) return null;
  if (/[\s|\[\]'"\\]/.test(key)) return null;
  if (!base.endsWith('/')) base += '/';
  return { url: base + key, key };
}
ipcMain.handle('stream:start', (e, spec) => {
  stop();
  const send = (ch, ...a) => { try { if (!e.sender.isDestroyed()) e.sender.send(ch, ...a); } catch (_) {} };
  try {
    if (typeof spec === 'string') spec = { dests: [{ plat: 'fb', key: spec }] };
    const ds = ((spec && Array.isArray(spec.dests)) ? spec.dests : []).slice(0, 2).map(destUrl);
    if (!ds.length || ds.some(x => !x)) return false;
    const key = ds.map(d => d.key);
    const out = ds.length === 1
      ? ['-f', 'flv', ds[0].url]
      : ['-map', '0:v', '-map', '0:a?', '-f', 'tee', ds.map(d => '[f=flv:onfail=ignore]' + d.url).join('|')];
    const p = ff = spawn(ffmpeg, ['-i', 'pipe:0', '-r', '30',
      '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2500k', '-maxrate', '2500k',
      '-bufsize', '5000k', '-g', '60', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', ...out]);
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
          if (!NOISE.test(ln)) { let t = ln; key.forEach(k => { t = t.split(k).join('***'); }); tail.push(t); if (tail.length > 8) tail.shift(); }
          { let t = ln; key.forEach(k => { t = t.split(k).join('***'); }); process.stderr.write(t + '\n'); }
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
