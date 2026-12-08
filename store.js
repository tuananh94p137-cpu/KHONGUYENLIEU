/* store.js — dữ liệu OFFLINE trên điện thoại: kho dữ liệu, gói đồng bộ .zip/.csv và "API" nội bộ.
   Chạy được trong trình duyệt (IndexedDB) và Node (kiểm thử: test_store.js). Không cần mạng. */
(function (root) {
'use strict';
const MAXR = 40, MAXL = 4, MAXB = 7;
const HEADERS = ['Mã hàng', 'Tên hàng', 'Số lượng', 'Đơn vị', 'Ghi chú', 'Bên', 'Dãy kệ', 'Tầng', 'Khoang', 'Hình ảnh'];
const IMG_EXT = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp'];
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', bmp: 'image/bmp', gif: 'image/gif', webp: 'image/webp' };
const ALIASES = {
  code: ['mã hàng', 'ma hang', 'code', 'sku', 'item code', 'partcode', 'part code'],
  name: ['tên hàng', 'ten hang', 'name', 'item name', 'description', 'part name'],
  qty: ['số lượng', 'so luong', 'quantity', 'qty', 'stock', 'tồn kho'],
  unit: ['đơn vị', 'don vi', 'unit', 'uom'], note: ['ghi chú', 'ghi chu', 'note', 'remarks'],
  side: ['bên', 'ben', 'side', 'bên lối đi'], rack: ['dãy kệ', 'dãy', 'kệ', 'rack', 'rack no'],
  level: ['tầng', 'tang', 'level'], bay: ['khoang', 'ô', 'bay', 'slot', 'bin'],
  image: ['hình ảnh', 'hinh anh', 'ảnh', 'anh', 'image', 'picture', 'photo'],
};
const SIDE_L = ['l', 'left', 'trái', 'trai', 'bên trái', 'ben trai'], SIDE_R = ['r', 'right', 'phải', 'phai', 'bên phải', 'ben phai'];
const nfc = s => String(s == null ? '' : s).normalize('NFC');
const cf = s => nfc(s).trim().toLowerCase();
const fail = (status, msg) => Object.assign(new Error(msg), { status });

// ---------------------------------------------------------------- CRC32 + ZIP (chỉ cần "stored", ảnh JPEG đã nén sẵn)
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function makeZip(files) {                      // files: [{name, data: Uint8Array}] -> Blob
  const enc = new TextEncoder(), parts = [], central = [], d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, crc, true); lh.setUint32(18, size, true);
    lh.setUint32(22, size, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), name, f.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(12, time, true); ch.setUint16(14, date, true); ch.setUint32(16, crc, true); ch.setUint32(20, size, true);
    ch.setUint32(24, size, true); ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + size;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}

async function readZip(buf) {                  // -> Map(tên file -> Uint8Array); đọc được cả file nén deflate do máy tính tạo
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf), dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw fail(400, 'File không phải .zip hợp lệ.');
  const n = dv.getUint16(eocd + 10, true), dec = new TextDecoder(), out = new Map();
  let p = dv.getUint32(eocd + 16, true);
  for (let i = 0; i < n; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw fail(400, 'File .zip bị hỏng.');
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true);
    const elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen)); p += 46 + nlen + elen + clen;
    if (name.endsWith('/')) continue;
    const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true), raw = u8.subarray(start, start + csize);
    if (method === 0) out.set(name, raw.slice());
    else if (method === 8) out.set(name, new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()));
    else throw fail(400, 'Kiểu nén trong file .zip không được hỗ trợ.');
  }
  return out;
}

// ---------------------------------------------------------------- CSV
const csvEscape = v => { v = String(v == null ? '' : v); return /[",\r\n;]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const first = text.split(/\r?\n/, 1)[0], cnt = ch => first.split(ch).length;
  const delim = cnt(';') > cnt(',') ? ';' : cnt('\t') > cnt(',') ? '\t' : ',';
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); f = ''; rows.push(row); row = []; }
    else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => String(x).trim() !== ''));
}

function intIn(text, lo, hi, label) {
  const v = Number(String(text).replace(',', '.'));
  if (!Number.isFinite(v)) throw new Error(`${label} "${text}" không phải số`);
  if (!Number.isInteger(v) || v < lo || v > hi) throw new Error(`${label} phải là số nguyên từ ${lo} đến ${hi} (đang là ${text})`);
  return v;
}
function parseRecords(rows) {
  if (rows.length < 2) throw fail(400, 'File không có dữ liệu.');
  const headers = rows[0].map(cf), col = {};
  for (const k in ALIASES) { const i = headers.findIndex(h => ALIASES[k].some(a => cf(a) === h)); col[k] = i < 0 ? null : i; }
  if (col.code === null) throw fail(400, 'Không tìm thấy cột Mã hàng / Code / SKU.');
  const hasLoc = ['side', 'rack', 'level', 'bay'].every(k => col[k] !== null);
  const get = (row, k) => col[k] === null ? null : (col[k] < row.length ? String(row[col[k]]).trim() : '');
  const records = [], errors = []; let skipped = 0;
  rows.slice(1).forEach((row, idx) => {
    const line = idx + 2, code = get(row, 'code');
    if (!code) { skipped++; return; }
    let qty = null; const qt = get(row, 'qty');
    if (qt) { qty = Number(qt.replace(',', '.')); if (!Number.isFinite(qty)) { errors.push([line, `${code}: Số lượng "${qt}" không hợp lệ`]); return; } }
    let loc = null;
    if (hasLoc) {
      const parts = ['side', 'rack', 'level', 'bay'].map(k => get(row, k));
      if (parts.some(Boolean)) {
        if (!parts.every(Boolean)) { errors.push([line, `${code}: thiếu thông tin vị trí (cần đủ Bên, Dãy kệ, Tầng, Khoang)`]); return; }
        try {
          const s = cf(parts[0]); let side;
          if (SIDE_L.includes(s)) side = 'L'; else if (SIDE_R.includes(s)) side = 'R'; else throw new Error(`Bên "${parts[0]}" không hợp lệ (dùng Trái/Phải hoặc L/R)`);
          loc = { side, rack: intIn(parts[1], 1, MAXR, 'Dãy kệ'), level: intIn(parts[2], 1, MAXL, 'Tầng'), bay: intIn(parts[3], 1, MAXB, 'Khoang') };
        } catch (e) { errors.push([line, `${code}: ${e.message}`]); return; }
      }
    }
    records.push({ line, code, name: get(row, 'name'), qty, unit: get(row, 'unit'), note: get(row, 'note'), image: get(row, 'image'), loc });
  });
  return { records, errors, skipped };
}

// ---------------------------------------------------------------- nơi lưu trữ
function memPersistence() {                    // dùng cho kiểm thử
  const S = { products: new Map(), locs: new Map(), images: new Map(), meta: new Map() }, key = { products: 'code', locs: 'id', images: 'id', meta: 'key' };
  return {
    async load() { const meta = {}; S.meta.forEach(m => { meta[m.key] = m.value; }); return { products: [...S.products.values()], locs: [...S.locs.values()], images: [...S.images.values()], meta }; },
    async put(s, r) { S[s].set(r[key[s]], r); }, async putMany(s, rs) { rs.forEach(r => S[s].set(r[key[s]], r)); },
    async del(s, k) { S[s].delete(k); }, async clear(s) { S[s].clear(); }, async putMeta(k, v) { S.meta.set(k, { key: k, value: v }); },
  };
}
function idbPersistence() {                    // dùng trên điện thoại: IndexedDB (lưu được cả ảnh)
  const dbp = new Promise((res, rej) => {
    const r = indexedDB.open('kho-offline', 1);
    r.onupgradeneeded = () => { const db = r.result; db.createObjectStore('products', { keyPath: 'code' }); db.createObjectStore('locs', { keyPath: 'id' }); db.createObjectStore('images', { keyPath: 'id' }); db.createObjectStore('meta', { keyPath: 'key' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const tx = async (stores, fn) => { const db = await dbp; return new Promise((res, rej) => { const t = db.transaction(stores, 'readwrite'); t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error); fn(t); }); };
  return {
    async load() {
      const db = await dbp, all = s => new Promise((res, rej) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const [products, locs, images, rows] = await Promise.all([all('products'), all('locs'), all('images'), all('meta')]), meta = {};
      rows.forEach(m => { meta[m.key] = m.value; });
      return { products, locs, images, meta };
    },
    put: (s, r) => tx([s], t => t.objectStore(s).put(r)), putMany: (s, rs) => tx([s], t => { const st = t.objectStore(s); rs.forEach(r => st.put(r)); }),
    del: (s, k) => tx([s], t => t.objectStore(s).delete(k)), clear: s => tx([s], t => t.objectStore(s).clear()),
    putMeta: (k, v) => tx(['meta'], t => t.objectStore('meta').put({ key: k, value: v })),
  };
}

// ---------------------------------------------------------------- kho dữ liệu + "API" nội bộ (cùng dạng JSON với server.py)
function createStore(persist) {
  let P = new Map(), LOCS = [], IMGS = [], meta = {}, locBy = new Map(), imgBy = new Map();
  const urls = new Map();
  const cmpLoc = (a, b) => (a.side < b.side ? -1 : a.side > b.side ? 1 : a.rack - b.rack || b.level - a.level || a.bay - b.bay);
  const byCode = (a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
  function reindex() {
    locBy = new Map(); imgBy = new Map();
    for (const l of [...LOCS].sort(cmpLoc)) { if (!locBy.has(l.code)) locBy.set(l.code, []); locBy.get(l.code).push(l); }
    for (const i of [...IMGS].sort((a, b) => a.pos - b.pos || a.id - b.id)) { if (!imgBy.has(i.code)) imgBy.set(i.code, []); imgBy.get(i.code).push(i); }
  }
  const nextId = async k => { meta[k] = (meta[k] || 0) + 1; await persist.putMeta(k, meta[k]); return meta[k]; };
  const setMeta = async (k, v) => { meta[k] = v; await persist.putMeta(k, v); };
  const nowIso = () => new Date().toISOString().slice(0, 19);
  const urlFor = im => { if (!urls.has(im.id)) urls.set(im.id, URL.createObjectURL(im.blob)); return urls.get(im.id); };
  const dropUrl = id => { if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); } };
  const product = code => { const p = P.get(code); if (!p) throw fail(404, 'Không tìm thấy mã hàng'); return p; };
  const touch = async p => { p.dirty = 1; await persist.put('products', p); };
  const imgsOf = c => imgBy.get(c) || [], locsOf = c => locBy.get(c) || [];
  const num = n => (Number.isInteger(n) ? String(n) : String(n));
  const safe = c => String(c).replace(/[^\w.-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 60) || 'item';
  const hash6 = s => { let h = 5381; for (const ch of s) h = ((h << 5) + h + ch.charCodeAt(0)) >>> 0; return h.toString(16).padStart(8, '0').slice(0, 6); };
  const locDict = l => ({ side: l.side, rack: l.rack, level: l.level, bay: l.bay });
  const prodJson = code => {
    const p = product(code), imgs = imgsOf(code);
    return { code: p.code, name: p.name, quantity: p.quantity, unit: p.unit, note: p.note, image: imgs[0] ? imgs[0].file : '',
      images: imgs.map(i => ({ id: i.id, file: i.file, url: urlFor(i) })), locations: locsOf(code).map(l => ({ id: l.id, ...locDict(l) })) };
  };
  function parseLoc(d) {
    const side = String(d.side == null ? '' : d.side).toUpperCase();
    if (side !== 'L' && side !== 'R') throw fail(400, 'Bên phải là Trái hoặc Phải');
    const out = { side };
    for (const [k, hi, label] of [['rack', MAXR, 'Dãy kệ'], ['level', MAXL, 'Tầng'], ['bay', MAXB, 'Khoang']]) {
      const v = Number(d[k]);
      if (d[k] === '' || d[k] == null || !Number.isFinite(v)) throw fail(400, `${label} phải là số`);
      if (!Number.isInteger(v) || v < 1 || v > hi) throw fail(400, `${label} phải từ 1 đến ${hi}`);
      out[k] = v;
    }
    return out;
  }
  const sameCell = (a, b) => a.code === b.code && a.side === b.side && a.rack === b.rack && a.level === b.level && a.bay === b.bay;

  async function init() {
    const d = await persist.load();
    P = new Map(d.products.map(p => [p.code, p])); LOCS = d.locs; IMGS = d.images; meta = d.meta || {}; reindex();
    return status();
  }
  function status() {
    const dirty = [...P.values()].filter(p => p.dirty).length;
    return { products: P.size, locations: LOCS.length, images: IMGS.length, dirty, lastImport: meta.lastImport || '', lastExport: meta.lastExport || '', lastSynced: meta.lastSynced || '' };
  }

  async function addImage(code, blob, ext) {
    product(code);
    ext = String(ext || 'jpg').toLowerCase().replace(/^\./, '');
    if (!IMG_EXT.includes(ext)) throw fail(400, 'Định dạng ảnh không hỗ trợ');
    const u8 = new Uint8Array(await blob.arrayBuffer());
    if (!u8.length) throw fail(400, 'Không nhận được ảnh');
    return storeImage(code, u8, ext, `${safe(code)}_${hash6(code)}_${Date.now()}`);
  }
  async function storeImage(code, u8, ext, base) {
    const used = new Set(IMGS.map(i => i.file)); let file = `${base}.${ext}`, n = 1;
    while (used.has(file)) file = `${base}_${n++}.${ext}`;
    const pos = Math.max(-1, ...imgsOf(code).map(i => i.pos)) + 1;
    const rec = { id: await nextId('nextImg'), code, file, pos, size: u8.length, crc: crc32(u8), blob: new Blob([u8], { type: MIME[ext] }) };
    IMGS.push(rec); reindex(); await persist.put('images', rec); return rec;
  }

  async function api(path, opt = {}) {
    const u = new URL(path, 'http://local'), method = (opt.method || 'GET').toUpperCase(), q = u.searchParams;
    const seg = u.pathname.replace(/^\/|\/$/g, '').split('/').map(decodeURIComponent);
    const body = () => { try { return JSON.parse(opt.body || '{}'); } catch (e) { throw fail(400, 'Dữ liệu gửi lên không hợp lệ'); } };
    if (seg[0] !== 'api') throw fail(404, 'Không tìm thấy');
    if (seg[1] === 'products' && method === 'GET') {
      const term = cf(q.get('q') || ''), flt = q.get('flt') || 'all';
      if (!['all', 'img', 'noimg', 'multi'].includes(flt)) throw fail(400, 'Bộ lọc không hợp lệ');
      const all = [...P.values()].sort(byCode), cnt = { all: all.length, img: 0, noimg: 0, multi: 0 };
      for (const p of all) { imgsOf(p.code).length ? cnt.img++ : cnt.noimg++; if (locsOf(p.code).length > 1) cnt.multi++; }
      const hit = all.filter(p => (!term || cf(p.code).includes(term) || cf(p.name).includes(term)) &&
        (flt === 'all' || (flt === 'img' && imgsOf(p.code).length) || (flt === 'noimg' && !imgsOf(p.code).length) || (flt === 'multi' && locsOf(p.code).length > 1)));
      const items = hit.slice(0, 60).map(p => { const l = locsOf(p.code), im = imgsOf(p.code);
        return { code: p.code, name: p.name, quantity: p.quantity, unit: p.unit, image: im[0] ? im[0].file : '', image_url: im[0] ? urlFor(im[0]) : '', nloc: l.length, nimg: im.length, first: l[0] ? locDict(l[0]) : null }; });
      return { items, counts: cnt, more: hit.length > 60 };
    }
    if (seg[1] === 'rack' && method === 'GET') {
      const { side, rack } = parseLoc({ side: q.get('side'), rack: q.get('rack'), level: 1, bay: 1 }), cells = {}, per = new Map();
      for (const l of [...LOCS].sort((a, b) => a.level - b.level || a.bay - b.bay || byCode(a, b))) if (l.side === side && l.rack === rack) (cells[`${l.level}-${l.bay}`] = cells[`${l.level}-${l.bay}`] || []).push(l.code);
      for (const l of LOCS) { const k = l.side + '|' + l.rack; per.set(k, (per.get(k) || 0) + 1); }
      const racks = [...per].map(([k, n]) => { const [s, r] = k.split('|'); return { side: s, rack: +r, n }; }).sort((a, b) => (a.side < b.side ? -1 : a.side > b.side ? 1 : a.rack - b.rack));
      return { side, rack, cells, racks };
    }
    if (seg[1] === 'product' && seg.length === 3) {
      if (method === 'GET') return prodJson(seg[2]);
      if (method === 'POST') {
        const p = product(seg[2]), d = body(), qty = Number(String(d.quantity == null ? 0 : d.quantity).replace(',', '.'));
        if (!Number.isFinite(qty)) throw fail(400, 'Số lượng phải là số');
        Object.assign(p, { name: String(d.name || '').trim(), quantity: qty, unit: String(d.unit || '').trim(), note: String(d.note || '').trim() });
        await touch(p); return prodJson(p.code);
      }
    }
    if (seg[1] === 'location') {
      if (seg.length === 2 && method === 'POST') {
        const d = body(), code = String(d.code || ''), p = product(code), loc = { code, ...parseLoc(d) };
        if (LOCS.some(l => sameCell(l, loc))) throw fail(409, 'Mã hàng này đã có ở ô đó');
        const rec = { id: await nextId('nextLoc'), ...loc }; LOCS.push(rec); reindex(); await persist.put('locs', rec); await touch(p); return prodJson(code);
      }
      if (seg.length === 3 && /^\d+$/.test(seg[2])) {
        const l = LOCS.find(x => x.id === +seg[2]); if (!l) throw fail(404, 'Không tìm thấy vị trí');
        if (method === 'POST') {
          const nl = { ...l, ...parseLoc(body()) };
          if (LOCS.some(x => x.id !== l.id && sameCell(x, nl))) throw fail(409, 'Mã hàng này đã có ở ô đó');
          Object.assign(l, nl); reindex(); await persist.put('locs', l);
        } else if (method === 'DELETE') { LOCS = LOCS.filter(x => x.id !== l.id); reindex(); await persist.del('locs', l.id); }
        else throw fail(405, 'Không hỗ trợ');
        await touch(P.get(l.code)); return prodJson(l.code);
      }
    }
    if (seg[1] === 'image' && (seg.length === 3 || seg.length === 4)) {
      const code = seg[2], p = product(code), mine = () => { const id = Number(q.get('id')); const im = imgsOf(code).find(i => i.id === id); if (!im) throw fail(404, 'Không tìm thấy ảnh của mã này'); return im; };
      if (seg.length === 4 && seg[3] === 'cover' && method === 'POST') { const im = mine(); im.pos = Math.min(...imgsOf(code).map(i => i.pos)) - 1; reindex(); await persist.put('images', im); }
      else if (seg.length === 3 && method === 'DELETE') { const im = mine(); IMGS = IMGS.filter(i => i.id !== im.id); dropUrl(im.id); reindex(); await persist.del('images', im.id); }
      else if (seg.length === 3 && method === 'POST') await addImage(code, opt.body, q.get('ext') || 'jpg');
      else throw fail(405, 'Không hỗ trợ');
      await touch(p); return prodJson(code);
    }
    throw fail(404, 'Không tìm thấy');
  }

  // ---- đồng bộ
  async function exportPackage(kind) {          // kind: 'delta' (chỉ mã đã thay đổi) | 'full'
    const codes = [...P.values()].filter(p => kind === 'full' || p.dirty).map(p => p.code).sort();
    if (!codes.length) throw fail(400, 'Không có thay đổi nào để gửi.');
    const rows = [HEADERS], files = [];
    for (const code of codes) {
      const p = P.get(code), locs = locsOf(code), imgs = imgsOf(code), names = imgs.map(i => i.file).join('; '), head = [code, p.name, num(p.quantity), p.unit, p.note];
      if (!locs.length) rows.push([...head, '', '', '', '', names]);
      else for (const l of locs) rows.push([...head, l.side === 'L' ? 'Trái' : 'Phải', l.rack, l.level, l.bay, names]);
      for (const im of imgs) files.push({ name: 'images/' + im.file, data: new Uint8Array(await im.blob.arrayBuffer()) });
    }
    const enc = new TextEncoder(), created = nowIso();
    const csv = '\ufeff' + rows.map(r => r.map(csvEscape).join(',')).join('\r\n') + '\r\n';
    const manifest = JSON.stringify({ format: 'kho-package', version: 1, source: 'phone', kind, created });
    const stamp = created.replace(/[-:]/g, '').replace('T', '_').slice(0, 13);
    await setMeta('lastExport', created);
    return { blob: makeZip([{ name: 'manifest.json', data: enc.encode(manifest) }, { name: 'kho.csv', data: enc.encode(csv) }, ...files]),
      name: `kho_dien_thoai_${kind === 'delta' ? 'thay_doi' : 'toan_bo'}_${stamp}.zip`, products: codes.length, images: files.length };
  }
  async function markSynced() {
    const ds = [...P.values()].filter(p => p.dirty); ds.forEach(p => { p.dirty = 0; });
    await persist.putMany('products', ds); await setMeta('lastSynced', nowIso()); return ds.length;
  }
  async function importFile(fileName, buf, mode) {   // mode: 'replace' (thay toàn bộ) | 'merge' (cập nhật + thêm)
    const dec = new TextDecoder('utf-8'), imgFiles = new Map(); let text, info = {};
    if (/\.zip$/i.test(fileName)) {
      const z = await readZip(buf);
      if (!z.has('kho.csv')) throw fail(400, 'Đây không phải gói đồng bộ của phần mềm kho (thiếu file kho.csv).');
      text = dec.decode(z.get('kho.csv'));
      if (z.has('manifest.json')) { try { info = JSON.parse(dec.decode(z.get('manifest.json'))); } catch (e) { /* bỏ qua */ } }
      for (const [n, d] of z) if (n.startsWith('images/') && /^[\w.-]+$/.test(n.slice(7))) imgFiles.set(n.slice(7), d);
    } else if (/\.csv$/i.test(fileName)) text = dec.decode(buf instanceof Uint8Array ? buf : new Uint8Array(buf));
    else throw fail(400, 'Điện thoại đọc file .zip (gói từ máy tính) hoặc .csv. Với Excel, hãy dùng "Xuất gói cho điện thoại" trên máy tính.');
    const { records, errors, skipped } = parseRecords(parseCsv(text));
    const res = { mode, source: info.source || '', kind: info.kind || '', products_added: 0, products_changed: 0, loc_added: 0, images_added: 0, skipped, errors, warnings: [] };
    if (!records.length) return res;
    if (mode === 'replace') {
      for (const im of IMGS) dropUrl(im.id);
      P = new Map(); LOCS = []; IMGS = [];
      await Promise.all(['products', 'locs', 'images'].map(s => persist.clear(s)));
    }
    const groups = new Map();
    for (const r of records) { if (!groups.has(r.code)) groups.set(r.code, []); groups.get(r.code).push(r); }
    const newProducts = [], newLocs = [], newImgs = [];
    for (const [code, items] of groups) {
      const first = k => { const v = items.map(i => i[k]).find(x => x !== null && x !== undefined); return v; };
      const cur = P.get(code), name = first('name'), qty = first('qty'), unit = first('unit'), note = first('note');
      if (!cur) { P.set(code, { code, name: name || '', quantity: qty || 0, unit: unit || '', note: note || '', dirty: 0 }); res.products_added++; }
      else {
        const nv = { name: name === undefined ? cur.name : name, quantity: qty === undefined || qty === null ? cur.quantity : qty, unit: unit === undefined ? cur.unit : unit, note: note === undefined ? cur.note : note };
        if (nv.name !== cur.name || nv.quantity !== cur.quantity || nv.unit !== cur.unit || nv.note !== cur.note) res.products_changed++;
        Object.assign(cur, nv, { dirty: 0 });
      }
      newProducts.push(P.get(code));
      for (const l of items.map(i => i.loc).filter(Boolean)) {
        if (!LOCS.some(x => sameCell(x, { code, ...l }))) { const rec = { id: await nextId('nextLoc'), code, ...l }; LOCS.push(rec); newLocs.push(rec); res.loc_added++; }
      }
      const names = [];
      for (const i of items) for (const n of String(i.image || '').split(/[;|\n]+/).map(s => s.trim()).filter(Boolean)) if (!names.includes(n)) names.push(n);
      for (const n of names) {
        const have = IMGS.filter(i => i.code === code);
        if (have.some(i => i.file === n)) continue;
        const data = imgFiles.get(n), ext = (n.split('.').pop() || '').toLowerCase();
        if (!data) { res.warnings.push(`${code}: thiếu file ảnh "${n}" trong gói`); continue; }
        if (!IMG_EXT.includes(ext)) { res.warnings.push(`${code}: định dạng ảnh không hỗ trợ "${n}"`); continue; }
        const crc = crc32(data);
        if (have.some(i => i.size === data.length && i.crc === crc)) continue;      // cùng ảnh nhưng khác tên: không nhân đôi
        const used = new Set(IMGS.map(i => i.file)); let file = n, k = 1;
        while (used.has(file)) file = `${n.slice(0, n.length - ext.length - 1)}_${k++}.${ext}`;
        const rec = { id: await nextId('nextImg'), code, file, pos: Math.max(-1, ...have.map(i => i.pos)) + 1, size: data.length, crc, blob: new Blob([data], { type: MIME[ext] }) };
        IMGS.push(rec); newImgs.push(rec); res.images_added++;
      }
    }
    reindex();
    await persist.putMany('products', newProducts); await persist.putMany('locs', newLocs); await persist.putMany('images', newImgs);
    await setMeta('lastImport', nowIso());
    return res;
  }
  async function wipe() { for (const im of IMGS) dropUrl(im.id); P = new Map(); LOCS = []; IMGS = []; reindex(); await Promise.all(['products', 'locs', 'images'].map(s => persist.clear(s))); }

  return { init, api, status, exportPackage, importFile, markSynced, wipe };
}

const Kho = { createStore, memPersistence, idbPersistence, makeZip, readZip, parseCsv, parseRecords, crc32 };
if (typeof module !== 'undefined' && module.exports) module.exports = Kho; else root.Kho = Kho;
})(typeof self !== 'undefined' ? self : this);
