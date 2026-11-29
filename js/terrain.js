// Client-side elevation from public Terrarium PNG tiles (AWS Open Data, CORS enabled).
import { logEvent } from './log.js';

const Z = 12;
const SIZE = 256;
const tileUrl = (x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${x}/${y}.png`;
const N = Math.pow(2, Z) * SIZE;
// Real elevation differences look exaggerated in the game; flatten them by this factor.
const VERTICAL_SCALE = 1.0;

function worldPx(lat, lon) {
  const s = Math.sin((lat * Math.PI) / 180);
  return [((lon + 180) / 360) * N, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * N];
}

export class Terrain {
  constructor(proj) {
    this.proj = proj;
    this.tiles = new Map();
    this.pending = new Map();
    this.base = 0;
    this.baseReady = this.loadAround(proj.lat0, proj.lon0, proj.lat0, proj.lon0).then(() => {
      const v = this.raw(proj.lat0, proj.lon0);
      this.base = Number.isFinite(v) ? v : 0;
    });
  }

  loadTile(tx, ty) {
    const key = `${tx},${ty}`;
    if (this.tiles.has(key)) return Promise.resolve();
    if (this.pending.has(key)) return this.pending.get(key);
    const p = new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = c.height = SIZE;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, SIZE, SIZE).data;
        const h = new Float32Array(SIZE * SIZE);
        for (let i = 0; i < h.length; i++) h[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
        this.tiles.set(key, h);
        this.pending.delete(key);
        logEvent(`✓ elevation tile ${Z}/${tx}/${ty}`, 'ok');
        resolve();
      };
      img.onerror = () => { this.pending.delete(key); logEvent(`✗ elevation tile ${Z}/${tx}/${ty} failed`, 'err'); resolve(); };
      img.src = tileUrl(tx, ty);
    });
    this.pending.set(key, p);
    return p;
  }

  async loadAround(lat1, lon1, lat2, lon2) {
    const m = 0.002;
    const a = worldPx(Math.max(lat1, lat2) + m, Math.min(lon1, lon2) - m);
    const b = worldPx(Math.min(lat1, lat2) - m, Math.max(lon1, lon2) + m);
    const jobs = [];
    for (let tx = Math.floor(a[0] / SIZE); tx <= Math.floor(b[0] / SIZE); tx++)
      for (let ty = Math.floor(a[1] / SIZE); ty <= Math.floor(b[1] / SIZE); ty++) jobs.push(this.loadTile(tx, ty));
    await Promise.all(jobs);
  }

  // Frees elevation tiles that are not the one under (x, z) or one of its 8 neighbours.
  // An elevation tile is several km wide, far more than the map tiles kept around the player.
  prune(x, z) {
    const g = this.proj.toGeo(x, z);
    const [wx, wy] = worldPx(g.lat, g.lon);
    const cx = Math.floor(wx / SIZE), cy = Math.floor(wy / SIZE);
    if (cx === this.pruneX && cy === this.pruneY) return;
    this.pruneX = cx; this.pruneY = cy;
    for (const key of this.tiles.keys()) {
      const [tx, ty] = key.split(',').map(Number);
      if (Math.abs(tx - cx) > 1 || Math.abs(ty - cy) > 1) this.tiles.delete(key);
    }
  }

  async ensure(lat1, lon1, lat2, lon2) {
    await this.baseReady;
    await this.loadAround(lat1, lon1, lat2, lon2);
  }

  px(gx, gy) {
    const h = this.tiles.get(`${Math.floor(gx / SIZE)},${Math.floor(gy / SIZE)}`);
    return h ? h[(gy % SIZE) * SIZE + (gx % SIZE)] : NaN;
  }

  raw(lat, lon) {
    const [wx, wy] = worldPx(lat, lon);
    const fx = wx - 0.5, fy = wy - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const tx = fx - x0, ty = fy - y0;
    const v = [this.px(x0, y0), this.px(x0 + 1, y0), this.px(x0, y0 + 1), this.px(x0 + 1, y0 + 1)];
    const w = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty];
    let s = 0, ws = 0;
    for (let i = 0; i < 4; i++) if (Number.isFinite(v[i])) { s += v[i] * w[i]; ws += w[i]; }
    return ws > 0 ? s / ws : NaN;
  }

  // height in metres relative to the origin of the projection, at local coordinates,
  // scaled down by VERTICAL_SCALE so slopes look less dramatic
  height(x, z) {
    const g = this.proj.toGeo(x, z);
    const v = this.raw(g.lat, g.lon);
    return Number.isFinite(v) ? (v - this.base) * VERTICAL_SCALE : 0;
  }
}
