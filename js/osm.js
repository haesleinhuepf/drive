// Client-side access to OpenStreetMap data through the public Overpass API.
import { logEvent, hostOf } from './log.js';
import { getCachedTile, putCachedTile } from './tilecache.js';
const ENDPOINTS = [
  //'https://overpass-api.de/api/interpreter',
  //'https://overpass.kumi.systems/api/interpreter',
  //'https://overpass.private.coffee/api/interpreter',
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
const OSM_API = 'https://api.openstreetmap.org/api/0.6/map';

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

function osmXmlToElements(xml, south, west, north, east) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid OSM API XML response');

  const tagsOf = (element) => Object.fromEntries(
    [...element.children]
      .filter((child) => child.tagName === 'tag')
      .map((tag) => [tag.getAttribute('k'), tag.getAttribute('v')])
  );
  const nodes = new Map([...doc.getElementsByTagName('node')].map((node) => [
    node.getAttribute('id'),
    { lat: Number(node.getAttribute('lat')), lon: Number(node.getAttribute('lon')) },
  ]));
  const ways = new Map();
  const elements = [];

  for (const node of doc.getElementsByTagName('node')) {
    const tags = tagsOf(node);
    const point = nodes.get(node.getAttribute('id'));
    if (tags.natural === 'tree' && point.lat > south && point.lat <= north && point.lon >= west && point.lon < east) {
      elements.push({ type: 'node', id: Number(node.getAttribute('id')), ...point, tags });
    }
  }

  const relevantLanduse = /^(forest|grass|meadow|recreation_ground|village_green|cemetery|farmland|residential|industrial|commercial|retail)$/;
  const relevantLeisure = /^(park|garden|pitch|playground|golf_course)$/;
  const excludedHighway = /^(steps|proposed|construction|corridor|elevator)$/;
  const relevantWaterway = /^(river|stream|canal)$/;
  for (const way of doc.getElementsByTagName('way')) {
    const id = way.getAttribute('id');
    const geometry = [...way.getElementsByTagName('nd')]
      .map((nd) => nodes.get(nd.getAttribute('ref')))
      .filter(Boolean);
    ways.set(id, { id: Number(id), geometry });
    if (geometry.length < 2) continue;

    const tags = tagsOf(way);
    const relevant = (tags.highway && !excludedHighway.test(tags.highway) && tags.tunnel !== 'yes') ||
      tags.building || relevantWaterway.test(tags.waterway || '') ||
      /^(water|wood)$/.test(tags.natural || '') ||
      relevantLanduse.test(tags.landuse || '') || relevantLeisure.test(tags.leisure || '');
    if (relevant) elements.push({ type: 'way', id: Number(id), geometry, tags });
  }

  for (const relation of doc.getElementsByTagName('relation')) {
    const tags = tagsOf(relation);
    if (!tags.building || tags.type !== 'multipolygon') continue;
    const members = [...relation.getElementsByTagName('member')]
      .filter((member) => member.getAttribute('type') === 'way')
      .map((member) => ({
        type: 'way',
        ref: Number(member.getAttribute('ref')),
        role: member.getAttribute('role'),
        geometry: ways.get(member.getAttribute('ref'))?.geometry,
      }))
      .filter((member) => member.geometry?.length >= 2);
    elements.push({ type: 'relation', id: Number(relation.getAttribute('id')), members, tags });
  }

  return elements;
}

async function downloadOsmApi(south, west, north, east, signal) {
  const bbox = `${west},${south},${east},${north}`;
  const url = `${OSM_API}?bbox=${bbox}`;
  const res = await fetchWithTimeout(url, { headers: { Accept: 'application/xml' } }, signal, REQUEST_TIMEOUT);
  if (!res.ok) throw new Error(`OpenStreetMap API error ${res.status}`);
  return osmXmlToElements(await res.text(), south, west, north, east);
}

// Download the tile from the Overpass servers.
export async function downloadOsm(south, west, north, east, signal, onProgress = () => {}) {
  const file = tileFilename(south, west, north, east);
  const bb = `${south},${west},${north},${east}`;
  const query = `[out:json][timeout:30];(
    way["highway"]["highway"!~"^(steps|proposed|construction|corridor|elevator)$"]["tunnel"!="yes"](${bb});
    way["railway"~"^(tram|light_rail)$"]["tunnel"!="yes"](${bb});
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
      let elements = json.elements;
      let cacheable = true;
      logEvent(`✓ ${host} (${elements.length} elements, ${((performance.now() - t0) / 1000).toFixed(1)} s)`, 'ok');
      if (!elements.length) {
        try {
          logEvent('… requesting api.openstreetmap.org for empty tile', 'info');
          elements = await downloadOsmApi(south, west, north, east, signal);
          logEvent(`✓ OpenStreetMap API (${elements.length} elements)`, 'ok');
        } catch (fallbackError) {
          if (fallbackError.name === 'AbortError') throw fallbackError;
          cacheable = false;
          logEvent(`✗ OpenStreetMap API: ${fallbackError.message || fallbackError}`, 'err');
        }
      }
      attemptsPerTile.delete(file);
      if (cacheable) {
        putCachedTile(file, elements).catch((e) => logEvent(`· could not store ${file} in browser cache: ${e.message || e}`, 'info'));
      }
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
