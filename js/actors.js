import * as THREE from 'three';

export function hash(n) {
  let h = Math.imul(n | 0, 0x9e3779b1) ^ 0x85ebca6b;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0) / 4294967296;
}

// [width, height, length] in metres and mass in kg
export const VEHICLES = {
  car: { size: [1.8, 0.7, 4.2], mass: 1300 },
  taxi: { size: [1.8, 0.7, 4.2], mass: 1400 },
  truck: { size: [2.4, 1.5, 8], mass: 7500 },
  singleCoach: { size: [2.5, 2.8, 10], mass: 11000 },
  doubleCoach: { size: [2.5, 4.2, 12], mass: 14000 },
};

const actorMaterials = new Map();
const actorGeometries = {
  box: new THREE.BoxGeometry(1, 1, 1),
  wheel: new THREE.CylinderGeometry(0.5, 0.5, 0.25, 10).rotateZ(Math.PI / 2),
  head: new THREE.SphereGeometry(0.5, 8, 6),
};
function actorMaterial(color, roughness = 0.7) {
  const key = `${color}:${roughness}`;
  if (!actorMaterials.has(key)) actorMaterials.set(key, new THREE.MeshStandardMaterial({ color, roughness }));
  return actorMaterials.get(key);
}

function addActorPart(group, geometry, material, position, scale) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(...position);
  mesh.scale.set(...scale);
  group.add(mesh);
  return mesh;
}

// Vehicles face -z (like the player's car).
export function buildVehicle(type, color) {
  const group = new THREE.Group();
  const body = actorMaterial(color, 0.38), glass = actorMaterial(0x263b4a, 0.18), dark = actorMaterial(0x17191b);
  const [width, height, length] = VEHICLES[type].size;
  addActorPart(group, actorGeometries.box, body, [0, height / 2 + 0.12, 0], [width, height, length]);
  if (type === 'car' || type === 'taxi') {
    addActorPart(group, actorGeometries.box, glass, [0, height + 0.45, 0.25], [width * 0.82, 0.7, length * 0.48]);
  } else if (type === 'truck') {
    addActorPart(group, actorGeometries.box, glass, [0, height + 0.35, -length * 0.31], [width * 0.82, 0.7, length * 0.28]);
  } else {
    // window bands in the upper part of each deck (centre height, band height)
    const decks = type === 'doubleCoach' ? [[1.75, 0.8], [3.55, 0.75]] : [[1.95, 0.85]];
    for (const [y, h] of decks) {
      for (const side of [-1, 1]) addActorPart(group, actorGeometries.box, glass, [side * (width / 2 + 0.01), y, 0.15], [0.035, h, length * 0.66]);
      addActorPart(group, actorGeometries.box, glass, [0, y, -length / 2 - 0.01], [width * 0.8, h + 0.15, 0.035]);
    }
  }
  if (type === 'taxi') addActorPart(group, actorGeometries.box, actorMaterial(0xffe142), [0, height + 0.82, 0.1], [0.42, 0.18, 0.55]);
  const radius = type === 'car' || type === 'taxi' ? 0.34 : 0.48;
  for (const x of [-width * 0.52, width * 0.52]) {
    for (const z of [-length * 0.34, length * 0.34]) {
      addActorPart(group, actorGeometries.wheel, dark, [x, radius, z], [radius * 2, 1, radius * 2]);
    }
  }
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
