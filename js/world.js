import * as THREE from 'three';
import { fetchOsm, tileFilename } from './osm.js';
import { Terrain } from './terrain.js';
import { hash, buildPedestrian, animatePedestrian } from './actors.js';
import { Traffic, roadLayout, PLAYER_SIZE } from './traffic.js';
import { FACADES, FACADE_NAMES, getFacadeTexture, chooseFacade } from './facades.js';

export const TILE = 600;
const NEAR_DIST = 380; // tiles closer than this get the detailed (near) representation
const CAR_DENSITY = 5; // multiplier on the base traffic density (spacing divided, per-tile cap multiplied)
const PEDESTRIAN_DENSITY = 10;
const SEED_RADIUS = 250; // extra actors around the start point after game start / changing places
const SEED_CARS = 4; // per tile overlapping the seed circle
const SEED_PEDESTRIANS = 6;

const ROADS = {
  motorway: [14, 0x3b3e43], motorway_link: [8, 0x3b3e43],
  trunk: [12, 0x3b3e43], trunk_link: [7, 0x3b3e43],
  primary: [11, 0x3d4045], primary_link: [7, 0x3d4045],
  secondary: [9, 0x404348], secondary_link: [6, 0x404348],
  tertiary: [8, 0x44474c], tertiary_link: [6, 0x44474c],
  residential: [6.5, 0x484b50], unclassified: [6.5, 0x484b50], living_street: [5.5, 0x55585c],
  service: [4, 0x4d5055], track: [3.5, 0x7a6a50], pedestrian: [5, 0x9d958a],
  footway: [2.2, 0x9d958a], path: [1.8, 0x8a7d66], cycleway: [2.4, 0x8f5d55], bridleway: [2, 0x8a7d66],
};
const BUILDING_COLORS = [0xd9cdb8, 0xc9b79c, 0xe0d5c0, 0xb9a58e, 0xcfc4b0, 0xd8c2a8, 0xa89684, 0xe3dccf, 0xc4a27d, 0xbfb6a5];
const ROOF_COLORS = [0x8a4b3a, 0x6b3b30, 0x5d5d63, 0x7a4a3b, 0x4f4f55, 0x9a5a45];
const LANDUSE = {
  forest: 0x3f6b3a, wood: 0x3f6b3a, grass: 0x6f9a52, meadow: 0x7da35a, park: 0x6a9a50, garden: 0x6f9a55,
  recreation_ground: 0x78a45a, village_green: 0x6f9a52, cemetery: 0x61875a, farmland: 0x9aa862,
  pitch: 0x5b9a5a, playground: 0x9aa088, golf_course: 0x72a85a,
  residential: 0x8e9086, industrial: 0x8b8a86, commercial: 0x92918c, retail: 0x92918c,
};

let H = () => 0; // terrain height lookup used while building a tile

// Seed derived from geographic coordinates (rounded to ~1 m), so a building keeps its look
// independent of the projection origin, the tile it is loaded from and the OSM element id.
function geoSeed(geometry) {
  let lat = 0, lon = 0;
  for (const g of geometry) { lat += g.lat; lon += g.lon; }
  lat /= geometry.length; lon /= geometry.length;
  return Math.imul(Math.round(lat * 1e5), 73856093) ^ Math.imul(Math.round(lon * 1e5), 19349663);
}

// Joins the member ways of a multipolygon into closed rings (arrays of {lat, lon}).
function assembleRings(ways) {
  const same = (a, b) => Math.abs(a.lat - b.lat) < 1e-7 && Math.abs(a.lon - b.lon) < 1e-7;
  const open = ways.filter((w) => w && w.length >= 2).map((w) => w.slice());
  const rings = [];
  while (open.length) {
    let ring = open.pop();
    while (!same(ring[0], ring[ring.length - 1])) {
      const end = ring[ring.length - 1];
      const k = open.findIndex((w) => same(w[0], end) || same(w[w.length - 1], end));
      if (k < 0) break;
      let w = open.splice(k, 1)[0];
      if (!same(w[0], end)) w = w.reverse();
      ring = ring.concat(w.slice(1));
    }
    if (ring.length >= 4 && same(ring[0], ring[ring.length - 1])) rings.push(ring);
  }
  return rings;
}

function parseHeight(v) {
  if (!v) return NaN;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : NaN;
}

function signedArea(p) {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[(i + 1) % p.length];
    a += p[i][0] * q[1] - q[0] * p[i][1];
  }
  return a / 2;
}

function pointInPolygon(x, z, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if (a[1] > z !== b[1] > z && x < ((b[0] - a[0]) * (z - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

// Accumulates non-indexed triangles with per-vertex colours.
class MeshBuilder {
  constructor() { this.pos = []; this.col = []; this.uv = []; }
  tri(a, b, c, color, uvs) {
    this.pos.push(...a, ...b, ...c);
    for (let i = 0; i < 3; i++) this.col.push(color.r, color.g, color.b);
    if (uvs) this.uv.push(...uvs);
    else this.uv.push(0, 0, 0, 0, 0, 0);
  }
  get empty() { return this.pos.length === 0; }
  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
  }
}

function dedupe(pts) {
  const out = [];
  for (const p of pts) {
    const l = out[out.length - 1];
    if (!l || Math.hypot(p[0] - l[0], p[1] - l[1]) > 0.05) out.push(p);
  }
  return out;
}

function densify(pts, step) {
  const out = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step);
    for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

function pathLength(pts) {
  let length = 0;
  for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return length;
}

function pointAlongPath(pts, distance) {
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i][0] - pts[i - 1][0], dz = pts[i][1] - pts[i - 1][1];
    const length = Math.hypot(dx, dz);
    if (distance <= length || i === pts.length - 1) {
      const t = length ? Math.min(1, distance / length) : 0;
      return { x: pts[i - 1][0] + dx * t, z: pts[i - 1][1] + dz * t, heading: Math.atan2(-dx, -dz) };
    }
    distance -= length;
  }
  return { x: pts[0][0], z: pts[0][1], heading: 0 };
}

function offsetPath(pts, offset) {
  pts = dedupe(pts);
  return pts.map((p, i) => {
    const before = pts[Math.max(0, i - 1)], after = pts[Math.min(pts.length - 1, i + 1)];
    const dx = after[0] - before[0], dz = after[1] - before[1], length = Math.hypot(dx, dz) || 1;
    return [p[0] - dz / length * offset, p[1] + dx / length * offset];
  });
}

// Ribbon along a polyline with mitered joints, draped over the terrain.
function addRibbon(mb, pts, width, y, color) {
  pts = densify(dedupe(pts), 8);
  const n = pts.length;
  if (n < 2) return;
  const segN = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1][0] - pts[i][0], dz = pts[i + 1][1] - pts[i][1];
    const l = Math.hypot(dx, dz);
    segN.push([-dz / l, dx / l]);
  }
  const L = [], R = [];
  for (let i = 0; i < n; i++) {
    let nx, nz, s = 1;
    if (i === 0) [nx, nz] = segN[0];
    else if (i === n - 1) [nx, nz] = segN[n - 2];
    else {
      const a = segN[i - 1], b = segN[i];
      nx = a[0] + b[0]; nz = a[1] + b[1];
      const l = Math.hypot(nx, nz) || 1;
      nx /= l; nz /= l;
      const d = nx * a[0] + nz * a[1];
      s = Math.min(2, 1 / Math.max(d, 0.5));
    }
    const h = (width / 2) * s;
    const lx = pts[i][0] + nx * h, lz = pts[i][1] + nz * h, rx = pts[i][0] - nx * h, rz = pts[i][1] - nz * h;
    L.push([lx, y + H(lx, lz), lz]);
    R.push([rx, y + H(rx, rz), rz]);
  }
  for (let i = 0; i < n - 1; i++) {
    mb.tri(L[i], L[i + 1], R[i], color);
    mb.tri(R[i], L[i + 1], R[i + 1], color);
  }
}

function addDashes(mb, pts, width, y, color, dash, gap) {
  let carry = 0;
  let on = true;
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, z0] = pts[i], [x1, z1] = pts[i + 1];
    const len = Math.hypot(x1 - x0, z1 - z0);
    if (len < 0.01) continue;
    const dx = (x1 - x0) / len, dz = (z1 - z0) / len;
    let t = 0;
    while (t < len) {
      const remaining = (on ? dash : gap) - carry;
      const step = Math.min(remaining, len - t);
      if (on) addRibbon(mb, [[x0 + dx * t, z0 + dz * t], [x0 + dx * (t + step), z0 + dz * (t + step)]], width, y, color);
      t += step;
      carry += step;
      if (carry >= (on ? dash : gap) - 1e-6) { carry = 0; on = !on; }
    }
  }
}

function cleanRing(poly) {
  let pts = poly.slice();
  if (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
  pts = dedupe(pts);
  if (pts.length > 1 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 0.05) pts.pop();
  return pts;
}

function addPolygonFlat(mb, poly, y, color, holes = []) {
  const pts = cleanRing(poly);
  if (pts.length < 3) return;
  const holeRings = holes.map(cleanRing).filter((h) => h.length >= 3);
  const v2 = pts.map((p) => new THREE.Vector2(p[0], p[1]));
  const h2 = holeRings.map((h) => h.map((p) => new THREE.Vector2(p[0], p[1])));
  const all = pts.concat(...holeRings);
  let tris;
  try { tris = THREE.ShapeUtils.triangulateShape(v2, h2); } catch (e) { return; }
  for (const t of tris) {
    const a = all[t[0]], b = all[t[1]], c = all[t[2]];
    const cross = (b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]);
    const A = [a[0], y, a[1]], B = [b[0], y, b[1]], C = [c[0], y, c[1]];
    if (cross >= 0) mb.tri(A, B, C, color); else mb.tri(A, C, B, color);
  }
}

// ---------- street names painted on the road surface ----------
const LABEL_SPACING = 160; // metres between repeated labels along one way
const labelCache = new Map(); // name -> { material, aspect }; shared by all tiles

function labelMaterial(name) {
  let entry = labelCache.get(name);
  if (entry) return entry;
  const fontPx = 56, pad = 12;
  const c = document.createElement('canvas');
  const g = c.getContext('2d');
  const font = `bold ${fontPx}px "Segoe UI", Arial, sans-serif`;
  g.font = font;
  c.width = Math.ceil(g.measureText(name).width) + pad * 2;
  c.height = Math.round(fontPx * 1.3);
  g.font = font;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = 'rgba(240,240,232,0.85)';
  g.fillText(name, c.width / 2, c.height / 2 + 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 16;
  const material = new THREE.MeshStandardMaterial({
    map: tex, transparent: true, depthWrite: false, roughness: 0.8,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  entry = { material, aspect: c.width / c.height };
  labelCache.set(name, entry);
  return entry;
}

// Piece of a polyline between two distances, sampled every ~1 m so the text can bend with the road.
function subPath(pts, d0, d1) {
  const out = [];
  for (let d = d0; d < d1; d += 1) { const p = pointAlongPath(pts, d); out.push([p.x, p.z]); }
  const p = pointAlongPath(pts, d1);
  out.push([p.x, p.z]);
  return out;
}

// Textured strip following the path; u runs along the text, v across it.
function addTextStrip(mb, pts, height, y) {
  const n = pts.length;
  const white = new THREE.Color(1, 1, 1);
  const total = pathLength(pts);
  const L = [], R = [], U = [];
  let s = 0;
  for (let i = 0; i < n; i++) {
    if (i) s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz) || 1;
    const nx = -dz / l * height / 2, nz = dx / l * height / 2;
    const lx = pts[i][0] + nx, lz = pts[i][1] + nz, rx = pts[i][0] - nx, rz = pts[i][1] - nz;
    L.push([lx, y + H(lx, lz), lz]);
    R.push([rx, y + H(rx, rz), rz]);
    U.push(s / total);
  }
  // the left side (+normal) is the bottom edge of the text (v = 0), the right side its top
  for (let i = 0; i < n - 1; i++) {
    mb.tri(L[i], L[i + 1], R[i], white, [U[i], 0, U[i + 1], 0, U[i], 1]);
    mb.tri(R[i], L[i + 1], R[i + 1], white, [U[i], 1, U[i + 1], 0, U[i + 1], 1]);
  }
}

function addStreetLabels(builders, pts, name, width, y, own) {
  pts = dedupe(pts);
  const length = pathLength(pts);
  const height = Math.min(3.2, Math.max(1.4, width * 0.45));
  const { aspect } = labelMaterial(name);
  const textLen = height * aspect;
  if (length < textLen + 8) return;
  const count = Math.max(1, Math.floor(length / LABEL_SPACING));
  const step = length / count;
  for (let k = 0; k < count; k++) {
    const centre = step * (k + 0.5);
    const c = pointAlongPath(pts, centre);
    if (!own(c.x, c.z)) continue;
    let path = subPath(pts, centre - textLen / 2, centre + textLen / 2);
    // skip sharp bends, the text would be unreadable
    const h0 = pointAlongPath(path, 0.5).heading, h1 = pointAlongPath(path, textLen - 0.5).heading;
    const turn = Math.abs(Math.atan2(Math.sin(h1 - h0), Math.cos(h1 - h0)));
    if (turn > 0.9) continue;
    // read west to east (upright when north is up), like on a map
    if (path[path.length - 1][0] < path[0][0]) path = path.reverse();
    const mb = (builders[name] ||= new MeshBuilder());
    addTextStrip(mb, path, height, y);
  }
}

let groundTexture = null;
export function getGroundTexture() {
  if (groundTexture) return groundTexture;
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#808080';
  g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 5000; i++) {
    const v = 110 + Math.random() * 50;
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fillRect(Math.random() * 256, Math.random() * 256, 2, 2);
  }
  groundTexture = new THREE.CanvasTexture(c);
  groundTexture.wrapS = groundTexture.wrapT = THREE.RepeatWrapping;
  groundTexture.anisotropy = 8;
  return groundTexture;
}

const materials = {
  wallNear(name) {
    this._wn ||= {};
    return (this._wn[name] ||= new THREE.MeshStandardMaterial({
      vertexColors: true, map: getFacadeTexture(name),
      roughness: FACADES[name].glossy ? 0.3 : 0.85, metalness: FACADES[name].glossy ? 0.25 : 0,
    }));
  },
  wallFar(name) {
    this._wf ||= {};
    return (this._wf[name] ||= new THREE.MeshLambertMaterial({ vertexColors: true, color: FACADES[name].far }));
  },
  get roofNear() { return (this._rn ||= new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 })); },
  get roofFar() { return (this._rf ||= new THREE.MeshLambertMaterial({ vertexColors: true })); },
  get flatNear() { return (this._fn ||= new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 })); },
  get flatFar() { return (this._ff ||= new THREE.MeshLambertMaterial({ vertexColors: true })); },
  get water() { return (this._w ||= new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.15, metalness: 0.3 })); },
  get trunk() { return (this._t ||= new THREE.MeshLambertMaterial({ color: 0x5a4030 })); },
  get crownNear() { return (this._cn ||= new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, flatShading: true })); },
  get crownFar() { return (this._cf ||= new THREE.MeshLambertMaterial({ color: 0xffffff })); },
};

const geoms = {
  get trunk() { return (this._t ||= new THREE.CylinderGeometry(0.18, 0.3, 1, 6).translate(0, 0.5, 0)); },
  get crownNear() { return (this._cn ||= new THREE.IcosahedronGeometry(1, 1).translate(0, 0, 0)); },
  get crownFar() { return (this._cf ||= new THREE.ConeGeometry(1, 2, 5).translate(0, 1, 0)); },
};

class Tile {
  constructor(i, j) {
    this.i = i; this.j = j;
    this.cx = (i + 0.5) * TILE;
    this.cz = (j + 0.5) * TILE;
    this.near = new THREE.Group();
    this.far = new THREE.Group();
    this.group = new THREE.Group();
    this.group.add(this.near, this.far);
    this.buildings = []; // { poly, bbox }
    this.roadSegs = []; // [x0,z0,x1,z1]
    this.mapFeatures = [];
    this.actors = []; // pedestrians
    this.wayIds = []; // vehicle ways registered in the traffic network
    this.treeGrid = new Map(); // 8 m cells -> [[x, z]] tree trunks
    this.ready = false;
    this.abort = new AbortController();
    this.disposables = [];
  }
  dispose() {
    this.abort.abort();
    for (const d of this.disposables) d.dispose();
    this.group.removeFromParent();
  }
}

export class World {
  constructor(scene, projection, onStatus) {
    this.scene = scene;
    this.proj = projection;
    this.onStatus = onStatus || (() => {});
    this.tiles = new Map();
    this.mapTiles = new Map();
    this.queue = [];
    this.active = 0;
    this.errors = 0;
    this.terrain = new Terrain(projection);
    this.seedPoint = { x: 0, z: 0 };
    this.root = new THREE.Group();
    scene.add(this.root);
    this.traffic = new Traffic(this.root);
  }

  disposeTile(t) {
    t.dispose();
    for (const id of t.wayIds) this.traffic.releaseWay(id);
    t.wayIds = [];
  }

  heightAt(x, z) { return this.terrain.height(x, z); }

  reset(projection) {
    for (const t of this.tiles.values()) t.dispose();
    this.tiles.clear();
    this.mapTiles.clear();
    this.traffic.clear();
    this.queue = [];
    this.proj = projection;
    this.terrain = new Terrain(projection);
    this.seedPoint = { x: 0, z: 0 };
  }

  tileAt(x, z) { return this.tiles.get(`${Math.floor(x / TILE)},${Math.floor(z / TILE)}`); }

  isTileReady(x, z) { const t = this.tileAt(x, z); return !!(t && t.ready); }

  update(car, px, pz, dt) {
    // stop seeding once the player has left the start area, so revisited tiles look normal
    if (this.seedPoint && Math.hypot(px - this.seedPoint.x, pz - this.seedPoint.z) > TILE * 1.5) this.seedPoint = null;
    const ahead = Math.min(car.speed * 2, 450);
    const fx = px + Math.sin(car.heading) * ahead * -1;
    const fz = pz + Math.cos(car.heading) * ahead * -1;
    const ci = Math.floor(fx / TILE), cj = Math.floor(fz / TILE);
    const wanted = [];
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) wanted.push([ci + di, cj + dj]);
    const oi = Math.floor(px / TILE), oj = Math.floor(pz / TILE);
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) wanted.push([oi + di, oj + dj]);
    for (const [i, j] of wanted) {
      const key = `${i},${j}`;
      if (!this.tiles.has(key)) {
        const t = new Tile(i, j);
        this.tiles.set(key, t);
        this.root.add(t.group);
        this.queue.push(t);
      }
    }
    // unload far tiles
    for (const [key, t] of this.tiles) {
      if (Math.abs(t.cx - px) > TILE * 2.6 || Math.abs(t.cz - pz) > TILE * 2.6) {
        this.disposeTile(t);
        this.tiles.delete(key);
      }
    }
    this.queue = this.queue.filter((t) => this.tiles.get(`${t.i},${t.j}`) === t);
    this.queue.sort((a, b) => Math.hypot(a.cx - px, a.cz - pz) - Math.hypot(b.cx - px, b.cz - pz));
    while (this.active < 2 && this.queue.length) this.load(this.queue.shift());

    // level of detail
    for (const t of this.tiles.values()) {
      const dx = Math.max(Math.abs(px - t.cx) - TILE / 2, 0);
      const dz = Math.max(Math.abs(pz - t.cz) - TILE / 2, 0);
      const near = Math.hypot(dx, dz) < NEAR_DIST;
      t.near.visible = near;
      t.far.visible = !near;
    }
    this.updateActors(dt);
    this.traffic.update(dt, car, (x, z) => this.heightAt(x, z));
    const loading = this.active + this.queue.length;
    this.onStatus(loading ? `Loading map data… (${loading})` : this.errors ? 'Some map data failed to load (retrying while you drive)' : '');
  }

  updateActors(dt) {
    for (const tile of this.tiles.values()) {
      for (const actor of tile.actors) {
        actor.phase = (actor.phase + actor.speed * dt) % (actor.length * 2);
        const reversed = actor.phase > actor.length;
        const distance = reversed ? actor.length * 2 - actor.phase : actor.phase;
        const point = pointAlongPath(actor.path, distance);
        actor.mesh.position.set(point.x, this.heightAt(point.x, point.z), point.z);
        actor.mesh.rotation.y = point.heading + (reversed ? Math.PI : 0);
        animatePedestrian(actor.mesh, actor.phase);
      }
    }
  }

  addActors(tile, vehicleWays, walkingPaths) {
    const urban = Math.min(1, tile.buildings.length / 45);
    const tileSeed = tile.i * 73856093 ^ tile.j * 19349663;
    const place = (path, length, d, point, makeActor, seed) => {
      const actor = makeActor(seed);
      actor.path = path;
      actor.length = length;
      // start about half of the actors on their way back so traffic flows in both directions
      actor.phase = hash(seed + 23) < 0.5 ? d : length * 2 - d;
      actor.mesh.position.set(point.x, this.heightAt(point.x, point.z), point.z);
      actor.mesh.rotation.y = point.heading;
      tile.near.add(actor.mesh);
      actor.mesh.traverse((o) => { if (o.isMesh) tile.disposables.push(o.geometry); }); // pedestrian geometry is per instance
      tile.actors.push(actor);
    };
    const prepared = (paths) => paths.map((p) => dedupe(p)).map((path) => ({ path, length: pathLength(path) })).filter((p) => p.length >= 25);
    const spawn = (paths, spacing, limit, makeActor) => {
      let count = 0;
      for (let i = 0; i < paths.length && count < limit; i++) {
        const { path, length } = paths[i];
        const seed = tileSeed ^ i * 83492791;
        const gap = spacing * (0.8 + hash(seed) * 0.4);
        for (let d = hash(seed + 1) * gap; d < length && count < limit; d += gap) {
          const point = pointAlongPath(path, d);
          if (Math.floor(point.x / TILE) !== tile.i || Math.floor(point.z / TILE) !== tile.j) continue;
          place(path, length, d, point, makeActor, seed + count);
          count++;
        }
      }
    };
    // Extra actors at pseudo-random spots, optionally restricted to a circle around a point.
    const scatter = (paths, n, salt, makeActor, near) => {
      const total = paths.reduce((s, p) => s + p.length, 0);
      if (!total) return;
      for (let k = 0, tries = 0; k < n && tries < n * 60; tries++) {
        const seed = tileSeed ^ (salt + tries) * 2654435761;
        let r = hash(seed + 3) * total, idx = 0;
        while (idx < paths.length - 1 && r > paths[idx].length) r -= paths[idx++].length;
        const { path, length } = paths[idx];
        const d = Math.min(r, length);
        const point = pointAlongPath(path, d);
        if (Math.floor(point.x / TILE) !== tile.i || Math.floor(point.z / TILE) !== tile.j) continue;
        if (near && Math.hypot(point.x - near.x, point.z - near.z) > near.r) continue;
        place(path, length, d, point, makeActor, seed);
        k++;
      }
    };
    const makePedestrian = (seed) => ({
      mesh: buildPedestrian(seed),
      speed: 0.8 + hash(seed + 19) * 0.8,
    });
    const walkers = prepared(walkingPaths);
    const s = this.seedPoint;
    const own = (x, z) => Math.floor(x / TILE) === tile.i && Math.floor(z / TILE) === tile.j;
    this.traffic.spawnTile(vehicleWays, tileSeed, (320 - urban * 220) / CAR_DENSITY, 36 * CAR_DENSITY, own,
      s && { x: s.x, z: s.z, r: SEED_RADIUS, n: SEED_CARS });
    spawn(walkers, (420 - urban * 300) / PEDESTRIAN_DENSITY, 24 * PEDESTRIAN_DENSITY, makePedestrian);
    // seed traffic around the start point so the first view is not empty
    if (s) {
      const near = { x: s.x, z: s.z, r: SEED_RADIUS };
      scatter(walkers, SEED_PEDESTRIANS, 404, makePedestrian, near);
    }
  }

  async load(tile) {
    this.active++;
    try {
      const a = this.proj.toGeo(tile.i * TILE, (tile.j + 1) * TILE);
      const b = this.proj.toGeo((tile.i + 1) * TILE, tile.j * TILE);
      tile.filename = tileFilename(a.lat, a.lon, b.lat, b.lon);
      const [, data] = await Promise.all([
        this.terrain.ensure(a.lat, a.lon, b.lat, b.lon).catch(() => {}),
        fetchOsm(a.lat, a.lon, b.lat, b.lon, tile.abort.signal),
      ]);
      if (tile.abort.signal.aborted) return;
      this.build(tile, data.elements);
      tile.elements = data.elements;
      tile.source = data.source;
      tile.ready = true;
      this.mapTiles.set(`${tile.i},${tile.j}`, tile.mapFeatures);
      this.errors = 0;
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.warn('tile failed', e);
        this.errors++;
        this.tiles.delete(`${tile.i},${tile.j}`);
        this.disposeTile(tile);
      }
    } finally {
      this.active--;
    }
  }

  build(tile, elements) {
    const P = this.proj;
    const terrain = this.terrain;
    H = (x, z) => terrain.height(x, z);
    const own = (x, z) => Math.floor(x / TILE) === tile.i && Math.floor(z / TILE) === tile.j;

    const landPolys = [];
    const water = new MeshBuilder();
    const roadsMb = new MeshBuilder(); // used by near and far
    const detail = new MeshBuilder(); // sidewalks & markings (near only)
    const wallsMb = {}, roofsMb = new MeshBuilder(); // walls per facade name
    const treePos = [];
    const woods = [];
    const vehicleWays = [], walkingPaths = [];
    const labels = {}; // street name -> MeshBuilder

    for (const el of elements) {
      const tags = el.tags || {};
      if (el.type === 'node') {
        if (tags.natural === 'tree') {
          const [x, z] = P.toLocal(el.lat, el.lon);
          treePos.push([x, z, el.id]);
        }
        continue;
      }
      if (el.type === 'relation') {
        if (!tags.building || !el.members) continue;
        this.addBuildingRelation(tile, el, tags, wallsMb, roofsMb, own);
        continue;
      }
      if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue;
      const pts = el.geometry.map((g) => P.toLocal(g.lat, g.lon));
      if (tags.highway || tags.building || tags.waterway || tags.natural === 'water' || LANDUSE[tags.landuse || tags.leisure || tags.natural] !== undefined) {
        tile.mapFeatures.push({ id: el.id, pts, tags });
      }

      if (tags.building) {
        if (!own(pts[0][0], pts[0][1]) || pts.length < 4) continue;
        this.addBuilding(tile, tags, pts, [], geoSeed(el.geometry), wallsMb, roofsMb);
      } else if (tags.highway) {
        const def = ROADS[tags.highway];
        if (!def) continue;
        const layout = roadLayout(tags, def[0]);
        const width = layout.width;
        const asphalt = new THREE.Color(tags.surface && /unpaved|dirt|ground|gravel|grass/.test(tags.surface) ? 0x7a6a50 : def[1]);
        const layerLift = tags.layer ? Math.max(0, Math.min(2, +tags.layer)) * 0.02 : 0;
        addRibbon(roadsMb, pts, width, 0.06 + layerLift, asphalt);
        if (!/^(footway|path|pedestrian|cycleway|bridleway|track)$/.test(tags.highway)) {
          const way = this.traffic.addWay(el, pts, tags, layout);
          if (way) { tile.wayIds.push(el.id); vehicleWays.push(way); }
        }
        if (/^(footway|path|pedestrian)$/.test(tags.highway)) walkingPaths.push(pts);
        else if (width >= 5 && tags.sidewalk !== 'no') {
          walkingPaths.push(offsetPath(pts, width / 2 + 1.8), offsetPath(pts, -width / 2 - 1.8));
        }
        const major = width >= 8;
        if (width >= 5 && !/pedestrian/.test(tags.highway)) addRibbon(detail, pts, width + 3.6, 0.04, new THREE.Color(0x8d8c88));
        if (major && !/motorway/.test(tags.highway)) addDashes(detail, pts, 0.18, 0.08 + layerLift, new THREE.Color(0xe8e8e0), 3, 5);
        if (/motorway|trunk/.test(tags.highway)) {
          addRibbon(detail, pts, width + 0.6, 0.065, new THREE.Color(0xdedede));
          addRibbon(detail, pts, width - 0.6, 0.07, asphalt);
        }
        if (tags.name && width >= 4 && !/^(footway|path|cycleway|bridleway|track)$/.test(tags.highway) && tags.tunnel !== 'yes') {
          addStreetLabels(labels, pts, tags.name, width, 0.1 + layerLift, own);
        }
        for (let k = 0; k < pts.length - 1; k++) tile.roadSegs.push([pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], width, tags.name]);
      } else if (tags.waterway) {
        addRibbon(water, pts, tags.waterway === 'river' ? 12 : tags.waterway === 'canal' ? 8 : 2.5, 0.03, new THREE.Color(0x3b6e92));
      } else if (tags.natural === 'water') {
        landPolys.push({ pts, color: 0x3b6e92, prio: 2 });
      } else {
        const kind = tags.landuse || tags.leisure || tags.natural;
        const col = LANDUSE[kind];
        if (col === undefined) continue;
        const isWood = kind === 'forest' || kind === 'wood';
        landPolys.push({ pts, color: col, prio: ['residential', 'industrial', 'commercial', 'retail'].includes(kind) ? 0 : 1 });
        if (isWood && own(pts[0][0], pts[0][1])) woods.push(pts);
      }
    }

    this.addActors(tile, vehicleWays, walkingPaths);

    // trees from forests: scatter deterministically
    let scattered = 0;
    for (const poly of woods) {
      const area = Math.abs(signedArea(poly));
      let count = Math.min(Math.floor(area / 90), 900);
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of poly) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minZ = Math.min(minZ, p[1]); maxZ = Math.max(maxZ, p[1]); }
      for (let k = 0, tries = 0; k < count && tries < count * 4 && scattered < 3000; tries++) {
        const x = minX + hash(tile.i * 7919 + tries * 31 + 1 + Math.round(area)) * (maxX - minX);
        const z = minZ + hash(tile.j * 104729 + tries * 17 + 3 + Math.round(area)) * (maxZ - minZ);
        if (pointInPolygon(x, z, poly) && own(x, z)) { treePos.push([x, z, tries + scattered]); k++; scattered++; }
      }
    }

    const disp = (o) => { tile.disposables.push(o); return o; };
    const addMesh = (group, geom, mat, shadow = false, receive = true) => {
      const m = new THREE.Mesh(disp(geom), mat);
      m.castShadow = shadow;
      m.receiveShadow = receive;
      group.add(m);
      return m;
    };

    this.addTerrain(tile, landPolys, disp);
    if (!water.empty) {
      const g = disp(water.build());
      for (const grp of [tile.near, tile.far]) grp.add(new THREE.Mesh(g, grp === tile.near ? materials.water : materials.flatFar));
    }
    if (!roadsMb.empty) {
      const g = disp(roadsMb.build());
      for (const grp of [tile.near, tile.far]) {
        const m = new THREE.Mesh(g, grp === tile.near ? materials.flatNear : materials.flatFar);
        m.receiveShadow = grp === tile.near;
        grp.add(m);
      }
    }
    if (!detail.empty) addMesh(tile.near, detail.build(), materials.roofNear);
    for (const name in labels) {
      const m = addMesh(tile.near, labels[name].build(), labelMaterial(name).material);
      m.renderOrder = 1;
    }

    for (const name of FACADE_NAMES) {
      const mb = wallsMb[name];
      if (!mb || mb.empty) continue;
      const g = disp(mb.build());
      const nm = new THREE.Mesh(g, materials.wallNear(name));
      nm.castShadow = nm.receiveShadow = true;
      tile.near.add(nm);
      tile.far.add(new THREE.Mesh(g, materials.wallFar(name)));
    }
    if (!roofsMb.empty) {
      const g = disp(roofsMb.build());
      const nm = new THREE.Mesh(g, materials.roofNear);
      nm.castShadow = nm.receiveShadow = true;
      tile.near.add(nm);
      tile.far.add(new THREE.Mesh(g, materials.roofFar));
    }

    this.addTrees(tile, treePos);
  }

  // Terrain mesh following the elevation data, textured with the rasterised land use.
  addTerrain(tile, landPolys, disp) {
    const S = 512, N = 60;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    g.fillStyle = '#a3b08a';
    g.fillRect(0, 0, S, S);
    for (let i = 0; i < 4000; i++) {
      g.fillStyle = `rgba(${Math.random() < 0.5 ? '0,0,0' : '255,255,255'},${Math.random() * 0.05})`;
      g.fillRect(Math.random() * S, Math.random() * S, 3, 3);
    }
    const x0 = tile.i * TILE, z0 = tile.j * TILE;
    landPolys.sort((a, b) => a.prio - b.prio);
    for (const lp of landPolys) {
      g.fillStyle = '#' + lp.color.toString(16).padStart(6, '0');
      g.beginPath();
      lp.pts.forEach((p, k) => {
        const px = ((p[0] - x0) / TILE) * S, py = ((p[1] - z0) / TILE) * S;
        if (k) g.lineTo(px, py); else g.moveTo(px, py);
      });
      g.closePath();
      g.fill();
    }
    const tex = disp(new THREE.CanvasTexture(c));
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;

    const pos = new Float32Array((N + 1) * (N + 1) * 3), uv = new Float32Array((N + 1) * (N + 1) * 2);
    const idx = [];
    for (let b = 0; b <= N; b++) {
      for (let a = 0; a <= N; a++) {
        const k = b * (N + 1) + a, x = x0 + (a / N) * TILE, z = z0 + (b / N) * TILE;
        pos.set([x, H(x, z) - 0.15, z], k * 3);
        uv.set([a / N, 1 - b / N], k * 2);
        if (a < N && b < N) idx.push(k, k + N + 1, k + 1, k + 1, k + N + 1, k + N + 2);
      }
    }
    const geo = disp(new THREE.BufferGeometry());
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    const nearM = disp(new THREE.MeshStandardMaterial({ map: tex, roughness: 1 }));
    const farM = disp(new THREE.MeshLambertMaterial({ map: tex }));
    const nm = new THREE.Mesh(geo, nearM);
    nm.receiveShadow = true;
    tile.near.add(nm);
    tile.far.add(new THREE.Mesh(geo, farM));
  }

  // Multipolygon building (e.g. a block with courtyards): outer rings with inner holes.
  addBuildingRelation(tile, el, tags, walls, roofs, own) {
    const role = (r) => el.members.filter((m) => m.type === 'way' && m.role === r && m.geometry).map((m) => m.geometry);
    const outers = assembleRings(role('outer'));
    const inners = assembleRings(role('inner'));
    const P = this.proj;
    const local = (ring) => ring.map((g) => P.toLocal(g.lat, g.lon));
    const innerPts = inners.map(local);
    const used = new Set();
    outers.forEach((ring, k) => {
      const pts = local(ring);
      tile.mapFeatures.push({ id: `r${el.id}/${k}`, pts, tags });
      if (!own(pts[0][0], pts[0][1])) return;
      const holes = [];
      innerPts.forEach((h, n) => {
        if (!used.has(n) && pointInPolygon(h[0][0], h[0][1], pts)) { holes.push(h); used.add(n); }
      });
      this.addBuilding(tile, tags, pts, holes, geoSeed(ring), walls, roofs);
    });
  }

  addBuilding(tile, tags, pts, holes, seed, walls, roofs) {
    pts = cleanRing(pts);
    if (pts.length < 3) return;
    const area = signedArea(pts);
    if (Math.abs(area) < 4) return;
    if (area < 0) pts.reverse();
    // holes run the other way round, so their walls face into the courtyard
    holes = holes.map(cleanRing).filter((h) => h.length >= 3 && Math.abs(signedArea(h)) >= 1);
    for (const h of holes) if (signedArea(h) > 0) h.reverse();

    const r = hash(seed);
    const levels = parseFloat(tags['building:levels']);
    let h = parseHeight(tags.height);
    if (!(h > 0)) h = Number.isFinite(levels) && levels > 0 ? levels * 3.2 + 1 : 7 + r * 12;
    let minH = parseHeight(tags.min_height);
    if (!(minH >= 0) || minH >= h) minH = 0;
    if (tags.building === 'garage' || tags.building === 'shed' || tags.building === 'roof') h = Math.min(h, 3.2);

    const facade = chooseFacade(tags, h, hash(seed + 2));
    let wallColor;
    try { wallColor = tags['building:colour'] ? new THREE.Color(tags['building:colour']) : null; } catch (e) { wallColor = null; }
    if (!wallColor) {
      wallColor = new THREE.Color(BUILDING_COLORS[Math.floor(r * BUILDING_COLORS.length)]);
      if (!FACADES[facade].tint) wallColor.lerp(new THREE.Color(0xffffff), 0.75);
    }
    let roofColor;
    try { roofColor = tags['roof:colour'] ? new THREE.Color(tags['roof:colour']) : null; } catch (e) { roofColor = null; }
    if (!roofColor) roofColor = new THREE.Color(ROOF_COLORS[Math.floor(hash(seed + 1) * ROOF_COLORS.length)]);
    const flat = !tags['roof:shape'] || tags['roof:shape'] === 'flat';
    const topColor = flat && h > 14 ? new THREE.Color(0x6e6e70) : roofColor;

    const mb = (walls[facade] ||= new MeshBuilder());
    const rings = [pts, ...holes];
    const zb = Math.max(...rings.flatMap((ring) => ring.map((p) => H(p[0], p[1]))));
    const top = zb + h;
    for (const ring of rings) {
      const gh = ring.map((p) => H(p[0], p[1]));
      let u = 0;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i], q = ring[(i + 1) % ring.length];
        const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
        const u0 = u / 4, u1 = (u + len) / 4;
        u += len;
        const yp = minH > 0 ? zb + minH : gh[i] - 1, yq = minH > 0 ? zb + minH : gh[(i + 1) % ring.length] - 1;
        const v0 = (yp - zb) / 3.2, v1 = h / 3.2, v0q = (yq - zb) / 3.2;
        const pb = [p[0], yp, p[1]], qb = [q[0], yq, q[1]], pt = [p[0], top, p[1]], qt = [q[0], top, q[1]];
        mb.tri(pb, qt, qb, wallColor, [u0, v0, u1, v1, u1, v0q]);
        mb.tri(pb, pt, qt, wallColor, [u0, v0, u0, v1, u1, v1]);
      }
    }
    addPolygonFlat(roofs, pts, top, topColor, holes);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of pts) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minZ = Math.min(minZ, p[1]); maxZ = Math.max(maxZ, p[1]); }
    if (minH === 0) tile.buildings.push({ poly: pts, holes, bbox: [minX, minZ, maxX, maxZ] });
  }

  addTrees(tile, treePos) {
    const n = treePos.length;
    if (!n) return;
    const mk = (geom, mat) => {
      const m = new THREE.InstancedMesh(geom, mat, n);
      m.frustumCulled = false;
      return m;
    };
    const trunkN = mk(geoms.trunk, materials.trunk);
    const crownN = mk(geoms.crownNear, materials.crownNear);
    const crownF = mk(geoms.crownFar, materials.crownFar);
    trunkN.castShadow = crownN.castShadow = true;
    crownN.receiveShadow = true;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    const col = new THREE.Color();
    for (let i = 0; i < n; i++) {
      const [x, z, id] = treePos[i];
      const cell = `${Math.floor(x / 8)},${Math.floor(z / 8)}`;
      if (!tile.treeGrid.has(cell)) tile.treeGrid.set(cell, []);
      tile.treeGrid.get(cell).push([x, z]);
      const r = hash(id * 13 + i);
      const th = 7 + r * 6;
      const crownR = 2 + r * 1.8;
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), r * 6.28);
      const gy = H(x, z);
      s.set(1, th * 0.45, 1); p.set(x, gy, z);
      m.compose(p, q, s); trunkN.setMatrixAt(i, m);
      s.set(crownR, crownR * 1.15, crownR); p.set(x, gy + th * 0.45 + crownR * 0.8, z);
      m.compose(p, q, s); crownN.setMatrixAt(i, m);
      s.set(crownR, crownR * 1.6, crownR); p.set(x, gy + th * 0.4, z);
      m.compose(p, q, s); crownF.setMatrixAt(i, m);
      col.setHSL(0.25 + hash(id + 5) * 0.08, 0.4 + r * 0.15, 0.22 + hash(id + 9) * 0.12);
      crownN.setColorAt(i, col);
      crownF.setColorAt(i, col);
    }
    tile.near.add(trunkN, crownN);
    tile.far.add(crownF);
    tile.disposables.push(trunkN, crownN, crownF);
  }

  // Is the point inside a building footprint?
  hitsBuilding(x, z) {
    const t = this.tileAt(x, z);
    const check = (tile) => {
      for (const b of tile.buildings) {
        const bb = b.bbox;
        if (x < bb[0] || x > bb[2] || z < bb[1] || z > bb[3]) continue;
        if (pointInPolygon(x, z, b.poly) && !b.holes.some((h) => pointInPolygon(x, z, h))) return true;
      }
      return false;
    };
    return t ? check(t) : false;
  }

  // Would the player's car at (x, z, heading), moving forward (dir > 0) or backward (dir < 0), hit a tree or a pedestrian?
  hitsObstacle(x, z, heading, dir) {
    if (!dir) return false;
    const fx = -Math.sin(heading), fz = -Math.cos(heading);
    const test = (ox, oz, r) => {
      const dx = ox - x, dz = oz - z, f = dx * fx + dz * fz, l = dx * -fz + dz * fx;
      return Math.abs(l) < PLAYER_SIZE.hw + r && Math.abs(f) < PLAYER_SIZE.hl + r && f * dir > 0.3;
    };
    for (let cx = Math.floor((x - 3) / 8); cx <= Math.floor((x + 3) / 8); cx++) {
      for (let cz = Math.floor((z - 3) / 8); cz <= Math.floor((z + 3) / 8); cz++) {
        const trees = this.tileAt(cx * 8 + 4, cz * 8 + 4)?.treeGrid.get(`${cx},${cz}`);
        if (trees && trees.some(([tx, tz]) => test(tx, tz, 0.35))) return true;
      }
    }
    for (const tile of this.tiles.values()) {
      if (Math.abs(tile.cx - x) > TILE || Math.abs(tile.cz - z) > TILE) continue;
      for (const a of tile.actors) {
        const p = a.mesh.position;
        if (Math.abs(p.x - x) < 4 && Math.abs(p.z - z) < 4 && test(p.x, p.z, 0.3)) return true;
      }
    }
    return false;
  }

  // Player vs. traffic collision (see Traffic.collidePlayer).
  collideTraffic(car) { return this.traffic.collidePlayer(car); }

  isOnRoad(x, z) {
    for (const tile of this.tiles.values()) {
      for (const s of tile.roadSegs) {
        const r = s[4] / 2;
        if (x < Math.min(s[0], s[2]) - r || x > Math.max(s[0], s[2]) + r ||
            z < Math.min(s[1], s[3]) - r || z > Math.max(s[1], s[3]) + r) continue;
        const dx = s[2] - s[0], dz = s[3] - s[1];
        const l2 = dx * dx + dz * dz;
        const k = l2 ? Math.max(0, Math.min(1, ((x - s[0]) * dx + (z - s[1]) * dz) / l2)) : 0;
        if (Math.hypot(x - s[0] - dx * k, z - s[1] - dz * k) <= r) return true;
      }
    }
    return false;
  }

  nearestRoad(x, z, radius = 300) {
    let best = null, bd = radius;
    for (const t of this.tiles.values()) {
      for (const s of t.roadSegs) {
        if (s[4] < 4) continue;
        const dx = s[2] - s[0], dz = s[3] - s[1];
        const l2 = dx * dx + dz * dz || 1;
        const k = Math.max(0, Math.min(1, ((x - s[0]) * dx + (z - s[1]) * dz) / l2));
        const px = s[0] + dx * k, pz = s[1] + dz * k;
        const d = Math.hypot(px - x, pz - z);
        if (d < bd) { bd = d; best = { x: px, z: pz, dx, dz, name: s[5] }; }
      }
    }
    return best;
  }
}
