import * as THREE from 'three';
import { loadCachedOsm, downloadOsm, tileFilename } from './osm.js';
import { Terrain } from './terrain.js';
import { hash, buildPedestrian, animatePedestrian } from './actors.js';
import { Traffic, roadLayout, laneBorders, PLAYER_SIZE } from './traffic.js';
import { FACADES, FACADE_NAMES, getFacadeTexture, chooseFacade } from './facades.js';
import { TREES, getTreeModel, chooseTree, leafColor, piece, mergePieces } from './trees.js';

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

const CURB = 0.13; // height of sidewalks above the carriageway
const SIDEWALK = 2.4; // sidewalk width
const LAMP_SPACING = 32;
// carved river beds: water surface `depth` below the surrounding ground, bed deeper, sloped banks of width `bank`
const WATERWAYS = {
  river: { width: 14, depth: 1.8, bed: 3, bank: 4 },
  canal: { width: 9, depth: 1.5, bed: 2.6, bank: 3 },
  stream: { width: 2.5, depth: 0.7, bed: 1.7, bank: 3 },
};
const WATER_COLOR = 0x35688a;
const BANK_COLOR = 0x6b7352;
const HOUSE_TYPES = /^(house|detached|semidetached_house|farm|bungalow|cabin|terrace|hut)$/;
const PITCHED_ROOFS = /^(gabled|hipped|half-hipped|side_hipped|pyramidal|gambrel|mansard|saltbox|double_saltbox|quadruple_saltbox|round|skillion|crosspitched)$/;

let H = () => 0; // terrain height lookup used while building a tile

const smoothstep = (t) => t * t * (3 - 2 * t);

function segmentDistance(x, z, x0, z0, x1, z1) {
  const dx = x1 - x0, dz = z1 - z0, l2 = dx * dx + dz * dz || 1;
  const k = Math.max(0, Math.min(1, ((x - x0) * dx + (z - z0) * dz) / l2));
  return Math.hypot(x0 + dx * k - x, z0 + dz * k - z);
}

// Grid of line segments with a radius each, for "is this point on a road / near water" queries.
class SegmentIndex {
  constructor(cell = 20) { this.cell = cell; this.cells = new Map(); }
  add(x0, z0, x1, z1, r, data) {
    const c = this.cell, seg = { x0, z0, x1, z1, r, data };
    for (let i = Math.floor((Math.min(x0, x1) - r) / c); i <= Math.floor((Math.max(x0, x1) + r) / c); i++) {
      for (let j = Math.floor((Math.min(z0, z1) - r) / c); j <= Math.floor((Math.max(z0, z1) + r) / c); j++) {
        const key = `${i},${j}`;
        let list = this.cells.get(key);
        if (!list) this.cells.set(key, (list = []));
        list.push(seg);
      }
    }
  }
  addPath(pts, r, data) {
    for (let k = 0; k < pts.length - 1; k++) this.add(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], r, data);
  }
  near(x, z) { return this.cells.get(`${Math.floor(x / this.cell)},${Math.floor(z / this.cell)}`) || []; }
  // inside the radius (plus pad) of a segment whose data differs from `exclude`?
  covers(x, z, pad = 0, exclude) {
    for (const s of this.near(x, z)) {
      if (s.data !== exclude && segmentDistance(x, z, s.x0, s.z0, s.x1, s.z1) < s.r + pad) return true;
    }
    return false;
  }
}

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

// Per vertex: unit normal pointing to the right of the travel direction and miter scale.
function mitredNormals(pts) {
  const n = pts.length, segN = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1][0] - pts[i][0], dz = pts[i + 1][1] - pts[i][1];
    const l = Math.hypot(dx, dz) || 1;
    segN.push([-dz / l, dx / l]);
  }
  const out = [];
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
    out.push([nx, nz, s]);
  }
  return out;
}

// Ribbon along a polyline with mitered joints, draped over the terrain; uv in world space.
function addRibbon(mb, pts, width, y, color, uvScale = 1 / 8) {
  pts = densify(dedupe(pts), 8);
  const n = pts.length;
  if (n < 2) return;
  const N = mitredNormals(pts);
  const L = [], R = [];
  for (let i = 0; i < n; i++) {
    const [nx, nz, s] = N[i];
    const h = (width / 2) * s;
    const lx = pts[i][0] + nx * h, lz = pts[i][1] + nz * h, rx = pts[i][0] - nx * h, rz = pts[i][1] - nz * h;
    L.push([lx, y + H(lx, lz), lz]);
    R.push([rx, y + H(rx, rz), rz]);
  }
  const uv = (p) => [p[0] * uvScale, p[2] * uvScale];
  for (let i = 0; i < n - 1; i++) {
    mb.tri(L[i], L[i + 1], R[i], color, [...uv(L[i]), ...uv(L[i + 1]), ...uv(R[i])]);
    mb.tri(R[i], L[i + 1], R[i + 1], color, [...uv(R[i]), ...uv(L[i + 1]), ...uv(R[i + 1])]);
  }
}

// Planar convex polygon (array of [x, y, z]) whose front side faces away from the point `ref`.
function addFace(mb, v, color, ref, uvs) {
  let nx = 0, ny = 0, nz = 0, cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < v.length; i++) {
    const a = v[i], b = v[(i + 1) % v.length];
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
    cx += a[0]; cy += a[1]; cz += a[2];
  }
  const k = v.length;
  const flip = (cx / k - ref[0]) * nx + (cy / k - ref[1]) * ny + (cz / k - ref[2]) * nz < 0;
  for (let i = 1; i < k - 1; i++) {
    const b = flip ? i + 1 : i, c = flip ? i : i + 1;
    mb.tri(v[0], v[b], v[c], color, uvs && [...uvs[0], ...uvs[b], ...uvs[c]]);
  }
}

// Box standing on y0, rotated by yaw around its vertical axis.
function addBox(mb, x, y0, z, sx, sy, sz, yaw, color) {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const P = (a, b, y) => [x + a * c * sx / 2 + b * s * sz / 2, y, z - a * s * sx / 2 + b * c * sz / 2];
  const lo = [P(-1, -1, y0), P(1, -1, y0), P(1, 1, y0), P(-1, 1, y0)];
  const hi = lo.map((p) => [p[0], y0 + sy, p[2]]);
  const ref = [x, y0 + sy / 2, z];
  addFace(mb, hi, color, ref);
  for (let i = 0; i < 4; i++) addFace(mb, [lo[i], lo[(i + 1) % 4], hi[(i + 1) % 4], hi[i]], color, ref);
}

// Raised sidewalk band between the offsets `from` and `to` on one side (+1 right, -1 left) of a path,
// with kerb faces; interrupted where another road crosses (blocked(x, z)).
function addSidewalk(paving, curbMb, pts, from, to, side, y0, blocked, kerbStone = true) {
  pts = densify(dedupe(pts), 3);
  const n = pts.length;
  if (n < 2) return;
  const N = mitredNormals(pts);
  const at = (i, off) => {
    const [nx, nz, s] = N[i], o = off * side * s;
    const x = pts[i][0] + nx * o, z = pts[i][1] + nz * o;
    return [x, z, H(x, z)];
  };
  const kerbW = kerbStone ? 0.2 : 0;
  const A = [], K = [], B = [], C = [], U = [0];
  for (let i = 0; i < n; i++) {
    A.push(at(i, from)); K.push(at(i, from + kerbW)); B.push(at(i, to)); C.push(at(i, (from + to) / 2));
    if (i) U.push(U[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const ok = [];
  for (let i = 0; i < n - 1; i++) {
    const a = at(i, from + 0.4), b = at(i + 1, from + 0.4), c = at(i, to - 0.3), d = at(i + 1, to - 0.3);
    ok.push(!blocked((a[0] + b[0]) / 2, (a[1] + b[1]) / 2) && !blocked((c[0] + d[0]) / 2, (c[1] + d[1]) / 2));
  }
  const top = y0 + CURB, bottom = -0.25;
  const P = (p, y) => [p[0], y + p[2], p[1]];
  const kerbSide = new THREE.Color(0x9d9c97), kerbTop = new THREE.Color(0xb8b7b1), pave = new THREE.Color(0xbdb8ae);
  const vOf = (off) => (off * side) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (!ok[i]) continue;
    const j = i + 1;
    const mid = [(C[i][0] + C[j][0]) / 2, (C[i][1] + C[j][1]) / 2, (C[i][2] + C[j][2]) / 2];
    const centre = P(mid, top - 0.06), below = P(mid, top - 2);
    addFace(curbMb, [P(A[i], bottom), P(A[j], bottom), P(A[j], top), P(A[i], top)], kerbSide, centre);
    if (kerbW) addFace(curbMb, [P(A[i], top), P(A[j], top), P(K[j], top), P(K[i], top)], kerbTop, below);
    addFace(paving, [P(K[i], top), P(K[j], top), P(B[j], top), P(B[i], top)], pave, below,
      [[U[i] / 2, vOf(from + kerbW)], [U[j] / 2, vOf(from + kerbW)], [U[j] / 2, vOf(to)], [U[i] / 2, vOf(to)]]);
    addFace(curbMb, [P(B[i], bottom), P(B[j], bottom), P(B[j], top), P(B[i], top)], kerbSide, centre);
    if (i === 0 || !ok[i - 1]) addFace(curbMb, [P(A[i], bottom), P(B[i], bottom), P(B[i], top), P(A[i], top)], kerbSide, centre);
    if (j === n - 1 || !ok[j]) addFace(curbMb, [P(A[j], bottom), P(B[j], bottom), P(B[j], top), P(A[j], top)], kerbSide, centre);
  }
}

// Bridge parapets, fascia and underside for a way; offsets[side] is the inner edge of the parapet.
function addBridge(mb, pts, offsets, y0, deckLift) {
  pts = densify(dedupe(pts), 3);
  const n = pts.length;
  if (n < 2) return;
  const N = mitredNormals(pts);
  const at = (i, off) => {
    const [nx, nz, s] = N[i];
    const x = pts[i][0] + nx * off * s, z = pts[i][1] + nz * off * s;
    return [x, z, H(x, z)];
  };
  const P = (p, y) => [p[0], y + p[2], p[1]];
  const concrete = new THREE.Color(0xa9a59c), cap = new THREE.Color(0xc4c0b6), under = new THREE.Color(0x77746d);
  const bottom = y0 - 1.1;
  for (const side of [1, -1]) {
    const inner = offsets[side] * side, outer = (offsets[side] + 0.3) * side;
    const deck = y0 + deckLift[side], top = deck + 1.05;
    for (let i = 0; i < n - 1; i++) {
      const j = i + 1;
      const I0 = at(i, inner), I1 = at(j, inner), O0 = at(i, outer), O1 = at(j, outer);
      const m = at(i, (inner + outer) / 2), m1 = at(j, (inner + outer) / 2);
      const centre = P([(m[0] + m1[0]) / 2, (m[1] + m1[1]) / 2, (m[2] + m1[2]) / 2], (deck + top) / 2);
      addFace(mb, [P(I0, deck - 0.02), P(I1, deck - 0.02), P(I1, top), P(I0, top)], concrete, centre);
      addFace(mb, [P(I0, top), P(I1, top), P(O1, top), P(O0, top)], cap, [centre[0], centre[1] - 5, centre[2]]);
      addFace(mb, [P(O0, bottom), P(O1, bottom), P(O1, top), P(O0, top)], concrete, [centre[0], top - 1, centre[2]]);
      if (i === 0) addFace(mb, [P(I0, deck), P(O0, deck), P(O0, top), P(I0, top)], concrete, centre);
      if (j === n - 1) addFace(mb, [P(I1, deck), P(O1, deck), P(O1, top), P(I1, top)], concrete, centre);
    }
  }
  const r = offsets[1] + 0.3, l = -(offsets[-1] + 0.3);
  for (let i = 0; i < n - 1; i++) {
    const j = i + 1, R0 = at(i, r), R1 = at(j, r), L0 = at(i, l), L1 = at(j, l);
    addFace(mb, [P(R0, bottom), P(R1, bottom), P(L1, bottom), P(L0, bottom)], under, [R0[0], bottom + R0[2] + 5, R0[1]]);
  }
}

// Road marking dashes along a path, drawn only where keep(x, z) holds for the dash centre.
function addMarking(mb, pts, width, y, color, dash, gap, keep) {
  pts = dedupe(pts);
  const length = pathLength(pts);
  for (let d = gap / 2; d + dash <= length; d += dash + gap) {
    const c = pointAlongPath(pts, d + dash / 2);
    if (!keep(c.x, c.z)) continue;
    const a = pointAlongPath(pts, d), b = pointAlongPath(pts, d + dash);
    addRibbon(mb, [[a.x, a.z], [b.x, b.z]], width, y, color);
  }
}

// Polygon shrunk by d (for mansard style roofs); null if the result is not a clean smaller polygon.
function insetRing(pts, d) {
  const n = pts.length, out = [];
  for (let i = 0; i < n; i++) {
    const p = pts[(i + n - 1) % n], c = pts[i], q = pts[(i + 1) % n];
    const l1 = Math.hypot(c[0] - p[0], c[1] - p[1]) || 1, l2 = Math.hypot(q[0] - c[0], q[1] - c[1]) || 1;
    const n1 = [-(c[1] - p[1]) / l1, (c[0] - p[0]) / l1], n2 = [-(q[1] - c[1]) / l2, (q[0] - c[0]) / l2];
    let bx = n1[0] + n2[0], bz = n1[1] + n2[1];
    const bl = Math.hypot(bx, bz);
    if (bl < 1e-3) return null;
    bx /= bl; bz /= bl;
    const cos = bx * n1[0] + bz * n1[1];
    if (cos < 0.35) return null;
    out.push([c[0] + (bx * d) / cos, c[1] + (bz * d) / cos]);
  }
  const area = signedArea(pts), inner = signedArea(out);
  if (!(inner > area * 0.15)) return null;
  for (let i = 0; i < n; i++) {
    if (!pointInPolygon(out[i][0], out[i][1], pts)) return null;
    const a = [pts[(i + 1) % n][0] - pts[i][0], pts[(i + 1) % n][1] - pts[i][1]];
    const b = [out[(i + 1) % n][0] - out[i][0], out[(i + 1) % n][1] - out[i][1]];
    if (a[0] * b[0] + a[1] * b[1] <= 0) return null;
  }
  return out;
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

function addPolygonFlat(mb, poly, y, color, holes = [], uvScale = 1 / 6) {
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
    const ua = [a[0] * uvScale, a[1] * uvScale], ub = [b[0] * uvScale, b[1] * uvScale], uc = [c[0] * uvScale, c[1] * uvScale];
    if (cross >= 0) mb.tri(A, B, C, color, [...ua, ...ub, ...uc]); else mb.tri(A, C, B, color, [...ua, ...uc, ...ub]);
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
  get flatFar() { return (this._ff ||= new THREE.MeshLambertMaterial({ vertexColors: true })); },
  get water() { return (this._w ||= new THREE.MeshStandardMaterial({ vertexColors: true, map: detailTexture('water'), roughness: 0.12, metalness: 0.35 })); },
  get road() { return (this._r ||= new THREE.MeshStandardMaterial({ vertexColors: true, map: detailTexture('asphalt'), roughness: 0.92 })); },
  get sett() { return (this._s ||= new THREE.MeshStandardMaterial({ vertexColors: true, map: detailTexture('sett'), roughness: 0.85 })); },
  get paving() { return (this._p ||= new THREE.MeshStandardMaterial({ vertexColors: true, map: detailTexture('paving'), roughness: 0.9 })); },
  get trunk() { return (this._t ||= new THREE.MeshLambertMaterial({ vertexColors: true })); },
  get crownNear() { return (this._cn ||= new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, flatShading: true })); },
  get crownFar() { return (this._cf ||= new THREE.MeshLambertMaterial({ vertexColors: true })); },
  get lamp() { return (this._l ||= new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.6 })); },
  get lampGlass() { return (this._lg ||= new THREE.MeshStandardMaterial({ vertexColors: true, emissive: 0xfff0c8, emissiveIntensity: 0.5, roughness: 0.3 })); },
};

// Near-white detail textures that modulate the vertex colours (linear, tiling).
const detailTextures = {};
function detailTexture(name) {
  if (detailTextures[name]) return detailTextures[name];
  const S = name === 'sett' || name === 'paving' ? 128 : 256;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  const grey = (v, a = 1) => `rgba(${v},${v},${v},${a})`;
  if (name === 'asphalt') { // 8 m: speckled asphalt with repair patches and cracks
    g.fillStyle = grey(236); g.fillRect(0, 0, S, S);
    for (let i = 0; i < 9000; i++) { g.fillStyle = grey(200 + Math.random() * 55); g.fillRect(Math.random() * S, Math.random() * S, 1.5, 1.5); }
    for (let i = 0; i < 4; i++) { g.fillStyle = grey(0, 0.05 + Math.random() * 0.05); g.fillRect(Math.random() * S, Math.random() * S, 20 + Math.random() * 50, 14 + Math.random() * 30); }
    g.strokeStyle = grey(90, 0.35); g.lineWidth = 1;
    for (let i = 0; i < 6; i++) {
      let x = Math.random() * S, y = Math.random() * S;
      g.beginPath(); g.moveTo(x, y);
      for (let k = 0; k < 8; k++) { x += (Math.random() - 0.5) * 18; y += (Math.random() - 0.5) * 18; g.lineTo(x, y); }
      g.stroke();
    }
  } else if (name === 'sett') { // 1.2 m: granite setts in offset rows
    g.fillStyle = grey(120); g.fillRect(0, 0, S, S);
    const rows = 10, h = S / rows;
    for (let r = 0; r < rows; r++) {
      let x = r % 2 ? -h * 0.6 : 0;
      while (x < S) {
        const w = h * (0.9 + Math.random() * 0.5);
        const v = 175 + Math.random() * 75;
        g.fillStyle = grey(v); g.fillRect(x + 1, r * h + 1, w - 2, h - 2);
        g.fillStyle = grey(255, 0.12); g.fillRect(x + 1, r * h + 1, w - 2, 2);
        x += w;
      }
    }
  } else if (name === 'paving') { // 2 m: 50 cm concrete slabs
    g.fillStyle = grey(165); g.fillRect(0, 0, S, S);
    for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) {
      g.fillStyle = grey(222 + Math.random() * 30); g.fillRect(k * 32 + 1, r * 32 + 1, 30, 30);
    }
    for (let i = 0; i < 1500; i++) { g.fillStyle = grey(0, Math.random() * 0.06); g.fillRect(Math.random() * S, Math.random() * S, 1, 1); }
  } else if (name === 'water') { // 6 m: ripples
    g.fillStyle = grey(225); g.fillRect(0, 0, S, S);
    for (let i = 0; i < 700; i++) {
      const light = Math.random() < 0.5;
      g.fillStyle = light ? `rgba(255,255,255,${0.15 + Math.random() * 0.25})` : grey(120, 0.08 + Math.random() * 0.1);
      const x = Math.random() * S, y = Math.random() * S, w = 6 + Math.random() * 22;
      for (const dx of [-S, 0, S]) { g.beginPath(); g.ellipse(x + dx, y, w, 1 + Math.random() * 1.5, 0, 0, Math.PI * 2); g.fill(); }
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  detailTextures[name] = tex;
  return tex;
}

let lampModel = null;
function getLampModel() {
  if (lampModel) return lampModel;
  const metal = 0x4a4f54;
  const parts = [
    [new THREE.CylinderGeometry(0.06, 0.1, 7, 6).translate(0, 3.5, 0), {}],
    [new THREE.CylinderGeometry(0.15, 0.17, 0.7, 6).translate(0, 0.35, 0), {}],
    [new THREE.CylinderGeometry(0.035, 0.05, 1.8, 5).translate(0, 0.9, 0), { at: [0, 6.85, 0], dir: [1, 0.35, 0] }],
    [new THREE.BoxGeometry(0.75, 0.16, 0.34), { at: [1.75, 7.5, 0], color: 0x3a3e42 }],
  ];
  const glass = new THREE.BoxGeometry(0.6, 0.05, 0.26);
  lampModel = {
    body: mergePieces(parts.map(([g, o]) => { const p = piece(g, { color: metal, ...o }); g.dispose(); return p; })),
    glass: mergePieces([piece(glass, { at: [1.75, 7.405, 0], color: 0xfff6dc })]),
  };
  glass.dispose();
  return lampModel;
}

// Which sides of a road ({1: right, -1: left}) get a kerbed sidewalk.
function sidewalkSides(tags, width) {
  const sides = { 1: true, [-1]: true };
  if (width < 5 || /^(motorway|living_street|track|service)/.test(tags.highway)) return { 1: false, [-1]: false };
  const none = (v) => v === 'no' || v === 'none' || v === 'separate';
  const s = tags.sidewalk;
  if (none(s)) sides[1] = sides[-1] = false;
  else if (s === 'left') sides[1] = false;
  else if (s === 'right') sides[-1] = false;
  if (none(tags['sidewalk:both'])) sides[1] = sides[-1] = false;
  if (none(tags['sidewalk:right'])) sides[1] = false;
  if (none(tags['sidewalk:left'])) sides[-1] = false;
  return sides;
}

// Street lamps at regular spacing near the outer edge of the sidewalks, alternating sides.
function placeLamps(lampPos, pts, hw, sides, id, y, roadIndex, own) {
  pts = dedupe(pts);
  const length = pathLength(pts);
  const both = sides[1] && sides[-1];
  let k = Math.floor(hash(id) * 2);
  for (let d = 8 + hash(id + 1) * LAMP_SPACING * 0.5; d < length - 8; d += LAMP_SPACING, k++) {
    const side = both ? (k % 2 ? 1 : -1) : sides[1] ? 1 : -1;
    const p = pointAlongPath(pts, d);
    const nx = Math.cos(p.heading), nz = -Math.sin(p.heading); // right of the travel direction
    const off = (hw + SIDEWALK - 0.45) * side;
    const x = p.x + nx * off, z = p.z + nz * off;
    if (!own(x, z) || roadIndex.covers(x, z, 1.5, id)) continue;
    lampPos.push({ x, z, y, yaw: Math.atan2(nz * side, -nx * side) }); // arm points to the road
  }
}

// Flat roof, with a parapet on taller buildings and some rooftop equipment on large ones.
function addFlatRoof(roofs, pts, holes, top, color, wallColor, parapet, seed) {
  const roofY = parapet ? top - 0.45 : top;
  addPolygonFlat(roofs, pts, roofY, color, holes);
  if (parapet) {
    const inner = wallColor.clone().multiplyScalar(0.8);
    for (const ring of [pts, ...holes]) {
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i], q = ring[(i + 1) % ring.length];
        const dx = q[0] - p[0], dz = q[1] - p[1], l = Math.hypot(dx, dz) || 1;
        // the roof lies to the left of each edge (outer ring ccw, holes cw), so face that way
        const ref = [(p[0] + q[0]) / 2 + dz / l, top, (p[1] + q[1]) / 2 - dx / l];
        addFace(roofs, [[p[0], roofY, p[1]], [q[0], roofY, q[1]], [q[0], top, q[1]], [p[0], top, p[1]]], inner, ref);
      }
    }
  }
  const area = Math.abs(signedArea(pts));
  if (area < 200) return;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, best = 0, yaw = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length], l = Math.hypot(q[0] - p[0], q[1] - p[1]);
    minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minZ = Math.min(minZ, p[1]); maxZ = Math.max(maxZ, p[1]);
    if (l > best) { best = l; yaw = Math.atan2(-(q[1] - p[1]), q[0] - p[0]); }
  }
  const inside = (x, z) => pointInPolygon(x, z, pts) && !holes.some((h) => pointInPolygon(x, z, h));
  const n = Math.min(5, 1 + Math.floor(area / 500));
  const c = Math.cos(yaw), s = Math.sin(yaw);
  for (let k = 0, tries = 0; k < n && tries < 25; tries++) {
    const x = minX + hash(seed + 50 + tries) * (maxX - minX), z = minZ + hash(seed + 80 + tries) * (maxZ - minZ);
    const sx = 1.2 + hash(seed + 110 + tries) * 2.4, sz = 1.2 + hash(seed + 140 + tries) * 1.8, sy = 0.8 + hash(seed + 170 + tries) * 1.6;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [x + (a * c * sx) / 2 + (b * s * sz) / 2, z - (a * s * sx) / 2 + (b * c * sz) / 2]);
    if (!inside(x, z) || !corners.every(([cx, cz]) => inside(cx, cz))) continue;
    const grey = new THREE.Color(hash(seed + 200 + tries) < 0.5 ? 0x8d8d8f : 0xb4b3ae);
    addBox(roofs, x, roofY, z, sx, sy, sz, yaw, grey);
    k++;
  }
}

// Gabled, hipped or pyramidal roof on a four-cornered footprint (AB and CD are the short sides).
function addQuadRoof(roofs, wallMb, quad, shape, top, rh, zb, roofColor, wallColor, uStart, seed) {
  const { A, B, C, D } = quad;
  const ridge = top + rh;
  const V = (p, y) => [p[0], y, p[1]];
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const lerp2 = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
  const cx = (A[0] + B[0] + C[0] + D[0]) / 4, cz = (A[1] + B[1] + C[1] + D[1]) / 4;
  const ref = [cx, top - 1, cz];
  if (shape === 'pyramidal') {
    const X = [cx, ridge, cz];
    for (const [p, q] of [[A, B], [B, C], [C, D], [D, A]]) addFace(roofs, [V(p, top), V(q, top), X], roofColor, ref);
    return;
  }
  const M1 = mid(A, B), M2 = mid(C, D);
  const ridgeLen = Math.hypot(M2[0] - M1[0], M2[1] - M1[1]) || 1;
  const hip = /hipped|mansard|quadruple/.test(shape) ? Math.min(0.45, quad.short / 2 / ridgeLen) : 0;
  const R1 = lerp2(M1, M2, hip), R2 = lerp2(M2, M1, hip);
  addFace(roofs, [V(B, top), V(C, top), V(R2, ridge), V(R1, ridge)], roofColor, ref);
  addFace(roofs, [V(D, top), V(A, top), V(R1, ridge), V(R2, ridge)], roofColor, ref);
  if (hip) {
    addFace(roofs, [V(A, top), V(B, top), V(R1, ridge)], roofColor, ref);
    addFace(roofs, [V(C, top), V(D, top), V(R2, ridge)], roofColor, ref);
  } else {
    // gable walls continue the facade texture of the wall below
    for (const [p, q, m] of [[A, B, M1], [C, D, M2]]) {
      const ex = q[0] - p[0], ez = q[1] - p[1], el = Math.hypot(ex, ez) || 1, u0 = uStart.get(p) || 0;
      const uv = (pt, y) => [u0 + ((pt[0] - p[0]) * ex + (pt[1] - p[1]) * ez) / el / 4, (y - zb) / 3.2];
      addFace(wallMb, [V(p, top), V(q, top), V(m, ridge)], wallColor, ref, [uv(p, top), uv(q, top), uv(m, ridge)]);
    }
  }
  if (hash(seed + 7) < 0.7) { // chimney
    const along = lerp2(R1, R2, 0.25 + hash(seed + 8) * 0.5);
    const eave = hash(seed + 9) < 0.5 ? mid(B, C) : mid(D, A);
    const centre = mid(M1, M2);
    const x = along[0] + (eave[0] - centre[0]) * 0.3, z = along[1] + (eave[1] - centre[1]) * 0.3;
    const base = ridge - rh * 0.3 - 0.3;
    addBox(roofs, x, base, z, 0.55, ridge + 0.8 - base, 0.55, Math.atan2(-(C[1] - B[1]), C[0] - B[0]),
      new THREE.Color(hash(seed + 10) < 0.6 ? 0x7e4636 : 0x6d6a66));
  }
}

// Roof sloping up from all walls to a flat top (approximation for pitched roofs on complex footprints).
function addInsetRoof(roofs, pts, inner, top, rh, roofColor) {
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, p = pts[i], q = pts[j], a = inner[i], b = inner[j];
    const dx = q[0] - p[0], dz = q[1] - p[1], l = Math.hypot(dx, dz) || 1;
    const ref = [(p[0] + q[0]) / 2 - (dz / l) * rh * 2, top - rh * 2, (p[1] + q[1]) / 2 + (dx / l) * rh * 2];
    addFace(roofs, [[p[0], top, p[1]], [q[0], top, q[1]], [b[0], top + rh, b[1]], [a[0], top + rh, a[1]]], roofColor, ref);
  }
  addPolygonFlat(roofs, inner, top + rh, roofColor.clone().multiplyScalar(0.88));
}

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
    this.mapTileNames = new Map(); // "i,j" -> tile filename, for the full map
    this.loading = new Set(); // tiles currently being fetched
    this.queue = [];
    this.downloading = 0; // tiles currently being fetched from Overpass servers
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
    this.mapTileNames.clear();
    this.loading.clear();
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
        this.probeCache(t);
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
    // tiles found in the local mapdata folder are built right away
    for (const t of this.queue.filter((t) => t.cached)) {
      this.queue.splice(this.queue.indexOf(t), 1);
      this.load(t);
    }
    // servers are only asked once every queued tile has been looked up locally
    if (this.queue.every((t) => t.cached === false)) {
      while (this.downloading < 2 && this.queue.length) this.load(this.queue.shift());
    }

    // level of detail
    for (const t of this.tiles.values()) {
      const dx = Math.max(Math.abs(px - t.cx) - TILE / 2, 0);
      const dz = Math.max(Math.abs(pz - t.cz) - TILE / 2, 0);
      const near = Math.hypot(dx, dz) < NEAR_DIST;
      t.near.visible = near;
      t.far.visible = !near;
    }
    this.updateActors(dt);
    if (detailTextures.water) detailTextures.water.offset.x = (detailTextures.water.offset.x + dt * 0.012) % 1;
    this.traffic.update(dt, car, (x, z) => this.heightAt(x, z));
    this.onStatus(this.statusText());
  }

  statusText() {
    if (!this.loading.size && !this.queue.length) {
      return this.errors ? 'Some map data failed to load (retrying while you drive)' : '';
    }
    const now = performance.now();
    const lines = [...this.loading].map((t) => {
      const name = (t.filename || '').replace(/^mapdata\//, '').replace(/\.json$/, '');
      const secs = Math.round((now - t.loadStart) / 1000);
      const elev = t.osmPhase === 'done' ? 'waiting for elevation' : t.osmPhase;
      return `${name}: ${elev}${secs >= 2 ? ` (${secs} s)` : ''}`;
    });
    if (this.queue.length) lines.push(`${this.queue.length} more tile${this.queue.length > 1 ? 's' : ''} queued`);
    return lines.join('\n');
  }

  updateActors(dt) {
    for (const tile of this.tiles.values()) {
      for (const actor of tile.actors) {
        actor.phase = (actor.phase + actor.speed * dt) % (actor.length * 2);
        const reversed = actor.phase > actor.length;
        const distance = reversed ? actor.length * 2 - actor.phase : actor.phase;
        const point = pointAlongPath(actor.path, distance);
        actor.mesh.position.set(point.x, this.heightAt(point.x, point.z) + actor.lift, point.z);
        actor.mesh.rotation.y = point.heading + (reversed ? Math.PI : 0);
        animatePedestrian(actor.mesh, actor.phase);
      }
    }
  }

  addActors(tile, vehicleWays, walkingPaths) {
    const urban = Math.min(1, tile.buildings.length / 45);
    const tileSeed = tile.i * 73856093 ^ tile.j * 19349663;
    const place = ({ path, length, lift }, d, point, makeActor, seed) => {
      const actor = makeActor(seed);
      actor.path = path;
      actor.length = length;
      actor.lift = lift;
      // start about half of the actors on their way back so traffic flows in both directions
      actor.phase = hash(seed + 23) < 0.5 ? d : length * 2 - d;
      actor.mesh.position.set(point.x, this.heightAt(point.x, point.z) + lift, point.z);
      actor.mesh.rotation.y = point.heading;
      tile.near.add(actor.mesh);
      actor.mesh.traverse((o) => { if (o.isMesh) tile.disposables.push(o.geometry); }); // pedestrian geometry is per instance
      tile.actors.push(actor);
    };
    const prepared = (paths) => paths.map((p) => ({ path: dedupe(p.pts), lift: p.lift })).map((p) => ({ ...p, length: pathLength(p.path) })).filter((p) => p.length >= 25);
    const spawn = (paths, spacing, limit, makeActor) => {
      let count = 0;
      for (let i = 0; i < paths.length && count < limit; i++) {
        const entry = paths[i], { path, length } = entry;
        const seed = tileSeed ^ i * 83492791;
        const gap = spacing * (0.8 + hash(seed) * 0.4);
        for (let d = hash(seed + 1) * gap; d < length && count < limit; d += gap) {
          const point = pointAlongPath(path, d);
          if (Math.floor(point.x / TILE) !== tile.i || Math.floor(point.z / TILE) !== tile.j) continue;
          place(entry, d, point, makeActor, seed + count);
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
        const entry = paths[idx], { path, length } = entry;
        const d = Math.min(r, length);
        const point = pointAlongPath(path, d);
        if (Math.floor(point.x / TILE) !== tile.i || Math.floor(point.z / TILE) !== tile.j) continue;
        if (near && Math.hypot(point.x - near.x, point.z - near.z) > near.r) continue;
        place(entry, d, point, makeActor, seed);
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

  tileBounds(tile) {
    const a = this.proj.toGeo(tile.i * TILE, (tile.j + 1) * TILE);
    const b = this.proj.toGeo((tile.i + 1) * TILE, tile.j * TILE);
    return [a.lat, a.lon, b.lat, b.lon];
  }

  // Look the tile up in the mapdata folder and the browser cache. Sets
  // tile.cached to { elements, source } when found, to false when not
  // (undefined while still looking).
  probeCache(tile) {
    const bounds = this.tileBounds(tile);
    tile.filename = tileFilename(...bounds);
    loadCachedOsm(...bounds, tile.abort.signal)
      .then((hit) => { tile.cached = hit || false; })
      .catch((e) => { if (e.name !== 'AbortError') tile.cached = false; });
  }

  async load(tile) {
    const fromCache = !!tile.cached;
    if (!fromCache) this.downloading++;
    this.loading.add(tile);
    tile.loadStart = performance.now();
    tile.osmPhase = 'starting';
    try {
      const bounds = this.tileBounds(tile);
      const osm = fromCache
        ? Promise.resolve(tile.cached)
        : downloadOsm(...bounds, tile.abort.signal, (p) => { tile.osmPhase = p; });
      const [, data] = await Promise.all([
        this.terrain.ensure(...bounds).catch(() => {}),
        osm.then((d) => { tile.osmPhase = 'done'; return d; }),
      ]);
      tile.cached = undefined; // free the memory, tile.elements keeps them
      if (tile.abort.signal.aborted) return;
      tile.osmPhase = 'building 3D scene';
      this.build(tile, data.elements);
      tile.elements = data.elements;
      tile.source = data.source;
      tile.ready = true;
      this.mapTiles.set(`${tile.i},${tile.j}`, tile.mapFeatures);
      this.mapTileNames.set(`${tile.i},${tile.j}`, tile.filename);
      this.errors = 0;
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.warn('tile failed', e);
        this.errors++;
        this.tiles.delete(`${tile.i},${tile.j}`);
        this.disposeTile(tile);
      }
    } finally {
      if (!fromCache) this.downloading--;
      this.loading.delete(tile);
    }
  }

  build(tile, elements) {
    const P = this.proj;
    const terrain = this.terrain;
    H = (x, z) => terrain.height(x, z);
    const own = (x, z) => Math.floor(x / TILE) === tile.i && Math.floor(z / TILE) === tile.j;

    const landPolys = [];
    const water = new MeshBuilder();
    const waterInfo = { lines: [], polys: [] }; // carved into the terrain
    const roadsMb = new MeshBuilder(), settMb = new MeshBuilder(); // used by near and far
    const detail = new MeshBuilder(); // kerbs, markings, bridges (near only)
    const paving = new MeshBuilder(); // sidewalk surfaces (near only)
    const wallsMb = {}, roofsMb = new MeshBuilder(); // walls per facade name
    const treePos = [], lampPos = [];
    const woods = [];
    const vehicleWays = [], walkingPaths = [];
    const labels = {}; // street name -> MeshBuilder
    const roads = [], sidewalkWays = [], crossings = [], bridges = [];
    const roadIndex = new SegmentIndex(20); // carriageways of all vehicle roads
    const white = new THREE.Color(0xe8e8e0);

    for (const el of elements) {
      const tags = el.tags || {};
      if (el.type === 'node') {
        if (tags.natural === 'tree') {
          const [x, z] = P.toLocal(el.lat, el.lon);
          treePos.push({ x, z, id: el.id, kind: chooseTree(tags, hash(el.id * 7 + 3)) });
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
        const surface = tags.surface || '';
        const unpaved = /unpaved|dirt|ground|gravel|grass|compacted|pebble|sand|wood/.test(surface);
        const cobbled = !unpaved && /sett|cobblestone|paving_stones/.test(surface);
        const foot = /^(footway|path|pedestrian|cycleway|bridleway|track)$/.test(tags.highway);
        const color = new THREE.Color(unpaved ? 0x7a6a50 : cobbled && !foot ? 0x6b6760 : def[1]);
        const lift = tags.layer ? Math.max(0, Math.min(2, +tags.layer)) * 0.02 : 0;
        const crossing = tags.footway === 'crossing' || tags.cycleway === 'crossing';
        const bridge = !!tags.bridge && tags.bridge !== 'no';
        const raised = tags.footway === 'sidewalk' && !bridge; // separately mapped sidewalk: kerbed band
        if (crossing) crossings.push({ pts, tags, lift });
        // crossings lie just below the carriageway, so only their parts outside the road show
        addRibbon(cobbled ? settMb : roadsMb, pts, width, (crossing ? 0.045 : 0.06) + lift, color, cobbled ? 1 / 1.2 : 1 / 8);
        if (!foot) {
          const way = this.traffic.addWay(el, pts, tags, layout);
          if (way) { tile.wayIds.push(el.id); vehicleWays.push(way); }
          roadIndex.addPath(dedupe(pts), width / 2, el.id);
          roads.push({ id: el.id, pts, tags, width, lift });
        } else if (raised) {
          sidewalkWays.push({ pts, width: Math.max(width, 1.8), lift });
        } else if (bridge) {
          bridges.push({ pts, offsets: { 1: width / 2, [-1]: width / 2 }, deck: { 1: 0, [-1]: 0 }, lift });
        }
        if (/^(footway|path|pedestrian)$/.test(tags.highway)) walkingPaths.push({ pts, lift: raised ? 0.06 + CURB + lift : 0 });
        const major = width >= 8;
        if (major && !foot) { // dashed lines on the borders between the lanes the traffic drives in
          for (const { offset, divider } of laneBorders(layout)) {
            const line = Math.abs(offset) < 1e-3 ? pts : offsetPath(pts, offset);
            if (divider) addRibbon(detail, line, 0.18, 0.08 + lift, white); // solid line between the directions
            else addDashes(detail, line, 0.18, 0.08 + lift, white, 3, 5);
          }
        }
        if (/motorway|trunk/.test(tags.highway)) {
          addRibbon(detail, pts, width + 0.6, 0.065, new THREE.Color(0xdedede));
          addRibbon(detail, pts, width - 0.6, 0.07, color);
        }
        if (tags.railway === 'tram') { // embedded grooved rails
          for (const o of [-0.72, 0.72]) addRibbon(detail, offsetPath(pts, o), 0.09, 0.075 + lift, new THREE.Color(0x8c8f93));
        }
        if (tags.name && width >= 4 && !/^(footway|path|cycleway|bridleway|track)$/.test(tags.highway) && tags.tunnel !== 'yes') {
          addStreetLabels(labels, pts, tags.name, width, 0.1 + lift, own);
        }
        for (let k = 0; k < pts.length - 1; k++) tile.roadSegs.push([pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], width, tags.name]);
      } else if (tags.waterway) {
        const spec = WATERWAYS[tags.waterway] || WATERWAYS.stream;
        const w = parseFloat(tags.width) > 0 ? Math.min(parseFloat(tags.width), 80) : spec.width;
        waterInfo.lines.push({ pts: dedupe(pts), half: w / 2, bed: spec.bed, bank: spec.bank });
        // the surface reaches into the banks; the carved terrain hides what lies above the ground
        addRibbon(water, pts, w + spec.bank * 2, -spec.depth, new THREE.Color(WATER_COLOR), 1 / 6);
      } else if (tags.natural === 'water') {
        landPolys.push({ pts, color: BANK_COLOR, prio: 2 });
        const ring = cleanRing(pts);
        if (ring.length >= 3) {
          const area = Math.abs(signedArea(ring));
          const level = Math.min(...ring.map((p) => H(p[0], p[1]))) - (area > 3000 ? 1.4 : 0.6);
          waterInfo.polys.push({ ring, level, bank: 3 });
          addPolygonFlat(water, ring, level, new THREE.Color(WATER_COLOR));
        }
      } else {
        const kind = tags.landuse || tags.leisure || tags.natural;
        const col = LANDUSE[kind];
        if (col === undefined) continue;
        const isWood = kind === 'forest' || kind === 'wood';
        landPolys.push({ pts, color: col, prio: ['residential', 'industrial', 'commercial', 'retail'].includes(kind) ? 0 : 1 });
        if (isWood && own(pts[0][0], pts[0][1])) woods.push({ pts, tags });
      }
    }

    // sidewalks, street lamps and bridges, once all carriageways are known
    for (const { id, pts, tags, width, lift } of roads) {
      const hw = width / 2, y0 = 0.06 + lift;
      const blocked = (x, z) => roadIndex.covers(x, z, 0.3, id);
      const sides = sidewalkSides(tags, width);
      for (const side of [1, -1]) {
        if (!sides[side]) continue;
        addSidewalk(paving, detail, pts, hw, hw + SIDEWALK, side, y0, blocked);
        walkingPaths.push({ pts: offsetPath(pts, side * (hw + SIDEWALK / 2)), lift: y0 + CURB });
      }
      if ((sides[1] || sides[-1]) && width >= 6) placeLamps(lampPos, pts, hw, sides, id, y0 + CURB, roadIndex, own);
      if (tags.bridge && tags.bridge !== 'no') {
        bridges.push({
          pts, lift,
          offsets: { 1: hw + (sides[1] ? SIDEWALK : 0), [-1]: hw + (sides[-1] ? SIDEWALK : 0) },
          deck: { 1: sides[1] ? CURB : 0, [-1]: sides[-1] ? CURB : 0 },
        });
      }
    }
    for (const s of sidewalkWays) {
      addSidewalk(paving, detail, s.pts, -s.width / 2, s.width / 2, 1, 0.06 + s.lift, (x, z) => roadIndex.covers(x, z, 0.2), false);
    }
    for (const b of bridges) addBridge(detail, b.pts, b.offsets, 0.06 + b.lift, b.deck);
    const onRoad = (x, z) => roadIndex.covers(x, z, -0.4);
    for (const c of crossings) {
      const markings = c.tags['crossing:markings'], kind = c.tags.crossing;
      if (markings === 'no' || kind === 'unmarked' || kind === 'no') continue;
      const zebra = markings === 'zebra' || kind === 'zebra' || kind === 'marked' || kind === 'uncontrolled' || (markings === 'yes' && kind !== 'traffic_signals');
      const y = 0.08 + c.lift;
      if (zebra) addMarking(detail, c.pts, 3, y, white, 0.5, 0.5, onRoad);
      else if (kind === 'traffic_signals' || /^(dashes|dots|yes)$/.test(markings)) {
        for (const o of [-1.6, 1.6]) addMarking(detail, offsetPath(c.pts, o), 0.25, y, white, 0.5, 0.5, onRoad);
      }
    }

    this.addActors(tile, vehicleWays, walkingPaths);

    // trees from forests: scatter deterministically
    let scattered = 0;
    for (const { pts: poly, tags } of woods) {
      const area = Math.abs(signedArea(poly));
      let count = Math.min(Math.floor(area / 90), 900);
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of poly) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minZ = Math.min(minZ, p[1]); maxZ = Math.max(maxZ, p[1]); }
      for (let k = 0, tries = 0; k < count && tries < count * 4 && scattered < 3000; tries++) {
        const x = minX + hash(tile.i * 7919 + tries * 31 + 1 + Math.round(area)) * (maxX - minX);
        const z = minZ + hash(tile.j * 104729 + tries * 17 + 3 + Math.round(area)) * (maxZ - minZ);
        if (pointInPolygon(x, z, poly) && own(x, z)) {
          const id = tries + scattered;
          treePos.push({ x, z, id, kind: chooseTree(tags, hash(Math.round(x * 13) ^ Math.round(z * 7919)), true) });
          k++; scattered++;
        }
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

    this.addTerrain(tile, landPolys, waterInfo, disp);
    if (!water.empty) {
      const g = disp(water.build());
      for (const grp of [tile.near, tile.far]) grp.add(new THREE.Mesh(g, grp === tile.near ? materials.water : materials.flatFar));
    }
    for (const [mb, mat] of [[roadsMb, materials.road], [settMb, materials.sett]]) {
      if (mb.empty) continue;
      const g = disp(mb.build());
      for (const grp of [tile.near, tile.far]) {
        const m = new THREE.Mesh(g, grp === tile.near ? mat : materials.flatFar);
        m.receiveShadow = grp === tile.near;
        grp.add(m);
      }
    }
    if (!detail.empty) addMesh(tile.near, detail.build(), materials.roofNear, true);
    if (!paving.empty) addMesh(tile.near, paving.build(), materials.paving);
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
    this.addLamps(tile, lampPos);
  }

  // Terrain mesh following the elevation data, textured with the rasterised land use;
  // river beds and ponds are carved into it.
  addTerrain(tile, landPolys, waterInfo, disp) {
    const S = 512, N = 150;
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
    const toPx = (p) => [((p[0] - x0) / TILE) * S, ((p[1] - z0) / TILE) * S];
    landPolys.sort((a, b) => a.prio - b.prio);
    for (const lp of landPolys) {
      g.fillStyle = '#' + lp.color.toString(16).padStart(6, '0');
      g.beginPath();
      lp.pts.forEach((p, k) => { const [px, py] = toPx(p); if (k) g.lineTo(px, py); else g.moveTo(px, py); });
      g.closePath();
      g.fill();
    }
    g.strokeStyle = '#' + BANK_COLOR.toString(16).padStart(6, '0');
    g.lineJoin = g.lineCap = 'round';
    for (const w of waterInfo.lines) {
      g.lineWidth = ((w.half + w.bank) * 2 * S) / TILE;
      g.beginPath();
      w.pts.forEach((p, k) => { const [px, py] = toPx(p); if (k) g.lineTo(px, py); else g.moveTo(px, py); });
      g.stroke();
    }
    const tex = disp(new THREE.CanvasTexture(c));
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;

    const index = new SegmentIndex(16);
    for (const w of waterInfo.lines) index.addPath(w.pts, w.half + w.bank, w);
    for (const w of waterInfo.polys) {
      const r = w.ring;
      for (let k = 0; k < r.length; k++) index.add(r[k][0], r[k][1], r[(k + 1) % r.length][0], r[(k + 1) % r.length][1], w.bank, w);
      w.bb = [Math.min(...r.map((p) => p[0])), Math.min(...r.map((p) => p[1])), Math.max(...r.map((p) => p[0])), Math.max(...r.map((p) => p[1]))];
    }
    const ground = (x, z) => {
      const h = H(x, z);
      let y = h - 0.15;
      const edge = new Map(); // water polygon -> distance to its shore
      for (const s of index.near(x, z)) {
        const d = segmentDistance(x, z, s.x0, s.z0, s.x1, s.z1);
        if (d >= s.r) continue;
        const w = s.data;
        if (w.ring) { if (!(edge.get(w) <= d)) edge.set(w, d); continue; }
        const t = d <= w.half ? 1 : 1 - smoothstep((d - w.half) / w.bank);
        y = Math.min(y, h - 0.15 - t * (w.bed - 0.15));
      }
      for (const w of waterInfo.polys) {
        if (x < w.bb[0] || x > w.bb[2] || z < w.bb[1] || z > w.bb[3] || !pointInPolygon(x, z, w.ring)) continue;
        const t = smoothstep(Math.min(1, (edge.has(w) ? edge.get(w) : w.bank) / w.bank));
        y = Math.min(y, h - 0.15 + (w.level - 0.9 - (h - 0.15)) * t);
      }
      return y;
    };

    const pos = new Float32Array((N + 1) * (N + 1) * 3), uv = new Float32Array((N + 1) * (N + 1) * 2);
    const idx = [];
    for (let b = 0; b <= N; b++) {
      for (let a = 0; a <= N; a++) {
        const k = b * (N + 1) + a, x = x0 + (a / N) * TILE, z = z0 + (b / N) * TILE;
        pos.set([x, ground(x, z), z], k * 3);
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
    const hasHeight = parseHeight(tags.height) > 0;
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

    // roof shape: tagged, or gabled for small houses
    let shape = tags['roof:shape'] || (HOUSE_TYPES.test(tags.building) && h < 14 ? 'gabled' : 'flat');
    if (!PITCHED_ROOFS.test(shape) || holes.length || h - minH < 3) shape = 'flat';
    let quad = null;
    if (shape !== 'flat' && pts.length === 4) {
      let [A, B, C, D] = pts;
      const len = (p, q) => Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (len(A, B) + len(C, D) > len(B, C) + len(D, A)) [A, B, C, D] = [B, C, D, A];
      quad = { A, B, C, D, short: (len(A, B) + len(C, D)) / 2 };
    }
    let rh = 0;
    if (shape !== 'flat') {
      rh = parseHeight(tags['roof:height']);
      if (!(rh > 0)) rh = quad ? Math.min(7, Math.max(1.5, quad.short * 0.42)) : Math.min(4.5, Math.max(1.5, Math.sqrt(Math.abs(area)) * 0.18));
      if (hasHeight) rh = Math.min(rh, (h - minH) * 0.5); // a tagged height includes the roof
    }
    const wallH = hasHeight ? h - rh : h;
    const topColor = shape === 'flat' && h > 14 ? new THREE.Color(0x6e6e70) : roofColor;

    const mb = (walls[facade] ||= new MeshBuilder());
    const rings = [pts, ...holes];
    const zb = Math.max(...rings.flatMap((ring) => ring.map((p) => H(p[0], p[1]))));
    const top = zb + wallH;
    const uStart = new Map(); // corner -> texture u of the wall starting there
    for (const ring of rings) {
      const gh = ring.map((p) => H(p[0], p[1]));
      let u = 0;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i], q = ring[(i + 1) % ring.length];
        const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
        const u0 = u / 4, u1 = (u + len) / 4;
        uStart.set(p, u0);
        u += len;
        const yp = minH > 0 ? zb + minH : gh[i] - 1, yq = minH > 0 ? zb + minH : gh[(i + 1) % ring.length] - 1;
        const v0 = (yp - zb) / 3.2, v1 = wallH / 3.2, v0q = (yq - zb) / 3.2;
        const pb = [p[0], yp, p[1]], qb = [q[0], yq, q[1]], pt = [p[0], top, p[1]], qt = [q[0], top, q[1]];
        mb.tri(pb, qt, qb, wallColor, [u0, v0, u1, v1, u1, v0q]);
        mb.tri(pb, pt, qt, wallColor, [u0, v0, u0, v1, u1, v1]);
      }
    }
    const inset = shape !== 'flat' && !quad && (insetRing(pts, rh * 1.1) || insetRing(pts, rh * 0.6));
    if (quad) addQuadRoof(roofs, mb, quad, shape, top, rh, zb, roofColor, wallColor, uStart, seed);
    else if (inset) addInsetRoof(roofs, pts, inset, top, rh, roofColor);
    else addFlatRoof(roofs, pts, holes, top, topColor, wallColor, wallH - minH > 6, seed);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of pts) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minZ = Math.min(minZ, p[1]); maxZ = Math.max(maxZ, p[1]); }
    if (minH === 0) tile.buildings.push({ poly: pts, holes, bbox: [minX, minZ, maxX, maxZ] });
  }

  // Trees and street lamps are obstacles for the player's car.
  addObstacle(tile, x, z) {
    const cell = `${Math.floor(x / 8)},${Math.floor(z / 8)}`;
    if (!tile.treeGrid.has(cell)) tile.treeGrid.set(cell, []);
    tile.treeGrid.get(cell).push([x, z]);
  }

  addTrees(tile, treePos) {
    const groups = {};
    for (const t of treePos) (groups[t.kind] ||= []).push(t);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0), col = new THREE.Color();
    for (const kind in groups) {
      const list = groups[kind], n = list.length, model = getTreeModel(kind);
      const mk = (geom, mat) => {
        const im = new THREE.InstancedMesh(geom, mat, n);
        im.frustumCulled = false;
        return im;
      };
      const trunk = mk(model.trunk, materials.trunk), crown = mk(model.crown, materials.crownNear), far = mk(model.far, materials.crownFar);
      trunk.castShadow = crown.castShadow = true;
      crown.receiveShadow = true;
      const bark = new THREE.Color(TREES[kind].bark);
      list.forEach((t, i) => {
        this.addObstacle(tile, t.x, t.z);
        const r = hash(t.id * 13 + i);
        const size = 0.75 + r * 0.5, wide = 0.88 + hash(t.id + 7) * 0.24;
        q.setFromAxisAngle(up, hash(t.id + 11) * 6.28);
        s.set(size * wide, size, size * wide);
        p.set(t.x, H(t.x, t.z) - 0.1, t.z);
        m.compose(p, q, s);
        trunk.setMatrixAt(i, m); crown.setMatrixAt(i, m); far.setMatrixAt(i, m);
        leafColor(kind, hash(t.id + 5), hash(t.id + 9), col);
        crown.setColorAt(i, col); far.setColorAt(i, col);
        trunk.setColorAt(i, col.copy(bark).multiplyScalar(0.85 + hash(t.id + 3) * 0.3));
      });
      tile.near.add(trunk, crown);
      tile.far.add(far);
      tile.disposables.push(trunk, crown, far);
    }
  }

  addLamps(tile, lampPos) {
    const n = lampPos.length;
    if (!n) return;
    const model = getLampModel();
    const body = new THREE.InstancedMesh(model.body, materials.lamp, n), glass = new THREE.InstancedMesh(model.glass, materials.lampGlass, n);
    body.castShadow = true;
    body.frustumCulled = glass.frustumCulled = false;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
    lampPos.forEach((l, i) => {
      this.addObstacle(tile, l.x, l.z);
      q.setFromAxisAngle(up, l.yaw);
      p.set(l.x, H(l.x, l.z) + l.y, l.z);
      m.compose(p, q, one);
      body.setMatrixAt(i, m); glass.setMatrixAt(i, m);
    });
    tile.near.add(body, glass);
    tile.disposables.push(body, glass);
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
