import * as THREE from 'three';

export function hash(n) {
  let h = Math.imul(n | 0, 0x9e3779b1) ^ 0x85ebca6b;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0) / 4294967296;
}

// [width, height, length] in metres and mass in kg
export const VEHICLES = {
  car: { size: [1.8, 1.45, 4.2], mass: 1300 },
  taxi: { size: [1.8, 1.45, 4.2], mass: 1400 },
  truck: { size: [2.4, 3.45, 8], mass: 7500 },
  singleCoach: { size: [2.5, 2.8, 10], mass: 11000 },
  doubleCoach: { size: [2.5, 4.2, 12], mass: 14000 },
};

const actorMaterials = new Map();
const actorGeometries = {
  box: new THREE.BoxGeometry(1, 1, 1),
  head: new THREE.SphereGeometry(0.5, 8, 6),
};
function actorMaterial(color, roughness = 0.7, emissive = 0, emissiveIntensity = 0) {
  const key = `${color}:${roughness}:${emissive}:${emissiveIntensity}`;
  if (!actorMaterials.has(key)) actorMaterials.set(key, new THREE.MeshStandardMaterial({ color, roughness, emissive, emissiveIntensity }));
  return actorMaterials.get(key);
}

function addActorPart(group, geometry, material, position, scale) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(...position);
  mesh.scale.set(...scale);
  group.add(mesh);
  return mesh;
}

const cachedGeometries = new Map();
function cached(key, make) {
  if (!cachedGeometries.has(key)) cachedGeometries.set(key, make());
  return cachedGeometries.get(key);
}

// Passenger-car cabin: side profile (z, y) with sloped windscreen and rear window, extruded across x.
function cabinGeometry(width) {
  return cached(`cabin:${width}`, () => {
    const profile = [[-0.95, 0], [1.35, 0], [0.85, 0.5], [-0.35, 0.5]]; // [z, y], front is -z
    const shape = new THREE.Shape(profile.map(([z, y]) => new THREE.Vector2(-z, y)));
    // rotateY(90°) maps shape x -> -z and extrusion z -> x
    return new THREE.ExtrudeGeometry(shape, { depth: width, bevelEnabled: false }).rotateY(Math.PI / 2).translate(-width / 2, 0, 0);
  });
}
const tireGeometry = (r, w) => cached(`tire:${r}:${w}`, () => new THREE.CylinderGeometry(r, r, w, 16).rotateZ(Math.PI / 2));
const hubGeometry = (r) => cached(`hub:${r}`, () => new THREE.CylinderGeometry(r * 0.55, r * 0.55, 0.03, 10).rotateZ(Math.PI / 2));

// Static lamps shared by all traffic; the player's car gets its own materials so it can switch them.
const TRAFFIC_LAMPS = {
  head: actorMaterial(0xffffee, 0.3, 0xffffcc, 0.8),
  tail: actorMaterial(0xff2020, 0.4, 0xff0000, 0.6),
  left: actorMaterial(0xff9a1a, 0.4),
  right: actorMaterial(0xff9a1a, 0.4),
};
function playerLamps() {
  const blinker = () => new THREE.MeshStandardMaterial({ color: 0xff9a1a, emissive: 0xff8800, emissiveIntensity: 0 });
  return {
    head: new THREE.MeshStandardMaterial({ color: 0xffffee, emissive: 0xffffcc, emissiveIntensity: 1.5 }),
    tail: new THREE.MeshStandardMaterial({ color: 0xff2020, emissive: 0xff0000, emissiveIntensity: 0.6 }),
    left: blinker(),
    right: blinker(),
  };
}

class VehicleBuilder {
  constructor(color, lamps) {
    this.group = new THREE.Group();
    this.wheels = [];
    this.m = {
      body: actorMaterial(color, 0.38),
      glass: actorMaterial(0x22344a, 0.12),
      dark: actorMaterial(0x17191b, 0.8),
      trim: actorMaterial(0x2c2f33, 0.6),
      hub: actorMaterial(0xc4c7ca, 0.35),
      plate: actorMaterial(0xf2f2ee, 0.6),
      ...lamps,
    };
  }
  box(mat, pos, scale) { return addActorPart(this.group, actorGeometries.box, mat, pos, scale); }
  // same box at +x and -x
  pair(mat, [x, y, z], scale) { this.box(mat, [-x, y, z], scale); this.box(mat, [x, y, z], scale); }
  wheel(x, y, z, r, w) {
    const tire = new THREE.Mesh(tireGeometry(r, w), this.m.dark);
    tire.position.set(x, y, z);
    const hub = new THREE.Mesh(hubGeometry(r), this.m.hub);
    hub.position.x = Math.sign(x) * (w / 2 + 0.005);
    tire.add(hub);
    this.group.add(tire);
    this.wheels.push(tire);
  }
  axle(z, x, r, w) { this.wheel(-x, r, z, r, w); this.wheel(x, r, z, r, w); }
  blinkers([x, y, z], scale) { this.box(this.m.left, [-x, y, z], scale); this.box(this.m.right, [x, y, z], scale); }
}

function buildCar(b, taxi) {
  const { m } = b, [w, , l] = VEHICLES.car.size, top = 0.895, f = -l / 2, r = l / 2;
  b.box(m.body, [0, 0.62, 0], [w, 0.55, l]);
  const cabin = new THREE.Mesh(cabinGeometry(w * 0.87), m.glass);
  cabin.position.y = top;
  b.group.add(cabin);
  b.box(m.body, [0, top + 0.53, 0.25], [w * 0.84, 0.06, 1.24]); // roof
  b.box(m.body, [0, top + 0.25, 0.25], [w * 0.88, 0.5, 0.12]); // B-pillar
  b.box(m.body, [0, top + 0.03, 0.2], [w * 0.9, 0.06, 2.2]); // belt line
  b.pair(m.body, [w / 2 + 0.06, top + 0.12, -0.8], [0.14, 0.1, 0.08]); // mirrors
  b.pair(m.trim, [w / 2 + 0.005, 0.5, 0], [0.02, 0.07, l * 0.8]); // side rub strips
  b.pair(m.trim, [w / 2 + 0.005, 0.72, 0.15], [0.02, 0.35, 0.02]); // door seams
  for (const [z, s] of [[f, -1], [r, 1]]) {
    b.box(m.dark, [0, 0.43, z + s * 0.02], [w + 0.04, 0.2, 0.14]); // bumper
    b.box(m.plate, [0, 0.43, z + s * 0.095], [0.5, 0.11, 0.02]);
  }
  b.box(m.dark, [0, 0.7, f - 0.02], [0.66, 0.14, 0.04]); // grille
  b.pair(m.head, [0.6, 0.72, f - 0.02], [0.4, 0.15, 0.06]);
  b.pair(m.tail, [0.6, 0.72, r + 0.02], [0.4, 0.15, 0.06]);
  b.blinkers([0.85, 0.72, f - 0.02], [0.1, 0.13, 0.06]);
  b.blinkers([0.85, 0.72, r + 0.02], [0.1, 0.13, 0.06]);
  b.blinkers([w / 2 + 0.01, 0.78, -1.4], [0.04, 0.08, 0.2]); // side repeaters
  b.axle(-1.3, 0.9, 0.34, 0.25);
  b.axle(1.3, 0.9, 0.34, 0.25);
  if (taxi) b.box(actorMaterial(0xffe142, 0.5, 0xffd000, 0.3), [0, top + 0.64, 0.25], [0.5, 0.16, 0.22]);
}

function buildTruck(b) {
  const { m } = b, [w, , l] = VEHICLES.truck.size, f = -l / 2, r = l / 2;
  const cargo = actorMaterial(0xe4e2da, 0.55);
  b.box(m.dark, [0, 0.72, 0.2], [w * 0.75, 0.25, l - 0.4]); // chassis
  // cab
  b.box(m.body, [0, 1.65, f + 1.05], [w, 1.6, 2.1]);
  b.box(m.body, [0, 2.62, f + 1.35], [w * 0.9, 0.35, 1.3]); // roof deflector
  b.box(m.glass, [0, 2.0, f - 0.01], [w * 0.86, 0.75, 0.04]); // windscreen
  b.pair(m.glass, [w / 2 + 0.01, 2.05, f + 0.6], [0.04, 0.6, 0.9]); // side windows
  b.pair(m.dark, [w / 2 + 0.12, 2.0, f + 0.15], [0.06, 0.4, 0.06]); // mirrors
  b.box(m.dark, [0, 1.25, f - 0.01], [w * 0.6, 0.45, 0.04]); // grille
  b.box(m.dark, [0, 0.72, f], [w + 0.04, 0.3, 0.2]); // bumper
  b.box(m.plate, [0, 0.72, f - 0.11], [0.52, 0.11, 0.02]);
  b.pair(m.head, [0.85, 1.0, f - 0.03], [0.35, 0.18, 0.06]);
  b.blinkers([1.11, 1.0, f - 0.03], [0.12, 0.18, 0.06]);
  b.pair(m.trim, [w / 2 + 0.005, 1.65, f + 1.7], [0.02, 1.3, 0.03]); // door seams
  // cargo box with a coloured stripe and rear door seam
  b.box(cargo, [0, 2.2, f + 2.3 + (l - 2.3) / 2], [w, 2.5, l - 2.3]);
  b.pair(m.body, [w / 2 + 0.005, 1.25, f + 2.3 + (l - 2.3) / 2], [0.02, 0.25, l - 2.5]);
  b.box(m.trim, [0, 2.2, r + 0.01], [0.04, 2.3, 0.02]);
  b.box(m.dark, [0, 0.55, r], [w * 0.9, 0.12, 0.1]); // underride bar
  b.box(m.plate, [0, 0.75, r + 0.06], [0.52, 0.11, 0.02]);
  b.pair(m.tail, [0.95, 0.85, r + 0.03], [0.3, 0.15, 0.06]);
  b.blinkers([0.62, 0.85, r + 0.03], [0.15, 0.15, 0.06]);
  b.pair(m.dark, [w / 2 - 0.08, 0.7, -0.4], [0.04, 0.3, 3.0]); // side guards
  b.axle(f + 1.2, w * 0.42, 0.5, 0.3);
  b.axle(r - 2.0, w * 0.42, 0.5, 0.3);
  b.axle(r - 0.95, w * 0.42, 0.5, 0.3);
}

function buildCoach(b, double) {
  const { m } = b, [w, h, l] = VEHICLES[double ? 'doubleCoach' : 'singleCoach'].size;
  const yb = 0.35, top = yb + h, f = -l / 2, r = l / 2;
  const stripe = actorMaterial(0xf2f2ee, 0.45);
  b.box(m.body, [0, yb + h / 2, 0], [w, h, l]);
  b.box(m.dark, [0, yb + 0.12, 0], [w + 0.02, 0.25, l + 0.02]); // skirt
  b.box(stripe, [0, yb + 0.75, 0], [w + 0.02, 0.12, l + 0.02]);
  if (double) b.box(stripe, [0, yb + 2.45, 0], [w + 0.02, 0.1, l + 0.02]);

  // window bands (centre height above floor, band height) with pillars between panes
  const decks = double ? [[1.63, 0.8], [3.43, 0.75]] : [[1.83, 0.85]];
  const z0 = f + 1.6, z1 = r - 0.6;
  for (const [dy, bh] of decks) {
    const y = yb + dy;
    b.pair(m.glass, [w / 2 + 0.01, y, (z0 + z1) / 2], [0.035, bh, z1 - z0]);
    b.box(m.glass, [-w / 2 - 0.01, y, f + 0.8], [0.035, bh, 1.2]); // driver's side front pane
    const panes = Math.round((z1 - z0) / 1.4);
    for (let i = 1; i < panes; i++) b.box(m.trim, [0, y, z0 + (i * (z1 - z0)) / panes], [w + 0.05, bh, 0.08]);
    b.box(m.glass, [0, y, r + 0.01], [w * 0.8, bh * 0.85, 0.035]); // rear window
  }
  // front: windscreen, destination display, lamps
  if (double) {
    b.box(m.glass, [0, yb + 1.48, f - 0.01], [w * 0.9, 1.15, 0.035]);
    b.box(m.glass, [0, yb + 3.45, f - 0.01], [w * 0.9, 0.8, 0.035]);
  } else {
    b.box(m.glass, [0, yb + 0.9 + (h - 1.25) / 2, f - 0.01], [w * 0.9, h - 1.25, 0.035]);
    b.box(actorMaterial(0xd8d8d6, 0.5), [0, top + 0.12, 0.5], [w * 0.6, 0.25, 2.2]); // roof AC unit
  }
  b.box(actorMaterial(0x1a1a14, 0.4, 0xff9a1a, 0.9), [0, top - 0.2, f - 0.03], [w * 0.7, 0.22, 0.03]);
  b.pair(m.dark, [w / 2 + 0.12, top - 0.9, f + 0.15], [0.06, 0.45, 0.06]); // mirrors
  for (const [z, s] of [[f, -1], [r, 1]]) {
    b.box(m.dark, [0, yb + 0.15, z + s * 0.03], [w + 0.04, 0.3, 0.15]);
    b.box(m.plate, [0, yb + 0.45, z + s * 0.02], [0.52, 0.11, 0.02]);
  }
  b.pair(m.head, [w / 2 - 0.35, yb + 0.45, f - 0.02], [0.4, 0.18, 0.06]);
  b.blinkers([w / 2 - 0.08, yb + 0.45, f - 0.02], [0.14, 0.18, 0.06]);
  b.pair(m.tail, [w / 2 - 0.2, yb + 0.6, r + 0.02], [0.22, 0.4, 0.06]);
  b.blinkers([w / 2 - 0.2, yb + 0.98, r + 0.02], [0.22, 0.18, 0.06]);
  // doors on the right (+x) side, each two glass leaves
  for (const z of [f + 0.85, 0.3]) {
    b.box(m.glass, [w / 2 + 0.03, yb + 1.15, z], [0.03, 2.0, 1.0]);
    b.box(m.trim, [w / 2 + 0.035, yb + 1.15, z], [0.03, 2.0, 0.04]);
  }
  // wheels with dark arches behind them
  const axles = double ? [f + 2.3, r - 2.6, r - 1.55] : [f + 2.3, r - 2.6];
  for (const z of axles) {
    b.pair(m.dark, [w / 2 + 0.005, yb + 0.31, z], [0.02, 0.62, 1.2]);
    b.axle(z, w / 2 - 0.13, 0.5, 0.3);
  }
}

// Bakes all parts into one non-indexed geometry per material, so a traffic vehicle costs only a few draw calls.
function mergeByMaterial(group) {
  const parts = new Map();
  group.updateMatrixWorld(true);
  group.traverse((o) => {
    if (!o.isMesh) return;
    const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    g.applyMatrix4(o.matrixWorld);
    if (!parts.has(o.material)) parts.set(o.material, []);
    parts.get(o.material).push(g);
  });
  const merged = [];
  for (const [material, geos] of parts) {
    const count = geos.reduce((n, g) => n + g.attributes.position.count, 0);
    const pos = new Float32Array(count * 3), nor = new Float32Array(count * 3);
    let k = 0;
    for (const g of geos) {
      pos.set(g.attributes.position.array, k * 3);
      nor.set(g.attributes.normal.array, k * 3);
      k += g.attributes.position.count;
      g.dispose();
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geometry.computeBoundingSphere();
    merged.push([geometry, material]);
  }
  return merged;
}

function assemble(type, color, lamps) {
  const b = new VehicleBuilder(color, lamps);
  if (type === 'car' || type === 'taxi') buildCar(b, type === 'taxi');
  else if (type === 'truck') buildTruck(b);
  else buildCoach(b, type === 'doubleCoach');
  return b;
}

// Vehicles face -z; their left side is -x.
// With { player: true } the vehicle keeps separate parts and gets its own lamp materials
// (userData.tail, userData.blinkers, userData.wheels) and casts shadows.
const mergedVehicles = new Map();
export function buildVehicle(type, color, { player = false } = {}) {
  if (player) {
    const b = assemble(type, color, playerLamps()), { group } = b;
    group.userData.wheels = b.wheels;
    group.userData.tail = b.m.tail;
    group.userData.blinkers = { left: b.m.left, right: b.m.right };
    group.traverse((o) => { if (o.isMesh) o.castShadow = true; });
    return group;
  }
  const key = `${type}:${color}`;
  if (!mergedVehicles.has(key)) mergedVehicles.set(key, mergeByMaterial(assemble(type, color, TRAFFIC_LAMPS).group));
  const group = new THREE.Group();
  for (const [geometry, material] of mergedVehicles.get(key)) group.add(new THREE.Mesh(geometry, material));
  return group;
}

export function buildPedestrian(color) {
  const group = new THREE.Group(), clothes = actorMaterial(color), skin = actorMaterial(0xd0a47d);
  addActorPart(group, actorGeometries.box, clothes, [0, 0.95, 0], [0.42, 0.75, 0.28]);
  addActorPart(group, actorGeometries.head, skin, [0, 1.55, 0], [0.28, 0.32, 0.28]);
  addActorPart(group, actorGeometries.box, actorMaterial(0x30343a), [-0.12, 0.4, 0], [0.13, 0.65, 0.16]);
  addActorPart(group, actorGeometries.box, actorMaterial(0x30343a), [0.12, 0.4, 0], [0.13, 0.65, 0.16]);
  return group;
}
