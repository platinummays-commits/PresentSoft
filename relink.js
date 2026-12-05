// Finds video files that have moved. Given the missing paths, it looks (a limited, quick search) for a file with the
// same name in the usual places and in folders next to the videos that still exist. Only a single clear match is used;
// if two different files share the name, nothing is changed and the person is asked to pick it again.
const fs = require('fs');
const path = require('path');
const OK = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv']);
const SKIP = /^(node_modules|\$recycle\.bin|system volume information|appdata|library|windows|program files.*|\.git)$/i;

async function scan(root, wanted, found, st) {
  const stack = [[root, 0]];
  while (stack.length) {
    if (st.n > st.maxEntries || Date.now() > st.deadline) return;
    const [dir, depth] = stack.pop();
    let ents;
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const en of ents) {
      st.n++;
      if (en.isDirectory()) {
        if (depth < st.maxDepth && !en.name.startsWith('.') && !SKIP.test(en.name)) stack.push([path.join(dir, en.name), depth + 1]);
      } else if (en.isFile()) {
        const key = en.name.toLowerCase();
        if (wanted.has(key)) { const full = path.join(dir, en.name); const a = found.get(key) || []; if (!a.includes(full)) a.push(full); found.set(key, a); }
      }
    }
  }
}

// missing: absolute paths that no longer exist. hints: extra folders to search (the person's own folders).
// Returns { oldPath: newPath } for names with exactly one match.
async function relink(missing, hints, opts = {}) {
  const st = { n: 0, maxEntries: opts.maxEntries || 40000, maxDepth: opts.maxDepth || 4, deadline: Date.now() + (opts.ms || 4000) };
  const miss = (Array.isArray(missing) ? missing : []).filter(p => typeof p === 'string' && path.isAbsolute(p) && OK.has(path.extname(p).toLowerCase())).slice(0, 100);
  const wanted = new Set(miss.map(p => path.basename(p).toLowerCase()));
  const roots = [];
  const add = d => { if (typeof d === 'string' && path.isAbsolute(d) && !roots.includes(d)) roots.push(d); };
  // closest first: the old folder's parent (covers a renamed/moved folder), then folders of videos still in use, then the usual places
  miss.forEach(p => { add(path.dirname(p)); add(path.dirname(path.dirname(p))); });
  (hints || []).forEach(add);
  const found = new Map();
  for (const r of roots) { if (st.n > st.maxEntries || Date.now() > st.deadline) break; await scan(r, wanted, found, st); }
  const out = {};
  for (const p of miss) {
    const a = found.get(path.basename(p).toLowerCase());
    if (a && a.length === 1 && a[0] !== p) out[p] = a[0];
  }
  return out;
}
module.exports = { relink };
