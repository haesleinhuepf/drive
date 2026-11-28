// Local metric projection around an origin (x = east, z = south, y = up).
const M_PER_DEG_LAT = 110574;
const M_PER_DEG_LON = 111320;

export class Projection {
  constructor(lat, lon) {
    this.lat0 = lat;
    this.lon0 = lon;
    this.kx = M_PER_DEG_LON * Math.cos((lat * Math.PI) / 180);
  }
  toLocal(lat, lon) {
    return [(lon - this.lon0) * this.kx, -(lat - this.lat0) * M_PER_DEG_LAT];
  }
  toGeo(x, z) {
    return { lat: this.lat0 - z / M_PER_DEG_LAT, lon: this.lon0 + x / this.kx };
  }
}

export function parseLatLon(text) {
  const m = text.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = parseFloat(m[1]);
  const lon = parseFloat(m[2]);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

export async function geocode(query) {
  const ll = parseLatLon(query);
  if (ll) return [{ ...ll, name: `${ll.lat.toFixed(5)}, ${ll.lon.toFixed(5)}` }];
  const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=5&q=' + encodeURIComponent(query);
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('Geocoder error ' + res.status);
  const data = await res.json();
  return data.map((d) => ({ lat: parseFloat(d.lat), lon: parseFloat(d.lon), name: d.display_name }));
}
