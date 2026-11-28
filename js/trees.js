// Procedural low-poly tree models: ten kinds, chosen per tree from its OSM tags (like facades for buildings).
import * as THREE from 'three';

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const UP = new THREE.Vector3(0, 1, 0);

// Copy of a base geometry, optionally with its vertices jittered (consistently for shared corners),
// transformed and given vertex colours that darken towards the bottom (cheap self shadowing).
export function piece(base, { at = [0, 0, 0], scale = [1, 1, 1], dir = null, yaw = 0, jitter = 0, rand = Math.random, shade = 1, gradient = 0, color = null } = {}) {
  const g = base.index ? base.toNonIndexed() : base.clone();
  const pos = g.attributes.position;
  if (jitter) {
    const offsets = new Map();
    for (let i = 0; i < pos.count; i++) {
      const key = `${pos.getX(i).toFixed(3)},${pos.getY(i).toFixed(3)},${pos.getZ(i).toFixed(3)}`;
      let o = offsets.get(key);
      if (!o) { o = [1 + (rand() - 0.5) * jitter, 1 + (rand() - 0.5) * jitter, 1 + (rand() - 0.5) * jitter]; offsets.set(key, o); }
      pos.setXYZ(i, pos.getX(i) * o[0], pos.getY(i) * o[1], pos.getZ(i) * o[2]);
    }
  }
  const q = new THREE.Quaternion();
  if (dir) q.setFromUnitVectors(UP, new THREE.Vector3(...dir).normalize());
  q.premultiply(new THREE.Quaternion().setFromAxisAngle(UP, yaw));
  g.applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(...at), q, new THREE.Vector3(...scale)));
  g.computeVertexNormals();
  g.computeBoundingBox();
  const bb = g.boundingBox, span = bb.max.y - bb.min.y || 1;
  const col = new Float32Array(pos.count * 3);
  const c = new THREE.Color(color ?? 0xffffff);
  for (let i = 0; i < pos.count; i++) {
    const t = (pos.getY(i) - bb.min.y) / span;
    const v = shade * (1 - gradient * (1 - t)) * (0.9 + rand() * 0.1);
    col[i * 3] = c.r * v; col[i * 3 + 1] = c.g * v; col[i * 3 + 2] = c.b * v;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

// Concatenates non-indexed geometries with position, normal and colour attributes.
export function mergePieces(pieces) {
  let n = 0;
  for (const p of pieces) n += p.attributes.position.count;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3);
  let o = 0;
  for (const p of pieces) {
    pos.set(p.attributes.position.array, o);
    nor.set(p.attributes.normal.array, o);
    col.set(p.attributes.color.array, o);
    o += p.attributes.position.count * 3;
    p.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeBoundingSphere();
  return g;
}

const BASE = {
  blob: new THREE.IcosahedronGeometry(1, 1),
  blob0: new THREE.IcosahedronGeometry(1, 0),
  cone: new THREE.ConeGeometry(1, 1, 9, 2).translate(0, 0.5, 0),
};
const cylinder = (r0, r1, h, seg = 7) => new THREE.CylinderGeometry(r1, r0, h, seg, 4).translate(0, h / 2, 0);

// Collects the trunk and crown pieces of one tree model.
class Sketch {
  constructor(seed) { this.R = seededRandom(seed); this.trunk = []; this.crown = []; }
  // trunk or branch from `at` along `dir`
  stem(r0, r1, h, at = [0, 0, 0], dir = null, opts = {}) {
    const base = cylinder(r0, r1, h);
    this.trunk.push(piece(base, { at, dir, rand: this.R, gradient: 0.25, ...opts }));
    base.dispose();
  }
  branch(from, azimuth, tilt, length, r) {
    const dir = [Math.sin(tilt) * Math.cos(azimuth), Math.cos(tilt), Math.sin(tilt) * Math.sin(azimuth)];
    this.stem(r, r * 0.45, length, from, dir);
    return [from[0] + dir[0] * length, from[1] + dir[1] * length, from[2] + dir[2] * length];
  }
  blob(at, r, squash = [1, 1, 1], jitter = 0.35) {
    this.crown.push(piece(BASE.blob, { at, scale: [r * squash[0], r * squash[1], r * squash[2]], yaw: this.R() * 6.28, jitter, rand: this.R, gradient: 0.45 }));
  }
  cone(at, r, h, jitter = 0.2) {
    this.crown.push(piece(BASE.cone, { at, scale: [r, h, r], yaw: this.R() * 6.28, jitter, rand: this.R, gradient: 0.5 }));
  }
}

// leaf: HSL of the foliage; bark: trunk colour; slim: optional horizontal (x/z) scale of the whole model
export const TREES = {
  oak: { // broad, lumpy crown on a short stout trunk with spreading limbs
    leaf: [0.27, 0.42, 0.22], bark: 0x4e3d30, slim: 0.8,
    draw(s) {
      s.stem(0.5, 0.34, 4.2);
      for (let k = 0; k < 4; k++) s.branch([0, 3.6, 0], k * 1.57 + s.R(), 0.85, 3.4, 0.2);
      s.blob([0, 9.2, 0], 3.2, [1, 0.8, 1]);
      for (let k = 0; k < 7; k++) {
        const a = (k / 7) * 6.28 + s.R() * 0.6, d = 2.6 + s.R() * 1.2;
        s.blob([Math.cos(a) * d, 7.2 + s.R() * 1.8, Math.sin(a) * d], 2.1 + s.R() * 0.8, [1, 0.8, 1]);
      }
    },
  },
  linden: { // tall egg-shaped crown, the typical German avenue tree
    leaf: [0.24, 0.48, 0.28], bark: 0x5a4a3c,
    draw(s) {
      s.stem(0.36, 0.24, 5.5);
      s.blob([0, 9.5, 0], 3.3, [1, 1.45, 1]);
      for (let k = 0; k < 4; k++) {
        const a = k * 1.57 + s.R();
        s.blob([Math.cos(a) * 1.8, 7.5 + k * 1.4, Math.sin(a) * 1.8], 2 + s.R() * 0.5);
      }
    },
  },
  plane: { // pale mottled trunk that forks, wide flat crown
    leaf: [0.22, 0.42, 0.29], bark: 0xa09a7c, slim: 0.8,
    draw(s) {
      s.stem(0.42, 0.3, 4.5);
      const ends = [0, 1, 2].map((k) => s.branch([0, 4.2, 0], k * 2.1 + s.R(), 0.55, 4, 0.24));
      for (const e of ends) s.blob([e[0] * 1.2, e[1] + 1.2, e[2] * 1.2], 2.8 + s.R() * 0.6, [1.15, 0.7, 1.15]);
      s.blob([0, 10.5, 0], 3, [1.2, 0.7, 1.2]);
      for (let k = 0; k < 3; k++) {
        const a = k * 2.1 + 1 + s.R();
        s.blob([Math.cos(a) * 3.6, 8.6, Math.sin(a) * 3.6], 2.2, [1.1, 0.75, 1.1]);
      }
    },
  },
  maple: { // dense round crown
    leaf: [0.28, 0.52, 0.26], bark: 0x5b4b40,
    draw(s) {
      s.stem(0.3, 0.22, 3.6);
      for (let k = 0; k < 3; k++) s.branch([0, 3.2, 0], k * 2.1 + s.R(), 0.6, 2.4, 0.14);
      s.blob([0, 6.8, 0], 3.2, [1, 0.95, 1], 0.25);
      for (let k = 0; k < 5; k++) {
        const a = k * 1.26 + s.R();
        s.blob([Math.cos(a) * 2.2, 6 + s.R() * 2, Math.sin(a) * 2.2], 1.8 + s.R() * 0.5);
      }
    },
  },
  poplar: { // narrow columnar crown, very tall
    leaf: [0.25, 0.4, 0.27], bark: 0x5c554a,
    draw(s) {
      s.stem(0.34, 0.2, 7);
      s.blob([0, 11, 0], 1.9, [1, 4.2, 1], 0.25);
      for (let k = 0; k < 5; k++) {
        const a = k * 1.3 + s.R();
        s.blob([Math.cos(a) * 0.9, 6 + k * 2.6, Math.sin(a) * 0.9], 1.3 + s.R() * 0.3, [1, 1.6, 1]);
      }
    },
  },
  birch: { // slender white trunk, small airy crown
    leaf: [0.2, 0.5, 0.36], bark: 0xe4e0d4,
    draw(s) {
      // dark bands on the bark
      const bark = cylinder(0.16, 0.08, 10, 6);
      const p = piece(bark, { dir: [0.04, 1, 0.02], rand: s.R });
      const pos = p.attributes.position, col = p.attributes.color;
      for (let i = 0; i < pos.count; i++) {
        const band = Math.floor(pos.getY(i) * 2.3);
        if (Math.sin(band * 12.9898) > 0.55) col.setXYZ(i, 0.25, 0.24, 0.22);
      }
      s.trunk.push(p);
      bark.dispose();
      for (let k = 0; k < 6; k++) {
        const a = k * 1.9 + s.R(), y = 5.5 + k * 0.9;
        s.blob([Math.cos(a) * 1.1 + 0.3, y, Math.sin(a) * 1.1 + 0.15], 1.2 + s.R() * 0.5, [1, 1.3, 1], 0.5);
      }
    },
  },
  willow: { // short thick trunk, dome with a drooping skirt of twigs
    leaf: [0.19, 0.42, 0.38], bark: 0x5e5244, slim: 0.8,
    draw(s) {
      s.stem(0.6, 0.38, 3, [0, 0, 0], [0.12, 1, 0]);
      for (let k = 0; k < 4; k++) s.branch([0.3, 2.7, 0], k * 1.57 + s.R(), 0.7, 3, 0.2);
      s.blob([0.4, 6.4, 0], 3.6, [1, 0.6, 1]);
      s.crown.push(piece(new THREE.CylinderGeometry(3.4, 4.6, 4.4, 12, 3).translate(0.4, 4.2, 0), { rand: s.R, jitter: 0.12, gradient: 0.5 }));
    },
  },
  spruce: { // tall dark cone of stacked tiers
    leaf: [0.38, 0.38, 0.17], bark: 0x4a3a2e, conifer: true,
    draw(s) {
      s.stem(0.28, 0.1, 14);
      for (let k = 0; k < 6; k++) s.cone([0, 1.2 + k * 2.1, 0], 3.2 - k * 0.48, 4 - k * 0.25, 0.18);
    },
  },
  pine: { // long bare reddish trunk with a flat umbrella crown
    leaf: [0.3, 0.32, 0.22], bark: 0x8a5838, conifer: true,
    draw(s) {
      s.stem(0.3, 0.16, 12, [0, 0, 0], [0.05, 1, 0.03]);
      for (let k = 0; k < 3; k++) s.branch([0.5, 10, 0.3], k * 2.1 + s.R(), 0.9, 2.2, 0.1);
      s.blob([0.6, 12.6, 0.35], 2.6, [1.1, 0.5, 1.1], 0.4);
      for (let k = 0; k < 3; k++) {
        const a = k * 2.1 + s.R();
        s.blob([0.6 + Math.cos(a) * 1.8, 11.6 + s.R(), 0.35 + Math.sin(a) * 1.8], 1.7, [1.1, 0.5, 1.1], 0.4);
      }
    },
  },
  cypress: { // dense narrow column (thuja, yew, juniper)
    leaf: [0.33, 0.45, 0.19], bark: 0x4f3f32, conifer: true,
    draw(s) {
      s.stem(0.22, 0.15, 1.2);
      s.cone([0, 0.6, 0], 1.4, 8.4, 0.15);
      s.blob([0, 2.2, 0], 1.35, [1, 1.6, 1], 0.2);
    },
  },
};
export const TREE_NAMES = Object.keys(TREES);

const models = new Map();
// { trunk, crown, far } geometries of one kind, built once and shared by all tiles
export function getTreeModel(name) {
  let m = models.get(name);
  if (m) return m;
  const s = new Sketch(TREE_NAMES.indexOf(name) * 7919 + 17);
  TREES[name].draw(s);
  const slim = TREES[name].slim;
  if (slim) for (const g of [...s.trunk, ...s.crown]) { g.scale(slim, 1, slim); g.computeVertexNormals(); }
  const crown = mergePieces(s.crown);
  crown.computeBoundingBox();
  const bb = crown.boundingBox;
  const cx = (bb.min.x + bb.max.x) / 2, cz = (bb.min.z + bb.max.z) / 2;
  const rx = (bb.max.x - bb.min.x) / 2, rz = (bb.max.z - bb.min.z) / 2, ry = (bb.max.y - bb.min.y) / 2;
  const R = seededRandom(5);
  const farParts = TREES[name].conifer
    ? [piece(BASE.cone, { at: [cx, bb.min.y, cz], scale: [rx, ry * 2, rz], rand: R, gradient: 0.4 })]
    : [piece(BASE.blob0, { at: [cx, bb.min.y + ry, cz], scale: [rx, ry, rz], rand: R, gradient: 0.4 })];
  const stem = cylinder(0.3, 0.2, bb.min.y + 1, 4);
  farParts.push(piece(stem, { rand: R, color: 0x6a5a48 }));
  stem.dispose();
  m = { trunk: mergePieces(s.trunk), crown, far: mergePieces(farParts) };
  models.set(name, m);
  return m;
}

const GENUS = {
  quercus: 'oak', fagus: 'oak', castanea: 'oak', juglans: 'oak',
  tilia: 'linden', carpinus: 'linden', ulmus: 'linden', corylus: 'linden',
  platanus: 'plane', aesculus: 'plane', liriodendron: 'plane',
  acer: 'maple', fraxinus: 'maple', prunus: 'maple', malus: 'maple', pyrus: 'maple', sorbus: 'maple', crataegus: 'maple',
  populus: 'poplar', ginkgo: 'poplar',
  betula: 'birch', robinia: 'birch', gleditsia: 'birch', alnus: 'birch', sophora: 'birch', styphnolobium: 'birch',
  salix: 'willow',
  picea: 'spruce', abies: 'spruce', pseudotsuga: 'spruce', tsuga: 'spruce',
  pinus: 'pine', larix: 'pine',
  thuja: 'cypress', taxus: 'cypress', juniperus: 'cypress', chamaecyparis: 'cypress', cupressus: 'cypress', sequoiadendron: 'cypress',
};
const BROADLEAF = ['oak', 'linden', 'linden', 'plane', 'maple', 'maple', 'poplar', 'birch', 'willow'];
const CONIFER = ['spruce', 'spruce', 'pine', 'cypress'];

// Picks a tree kind for OSM tags (of the tree node or of the surrounding wood); r in [0, 1) per tree.
export function chooseTree(tags, r, forest = false) {
  const pick = (pool) => pool[Math.floor(r * pool.length) % pool.length];
  const genus = (tags.genus || tags.species || tags.taxon || '').toLowerCase().split(/[\s×x]+/)[0];
  if (GENUS[genus]) return GENUS[genus];
  const leaf = tags.leaf_type;
  if (leaf === 'needleleaved') return pick(CONIFER);
  if (leaf === 'broadleaved') return pick(BROADLEAF);
  if (forest) return pick(leaf === 'mixed' ? [...BROADLEAF, ...CONIFER, ...CONIFER] : ['oak', 'oak', 'linden', 'maple', 'birch', 'poplar', 'willow', 'spruce', 'pine']);
  return pick([...BROADLEAF, ...BROADLEAF, 'spruce', 'pine', 'cypress']);
}

// Foliage colour of one tree; a few maples get dark red leaves.
export function leafColor(name, r1, r2, target) {
  const [h, s, l] = TREES[name].leaf;
  if (name === 'maple' && r1 < 0.15) return target.setHSL(0.99, 0.42, 0.2 + r2 * 0.06);
  return target.setHSL(h + (r1 - 0.5) * 0.05, s * (0.85 + r2 * 0.3), l * (0.82 + r2 * 0.36));
}
