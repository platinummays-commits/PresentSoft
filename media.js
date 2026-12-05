// Serves local video files to the app through a private pmedia:// address.
// Needed so the stream canvas can use videos without the browser blocking capture ("tainted canvas").
const path = require('path');
const OK = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv']);
const TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/mp4', '.ogv': 'video/ogg' };

// netFetch(url, init) and toFileUrl(path) are passed in so this can be tested without Electron.
function makeHandler(netFetch, toFileUrl) {
  return async function handle(req) {
    try {
      const u = new URL(req.url);
      const p = decodeURIComponent(u.pathname.replace(/^\//, ''));
      const ext = path.extname(p).toLowerCase();
      if (!OK.has(ext) || !path.isAbsolute(p)) return new Response('Not allowed', { status: 403 });
      const res = await netFetch(toFileUrl(p), { headers: req.headers, bypassCustomProtocolHandlers: true });
      const h = new Headers(res.headers);
      h.set('Access-Control-Allow-Origin', '*');
      if (!h.get('Content-Type') || /octet-stream|text\//.test(h.get('Content-Type'))) h.set('Content-Type', TYPES[ext]);
      return new Response(res.body, { status: res.status, headers: h });
    } catch (e) { return new Response('Not found', { status: 404 }); }
  };
}
module.exports = { makeHandler, OK };
