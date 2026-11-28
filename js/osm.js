// Client-side access to OpenStreetMap data through the public Overpass API.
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

export async function fetchOsm(south, west, north, east, signal) {
  try {
    const cached = await fetch(tileFilename(south, west, north, east), { signal });
    if (cached.ok) {
      const json = await cached.json();
      if (Array.isArray(json.elements)) return { elements: json.elements, source: 'cache' };
    }
  } catch (e) {
    if (e.name === 'AbortError') throw e;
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
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal,
      });
      if (!res.ok) throw new Error('Overpass error ' + res.status);
      const json = await res.json();
      return { elements: json.elements || [], source: 'osm' };
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      lastError = e;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastError;
}
