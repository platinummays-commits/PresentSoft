// Reads the text of slides from PowerPoint (.pptx) and ProPresenter (.pro6 / .pro) files.
// Only the words are imported (not pictures or styling); the person gets plain text slides to restyle.
const path = require('path');
const JSZip = require('jszip');

const MAX_SLIDES = 500;
const ent = s => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  e = e.toLowerCase();
  if (e === 'amp') return '&'; if (e === 'lt') return '<'; if (e === 'gt') return '>'; if (e === 'quot') return '"'; if (e === 'apos') return "'";
  const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
});
const clean = t => t.replace(/\r/g, '').split('\n').map(l => l.replace(/\s+$/, '')).join('\n').replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n');

// ---------- PowerPoint ----------
function pptxSlideText(xml) {
  const paras = [];
  // leave out slide numbers, footers and dates (placeholder shapes)
  xml = xml.replace(/<p:sp>(?:(?!<\/p:sp>)[\s\S])*?<p:ph\b[^>]*type="(?:sldNum|ftr|dt)"[\s\S]*?<\/p:sp>/g, '');
  for (const pm of xml.matchAll(/<a:p[ >][\s\S]*?<\/a:p>/g)) {
    let line = '';
    for (const tm of pm[0].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br\s*\/?>/g)) line += tm[0].startsWith('<a:br') ? '\n' : ent(tm[1]);
    if (line.trim()) paras.push(line.trim());
  }
  return clean(paras.join('\n'));
}
async function readSmall(zip, name, limit = 8e6) {
  const f = zip.file(name); if (!f) return null;
  const sz = f._data && f._data.uncompressedSize; if (sz && sz > limit) return null;
  return f.async('string');
}
async function importPptx(buf) {
  const zip = await JSZip.loadAsync(buf);
  let names = Object.keys(zip.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  if (!names.length) throw new Error('No slides found in that file');
  const num = n => +n.match(/slide(\d+)\.xml$/)[1];
  names.sort((a, b) => num(a) - num(b));
  // use the real slide order from presentation.xml when we can
  try {
    const pres = await readSmall(zip, 'ppt/presentation.xml'), rels = await readSmall(zip, 'ppt/_rels/presentation.xml.rels');
    if (pres && rels) {
      const target = {}; for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) { const id = (m[0].match(/\bId="([^"]+)"/) || [])[1], t = (m[0].match(/\bTarget="([^"]+)"/) || [])[1]; if (id && t) target[id] = t; }
      const ordered = [...pres.matchAll(/<p:sldId\b[^>]*>/g)].map(m => (m[0].match(/r:id="([^"]+)"/) || [])[1]).map(id => target[id]).filter(Boolean)
        .map(t => path.posix.normalize('ppt/' + t.replace(/^\/?(ppt\/)?/, ''))).filter(n => names.includes(n));
      if (ordered.length === names.length) names = ordered;
    }
  } catch (_) {}
  const out = [];
  for (const n of names.slice(0, MAX_SLIDES)) { const x = await readSmall(zip, n); out.push({ t: x ? pptxSlideText(x) : '' }); }
  return out;
}

// ---------- RTF (ProPresenter keeps slide text as RTF) ----------
function rtfToText(rtf) {
  const skip = new Set(['fonttbl', 'colortbl', 'stylesheet', 'expandedcolortbl', 'info', 'pict', 'generator', 'listtable', 'listoverridetable', 'filetbl', 'revtbl']);
  let out = '', i = 0, depth = 0, skipDepth = -1, uc = 1, pendingSkip = 0;
  const n = rtf.length;
  while (i < n) {
    const c = rtf[i];
    if (c === '{') { depth++; i++; if (rtf[i] === '\\' && rtf[i + 1] === '*') { if (skipDepth < 0) skipDepth = depth; } continue; }
    if (c === '}') { if (skipDepth === depth) skipDepth = -1; depth = Math.max(0, depth - 1); i++; continue; }
    if (c === '\\') {
      const nx = rtf[i + 1];
      if (nx === "'") { const hx = rtf.substr(i + 2, 2); if (skipDepth < 0 && pendingSkip <= 0) out += Buffer.from([parseInt(hx, 16) || 63]).toString('latin1'); else pendingSkip--; i += 4; continue; }
      if (nx === '\\' || nx === '{' || nx === '}') { if (skipDepth < 0) out += nx; i += 2; continue; }
      if (nx === '~') { if (skipDepth < 0) out += ' '; i += 2; continue; }
      if (nx === '\n' || nx === '\r') { if (skipDepth < 0) out += '\n'; i += 2; continue; }
      const m = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i, i + 40));
      if (!m) { i += 2; continue; }
      const w = m[1], val = m[2];
      i += m[0].length;
      if (skip.has(w) && skipDepth < 0) { skipDepth = depth; continue; }
      if (skipDepth >= 0) continue;
      if (w === 'par' || w === 'line' || w === 'sect' || w === 'page') out += '\n';
      else if (w === 'tab') out += ' ';
      else if (w === 'u' && val !== undefined) { let cp = +val; if (cp < 0) cp += 65536; out += String.fromCharCode(cp); pendingSkip = uc; if (rtf[i] === '?') i++; }
      else if (w === 'uc' && val !== undefined) uc = +val;
      else if (w === 'emdash') out += '—'; else if (w === 'endash') out += '–';
      else if (w === 'lquote') out += '‘'; else if (w === 'rquote') out += '’';
      else if (w === 'ldblquote') out += '“'; else if (w === 'rdblquote') out += '”';
      else if (w === 'bullet') out += '•';
      continue;
    }
    if (c === '\r' || c === '\n') { i++; continue; }
    if (skipDepth < 0) out += c;
    i++;
  }
  return clean(out);
}
function rtfBlobs(buf) {   // find {\rtf ... } blocks inside binary data (ProPresenter 7)
  const s = buf.toString('latin1'), out = []; let from = 0;
  for (;;) {
    const a = s.indexOf('{\\rtf', from); if (a < 0) break;
    let d = 0, j = a; for (; j < s.length; j++) { const ch = s[j]; if (ch === '\\') { j++; continue; } if (ch === '{') d++; else if (ch === '}') { d--; if (d === 0) { j++; break; } } }
    out.push(s.slice(a, j)); from = Math.max(j, a + 5);
    if (out.length > MAX_SLIDES * 4) break;
  }
  return out;
}
function importPro(buf) {
  const text = buf.toString('latin1', 0, Math.min(buf.length, 400));
  const texts = [];
  if (/<\?xml|<RVPresentationDocument/i.test(text)) {          // ProPresenter 6: XML with base64 RTF
    const xml = buf.toString('utf8');
    for (const m of xml.matchAll(/<RVDisplaySlide\b[\s\S]*?<\/RVDisplaySlide>/g)) {
      const parts = [];
      for (const r of m[0].matchAll(/rvXMLIvarName="RTFData"[^>]*>([^<]+)</g)) { try { const t = rtfToText(Buffer.from(r[1].trim(), 'base64').toString('latin1')); if (t) parts.push(t); } catch (_) {} }
      texts.push(parts.join('\n'));
    }
  } else {                                                      // ProPresenter 7: binary; pull out the text blocks (best effort)
    for (const b of rtfBlobs(buf)) { const t = rtfToText(b); if (t) texts.push(t); }
  }
  const out = texts.slice(0, MAX_SLIDES).map(t => ({ t })).filter(o => o.t);
  if (!out.length) throw new Error('No slide text found in that file');
  return out;
}

async function importFile(file, buf) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.pptx') return importPptx(buf);
  if (ext === '.pro6' || ext === '.pro') return importPro(buf);
  throw new Error('Unsupported file type');
}
module.exports = { importFile, importPptx, importPro, rtfToText, pptxSlideText };
