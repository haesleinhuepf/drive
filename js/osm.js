// Client-side access to OpenStreetMap data through the public Overpass API.
import { logEvent, hostOf } from './log.js';
import { getCachedTile, putCachedTile } from './tilecache.js';
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://ovp.dresel.systems/api/interpreter'
];

export function tileFilename(south, west, north, east) {
  const lat = ((south + north) / 2).toFixed(5);
  const lon = ((west + east) / 2).toFixed(5);
  return `mapdata/${lat}_${lon}.json`;
}

const REQUEST_TIMEOUT = 20000;
const MAX_ATTEMPTS_PER_SERVER = 2; // per tile, over the whole session
const attemptsPerTile = new Map(); // tile filename -> attempts per endpoint
let rotation = 0;

// fetch that aborts with the caller's signal or after `ms` milliseconds
async function fetchWithTimeout(url, options, signal, ms) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort);
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    if (e.name === 'AbortError') throw new Error(`timeout after ${ms / 1000} s`);
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Look for the tile in the caches: level 1 is the local mapdata folder, level 2
// the browser cache (IndexedDB). Resolves to { elements, source } with source
// 'cache' or 'browser', or null when the tile is in neither.
export async function loadCachedOsm(south, west, north, east, signal) {
  const file = tileFilename(south, west, north, east);
  try {
    const cached = await fetch(file, { signal });
    if (cached.ok) {
      const json = await cached.json();
      if (Array.isArray(json.elements)) {
        logEvent(`✓ ${file} (${json.elements.length} elements)`, 'ok');
        return { elements: json.elements, source: 'cache' };
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') throw e;
  }
  try {
    const elements = await getCachedTile(file);
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    if (elements) {
      logEvent(`✓ browser cache ${file.split('/').pop()} (${elements.length} elements)`, 'ok');
      return { elements, source: 'browser' };
    }
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    logEvent(`· browser cache unavailable: ${e.message || e}`, 'info');
  }
  logEvent(`· ${file} not cached`, 'info');
  return null;
}

// Download the tile from the Overpass servers.
export async function downloadOsm(south, west, north, east, signal, onProgress = () => {}) {
  const file = tileFilename(south, west, north, east);
  const bb = `${south},${west},${north},${east}`;
  const query = `[out:json][timeout:30];(
    way["highway"]["highway"!~"^(steps|proposed|construction|corridor|elevator)$"]["tunnel"!="yes"](${bb});
    way["building"](${bb});
    relation["building"]["type"="multipolygon"](${bb});
    way["waterway"~"^(river|stream|canal)$"](${bb});
    way["natural"~"^(water|wood)$"](${bb});
    way["landuse"~"^(forest|grass|meadow|recreation_ground|village_green|cemetery|farmland|residential|industrial|commercial|retail)$"](${bb});
    way["leisure"~"^(park|garden|pitch|playground|golf_course)$"](${bb});
    node["natural"="tree"](${bb});
  );out geom;`;
  // Attempts per server are remembered per tile across calls, so a tile that is
  // re-queued after a failure continues with the servers it has used least.
  let counts = attemptsPerTile.get(file);
  if (!counts) attemptsPerTile.set(file, counts = new Array(ENDPOINTS.length).fill(0));
  let lastError = new Error(`all Overpass servers already tried ${MAX_ATTEMPTS_PER_SERVER}× for ${file}`);
  let prev = -1;
  for (;;) {
    const idx = pickEndpoint(counts, prev);
    if (idx < 0) break;
    counts[idx]++;
    prev = idx;
    const url = ENDPOINTS[idx];
    const host = hostOf(url);
    const used = counts.reduce((a, b) => a + b, 0);
    logEvent(`… requesting ${host}`, 'info');
    onProgress(`${host} (attempt ${used}/${ENDPOINTS.length * MAX_ATTEMPTS_PER_SERVER})`);
    const t0 = performance.now();
    try {
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }, signal, REQUEST_TIMEOUT);
      if (!res.ok) throw new Error('Overpass error ' + res.status);
      const json = await res.json();
      if (json?.remark) throw new Error(`Overpass error: ${json.remark}`);
      if (!Array.isArray(json?.elements)) throw new Error('Invalid Overpass response (missing elements)');
      const elements = json.elements;
      logEvent(`✓ ${host} (${elements.length} elements, ${((performance.now() - t0) / 1000).toFixed(1)} s)`, 'ok');
      attemptsPerTile.delete(file);
      putCachedTile(file, elements).catch((e) => logEvent(`· could not store ${file} in browser cache: ${e.message || e}`, 'info'));
      return { elements, source: 'osm' };
    } catch (e) {
      if (e.name === 'AbortError') {
        counts[idx]--; // cancelled by us, not a server failure
        throw e;
      }
      logEvent(`✗ ${host}: ${e.message || e}`, 'err');
      lastError = e;
      if (pickEndpoint(counts, prev) < 0) break;
      onProgress(`waiting before next attempt (${host} failed)`);
      await new Promise((r) => setTimeout(r, 400 * used));
    }
  }
  logEvent(`✗ all Overpass servers tried ${MAX_ATTEMPTS_PER_SERVER}× for ${file}, giving up`, 'err');
  throw lastError;
}

// Pick the server used least for this tile, never the one just tried (unless it
// is the only one left), never one that reached the limit. Ties are broken by a
// global rotation so concurrently loading tiles spread across servers.
function pickEndpoint(counts, prev) {
  let best = -1;
  for (let k = 0; k < ENDPOINTS.length; k++) {
    const i = (rotation + k) % ENDPOINTS.length;
    if (counts[i] >= MAX_ATTEMPTS_PER_SERVER || i === prev) continue;
    if (best < 0 || counts[i] < counts[best]) best = i;
  }
  if (best < 0 && prev >= 0 && counts[prev] < MAX_ATTEMPTS_PER_SERVER) best = prev;
  if (best >= 0) rotation = (best + 1) % ENDPOINTS.length;
  return best;
}
