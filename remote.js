// Phone / tablet remote: a tiny web server on the local network. Off until you start it from the app.
const http = require('http'), os = require('os'), fs = require('fs'), path = require('path'), crypto = require('crypto');
let srv = null, token = '', onCmd = () => {};
let state = { i: 0, total: 0, black: false, cur: '', nxt: '', sv: 0 }, slides = [], slSig = '';
const bad = {}; // failed attempts per address

function lanUrls(port) {
  const out = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(`http://${a.address}:${port}/?k=${token}`);
  return out.length ? out : [`http://localhost:${port}/?k=${token}`];
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
<title>Presenter remote</title><style>
body{margin:0;background:#14161a;color:#e8e8ea;font:16px system-ui,sans-serif;-webkit-tap-highlight-color:transparent}
#top{position:sticky;top:0;background:#1d2026;padding:10px;border-bottom:1px solid #2c313a}
#cnt{color:#8b90a0;font-size:13px}#now{font-size:20px;font-weight:700;margin:4px 0;white-space:pre-wrap;max-height:30vh;overflow:auto}
.row{display:flex;gap:8px;padding:8px}button{flex:1;padding:18px 8px;font-size:20px;border:0;border-radius:10px;background:#262b33;color:#e8e8ea}
#nxt{flex:2;background:#4c8dff}button.on{background:#c0392b}
#list div{padding:12px;border-bottom:1px solid #2c313a;white-space:pre-wrap;font-size:15px}#list div.cur{background:#223457}#list h4{margin:0;padding:8px 12px;background:#2c313a;font-size:12px;color:#aab}
#msg{padding:8px;color:#ff6b6b;text-align:center}#vw button.on{background:#2a6df4;border-color:#2a6df4;color:#fff}#spk{margin:0 8px 8px;background:#1d2026;border:1px solid #2c313a;border-radius:10px;padding:8px 10px}#spk summary{padding:4px 0;color:#c9ccd6}#smt{display:block;box-sizing:border-box;width:100%;margin:6px 0;padding:12px;font-size:17px;border-radius:10px;border:1px solid #2c313a;background:#14161a;color:#e8e8ea}#spk .row{padding:2px 0}#fd{display:block;box-sizing:border-box;width:calc(100% - 16px);margin:0 8px 8px;padding:12px;font-size:17px;border-radius:10px;border:1px solid #2c313a;background:#1d2026;color:#e8e8ea}#fn{color:#8b90a0;font-size:13px;padding:0 12px 6px}#nxc{margin:0 8px 8px;padding:10px;border-radius:10px;background:#1d2026;border:1px solid #2c313a}#nxc b{display:block;color:#8b90a0;font-size:12px;font-weight:400;margin-bottom:4px}#nxc div{font-size:18px;white-space:pre-wrap;max-height:22vh;overflow:auto}</style></head><body>
<div id="top"><div id="cnt"></div><div id="now"></div></div>
<div class="row"><button id="prv">◀ Prev</button><button id="nxt">Next ▶</button></div>
<div id="nxc"><b>NEXT SLIDE</b><div id="nx"></div></div>
<div class="row"><button id="bk">Black</button></div>
<div class="row" id="vw"><button data-v="slides">Stream: Slides</button><button data-v="cam">Camera</button><button data-v="camslide">Cam + slides</button><button data-v="slidecam">Slides + cam</button></div>
<details id="spk"><summary>Message to the speaker</summary><input id="smt" maxlength="140" placeholder="Type a message for the Stage view" autocomplete="off"><div class="row"><button id="sms">Show</button><button id="smc">Clear</button></div><div class="row" id="smq"></div></details><div id="msg"></div>
<input id="fd" type="search" placeholder="Find a slide…" autocomplete="off"><div id="fn"></div><div id="list"></div>
<script>
const K=new URLSearchParams(location.search).get('k')||'',$=q=>document.querySelector(q);let last=-1;
async function cmd(c,i){try{await fetch('/cmd?k='+K,{method:'POST',body:JSON.stringify(typeof i=='string'?{cmd:c,t:i}:{cmd:c,i})});poll()}catch(e){}}
$('#prv').onclick=()=>cmd('prev');$('#nxt').onclick=()=>cmd('next');$('#bk').onclick=()=>cmd('black');
let sv=-1,SL=[],cur=0;
function draw(){const q=$('#fd').value.trim().toLowerCase(),L=$('#list');L.innerHTML='';let n=0,lastSec='';
 SL.forEach((x,i)=>{const hit=!q||x.q.includes(q)||(x.sec||'').toLowerCase().includes(q);if(!hit)return;n++;
  if(x.sec&&!q){const h=document.createElement('h4');h.textContent=x.sec;L.appendChild(h)}
  const d=document.createElement('div');d.textContent=(i+1)+'. '+x.t;if(i==cur)d.className='cur';d.onclick=()=>{cmd('go',i);if(q){$('#fd').value='';draw()}};L.appendChild(d)});
 $('#fn').textContent=q?(n?n+' match'+(n>1?'es':''):'No match'):''}
$('#fd').oninput=draw;
document.querySelectorAll('#vw button').forEach(b=>b.onclick=()=>cmd('view',b.dataset.v));
const sm=t=>cmd('msg',t);$('#sms').onclick=()=>{const t=$('#smt').value.trim();if(t)cmd('msg',t)};$('#smc').onclick=()=>{$('#smt').value='';cmd('msg','')};
['Wrap up please','5 minutes left','Slow down','Speak up'].forEach(t=>{const b=document.createElement('button');b.textContent=t;b.onclick=()=>{$('#smt').value=t;sm(t)};$('#smq').appendChild(b)});
async function poll(){try{const r=await fetch('/state?k='+K);if(!r.ok){$('#msg').textContent=r.status==403?'Wrong or missing PIN in the address.':'Error '+r.status;return}
 $('#msg').textContent='';const s=await r.json();
 $('#cnt').textContent='Slide '+(s.i+1)+' of '+s.total+(s.black?'  —  SCREEN BLACK':'');$('#now').textContent=s.cur||'';
 $('#nx').textContent=s.total&&s.i+1>=s.total?'(last slide)':(s.nxt||'(blank)');$('#bk').className=s.black?'on':'';document.querySelectorAll('#vw button').forEach(b=>b.className=b.dataset.v==s.src?'on':'');
 if(s.sv!==sv){const r2=await fetch('/slides?k='+K);if(r2.ok){SL=await r2.json();sv=s.sv}}
 if(s.i!==cur||s.sv!==last){cur=s.i;last=s.sv;draw()}}
 catch(e){$('#msg').textContent='Lost connection…'}}
poll();setInterval(poll,800);
</script></body></html>`;

function handler(req, res) {
  const u = new URL(req.url, 'http://x'), ip = req.socket.remoteAddress;
  const b = bad[ip];
  if (b && b.n >= 20 && Date.now() - b.t < 60000) { res.writeHead(429); return res.end('Too many wrong PINs. Wait a minute.'); }
  if (u.searchParams.get('k') !== token) {
    const e = bad[ip] || (bad[ip] = { n: 0, t: 0 }); e.n++; e.t = Date.now();
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Wrong or missing PIN. Use the full address shown in the Presenter app.');
  }
  delete bad[ip];
  if (req.method === 'GET' && u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
  if (req.method === 'GET' && u.pathname === '/slides') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(slides)); }
  if (req.method === 'GET' && u.pathname === '/state') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(state)); }
  if (req.method === 'POST' && u.pathname === '/cmd') {
    let body = ''; req.on('data', d => { body += d; if (body.length > 1024) req.destroy(); });
    req.on('end', () => {
      try {
        const c = JSON.parse(body);
        if (c.cmd === 'go') { const i = Number(c.i); if (!Number.isInteger(i) || i < 0 || i > 5000) throw 0; onCmd({ cmd: 'go', i }); }
        else if (['next', 'prev', 'black'].includes(c.cmd)) onCmd({ cmd: c.cmd });
        else if (c.cmd === 'view') { if (!['slides', 'cam', 'camslide', 'slidecam'].includes(c.t)) throw 0; onCmd({ cmd: 'view', t: c.t }); }
        else if (c.cmd === 'msg') { if (typeof c.t !== 'string') throw 0; onCmd({ cmd: 'msg', t: c.t.slice(0, 140) }); }
        else throw 0;
        res.writeHead(200); res.end('ok');
      } catch (e) { res.writeHead(400); res.end('bad command'); }
    });
    return;
  }
  res.writeHead(404); res.end('Not found');
}

function loadToken(dir) {
  const f = dir && path.join(dir, 'remote-pin.txt');
  try { const t = fs.readFileSync(f, 'utf8').trim(); if (/^\d{6}$/.test(t)) return t; } catch (e) {}
  const t = String(crypto.randomInt(100000, 1000000));
  try { if (f) fs.writeFileSync(f, t); } catch (e) {}
  return t;
}

function start(cmdHandler, opts = {}) {
  onCmd = cmdHandler; token = loadToken(opts.dir); const port = opts.port || 8787;
  return new Promise(resolve => {
    if (srv) return resolve({ ok: true, urls: lanUrls(srv.address().port) });
    const s = http.createServer(handler);
    s.on('error', e => { srv = null; resolve({ ok: false, error: e.code === 'EADDRINUSE' ? 'Port ' + port + ' is already in use.' : String(e.message) }); });
    s.listen(port, '0.0.0.0', () => { srv = s; resolve({ ok: true, urls: lanUrls(s.address().port) }); });
  });
}
function stop() { if (srv) { srv.close(); srv.closeAllConnections && srv.closeAllConnections(); srv = null; } }
function setState(s) {
  if (!s || typeof s !== 'object') return;
  const arr = (Array.isArray(s.slides) ? s.slides : []).slice(0, 500);
  slides = arr.map(x => { const t = String(x.t || ''); return { t: t.slice(0, 90), sec: String(x.sec || '').slice(0, 60), q: t.slice(0, 400).toLowerCase() }; });
  const sig = crypto.createHash('sha1').update(JSON.stringify(slides)).digest('hex');
  if (sig !== slSig) { slSig = sig; state.sv = (state.sv + 1) | 0; }
  const i = s.i | 0;
  state = { ...state, i, total: s.total | 0, black: !!s.black,
    src: ['slides', 'cam', 'camslide', 'slidecam'].includes(s.src) ? s.src : 'slides',
    cur: String((arr[i] || {}).t || '').slice(0, 500), nxt: String((arr[i + 1] || {}).t || '').slice(0, 400) };
}
module.exports = { start, stop, setState, running: () => !!srv };
