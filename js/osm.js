// Client-side access to OpenStreetMap data through the public Overpass API.
import { logEvent, hostOf } from './log.js';
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

export function tileFilename(south, west, north, east) {
  const lat = ((south + north) / 2).toFixed(5);
  const lon = ((west + east) / 2).toFixed(5);
  return `mapdata/${lat}_${lon}.json`;
}

const REQUEST_TIMEOUT = 45000;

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

export async function fetchOsm(south, west, north, east, signal, onProgress = () => {}) {
  const file = tileFilename(south, west, north, east);
  onProgress('checking local cache');
  try {
    const cached = await fetch(file, { signal });
    if (cached.ok) {
      const json = await cached.json();
      if (Array.isArray(json.elements)) {
        logEvent(`✓ ${file} (${json.elements.length} elements)`, 'ok');
        return { elements: json.elements, source: 'cache' };
      }
    }
    logEvent(`· ${file} not cached`, 'info');
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    logEvent(`· ${file} not cached`, 'info');
  }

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
  let lastError;
  for (let attempt = 0; attempt < ENDPOINTS.length * 2; attempt++) {
    const url = ENDPOINTS[attempt % ENDPOINTS.length];
    const host = hostOf(url);
    logEvent(`… requesting ${host}`, 'info');
    onProgress(`${host} (attempt ${attempt + 1}/${ENDPOINTS.length * 2})`);
    const t0 = performance.now();
    try {
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }, signal, REQUEST_TIMEOUT);
      if (!res.ok) throw new Error('Overpass error ' + res.status);
      const json = await res.json();
      const elements = json.elements || [];
      logEvent(`✓ ${host} (${elements.length} elements, ${((performance.now() - t0) / 1000).toFixed(1)} s)`, 'ok');
      return { elements, source: 'osm' };
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      logEvent(`✗ ${host}: ${e.message || e}`, 'err');
      lastError = e;
      onProgress(`waiting before next attempt (${host} failed)`);
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  logEvent('✗ all Overpass servers failed, retrying later', 'err');
  throw lastError;
}
