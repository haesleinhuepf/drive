// Browser-side cache of OpenStreetMap tiles (IndexedDB). Sits between the
// mapdata/ folder and the Overpass servers: tiles downloaded from Overpass are
// stored here so they load instantly on the next visit, and can be exported as
// one zip file to be put into mapdata/.
const DB_NAME = 'drive-osm';
const STORE = 'tiles';

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in globalThis)) { reject(new Error('IndexedDB not available')); return; }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

async function run(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// key: tile file name without folder, e.g. "51.33256_12.37901.json"
const keyOf = (file) => file.split('/').pop();

export async function getCachedTile(file) {
  const entry = await run('readonly', (s) => s.get(keyOf(file)));
  return Array.isArray(entry?.elements) ? entry.elements : null;
}

export function putCachedTile(file, elements) {
  return run('readwrite', (s) => s.put({ elements, saved: Date.now() }, keyOf(file)));
}

export function countCachedTiles() {
  return run('readonly', (s) => s.count());
}

export function clearCachedTiles() {
  return run('readwrite', (s) => s.clear());
}

// All cached tiles as [{ name, elements }]
export async function allCachedTiles() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const out = [];
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) { resolve(out); return; }
      out.push({ name: cur.key, elements: cur.value.elements });
      cur.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

// ---------- zip export ----------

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

async function deflateRaw(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null; // e.g. 'deflate-raw' not supported: store uncompressed
  }
}

// Build a zip archive (deflated when the browser supports it, otherwise stored)
// from [{ name, data: Uint8Array }].
async function buildZip(files) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const deflated = await deflateRaw(f.data);
    const method = deflated && deflated.length < f.data.length ? 8 : 0;
    const body = method ? deflated : f.data;

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, method, true);
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, body.length, true);
    local.setUint32(22, f.data.length, true);
    local.setUint16(26, name.length, true);
    parts.push(local, name, body);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, method, true);
    cd.setUint16(12, dosTime, true);
    cd.setUint16(14, dosDate, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, body.length, true);
    cd.setUint32(24, f.data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(cd, name);

    offset += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((a, p) => a + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

// Zip of all cached tiles, ready to be unpacked into mapdata/. Resolves to
// { blob, count }.
export async function exportCachedTilesZip() {
  const tiles = await allCachedTiles();
  const enc = new TextEncoder();
  const files = tiles.map((t) => ({ name: t.name, data: enc.encode(JSON.stringify({ elements: t.elements })) }));
  return { blob: await buildZip(files), count: files.length };
}
