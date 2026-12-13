'use strict';

/* Piano Repertoire
 * Everything is stored in this browser's IndexedDB, so it survives restarts.
 * Stores:
 *   pieces { id, title, composer, tags[], pageIds[], thumb: Blob, createdAt, updatedAt }
 *   pages  { id, pieceId, original: Blob, image: Blob, mode, rotation }
 */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const appEl = $('#app');

const MODES = {
  clean: 'Clean up',
  strong: 'Black & white',
  off: 'Original photo',
};
const DEFAULT_MODE_KEY = 'repertoire.defaultMode';

/* ---------------------------------------------------------------- helpers */

function uid() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function fold(s) {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function parseTags(s) {
  const seen = new Set();
  const out = [];
  for (const raw of String(s).split(',')) {
    const t = raw.trim().replace(/\s+/g, ' ');
    if (t && !seen.has(fold(t))) { seen.add(fold(t)); out.push(t); }
  }
  return out;
}

function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

function formatBytes(b) {
  if (!b && b !== 0) return '?';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i ? 1 : 0)} ${u[i]}`;
}

let toastTimer;
function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, isError ? 5000 : 2600);
}

/* Object URLs created for the current view, revoked when the view changes. */
let viewUrls = [];
function blobUrl(blob) {
  const u = URL.createObjectURL(blob);
  viewUrls.push(u);
  return u;
}
function releaseViewUrls() {
  viewUrls.forEach((u) => URL.revokeObjectURL(u));
  viewUrls = [];
}

/* --------------------------------------------------------------- database */

const DB_NAME = 'piano-repertoire';
const DB_VERSION = 1;
let dbPromise;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('pieces')) d.createObjectStore('pieces', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('pages')) {
          d.createObjectStore('pages', { keyPath: 'id' }).createIndex('pieceId', 'pieceId');
        }
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return dbPromise;
}

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/* Runs fn(transaction); resolves with fn's result once the transaction commits. */
async function withTx(stores, mode, fn) {
  const d = await openDb();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then((v) => { result = v; }, (e) => {
      try { t.abort(); } catch (_) { /* already finished */ }
      reject(e);
    });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });
}

const store = {
  allPieces: () => withTx(['pieces'], 'readonly', (t) => req(t.objectStore('pieces').getAll())),
  allPages: () => withTx(['pages'], 'readonly', (t) => req(t.objectStore('pages').getAll())),
  getPiece: (id) => withTx(['pieces'], 'readonly', (t) => req(t.objectStore('pieces').get(id))),
  async getPages(piece) {
    const pages = await withTx(['pages'], 'readonly',
      (t) => req(t.objectStore('pages').index('pieceId').getAll(piece.id)));
    const order = new Map(piece.pageIds.map((id, i) => [id, i]));
    return pages.sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
  },
  savePiece(piece, pages, removedPageIds = []) {
    return withTx(['pieces', 'pages'], 'readwrite', (t) => {
      const ps = t.objectStore('pages');
      removedPageIds.forEach((id) => ps.delete(id));
      pages.forEach((p) => ps.put(p));
      t.objectStore('pieces').put(piece);
    });
  },
  deletePiece(piece) {
    return withTx(['pieces', 'pages'], 'readwrite', (t) => {
      const ps = t.objectStore('pages');
      piece.pageIds.forEach((id) => ps.delete(id));
      t.objectStore('pieces').delete(piece.id);
    });
  },
};

async function askPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      if (await navigator.storage.persisted()) return true;
      return await navigator.storage.persist();
    }
  } catch (_) { /* not supported */ }
  return false;
}

/* ------------------------------------------------------ image processing */

const MAX_SIDE = 2400;

async function loadImage(blob) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (_) { /* fall back */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode image'))), type, quality);
  });
}

/* Rotates, downsizes and (optionally) cleans up a photo of a music sheet. */
async function processImage(blob, mode, rotation) {
  const src = await loadImage(blob);
  const sw = src.width;
  const sh = src.height;
  const scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  const w0 = Math.max(1, Math.round(sw * scale));
  const h0 = Math.max(1, Math.round(sh * scale));
  const rot = ((rotation % 360) + 360) % 360;
  const swap = rot === 90 || rot === 270;
  const w = swap ? h0 : w0;
  const h = swap ? w0 : h0;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(w / 2, h / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.drawImage(src, -w0 / 2, -h0 / 2, w0, h0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (src.close) src.close();

  if (mode !== 'off') {
    const data = ctx.getImageData(0, 0, w, h);
    cleanUp(data, mode === 'strong');
    ctx.putImageData(data, 0, 0);
  }
  const out = await canvasToBlob(canvas, 'image/jpeg', mode === 'off' ? 0.9 : 0.86);
  canvas.width = canvas.height = 0; // free memory early (iOS)
  return out;
}

function maxFilter3(g, gw, gh) {
  const o = new Float32Array(g.length);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      let m = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= gh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= gw) continue;
          const v = g[yy * gw + xx];
          if (v > m) m = v;
        }
      }
      o[y * gw + x] = m;
    }
  }
  return o;
}

function boxBlur3(g, gw, gh) {
  const o = new Float32Array(g.length);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      let s = 0;
      let c = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= gh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= gw) continue;
          s += g[yy * gw + xx];
          c++;
        }
      }
      o[y * gw + x] = s / c;
    }
  }
  return o;
}

/* Makes a phone photo look scanned:
 * 1. grayscale
 * 2. estimate the paper's brightness across the page (shadows, uneven light)
 *    and divide it out, so the paper becomes evenly white
 * 3. stretch contrast so the notes become dark and crisp
 * In strong mode the result is pushed to black and white. */
function cleanUp(img, strong) {
  const { width: w, height: h, data: d } = img;
  const n = w * h;
  const L = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) L[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;

  // Paper brightness per block: the 90th percentile (the light pixels are paper, not ink).
  const B = Math.max(16, Math.round(Math.max(w, h) / 48));
  const gw = Math.ceil(w / B);
  const gh = Math.ceil(h / B);
  let grid = new Float32Array(gw * gh);
  const hist = new Uint32Array(256);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      hist.fill(0);
      const x0 = gx * B;
      const y0 = gy * B;
      const x1 = Math.min(w, x0 + B);
      const y1 = Math.min(h, y0 + B);
      for (let y = y0; y < y1; y++) {
        for (let i = y * w + x0, e = y * w + x1; i < e; i++) hist[L[i]]++;
      }
      const target = (x1 - x0) * (y1 - y0) * 0.1;
      let acc = 0;
      let v = 255;
      for (; v > 0; v--) { acc += hist[v]; if (acc >= target) break; }
      grid[gy * gw + gx] = Math.max(v, 48);
    }
  }
  grid = boxBlur3(boxBlur3(maxFilter3(grid, gw, gh), gw, gh), gw, gh);

  // Interpolate the paper brightness per pixel and normalise.
  const xi0 = new Int32Array(w);
  const xi1 = new Int32Array(w);
  const xt = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / B - 0.5));
    xi0[x] = Math.floor(fx);
    xi1[x] = Math.min(gw - 1, xi0[x] + 1);
    xt[x] = fx - xi0[x];
  }
  const N = new Uint8Array(n);
  const histN = new Uint32Array(256);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / B - 0.5));
    const r0 = Math.floor(fy) * gw;
    const r1 = Math.min(gh - 1, Math.floor(fy) + 1) * gw;
    const ty = fy - Math.floor(fy);
    for (let x = 0, i = y * w; x < w; x++, i++) {
      const tx = xt[x];
      const top = grid[r0 + xi0[x]] * (1 - tx) + grid[r0 + xi1[x]] * tx;
      const bot = grid[r1 + xi0[x]] * (1 - tx) + grid[r1 + xi1[x]] * tx;
      const bg = top * (1 - ty) + bot * ty;
      let v = (L[i] * 255) / bg;
      if (v > 255) v = 255;
      const vi = v | 0;
      N[i] = vi;
      histN[vi]++;
    }
  }

  const lut = new Uint8ClampedArray(256);
  if (strong) {
    // Otsu threshold, with a soft edge so notes stay smooth.
    let sum = 0;
    for (let v = 0; v < 256; v++) sum += v * histN[v];
    let sumB = 0;
    let wB = 0;
    let best = 0;
    let th = 180;
    for (let v = 0; v < 256; v++) {
      wB += histN[v];
      if (!wB) continue;
      const wF = n - wB;
      if (!wF) break;
      sumB += v * histN[v];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; th = v; }
    }
    th = Math.min(Math.max(th, 110), 215);
    for (let v = 0; v < 256; v++) {
      const t = Math.min(1, Math.max(0, (v - (th - 14)) / 28));
      lut[v] = 255 * t * t * (3 - 2 * t);
    }
  } else {
    // Black point: darkest 0.5% of pixels. White point: anything near paper white.
    const target = n * 0.005;
    let acc = 0;
    let bp = 0;
    for (; bp < 255; bp++) { acc += histN[bp]; if (acc >= target) break; }
    bp = Math.min(bp, 110);
    const wp = 228;
    for (let v = 0; v < 256; v++) {
      const t = Math.min(1, Math.max(0, (v - bp) / (wp - bp)));
      lut[v] = 255 * Math.pow(t, 1.5);
    }
  }
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const v = lut[N[i]];
    d[j] = v; d[j + 1] = v; d[j + 2] = v; d[j + 3] = 255;
  }
}

async function makeThumb(blob, maxSide = 520) {
  const src = await loadImage(blob);
  const scale = Math.min(1, maxSide / Math.max(src.width, src.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(src.width * scale));
  c.height = Math.max(1, Math.round(src.height * scale));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  if (src.close) src.close();
  return canvasToBlob(c, 'image/jpeg', 0.82);
}

/* ------------------------------------------------- zip (store, no deflate) */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

/* files: [{ name, blob }] -> Blob (zip) */
async function makeZip(files) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const { time, day } = dosDateTime(new Date());
  for (const f of files) {
    const name = enc.encode(f.name);
    const bytes = new Uint8Array(await f.blob.arrayBuffer());
    const crc = crc32(bytes);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, 0, true); // stored
    local.setUint16(10, time, true);
    local.setUint16(12, day, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, bytes.length, true);
    local.setUint32(22, bytes.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(local.buffer, name, f.blob);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, day, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, bytes.length, true);
    cd.setUint32(24, bytes.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(cd.buffer, name);
    offset += 30 + name.length + bytes.length;
  }
  const cdSize = central.reduce((s, p) => s + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

/* Reads a stored (uncompressed) zip, as written by makeZip. -> Map(name -> Blob) */
async function readZip(blob) {
  const tailSize = Math.min(blob.size, 65557);
  const tail = new DataView(await blob.slice(blob.size - tailSize).arrayBuffer());
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('This is not a backup file.');
  const count = tail.getUint16(eocd + 10, true);
  const cdSize = tail.getUint32(eocd + 12, true);
  const cdOffset = tail.getUint32(eocd + 16, true);
  const cd = new DataView(await blob.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const dec = new TextDecoder();
  const out = new Map();
  let p = 0;
  for (let k = 0; k < count; k++) {
    if (cd.getUint32(p, true) !== 0x02014b50) throw new Error('The backup file is damaged.');
    const method = cd.getUint16(p + 10, true);
    const size = cd.getUint32(p + 20, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    const localOffset = cd.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (method !== 0) throw new Error('This backup was re-compressed by another program; please use the original file.');
    const lh = new DataView(await blob.slice(localOffset, localOffset + 30).arrayBuffer());
    const start = localOffset + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    out.set(name, blob.slice(start, start + size));
  }
  return out;
}

/* ------------------------------------------------------------------ router */

let leaveGuard = null; // () => boolean; false keeps the user on the page
let viewCleanup = null; // () => void; runs when the current view is left
let currentHash = location.hash;

function go(hash) { location.hash = hash; }

async function route() {
  if (leaveGuard && location.hash !== currentHash) {
    if (!leaveGuard()) {
      history.replaceState(null, '', currentHash || '#/');
      return;
    }
  }
  leaveGuard = null;
  currentHash = location.hash;
  if (viewCleanup) { const fn = viewCleanup; viewCleanup = null; fn(); }
  releaseViewUrls();
  const parts = (location.hash.replace(/^#\/?/, '') || '').split('/');
  try {
    if (parts[0] === 'new') await renderEditor(null);
    else if (parts[0] === 'edit' && parts[1]) await renderEditor(decodeURIComponent(parts[1]));
    else if (parts[0] === 'piece' && parts[1]) await renderPiece(decodeURIComponent(parts[1]));
    else if (parts[0] === 'play' && parts[1]) await renderPlayer(decodeURIComponent(parts[1]), Number(parts[2]) || 1);
    else if (parts[0] === 'settings') await renderSettings();
    else await renderLibrary();
  } catch (e) {
    console.error(e);
    appEl.innerHTML = `<div class="empty"><h2>Something went wrong</h2><p>${esc(e.message || e)}</p><p><a class="btn" href="#/">Back to the library</a></p></div>`;
  }
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', (e) => {
  if (leaveGuard && !leaveGuard(true)) { e.preventDefault(); e.returnValue = ''; }
});

/* ----------------------------------------------------------------- library */

const libState = {
  q: sessionStorage.getItem('repertoire.q') || '',
  tags: new Set(JSON.parse(sessionStorage.getItem('repertoire.tags') || '[]')),
  sort: localStorage.getItem('repertoire.sort') || 'title',
};

function saveLibState() {
  sessionStorage.setItem('repertoire.q', libState.q);
  sessionStorage.setItem('repertoire.tags', JSON.stringify([...libState.tags]));
  localStorage.setItem('repertoire.sort', libState.sort);
}

async function renderLibrary() {
  document.title = 'Piano Repertoire';
  const pieces = await store.allPieces();

  if (!pieces.length) {
    appEl.innerHTML = `
      <section class="empty welcome">
        <div class="staff" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span></div>
        <h1>Your repertoire is empty</h1>
        <p>Add the cropped photos of a piece from the teacher. They are cleaned up to look like a scan and kept on this device, ready to view or print.</p>
        <p><a class="btn primary big" href="#/new">+ Add the first piece</a></p>
        <p class="hint">Moving from another device? <a href="#/settings">Import a backup</a>.</p>
      </section>`;
    return;
  }

  const tagCounts = new Map();
  for (const p of pieces) {
    for (const t of p.tags || []) {
      const k = fold(t);
      const e = tagCounts.get(k) || { label: t, n: 0 };
      e.n++;
      tagCounts.set(k, e);
    }
  }
  // Drop selected tags that no longer exist.
  for (const t of [...libState.tags]) if (!tagCounts.has(t)) libState.tags.delete(t);
  const tagList = [...tagCounts.entries()].sort((a, b) => a[1].label.localeCompare(b[1].label));

  appEl.innerHTML = `
    <section class="library">
      <div class="lib-head">
        <h1>Repertoire <span class="count" id="count"></span></h1>
        <div class="toolbar">
          <label class="search">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="m20 20-3.5-3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
            <input type="search" id="q" placeholder="Search title, composer or tag" value="${esc(libState.q)}" autocomplete="off" aria-label="Search">
          </label>
          <select id="sort" aria-label="Sort by">
            <option value="title">Title A–Z</option>
            <option value="composer">Composer A–Z</option>
            <option value="recent">Recently added</option>
          </select>
        </div>
        ${tagList.length ? `<div class="tag-filter" role="group" aria-label="Filter by tag">
          ${tagList.map(([k, e]) => `<button type="button" class="chip${libState.tags.has(k) ? ' on' : ''}" data-tag="${esc(k)}" aria-pressed="${libState.tags.has(k)}">${esc(e.label)} <small>${e.n}</small></button>`).join('')}
        </div>` : ''}
      </div>
      <div class="grid" id="grid"></div>
    </section>`;

  const sortEl = $('#sort');
  sortEl.value = libState.sort;
  const thumbUrls = new Map();
  const thumbFor = (p) => {
    if (!p.thumb) return '';
    if (!thumbUrls.has(p.id)) thumbUrls.set(p.id, blobUrl(p.thumb));
    return thumbUrls.get(p.id);
  };

  const draw = () => {
    const q = fold(libState.q.trim());
    const words = q ? q.split(/\s+/) : [];
    let list = pieces.filter((p) => {
      const tags = (p.tags || []).map(fold);
      for (const t of libState.tags) if (!tags.includes(t)) return false;
      if (!words.length) return true;
      const hay = fold(`${p.title} ${p.composer} ${(p.tags || []).join(' ')}`);
      return words.every((wd) => hay.includes(wd));
    });
    const byText = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
    if (libState.sort === 'composer') list.sort((a, b) => byText(a.composer || '~', b.composer || '~') || byText(a.title, b.title));
    else if (libState.sort === 'recent') list.sort((a, b) => b.createdAt - a.createdAt);
    else list.sort((a, b) => byText(a.title, b.title));

    $('#count').textContent = list.length === pieces.length ? pieces.length : `${list.length} of ${pieces.length}`;
    $('#grid').innerHTML = list.length ? list.map((p) => `
      <a class="card" href="#/piece/${encodeURIComponent(p.id)}">
        <div class="thumb">${p.thumb ? `<img src="${thumbFor(p)}" alt="" loading="lazy">` : ''}</div>
        <div class="meta">
          <h2>${esc(p.title)}</h2>
          <p class="composer">${esc(p.composer || 'Unknown composer')}</p>
          <div class="card-foot">
            <span class="pages">${plural(p.pageIds.length, 'page')}</span>
            ${(p.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
          </div>
        </div>
      </a>`).join('') : `<p class="no-results">No pieces match. <button type="button" class="linklike" id="clear">Clear search and filters</button></p>`;
    const clear = $('#clear');
    if (clear) clear.onclick = () => { libState.q = ''; libState.tags.clear(); saveLibState(); renderLibrary(); };
  };

  $('#q').addEventListener('input', (e) => { libState.q = e.target.value; saveLibState(); draw(); });
  sortEl.addEventListener('change', () => { libState.sort = sortEl.value; saveLibState(); draw(); });
  $$('.tag-filter .chip').forEach((b) => b.addEventListener('click', () => {
    const k = b.dataset.tag;
    if (libState.tags.has(k)) libState.tags.delete(k); else libState.tags.add(k);
    b.classList.toggle('on');
    b.setAttribute('aria-pressed', libState.tags.has(k));
    saveLibState();
    draw();
  }));
  draw();
}

/* ------------------------------------------------------------------- piece */

async function renderPiece(id) {
  const piece = await store.getPiece(id);
  if (!piece) {
    appEl.innerHTML = `<div class="empty"><h2>Piece not found</h2><p><a class="btn" href="#/">Back to the library</a></p></div>`;
    return;
  }
  const pages = await store.getPages(piece);
  document.title = `${piece.title} · Repertoire`;

  appEl.innerHTML = `
    <article class="piece">
      <div class="piece-head no-print">
        <a href="#/" class="back" aria-label="Back to the library">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          Library
        </a>
        <div class="piece-title">
          <h1>${esc(piece.title)}</h1>
          <p class="composer">${esc(piece.composer || 'Unknown composer')}</p>
          <div class="piece-tags">
            <span class="pages">${plural(pages.length, 'page')}</span>
            ${(piece.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
          </div>
        </div>
        <div class="piece-actions">
          <a class="btn primary" id="play" href="#/play/${encodeURIComponent(piece.id)}/1">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            Full screen
          </a>
          <button type="button" class="btn" id="print">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M7 9V3h10v6M7 18H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M7 14h10v7H7z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>
            Print
          </button>
          <a class="btn" href="#/edit/${encodeURIComponent(piece.id)}">Edit</a>
        </div>
      </div>
      <div class="sheets">
        ${pages.map((p, i) => `
          <figure class="sheet-wrap">
            <a href="#/play/${encodeURIComponent(piece.id)}/${i + 1}" class="sheet-link" title="Open full screen">
              <img class="sheet" src="${blobUrl(p.image)}" alt="${esc(piece.title)}, page ${i + 1} of ${pages.length}">
            </a>
            ${pages.length > 1 ? `<figcaption class="no-print">Page ${i + 1} of ${pages.length}</figcaption>` : ''}
          </figure>`).join('')}
      </div>
    </article>`;

  $('#print').addEventListener('click', async () => {
    // Make sure every page image has loaded before the print dialog opens.
    await Promise.all($$('.sheet').map((img) => (img.complete ? null : img.decode().catch(() => null))));
    window.print();
  });
}

/* ---------------------------------------------------------- full screen */

const FIT_KEY = 'repertoire.fit';

async function renderPlayer(id, startPage) {
  const piece = await store.getPiece(id);
  if (!piece) { go('#/'); return; }
  const pages = await store.getPages(piece);
  if (!pages.length) { go('#/piece/' + encodeURIComponent(id)); return; }
  const total = pages.length;
  let idx = Math.min(Math.max(startPage, 1), total) - 1;
  let fit = localStorage.getItem(FIT_KEY) === 'width' ? 'width' : 'page';
  const fsEnabled = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  const closeHref = '#/piece/' + encodeURIComponent(piece.id);
  document.title = `${piece.title} · Repertoire`;

  appEl.innerHTML = `
    <div class="player fit-${fit}" id="player">
      <div class="player-bar" id="pbar">
        <a class="pbtn" href="${closeHref}" aria-label="Close full screen" title="Close (Esc)">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
        </a>
        <div class="ptitle"><strong>${esc(piece.title)}</strong><span>${esc(piece.composer || '')}</span></div>
        ${total > 1 ? `<div class="pnav">
          <button type="button" class="pbtn" id="pprev" aria-label="Previous page" title="Previous page (←)">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <span class="pcount" id="pcount" aria-live="polite"></span>
          <button type="button" class="pbtn" id="pnext" aria-label="Next page" title="Next page (→)">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>` : ''}
        <button type="button" class="pbtn" id="pfit"></button>
        ${fsEnabled ? `<button type="button" class="pbtn" id="pfs" aria-label="Fill the whole screen" title="Fill the whole screen">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>` : ''}
      </div>
      <div class="stage" id="stage">
        ${pages.map((p, i) => `<img class="pimg" src="${blobUrl(p.image)}" alt="${esc(piece.title)}, page ${i + 1} of ${total}"${i === idx ? '' : ' hidden'}>`).join('')}
      </div>
    </div>`;
  document.body.classList.add('playing');

  const player = $('#player');
  const stage = $('#stage');
  const imgs = $$('.pimg', stage);
  const fitBtn = $('#pfit');

  const drawFit = () => {
    player.classList.toggle('fit-page', fit === 'page');
    player.classList.toggle('fit-width', fit === 'width');
    fitBtn.innerHTML = fit === 'page'
      ? '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="lbl">Full width</span>'
      : '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="6" y="3" width="12" height="18" rx="1.5" fill="none" stroke="currentColor" stroke-width="2"/></svg><span class="lbl">Whole page</span>';
    fitBtn.title = (fit === 'page' ? 'Bigger notes, scroll down to read' : 'Show the whole page') + ' (F)';
    fitBtn.setAttribute('aria-label', fit === 'page' ? 'Switch to full width' : 'Switch to whole page');
  };

  const show = (i) => {
    idx = i;
    imgs.forEach((img, k) => { img.hidden = k !== i; });
    stage.scrollTop = 0;
    if (total > 1) {
      $('#pcount').textContent = `${i + 1} / ${total}`;
      $('#pprev').disabled = i === 0;
      $('#pnext').disabled = i === total - 1;
    }
    const hash = `#/play/${encodeURIComponent(piece.id)}/${i + 1}`;
    history.replaceState(null, '', hash);
    currentHash = location.hash;
  };

  // In full-width mode a "next" first scrolls down the page, then turns it.
  const atBottom = () => stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 4;
  const atTop = () => stage.scrollTop <= 4;
  const step = () => Math.round(stage.clientHeight * 0.85);
  const next = () => {
    if (fit === 'width' && !atBottom()) stage.scrollBy({ top: step(), behavior: 'smooth' });
    else if (idx < total - 1) show(idx + 1);
  };
  const prev = () => {
    if (fit === 'width' && !atTop()) stage.scrollBy({ top: -step(), behavior: 'smooth' });
    else if (idx > 0) show(idx - 1);
  };
  const toggleFit = () => {
    fit = fit === 'page' ? 'width' : 'page';
    localStorage.setItem(FIT_KEY, fit);
    drawFit();
    stage.scrollTop = 0;
  };

  // Controls hide after a few seconds; tap the music (or move the mouse) to bring them back.
  let idleTimer;
  const wake = () => {
    player.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => player.classList.add('idle'), 3500);
  };
  const sleep = () => { clearTimeout(idleTimer); player.classList.add('idle'); };
  // Touch toggles the buttons; with a mouse, moving it already shows them, so a click just keeps them.
  let lastPointer = 'mouse';
  stage.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; });
  stage.addEventListener('click', () => {
    if (lastPointer === 'mouse' || player.classList.contains('idle')) wake(); else sleep();
  });
  player.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') wake(); });
  $('#pbar').addEventListener('click', wake);

  if (total > 1) {
    $('#pprev').addEventListener('click', prev);
    $('#pnext').addEventListener('click', next);
  }
  fitBtn.addEventListener('click', toggleFit);

  // Keyboard and Bluetooth page-turner pedals (they send arrow / Page Up/Down keys).
  const onKey = (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    switch (e.key) {
      case 'ArrowRight': case 'ArrowDown': case 'PageDown': case ' ': case 'Enter':
        e.preventDefault(); next(); break;
      case 'ArrowLeft': case 'ArrowUp': case 'PageUp': case 'Backspace':
        e.preventDefault(); prev(); break;
      case 'Home': e.preventDefault(); show(0); break;
      case 'End': e.preventDefault(); show(total - 1); break;
      case 'f': case 'F': e.preventDefault(); toggleFit(); break;
      case 'Escape':
        if (!(document.fullscreenElement || document.webkitFullscreenElement)) go(closeHref);
        break;
      default:
    }
  };
  document.addEventListener('keydown', onKey);

  // Fill the whole screen (where the browser allows it, e.g. iPad, Android, computers).
  const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  const exitFs = () => {
    if (!isFs()) return;
    (document.exitFullscreen || document.webkitExitFullscreen).call(document)?.catch?.(() => {});
  };
  const onFsChange = () => {
    const b = $('#pfs');
    if (b) b.classList.toggle('on', isFs());
  };
  if (fsEnabled) {
    $('#pfs').addEventListener('click', () => {
      if (isFs()) { exitFs(); return; }
      const el = document.documentElement;
      const r = (el.requestFullscreen || el.webkitRequestFullscreen).call(el);
      if (r && r.catch) r.catch(() => toast('This browser does not allow full screen here.', true));
    });
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
  }

  // Keep the screen on while the music is open.
  let wakeLock = null;
  const lockScreen = async () => {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch (_) { /* not allowed or not supported */ }
  };
  const onVisible = () => { if (document.visibilityState === 'visible') lockScreen(); };
  document.addEventListener('visibilitychange', onVisible);
  lockScreen();

  viewCleanup = () => {
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVisible);
    document.removeEventListener('fullscreenchange', onFsChange);
    document.removeEventListener('webkitfullscreenchange', onFsChange);
    clearTimeout(idleTimer);
    if (wakeLock) wakeLock.release().catch(() => {});
    exitFs();
    document.body.classList.remove('playing');
  };

  drawFit();
  show(idx);
  wake();
  if (!localStorage.getItem('repertoire.playerHint')) {
    localStorage.setItem('repertoire.playerHint', '1');
    toast('Tap the music to show or hide the buttons');
  }
}

/* ------------------------------------------------------------------ editor */

async function renderEditor(id) {
  const isNew = !id;
  let piece;
  let pages = [];
  if (isNew) {
    piece = { id: uid(), title: '', composer: '', tags: [], pageIds: [], createdAt: Date.now() };
  } else {
    piece = await store.getPiece(id);
    if (!piece) { appEl.innerHTML = `<div class="empty"><h2>Piece not found</h2><p><a class="btn" href="#/">Back to the library</a></p></div>`; return; }
    pages = (await store.getPages(piece)).map((p) => ({ ...p, busy: false }));
  }
  const originalIds = new Set(pages.map((p) => p.id));
  const allPieces = await store.allPieces();
  const knownTags = new Map();
  allPieces.forEach((p) => (p.tags || []).forEach((t) => { if (!knownTags.has(fold(t))) knownTags.set(fold(t), t); }));
  const composers = [...new Set(allPieces.map((p) => p.composer).filter(Boolean))].sort();
  let defaultMode = localStorage.getItem(DEFAULT_MODE_KEY) || 'clean';
  if (!MODES[defaultMode]) defaultMode = 'clean';
  let dirty = false;
  let saving = false;
  const pageUrls = new Map(); // page.id -> object URL of processed image

  document.title = `${isNew ? 'Add piece' : 'Edit ' + piece.title} · Repertoire`;
  appEl.innerHTML = `
    <form class="editor" id="form" novalidate>
      <div class="editor-head">
        <a href="${isNew ? '#/' : '#/piece/' + encodeURIComponent(piece.id)}" class="back">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          Cancel
        </a>
        <h1>${isNew ? 'Add a piece' : 'Edit piece'}</h1>
      </div>

      <div class="fields">
        <label class="field">
          <span>Title <em>required</em></span>
          <input name="title" id="title" required value="${esc(piece.title)}" placeholder="e.g. Für Elise" autocomplete="off">
        </label>
        <label class="field">
          <span>Composer</span>
          <input name="composer" id="composer" list="composer-list" value="${esc(piece.composer)}" placeholder="e.g. Ludwig van Beethoven" autocomplete="off">
          <datalist id="composer-list">${composers.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
        </label>
        <label class="field wide">
          <span>Tags <em>separate with commas</em></span>
          <input name="tags" id="tags" value="${esc((piece.tags || []).join(', '))}" placeholder="e.g. current, grade 2, recital" autocomplete="off">
        </label>
        ${knownTags.size ? `<div class="tag-suggest wide" aria-label="Existing tags">
          ${[...knownTags.values()].sort((a, b) => a.localeCompare(b)).map((t) => `<button type="button" class="chip small" data-add-tag="${esc(t)}">+ ${esc(t)}</button>`).join('')}
        </div>` : ''}
      </div>

      <section class="pages-section">
        <div class="pages-head">
          <h2>Pages</h2>
          <label class="mode-default">
            New pages:
            <select id="default-mode">
              ${Object.entries(MODES).map(([k, v]) => `<option value="${k}"${k === defaultMode ? ' selected' : ''}>${v}</option>`).join('')}
            </select>
          </label>
        </div>
        <div class="page-grid" id="page-grid"></div>
        <label class="dropzone" id="dropzone">
          <input type="file" id="files" accept="image/*" multiple>
          <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path d="M12 16V4m0 0-5 5m5-5 5 5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <strong>Add page photos</strong>
          <span>Tap to choose, or drop images here. Select several at once for a multi-page piece.</span>
        </label>
      </section>

      <div class="editor-actions">
        ${isNew ? '' : '<button type="button" class="btn danger" id="delete">Delete piece</button>'}
        <span class="spacer"></span>
        <a class="btn" href="${isNew ? '#/' : '#/piece/' + encodeURIComponent(piece.id)}">Cancel</a>
        <button type="submit" class="btn primary" id="save">Save</button>
      </div>
    </form>
    <div class="lightbox" id="lightbox" hidden>
      <div class="lb-bar">
        <span id="lb-label"></span>
        <button type="button" class="btn" id="lb-toggle">Show original</button>
        <button type="button" class="btn" id="lb-close">Close</button>
      </div>
      <div class="lb-body"><img id="lb-img" alt=""></div>
    </div>`;

  const grid = $('#page-grid');
  const markDirty = () => { dirty = true; };
  ['title', 'composer', 'tags'].forEach((n) => $('#' + n).addEventListener('input', markDirty));

  leaveGuard = (silent) => {
    if (!dirty || saving) return true;
    if (silent) return false;
    return confirm('Leave without saving? Your changes will be lost.');
  };

  const urlFor = (p) => {
    if (!p.image) return '';
    if (!pageUrls.has(p.id)) pageUrls.set(p.id, blobUrl(p.image));
    return pageUrls.get(p.id);
  };
  const dropUrl = (p) => {
    const u = pageUrls.get(p.id);
    if (u) { URL.revokeObjectURL(u); pageUrls.delete(p.id); }
  };

  const drawPages = () => {
    grid.innerHTML = pages.map((p, i) => `
      <div class="page-card${p.busy ? ' busy' : ''}${p.error ? ' failed' : ''}" data-id="${esc(p.id)}">
        <button type="button" class="page-thumb" data-act="view" aria-label="Preview page ${i + 1}" ${p.image ? '' : 'disabled'}>
          ${p.image ? `<img src="${urlFor(p)}" alt="">` : ''}
          ${p.busy ? '<span class="spinner" aria-label="Processing"></span>' : ''}
          ${p.error ? `<span class="err">${esc(p.error)}</span>` : ''}
          <span class="page-no">${i + 1}</span>
        </button>
        <div class="page-controls">
          <select data-act="mode" aria-label="Clean-up for page ${i + 1}" ${p.busy ? 'disabled' : ''}>
            ${Object.entries(MODES).map(([k, v]) => `<option value="${k}"${k === p.mode ? ' selected' : ''}>${v}</option>`).join('')}
          </select>
          <div class="ctl-row">
            <button type="button" class="ctl" data-act="rotl" title="Rotate left" aria-label="Rotate page ${i + 1} left" ${p.busy ? 'disabled' : ''}>⟲</button>
            <button type="button" class="ctl" data-act="rotr" title="Rotate right" aria-label="Rotate page ${i + 1} right" ${p.busy ? 'disabled' : ''}>⟳</button>
            <button type="button" class="ctl" data-act="up" title="Move earlier" aria-label="Move page ${i + 1} earlier" ${i === 0 ? 'disabled' : ''}>←</button>
            <button type="button" class="ctl" data-act="down" title="Move later" aria-label="Move page ${i + 1} later" ${i === pages.length - 1 ? 'disabled' : ''}>→</button>
            <button type="button" class="ctl del" data-act="del" title="Remove page" aria-label="Remove page ${i + 1}">✕</button>
          </div>
        </div>
      </div>`).join('');
  };

  // Process pages one at a time to keep memory low on phones.
  let queue = Promise.resolve();
  const reprocess = (p) => {
    p.busy = true;
    p.error = null;
    p.token = (p.token || 0) + 1;
    const token = p.token;
    drawPages();
    queue = queue.then(async () => {
      if (!pages.includes(p) || p.token !== token) return;
      try {
        const img = await processImage(p.original, p.mode, p.rotation);
        if (p.token !== token) return;
        dropUrl(p);
        p.image = img;
      } catch (e) {
        console.error(e);
        p.error = 'Could not read this image';
      }
      if (p.token === token) p.busy = false;
      drawPages();
    });
    return queue;
  };

  const addFiles = (files) => {
    const imgs = [...files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif|bmp)$/i.test(f.name));
    if (!imgs.length) { toast('Those files are not images.', true); return; }
    imgs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const f of imgs) {
      const p = { id: uid(), pieceId: piece.id, original: f, image: null, mode: defaultMode, rotation: 0 };
      pages.push(p);
      reprocess(p);
    }
    markDirty();
  };

  $('#files').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, () => dz.classList.remove('over')));
  dz.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); });

  $('#default-mode').addEventListener('change', (e) => {
    defaultMode = e.target.value;
    localStorage.setItem(DEFAULT_MODE_KEY, defaultMode);
  });

  $$('[data-add-tag]').forEach((b) => b.addEventListener('click', () => {
    const input = $('#tags');
    const tags = parseTags(input.value);
    if (!tags.some((t) => fold(t) === fold(b.dataset.addTag))) tags.push(b.dataset.addTag);
    input.value = tags.join(', ');
    markDirty();
  }));

  grid.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.tagName === 'SELECT') return;
    const card = btn.closest('.page-card');
    const i = pages.findIndex((p) => p.id === card.dataset.id);
    if (i < 0) return;
    const p = pages[i];
    switch (btn.dataset.act) {
      case 'view': openLightbox(i); return;
      case 'rotl': p.rotation = (p.rotation + 270) % 360; reprocess(p); break;
      case 'rotr': p.rotation = (p.rotation + 90) % 360; reprocess(p); break;
      case 'up': if (i > 0) { [pages[i - 1], pages[i]] = [pages[i], pages[i - 1]]; drawPages(); } break;
      case 'down': if (i < pages.length - 1) { [pages[i + 1], pages[i]] = [pages[i], pages[i + 1]]; drawPages(); } break;
      case 'del':
        if (!confirm(`Remove page ${i + 1}?`)) return;
        p.token = (p.token || 0) + 1;
        dropUrl(p);
        pages.splice(i, 1);
        drawPages();
        break;
      default: return;
    }
    markDirty();
  });
  grid.addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-act="mode"]');
    if (!sel) return;
    const p = pages.find((x) => x.id === sel.closest('.page-card').dataset.id);
    p.mode = sel.value;
    reprocess(p);
    markDirty();
  });

  // Lightbox preview with before/after.
  const lb = $('#lightbox');
  const lbImg = $('#lb-img');
  let lbIndex = 0;
  let lbOriginal = false;
  let lbOrigUrl = null;
  const showLb = () => {
    const p = pages[lbIndex];
    if (lbOrigUrl) { URL.revokeObjectURL(lbOrigUrl); lbOrigUrl = null; }
    if (lbOriginal) { lbOrigUrl = URL.createObjectURL(p.original); lbImg.src = lbOrigUrl; } else lbImg.src = urlFor(p);
    $('#lb-label').textContent = `Page ${lbIndex + 1} · ${lbOriginal ? 'original photo' : MODES[p.mode].toLowerCase()}`;
    $('#lb-toggle').textContent = lbOriginal ? 'Show result' : 'Show original';
  };
  const openLightbox = (i) => { lbIndex = i; lbOriginal = false; lb.hidden = false; document.body.classList.add('noscroll'); showLb(); };
  const closeLightbox = () => {
    lb.hidden = true;
    document.body.classList.remove('noscroll');
    if (lbOrigUrl) { URL.revokeObjectURL(lbOrigUrl); lbOrigUrl = null; }
  };
  $('#lb-toggle').addEventListener('click', () => { lbOriginal = !lbOriginal; showLb(); });
  $('#lb-close').addEventListener('click', closeLightbox);
  lb.addEventListener('click', (e) => { if (e.target === lb || e.target.classList.contains('lb-body')) closeLightbox(); });
  document.addEventListener('keydown', function onKey(e) {
    if (!document.body.contains(lb)) { document.removeEventListener('keydown', onKey); return; }
    if (e.key === 'Escape' && !lb.hidden) closeLightbox();
  });

  if (!isNew) {
    const del = $('#delete');
    del.addEventListener('click', async () => {
      if (!confirm(`Delete “${piece.title}” and all its pages? This cannot be undone.`)) return;
      await store.deletePiece(piece);
      dirty = false;
      toast('Piece deleted');
      go('#/');
    });
  }

  $('#form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('#title').value.trim();
    if (!title) { toast('Please give the piece a title.', true); $('#title').focus(); return; }
    if (!pages.length) { toast('Add at least one page photo.', true); return; }
    if (pages.some((p) => p.busy)) { toast('Still processing pages, one moment…'); await queue; }
    if (pages.some((p) => p.error || !p.image)) { toast('Remove the pages that could not be read first.', true); return; }

    saving = true;
    const saveBtn = $('#save');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
    try {
      const thumb = await makeThumb(pages[0].image);
      const record = {
        ...piece,
        title,
        composer: $('#composer').value.trim(),
        tags: parseTags($('#tags').value),
        pageIds: pages.map((p) => p.id),
        thumb,
        updatedAt: Date.now(),
      };
      const pageRecords = pages.map((p) => ({
        id: p.id, pieceId: piece.id, original: p.original, image: p.image, mode: p.mode, rotation: p.rotation,
      }));
      const removed = [...originalIds].filter((pid) => !pages.some((p) => p.id === pid));
      await store.savePiece(record, pageRecords, removed);
      if (isNew) askPersistence();
      dirty = false;
      toast(isNew ? 'Piece added' : 'Changes saved');
      go('#/piece/' + encodeURIComponent(piece.id));
    } catch (err) {
      console.error(err);
      saving = false;
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save';
      const full = err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message));
      toast(full ? 'This device is out of storage space for the app.' : 'Could not save: ' + (err.message || err), true);
    }
  });

  drawPages();
  if (isNew) $('#title').focus();
}

/* ---------------------------------------------------------------- settings */

async function renderSettings() {
  document.title = 'Storage & backup · Repertoire';
  const pieces = await store.allPieces();
  const pageCount = pieces.reduce((s, p) => s + p.pageIds.length, 0);
  let persisted = null;
  let estimate = null;
  try { if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted(); } catch (_) { /* ignore */ }
  try { if (navigator.storage && navigator.storage.estimate) estimate = await navigator.storage.estimate(); } catch (_) { /* ignore */ }
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const lastBackup = Number(localStorage.getItem('repertoire.lastBackup')) || 0;

  appEl.innerHTML = `
    <section class="settings">
      <a href="#/" class="back">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        Library
      </a>
      <h1>Storage &amp; backup</h1>

      <div class="panel">
        <h2>On this device</h2>
        <dl class="stats">
          <div><dt>Pieces</dt><dd>${pieces.length}</dd></div>
          <div><dt>Pages</dt><dd>${pageCount}</dd></div>
          <div><dt>Space used</dt><dd>${estimate ? formatBytes(estimate.usage) : '?'}</dd></div>
          <div><dt>Kept permanently</dt><dd>${persisted === null ? 'Unknown' : persisted ? 'Yes' : 'Not yet'}</dd></div>
        </dl>
        <p>Your pieces are saved in this browser's own storage, so they stay when you close the app or restart the device. They are <strong>not</strong> uploaded anywhere: another phone or computer will not see them unless you move a backup there.</p>
        ${persisted === false ? `<p><button type="button" class="btn" id="persist">Ask the browser to keep the data permanently</button></p>` : ''}
        ${standalone ? '' : `<p class="note"><strong>Tip:</strong> install the app for the safest storage. On iPhone or iPad: open this page in Safari, tap Share, then <em>Add to Home Screen</em>. On Android or a computer with Chrome or Edge: use <em>Install app</em> from the browser menu. Safari can clear the data of websites that are not opened for a few weeks, but not of apps on the Home Screen.</p>`}
      </div>

      <div class="panel">
        <h2>Backup</h2>
        <p>A backup is one <code>.zip</code> file with every piece and page photo. Keep a copy somewhere safe (Google Drive, iCloud, email), and use it to move the repertoire to another device.</p>
        <p class="muted">${lastBackup ? `Last backup made on this device: ${new Date(lastBackup).toLocaleDateString()}.` : 'No backup made on this device yet.'}</p>
        <div class="row">
          <button type="button" class="btn primary" id="export" ${pieces.length ? '' : 'disabled'}>Download backup</button>
          <label class="btn">
            Import backup
            <input type="file" id="import" accept=".zip,application/zip" hidden>
          </label>
        </div>
        <p class="muted small">Importing adds the pieces from the backup and updates ones that already exist. Nothing is deleted.</p>
      </div>
    </section>`;

  const persistBtn = $('#persist');
  if (persistBtn) {
    persistBtn.addEventListener('click', async () => {
      const ok = await askPersistence();
      toast(ok ? 'The browser will keep the data permanently.' : 'The browser declined for now. Installing the app usually helps.', !ok);
      renderSettings();
    });
  }

  $('#export').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Preparing…';
    try {
      const blob = await exportBackup();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `repertoire-backup-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      localStorage.setItem('repertoire.lastBackup', String(Date.now()));
      toast('Backup downloaded');
      renderSettings();
    } catch (err) {
      console.error(err);
      toast('Could not make the backup: ' + (err.message || err), true);
      btn.disabled = false;
      btn.textContent = 'Download backup';
    }
  });

  $('#import').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const n = await importBackup(file);
      askPersistence();
      toast(`Imported ${plural(n, 'piece')}`);
      renderSettings();
    } catch (err) {
      console.error(err);
      toast(err.message || 'Could not import this file.', true);
    }
  });
}

async function exportBackup() {
  const pieces = await store.allPieces();
  const pages = await store.allPages();
  const files = [];
  const meta = {
    app: 'piano-repertoire',
    version: 1,
    exportedAt: new Date().toISOString(),
    pieces: pieces.map(({ thumb, ...p }) => p),
    pages: pages.map(({ original, image, ...p }) => p),
  };
  files.push({ name: 'repertoire.json', blob: new Blob([JSON.stringify(meta, null, 2)], { type: 'application/json' }) });
  for (const p of pieces) if (p.thumb) files.push({ name: `thumbs/${p.id}.jpg`, blob: p.thumb });
  for (const p of pages) {
    files.push({ name: `pages/${p.id}.jpg`, blob: p.image });
    files.push({ name: `originals/${p.id}${extFor(p.original)}`, blob: p.original });
  }
  return makeZip(files);
}

function extFor(blob) {
  const t = (blob && blob.type) || '';
  if (t.includes('png')) return '.png';
  if (t.includes('webp')) return '.webp';
  if (t.includes('heic')) return '.heic';
  if (t.includes('gif')) return '.gif';
  return '.jpg';
}

function typeFor(name) {
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.heic')) return 'image/heic';
  if (name.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

async function importBackup(file) {
  const entries = await readZip(file);
  const metaBlob = entries.get('repertoire.json');
  if (!metaBlob) throw new Error('This is not a Repertoire backup file.');
  const meta = JSON.parse(await metaBlob.text());
  if (meta.app !== 'piano-repertoire' || !Array.isArray(meta.pieces)) throw new Error('This is not a Repertoire backup file.');
  const findOriginal = (id) => {
    for (const [name, blob] of entries) {
      if (name.startsWith(`originals/${id}.`)) return new Blob([blob], { type: typeFor(name) });
    }
    return null;
  };
  let count = 0;
  for (const piece of meta.pieces) {
    const pages = [];
    for (const pm of meta.pages.filter((p) => p.pieceId === piece.id)) {
      const img = entries.get(`pages/${pm.id}.jpg`);
      if (!img) continue;
      const image = new Blob([img], { type: 'image/jpeg' });
      pages.push({ ...pm, image, original: findOriginal(pm.id) || image });
    }
    if (!pages.length) continue;
    const thumbEntry = entries.get(`thumbs/${piece.id}.jpg`);
    const thumb = thumbEntry ? new Blob([thumbEntry], { type: 'image/jpeg' }) : await makeThumb(pages[0].image);
    const pageIds = piece.pageIds.filter((id) => pages.some((p) => p.id === id));
    // Remove pages of an existing copy of this piece that the backup no longer has.
    const existing = await store.getPiece(piece.id);
    const removed = existing ? existing.pageIds.filter((id) => !pageIds.includes(id)) : [];
    await store.savePiece({ ...piece, pageIds, thumb }, pages, removed);
    count++;
  }
  return count;
}

/* ------------------------------------------------------------------- start */

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker not registered', e));
  });
}

if (!window.indexedDB) {
  appEl.innerHTML = '<div class="empty"><h2>Storage is not available</h2><p>This browser does not allow the app to save data (private browsing can cause this). Please open it in a normal window.</p></div>';
} else {
  route();
}
