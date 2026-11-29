// Ambient traffic: a road graph built from the OSM ways of all loaded tiles,
// right-hand lanes, routing across junctions, car following and crash physics.
import * as THREE from 'three';
import { hash, buildVehicle, VEHICLES, tramSections } from './actors.js';

const TRIM = 6; // lane paths are left this far before / joined this far after a junction node
const CELL = 40; // spatial grid for the car-following lookup
const VIEW_DIST = 520; // cars further away from the player are not drawn
const MAX_LANE_WIDTH = 3.75;
const MAX_CARS = 150; // upper limit of cars in the game
const DESPAWN_DIST = 200; // cars farther than this from the player are removed
const SPAWN_MAX_DIST = 190; // new cars appear within this distance of the player ...
const SPAWN_MIN_DIST = 100; // ... but never closer than this
const SPAWN_CELL = 50; // size of the areas whose car count is compared to their road length
const SAMPLE_STEP = 10; // candidate spawn points along a way
const DEFAULT_SPACING = 80; // metres between cars on a way, unless setSpacing() said otherwise
const SPAWN_PER_PASS = 12; // limits the work of one populate() call
const POPULATE_INTERVAL = 0.25; // seconds between populate() calls
export const PLAYER_SIZE = { hw: 0.9, hl: 2.1, mass: 1300 };

function coinModel(value) {
  const gold = value === 1000, diameter = VEHICLES.car.size[0] * (gold ? 0.6 : 0.4);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = gold ? '#e5b72d' : '#c7ced5';
  ctx.fillRect(0, 0, 128, 128);
  ctx.strokeStyle = gold ? '#926600' : '#69747f';
  ctx.lineWidth = 5;
  ctx.beginPath(); ctx.arc(64, 64, 57, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = gold ? '#694800' : '#46515c';
  ctx.textAlign = 'center';
  ctx.font = 'bold 53px sans-serif'; ctx.fillText('€', 64, 64);
  ctx.font = 'bold 26px sans-serif'; ctx.fillText(String(value), 64, 96);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const edge = new THREE.MeshStandardMaterial({ color: gold ? 0xd5a62c : 0xb9c1ca, metalness: 0.6, roughness: 0.3 });
  const face = new THREE.MeshStandardMaterial({ map: texture, metalness: 0.35, roughness: 0.4 });
  const geometry = new THREE.CylinderGeometry(diameter / 2, diameter / 2, 0.12, 32);
  geometry.rotateX(Math.PI / 2);
  return { geometry, materials: [edge, face, face], radius: diameter / 2 };
}

// Driving direction(s), lane counts and rendered width of a road.
export function roadLayout(tags, baseWidth) {
  let oneway = 0;
  const o = tags.oneway;
  if (o === 'yes' || o === 'true' || o === '1') oneway = 1;
  else if (o === '-1' || o === 'reverse') oneway = -1;
  else if (o !== 'no' && (/^(roundabout|circular)$/.test(tags.junction) || /^motorway/.test(tags.highway))) oneway = 1;
  const tram = /^(tram|light_rail)$/.test(tags.railway);
  const tagged = tram ? 0 : parseInt(tags.lanes, 10);
  let width = tram ? 2.4 : parseFloat(tags.width) > 0 ? Math.min(parseFloat(tags.width), 30) : baseWidth;
  if (!(parseFloat(tags.width) > 0) && tagged > 0) width = Math.min(30, Math.max(width, tagged * 2.8));
  let total = tagged > 0 ? Math.min(tagged, 8) : oneway ? (width >= 9 ? 2 : 1) : width >= 12 ? 4 : 2;
  let fwd, bwd;
  if (oneway === 1) { fwd = total; bwd = 0; }
  else if (oneway === -1) { fwd = 0; bwd = total; }
  else {
    total = Math.max(total, 2);
    fwd = parseInt(tags['lanes:forward'], 10);
    bwd = parseInt(tags['lanes:backward'], 10);
    if (!(fwd > 0) && !(bwd > 0)) { fwd = Math.ceil(total / 2); bwd = Math.max(1, total - fwd); }
    else if (!(fwd > 0)) fwd = Math.max(1, total - bwd);
    else if (!(bwd > 0)) bwd = Math.max(1, total - fwd);
  }
  return { width, oneway, fwd, bwd };
}

export function laneWidth(layout) {
  return Math.min(MAX_LANE_WIDTH, layout.width / (layout.fwd + layout.bwd));
}

// Borders between adjacent lanes: sideways offset (positive = right of the way's drawing direction)
// and whether the border separates the two driving directions.
export function laneBorders(layout) {
  const { fwd, bwd } = layout, total = fwd + bwd, w = laneWidth(layout), out = [];
  for (let i = 1; i < total; i++) out.push({ offset: -(total * w) / 2 + i * w, divider: i === bwd });
  return out;
}

// Polyline shifted sideways (positive = right of the travel direction), keeping one vertex per input vertex.
function makePath(pts, offset) {
  const n = pts.length, out = [];
  const normal = (a) => {
    const dx = pts[a + 1][0] - pts[a][0], dz = pts[a + 1][1] - pts[a][1], l = Math.hypot(dx, dz) || 1;
    return [-dz / l, dx / l];
  };
  for (let i = 0; i < n; i++) {
    let nx, nz, s = 1;
    if (i === 0) [nx, nz] = normal(0);
    else if (i === n - 1) [nx, nz] = normal(n - 2);
    else {
      const a = normal(i - 1), b = normal(i);
      nx = a[0] + b[0]; nz = a[1] + b[1];
      const l = Math.hypot(nx, nz);
      if (l < 1e-6) [nx, nz] = a;
      else { nx /= l; nz /= l; s = Math.min(2, 1 / Math.max(0.5, nx * a[0] + nz * a[1])); }
    }
    out.push([pts[i][0] + nx * offset * s, pts[i][1] + nz * offset * s]);
  }
  return withLengths(out);
}

function withLengths(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return { pts, cum, length: cum[cum.length - 1] };
}

function sample(path, s) {
  const { pts, cum } = path;
  s = Math.max(0, Math.min(path.length, s));
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (cum[m] <= s) lo = m; else hi = m;
  }
  const a = pts[lo], b = pts[hi], seg = cum[hi] - cum[lo];
  const t = seg > 1e-6 ? (s - cum[lo]) / seg : 0;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  return { x: a[0] + dx * t, z: a[1] + dz * t, heading: Math.atan2(-dx, -dz) };
}

// Smooth connection between two poses (cubic Bézier).
function curve(a, b) {
  const ax = -Math.sin(a.heading), az = -Math.cos(a.heading), bx = -Math.sin(b.heading), bz = -Math.cos(b.heading);
  const k = Math.max(2, Math.hypot(b.x - a.x, b.z - a.z) * 0.5);
  const p1 = [a.x + ax * k, a.z + az * k], p2 = [b.x - bx * k, b.z - bz * k], pts = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10, u = 1 - t;
    const w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t;
    pts.push([w0 * a.x + w1 * p1[0] + w2 * p2[0] + w3 * b.x, w0 * a.z + w1 * p1[1] + w2 * p2[1] + w3 * b.z]);
  }
  return withLengths(pts);
}

class Way {
  constructor(id, pts, nodes, tags, layout) {
    Object.assign(this, { id, pts, nodes, layout, refs: 1, paths: new Map() });
    this.tram = /^(tram|light_rail)$/.test(tags.railway);
    this.service = /^(service|track|living_street)$/.test(tags.highway);
    this.length = withLengths(pts).length;
    this.laneWidth = laneWidth(layout);
  }
  lanes(dir) { return dir > 0 ? this.layout.fwd : this.layout.bwd; }
  // lane k of direction dir; k = 0 is the innermost (leftmost) lane
  path(dir, k) {
    const key = dir * 16 + k;
    if (!this.paths.has(key)) {
      const { fwd, bwd } = this.layout, w = this.laneWidth;
      const offset = ((fwd + bwd) * w) / 2 - this.lanes(dir) * w + (k + 0.5) * w;
      this.paths.set(key, makePath(dir > 0 ? this.pts : this.pts.slice().reverse(), this.tram ? 0 : offset));
    }
    return this.paths.get(key);
  }
}

// The parts of a vehicle that collide: the car itself plus, for a tram, its trailers.
export const bodies = (car) => (car.trailers ? [car, ...car.trailers] : [car]);

// Each trailer hangs from the rear joint of the section in front of it: its front joint is put on
// that point and its body turns towards it, like a towed trailer.
function pullTrailers(car) {
  if (!car.trailers) return;
  const { hitch } = tramSections();
  let lead = car;
  for (const t of car.trailers) {
    const hx = lead.x + Math.sin(lead.heading) * hitch, hz = lead.z + Math.cos(lead.heading) * hitch;
    let ux = hx - t.x, uz = hz - t.z;
    const l = Math.hypot(ux, uz);
    if (l < 1e-6) { ux = -Math.sin(lead.heading); uz = -Math.cos(lead.heading); } else { ux /= l; uz /= l; }
    t.x = hx - ux * hitch; t.z = hz - uz * hitch; t.heading = Math.atan2(-ux, -uz);
    lead = t;
  }
}

function segmentHeading(pts, from, to) {
  const dx = pts[to][0] - pts[from][0], dz = pts[to][1] - pts[from][1], l = Math.hypot(dx, dz) || 1;
  return [dx / l, dz / l];
}

// Oriented box helpers for the player collision.
function box(x, z, heading, hw, hl) {
  const fx = -Math.sin(heading), fz = -Math.cos(heading);
  return { x, z, f: [fx, fz], r: [-fz, fx], hw, hl };
}
const extent = (b, ax) => b.hw * Math.abs(b.r[0] * ax[0] + b.r[1] * ax[1]) + b.hl * Math.abs(b.f[0] * ax[0] + b.f[1] * ax[1]);
function corners(b) {
  const out = [];
  for (const sf of [-1, 1]) for (const sr of [-1, 1]) out.push([b.x + b.f[0] * b.hl * sf + b.r[0] * b.hw * sr, b.z + b.f[1] * b.hl * sf + b.r[1] * b.hw * sr]);
  return out;
}
function inside(b, p) {
  const dx = p[0] - b.x, dz = p[1] - b.z;
  return Math.abs(dx * b.f[0] + dz * b.f[1]) <= b.hl + 0.05 && Math.abs(dx * b.r[0] + dz * b.r[1]) <= b.hw + 0.05;
}
// Separating axis test: returns the normal pointing from b to a and the penetration depth.
function overlap(a, b) {
  const dx = b.x - a.x, dz = b.z - a.z;
  let best = null;
  for (const ax of [a.f, a.r, b.f, b.r]) {
    const dist = dx * ax[0] + dz * ax[1];
    const depth = extent(a, ax) + extent(b, ax) - Math.abs(dist);
    if (depth <= 0) return null;
    if (!best || depth < best.depth) best = { depth, n: dist > 0 ? [-ax[0], -ax[1]] : [ax[0], ax[1]] };
  }
  return best;
}

export class Traffic {
  constructor(parent) {
    this.group = new THREE.Group();
    parent.add(this.group);
    this.ways = new Map();
    this.nodeWays = new Map();
    this.cars = [];
    this.coins = [];
    this.coinModels = { 500: coinModel(500), 1000: coinModel(1000) };
    this.player = { x: 0, z: 0 };
  }

  clear() {
    for (const car of this.cars) car.mesh.removeFromParent();
    for (const coin of this.coins) coin.mesh.removeFromParent();
    this.cars = [];
    this.coins = [];
    this.ways.clear();
    this.nodeWays.clear();
  }

  // Registers a way of a tile (ways crossing tile borders are shared and reference counted).
  addWay(el, pts, tags, layout) {
    const existing = this.ways.get(el.id);
    if (existing) { existing.refs++; return existing; }
    const P = [], N = [];
    pts.forEach((p, i) => {
      const id = el.nodes?.[i] ?? `${Math.round(p[0] * 10)},${Math.round(p[1] * 10)}`;
      const l = P[P.length - 1];
      if (l && Math.hypot(p[0] - l[0], p[1] - l[1]) < 0.05) return;
      P.push(p); N.push(id);
    });
    if (P.length < 2) return null;
    const way = new Way(el.id, P, N, tags, layout);
    this.ways.set(el.id, way);
    for (const node of new Set(N)) {
      if (!this.nodeWays.has(node)) this.nodeWays.set(node, new Set());
      this.nodeWays.get(node).add(el.id);
    }
    return way;
  }

  releaseWay(id) {
    const way = this.ways.get(id);
    if (!way || --way.refs > 0) return;
    this.ways.delete(id);
    for (const node of way.nodes) {
      const set = this.nodeWays.get(node);
      if (set) { set.delete(id); if (!set.size) this.nodeWays.delete(node); }
    }
  }

  // Lane entry point on `way` at vertex i in direction dir.
  entry(way, dir, k, i) {
    const path = way.path(dir, k);
    const j = dir > 0 ? i : way.nodes.length - 1 - i;
    const avail = path.length - path.cum[j];
    const trim = Math.min(TRIM, avail * 0.3);
    return { way, dir, lane: k, path, sStart: path.cum[j] + trim, sEnd: path.length - trim };
  }

  // Picks the street to continue on at the end of the current lane.
  chooseNext(car) {
    const way = car.way, dir = car.dir, n = way.nodes.length;
    const endIdx = dir > 0 ? n - 1 : 0;
    const [fx, fz] = dir > 0 ? segmentHeading(way.pts, n - 2, n - 1) : segmentHeading(way.pts, 1, 0);
    const options = [];
    for (const id of this.nodeWays.get(way.nodes[endIdx]) || []) {
      const w = this.ways.get(id), m = w.nodes.length;
      if (w.tram !== (car.type === 'tram')) continue; // trams only on tram/light_rail tracks, road vehicles never
      for (let i = 0; i < m; i++) {
        if (w.nodes[i] !== way.nodes[endIdx]) continue;
        for (const d of [1, -1]) {
          if (d > 0 && (i >= m - 1 || w.layout.oneway < 0)) continue;
          if (d < 0 && (i <= 0 || w.layout.oneway > 0)) continue;
          if (w === way && d === -dir && i === endIdx) continue; // U-turn
          const [sx, sz] = segmentHeading(w.pts, i, i + d);
          const cos = fx * sx + fz * sz, right = fx * sz - fz * sx;
          options.push({ w, d, i, cos, right, weight: (0.3 + Math.max(0, cos + 0.4)) * (w.service && !way.service ? 0.25 : 1) });
        }
      }
    }
    let pick;
    if (options.length) {
      let r = Math.random() * options.reduce((s, o) => s + o.weight, 0);
      pick = options.find((o) => (r -= o.weight) <= 0) || options[options.length - 1];
    } else if (way.layout.oneway === 0) {
      pick = { w: way, d: -dir, i: endIdx, cos: -1, right: 0 }; // dead end: turn around
    } else return null;
    const lanes = pick.w.lanes(pick.d);
    const k = pick.right > 0.5 ? lanes - 1 : pick.right < -0.5 ? 0 : Math.min(car.lane, lanes - 1);
    const next = this.entry(pick.w, pick.d, k, pick.i);
    next.limit = pick.cos > 0.9 ? Infinity : 3 + 8 * ((1 + pick.cos) / 2) ** 1.5; // slower through sharp turns
    return next;
  }

  enterLane(car, lane) {
    Object.assign(car, { way: lane.way, dir: lane.dir, lane: lane.lane, path: lane.path, s: lane.sStart, sEnd: lane.sEnd, turn: null });
    car.next = this.chooseNext(car);
  }

  valid(lane) { return lane && this.ways.get(lane.way.id) === lane.way; }

  makeCar(seed, tram = false) {
    const choice = hash(seed + 9);
    let type = tram ? 'tram' : 'car', color = tram ? 0xf0c72f : [0x435d70, 0x77716a, 0x52654d, 0x9b3d34, 0xd4d0c8][Math.floor(hash(seed + 11) * 5)];
    if (!tram) {
      if (choice >= 0.99) { type = 'taxi'; color = 0xffd72e; }
      else if (choice >= 0.95) { type = 'doubleCoach'; color = hash(seed + 13) < 0.5 ? 0x1767b1 : 0xb52832; }
      else if (choice >= 0.89) { type = 'singleCoach'; color = 0xf0c72f; }
      else if (choice >= 0.78) { type = 'truck'; color = 0xbab9b1; }
    }
    const { size, mass } = VEHICLES[type];
    // a tram's own pose is that of its front section; `reach` is how far the vehicle extends from it
    const hl = tram ? tramSections().section / 2 : size[2] / 2;
    const car = {
      id: this.nextId = (this.nextId || 0) + 1, mesh: buildVehicle(type, color), type, hw: size[0] / 2, hl, reach: tram ? size[2] - hl : hl, mass,
      cruise: (type === 'truck' || type.includes('Coach') ? 7 : type === 'tram' ? 8 : 9) + hash(seed + 15) * (type === 'tram' ? 5 : 7), speed: 0,
      x: 0, z: 0, heading: 0, crash: null,
    };
    if (tram) {
      car.trailers = Array.from({ length: tramSections().count - 1 }, () => ({ x: 0, z: 0, heading: 0, hw: car.hw, hl, id: car.id, owner: car }));
    }
    return car;
  }

  // Lines the trailers up behind the front section along its lane.
  layTrailers(car) {
    if (!car.trailers) return;
    const { hitch } = tramSections();
    car.trailers.forEach((t, k) => {
      const back = 2 * hitch * (k + 1);
      const p = car.s >= back ? sample(car.path, car.s - back)
        : { x: car.x + Math.sin(car.heading) * back, z: car.z + Math.cos(car.heading) * back, heading: car.heading };
      Object.assign(t, { x: p.x, z: p.z, heading: p.heading });
    });
    pullTrailers(car);
  }

  // Places a car on lane k of `way` (direction dir) at fraction t of the lane; returns false if `accept` rejects the spot.
  place(car, way, dir, k, t, accept) {
    const path = way.path(dir, k), s = t * path.length, p = sample(path, s);
    if (accept && !accept(p)) return false;
    Object.assign(car, { way, dir, lane: k, path, s, sEnd: path.length - Math.min(TRIM, path.length * 0.3), turn: null, speed: car.cruise * 0.6 });
    car.next = this.chooseNext(car);
    car.x = p.x; car.z = p.z; car.heading = p.heading;
    this.layTrailers(car);
    return true;
  }

  // Seeded direction and lane for a spawn on `way`.
  spot(way, seed) {
    const dirs = [1, -1].filter((d) => way.lanes(d) > 0);
    const dir = dirs[Math.floor(hash(seed + 5) * dirs.length)];
    return [dir, Math.floor(hash(seed + 7) * way.lanes(dir))];
  }

  // Car density of a tile's ways: mean distance between cars along a way.
  setSpacing(ways, spacing) {
    for (const way of ways) if (way) way.spacing = spacing;
  }

  // Points every SAMPLE_STEP metres along a way (distance d from its first vertex), computed once.
  samples(way) {
    if (way.samples) return way.samples;
    const out = [], { pts } = way;
    let d = 0;
    for (let i = 1; i < pts.length; i++) {
      const [ax, az] = pts[i - 1], dx = pts[i][0] - ax, dz = pts[i][1] - az, l = Math.hypot(dx, dz);
      for (let u = out.length * SAMPLE_STEP + SAMPLE_STEP / 2 - d; u < l; u += SAMPLE_STEP) {
        out.push({ x: ax + (dx * u) / l, z: az + (dz * u) / l, d: d + u });
      }
      d += l;
    }
    const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]);
    way.bbox = [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
    return (way.samples = out);
  }

  // Removes cars farther than DESPAWN_DIST from the player and spawns new ones in nearby
  // areas that have fewer cars than their roads call for.
  populate(player) {
    const { x: px, z: pz } = player, cars = this.cars;
    for (let i = cars.length - 1; i >= 0; i--) {
      if (Math.hypot(cars[i].x - px, cars[i].z - pz) <= DESPAWN_DIST) continue;
      cars[i].mesh.removeFromParent();
      cars[i] = cars[cars.length - 1];
      cars.pop();
    }

    // cars and road length (in units of the way's car spacing) per spawn cell
    const cellKey = (x, z) => Math.floor(x / SPAWN_CELL) * 100003 + Math.floor(z / SPAWN_CELL);
    const cells = new Map();
    const cell = (k) => {
      let c = cells.get(k);
      if (!c) cells.set(k, (c = { key: k, cars: 0, target: 0, spots: [] }));
      return c;
    };
    for (const car of cars) cell(cellKey(car.x, car.z)).cars++;
    const r = SPAWN_MAX_DIST;
    for (const way of this.ways.values()) {
      if (way.length < 25) continue;
      const samples = this.samples(way), [x0, z0, x1, z1] = way.bbox;
      if (x0 > px + r || x1 < px - r || z0 > pz + r || z1 < pz - r) continue;
      const share = SAMPLE_STEP / (way.spacing || DEFAULT_SPACING);
      for (const p of samples) {
        const dist = Math.hypot(p.x - px, p.z - pz);
        if (dist > r) continue;
        const c = cell(cellKey(p.x, p.z));
        c.target += share;
        if (dist >= SPAWN_MIN_DIST && p.d > TRIM && p.d < way.length - TRIM) c.spots.push({ way, d: p.d });
      }
    }

    // cars drift between cells, so the total within the spawn circle is limited as well
    let total = 0, inside = 0;
    for (const c of cells.values()) total += c.target;
    for (const car of cars) if (Math.hypot(car.x - px, car.z - pz) <= r) inside++;
    let budget = Math.min(SPAWN_PER_PASS, Math.round(total) - inside, MAX_CARS - cars.length);
    for (const c of [...cells.values()].sort(() => Math.random() - 0.5)) {
      if (budget <= 0) break;
      // fractional targets are rounded up or down per cell (fixed), so sparse roads still get the occasional car
      const want = Math.floor(c.target + hash(c.key)) - c.cars;
      for (let n = 0, tries = 0; n < want && tries < want * 4 && c.spots.length && budget > 0; tries++) {
        const { way, d } = c.spots[Math.floor(Math.random() * c.spots.length)];
        const seed = (Math.random() * 0x7fffffff) | 0, car = this.makeCar(seed, way.tram), [dir, k] = this.spot(way, seed);
        const t = dir > 0 ? d / way.length : 1 - d / way.length;
        const free = (p) => {
          const dist = Math.hypot(p.x - px, p.z - pz);
          return dist >= SPAWN_MIN_DIST && dist <= r && !cars.some((o) => Math.hypot(o.x - p.x, o.z - p.z) < o.reach + car.reach + 4);
        };
        if (!this.place(car, way, dir, k, t, free)) continue;
        this.group.add(car.mesh);
        cars.push(car);
        this.updateMesh(car, null);
        n++;
        budget--;
      }
    }
    this.populateCoins(player, cells);
  }

  populateCoins(player, cells) {
    for (let i = this.coins.length - 1; i >= 0; i--) {
      const coin = this.coins[i];
      if (Math.hypot(coin.x - player.x, coin.z - player.z) <= DESPAWN_DIST) continue;
      coin.mesh.removeFromParent();
      this.coins.splice(i, 1);
    }
    let budget = Math.min(4, 50 - this.coins.length);
    for (const c of [...cells.values()].sort(() => Math.random() - 0.5)) {
      if (budget <= 0) break;
      if (!c.spots.length) continue;
      const { way, d } = c.spots[Math.floor(Math.random() * c.spots.length)];
      const seed = (Math.random() * 0x7fffffff) | 0, [dir, lane] = this.spot(way, seed);
      const path = way.path(dir, lane);
      const p = sample(path, (dir > 0 ? d / way.length : 1 - d / way.length) * path.length);
      if (Math.hypot(p.x - player.x, p.z - player.z) < SPAWN_MIN_DIST ||
          Math.hypot(p.x - player.x, p.z - player.z) > SPAWN_MAX_DIST ||
          this.coins.some((coin) => Math.hypot(coin.x - p.x, coin.z - p.z) < 30)) continue;
      const value = hash(seed + 11) < 0.5 ? 500 : 1000, model = this.coinModels[value];
      const mesh = new THREE.Mesh(model.geometry, model.materials);
      this.group.add(mesh);
      this.coins.push({ x: p.x, z: p.z, value, radius: model.radius, mesh, phase: hash(seed + 13) * Math.PI * 2 });
      budget--;
    }
  }

  updateCoins(dt, player, previous, heightAt) {
    const collected = [];
    const fx = -Math.sin(player.heading), fz = -Math.cos(player.heading);
    for (let i = this.coins.length - 1; i >= 0; i--) {
      const coin = this.coins[i];
      // Test the swept car footprint so a fast car cannot pass through a coin between frames.
      const local = (p) => {
        const dx = p.x - coin.x, dz = p.z - coin.z;
        return [dx * -fz + dz * fx, dx * fx + dz * fz];
      };
      const a = local(previous), b = local(player);
      let enter = 0, exit = 1;
      for (const [j, limit] of [[0, PLAYER_SIZE.hw + coin.radius], [1, PLAYER_SIZE.hl + coin.radius]]) {
        const delta = b[j] - a[j];
        if (Math.abs(delta) < 1e-8) {
          if (Math.abs(a[j]) > limit) { enter = 1; exit = 0; break; }
        } else {
          const t1 = (-limit - a[j]) / delta, t2 = (limit - a[j]) / delta;
          enter = Math.max(enter, Math.min(t1, t2));
          exit = Math.min(exit, Math.max(t1, t2));
        }
      }
      if (enter <= exit) {
        collected.push(coin.value);
        coin.mesh.removeFromParent();
        this.coins.splice(i, 1);
        continue;
      }
      coin.phase += dt * 2;
      coin.mesh.position.set(coin.x, heightAt(coin.x, coin.z) + coin.radius + 0.5 + Math.sin(coin.phase) * 0.15, coin.z);
      coin.mesh.rotation.y += dt * 1.8;
    }
    return collected;
  }

  pose(car) { return car.turn ? sample(car.turn.path, car.turn.t) : sample(car.path, car.s); }

  // Advances a car by `dist` metres along its lane / junction curve. Returns false if the car has to go.
  advance(car, dist) {
    for (let guard = 0; guard < 8; guard++) {
      if (car.turn) {
        const left = car.turn.path.length - car.turn.t;
        if (dist <= left) { car.turn.t += dist; break; }
        dist -= left;
        if (!this.valid(car.next)) return false;
        this.enterLane(car, car.next);
        car.s = Math.min(car.s, car.sEnd);
      } else {
        const left = car.sEnd - car.s;
        if (dist <= left) { car.s += dist; break; }
        dist -= Math.max(0, left);
        car.s = Math.max(car.s, car.sEnd);
        if (!this.valid(car.next)) car.next = this.chooseNext(car);
        if (!car.next) return false; // one-way dead end: the car goes, populate() replaces it
        const from = sample(car.path, car.s), to = sample(car.next.path, car.next.sStart);
        car.turn = { path: curve(from, to), t: 0, limit: car.next.limit };
      }
    }
    const p = this.pose(car);
    car.x = p.x; car.z = p.z; car.heading = p.heading;
    return true;
  }

  update(dt, player, heightAt) {
    this.player = player;
    this.populateTimer = (this.populateTimer || 0) - dt;
    if (this.populateTimer <= 0) { this.populateTimer = POPULATE_INTERVAL; this.populate(player); }
    const cars = this.cars;
    for (let i = cars.length - 1; i >= 0; i--) {
      const car = cars[i];
      if (this.valid(car) && (!car.turn || this.valid(car.next))) continue;
      car.mesh.removeFromParent();
      cars[i] = cars[cars.length - 1];
      cars.pop();
    }

    const grid = new Map(), key = (cx, cz) => cx * 100003 + cz;
    const insert = (o) => {
      const k = key(Math.floor(o.x / CELL), Math.floor(o.z / CELL));
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(o);
    };
    for (const car of cars) for (const body of bodies(car)) insert(body);
    const me = { x: player.x, z: player.z, heading: player.heading, hw: PLAYER_SIZE.hw, hl: PLAYER_SIZE.hl, player: true };
    insert(me);

    this.frame = (this.frame || 0) + 1;
    for (let i = cars.length - 1; i >= 0; i--) {
      const car = cars[i];
      // cars out of sight are updated every 4th frame only
      car.dt = (car.dt || 0) + dt;
      if (Math.hypot(car.x - player.x, car.z - player.z) > VIEW_DIST && (car.id + this.frame) % 4) continue;
      const step = Math.min(car.dt, 0.25);
      car.dt = 0;
      if (car.crash) { this.updateCrash(car, step); pullTrailers(car); this.updateMesh(car, heightAt); continue; }
      const fx = -Math.sin(car.heading), fz = -Math.cos(car.heading);
      const look = Math.min(45, 10 + car.speed * 2.5);
      let gap = Infinity;
      const cx = Math.floor(car.x / CELL), cz = Math.floor(car.z / CELL);
      for (let a = cx - 1; a <= cx + 1; a++) for (let b = cz - 1; b <= cz + 1; b++) {
        for (const o of grid.get(key(a, b)) || []) {
          if (o === car || o.owner === car) continue;
          const dx = o.x - car.x, dz = o.z - car.z, f = dx * fx + dz * fz;
          if (f <= 0 || f > look + car.hl + o.hl) continue;
          const rel = o.heading - car.heading, c = Math.cos(rel), s = Math.sin(rel);
          const crashed = (o.owner || o).crash;
          // only traffic in the same driving direction, but always the player and crashed cars
          if (c < 0.5 && !o.player && !crashed) continue;
          const lat = dx * -fz + dz * fx;
          if (Math.abs(lat) > (car.hw + Math.abs(c) * o.hw + Math.abs(s) * o.hl) * 0.85) continue;
          if (!o.player && !crashed) {
            // when merging side by side both cars may see each other ahead: only the one further behind waits
            const back = dx * Math.sin(o.heading) + dz * Math.cos(o.heading);
            if (back > 0 && (back > f || (back === f && car.id > o.id))) continue;
          }
          gap = Math.min(gap, f - car.hl - (Math.abs(s) * o.hw + Math.abs(c) * o.hl));
        }
      }
      let limit = car.cruise;
      if (car.turn) limit = Math.min(limit, car.turn.limit);
      else if (car.next) limit = Math.min(limit, Math.sqrt(car.next.limit ** 2 + 5 * Math.max(0, car.sEnd - car.s)));
      const target = gap < 1 ? 0 : Math.min(limit, Math.max(0, (gap - 2.5) / 1.1));
      car.speed = car.speed < target ? Math.min(target, car.speed + 2.5 * step) : Math.max(target, car.speed - 10 * step);
      if (!this.advance(car, car.speed * step)) {
        car.mesh.removeFromParent();
        cars.splice(i, 1);
        continue;
      }
      pullTrailers(car);
      this.updateMesh(car, heightAt);
    }
  }

  // Free sliding after a collision, then the car steers back onto its lane and drives on.
  updateCrash(car, dt) {
    const c = car.crash;
    if (!c.from) {
      const v = Math.hypot(c.vx, c.vz), nv = Math.max(0, v - 7 * dt);
      if (v > 0) { c.vx *= nv / v; c.vz *= nv / v; }
      car.x += c.vx * dt; car.z += c.vz * dt;
      car.heading += c.spin * dt;
      c.spin -= Math.sign(c.spin) * Math.min(Math.abs(c.spin), 3 * dt);
      if (nv < 0.05 && Math.abs(c.spin) < 0.05) c.rest += dt;
      if (c.rest > 3) c.from = { x: car.x, z: car.z, heading: car.heading, t: 0 };
      return;
    }
    c.from.t = Math.min(1, c.from.t + dt / 2);
    const t = c.from.t * c.from.t * (3 - 2 * c.from.t), p = this.pose(car);
    const dh = Math.atan2(Math.sin(p.heading - c.from.heading), Math.cos(p.heading - c.from.heading));
    car.x = c.from.x + (p.x - c.from.x) * t;
    car.z = c.from.z + (p.z - c.from.z) * t;
    car.heading = c.from.heading + dh * t;
    if (c.from.t >= 1) { car.crash = null; car.speed = 0; }
  }

  updateMesh(car, heightAt) {
    const visible = Math.hypot(car.x - this.player.x, car.z - this.player.z) < VIEW_DIST;
    car.mesh.visible = visible;
    if (!visible) return;
    const { sections } = car.mesh.userData;
    if (sections) { // tram: every section is placed on its own, the group stays at the origin
      bodies(car).forEach((p, i) => {
        sections[i].position.set(p.x, heightAt ? heightAt(p.x, p.z) : 0, p.z);
        sections[i].rotation.y = p.heading;
      });
      return;
    }
    car.mesh.position.set(car.x, heightAt ? heightAt(car.x, car.z) : 0, car.z);
    car.mesh.rotation.y = car.heading;
  }

  // Collision of the player's car with traffic: impulse exchange, then both slide to a stop.
  // `p` needs x, z, heading, speed, vx, vz, spin. Returns true on impact.
  collidePlayer(p, onImpact) {
    let hit = false;
    for (const car of this.cars) for (const body of bodies(car)) {
      if (Math.abs(body.x - p.x) > body.hl + 3 || Math.abs(body.z - p.z) > body.hl + 3) continue;
      const a = box(p.x, p.z, p.heading, PLAYER_SIZE.hw, PLAYER_SIZE.hl), b = box(body.x, body.z, body.heading, body.hw, body.hl);
      const o = overlap(a, b);
      if (!o) continue;
      hit = true;
      if (onImpact) onImpact(car);
      const [nx, nz] = o.n, m1 = PLAYER_SIZE.mass, m2 = car.mass;
      const v1 = [a.f[0] * p.speed + p.vx, a.f[1] * p.speed + p.vz];
      const v2 = car.crash ? [car.crash.vx, car.crash.vz] : [b.f[0] * car.speed, b.f[1] * car.speed];
      const vn = (v1[0] - v2[0]) * nx + (v1[1] - v2[1]) * nz;
      let j = 0;
      if (vn < 0) j = (-(1 + 0.25) * vn) / (1 / m1 + 1 / m2);
      // contact point: corners of one box inside the other
      const pts = [...corners(a).filter((q) => inside(b, q)), ...corners(b).filter((q) => inside(a, q))];
      const cp = pts.length ? pts.reduce((s, q) => [s[0] + q[0] / pts.length, s[1] + q[1] / pts.length], [0, 0]) : [(a.x + b.x) / 2, (a.z + b.z) / 2];
      const torque = (r, Fx, Fz) => r[1] * Fx - r[0] * Fz;
      const spin = (r, F, m, hw, hl) => Math.max(-2, Math.min(2, (0.6 * torque(r, F[0], F[1])) / ((m * (4 * hw * hw + 4 * hl * hl)) / 12)));
      const F = [nx * j, nz * j];
      p.speed = 0;
      p.vx = v1[0] + F[0] / m1; p.vz = v1[1] + F[1] / m1;
      p.spin = (p.spin || 0) + spin([cp[0] - a.x, cp[1] - a.z], F, m1, a.hw, a.hl);
      const c = car.crash || (car.crash = { vx: v2[0], vz: v2[1], spin: 0, rest: 0, from: null });
      c.vx = v2[0] - F[0] / m2; c.vz = v2[1] - F[1] / m2;
      if (body === car) c.spin += spin([cp[0] - b.x, cp[1] - b.z], [-F[0], -F[1]], m2, b.hw, b.hl); // a hit trailer only shoves the tram
      c.rest = 0; c.from = null;
      car.speed = 0;
      // push the boxes apart, the lighter one moves more
      const d = o.depth + 0.01;
      p.x += nx * d * m2 / (m1 + m2); p.z += nz * d * m2 / (m1 + m2);
      car.x -= nx * d * m1 / (m1 + m2); car.z -= nz * d * m1 / (m1 + m2);
      if (body !== car) { body.x -= nx * d * m1 / (m1 + m2); body.z -= nz * d * m1 / (m1 + m2); }
    }
    return hit;
  }
}
