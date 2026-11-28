import * as THREE from 'three';
import { Projection, geocode } from './geo.js';
import { World, getGroundTexture } from './world.js';

const $ = (id) => document.getElementById(id);
const COARSE = window.matchMedia('(pointer: coarse)').matches;
const DEFAULT = { lat: 51.3407, lon: 12.3747, name: 'Marktplatz, Leipzig, Germany' }; // inner city of Leipzig

// ---------- renderer / scene ----------
const canvas = $('view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, logarithmicDepthBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, COARSE ? 1.5 : 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.9;

const scene = new THREE.Scene();
const HORIZON = new THREE.Color(0xc9d9e8);
scene.fog = new THREE.Fog(HORIZON, 350, 1500);

const camera = new THREE.PerspectiveCamera(65, 1, 0.5, 4000);

// sky dome
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(3000, 24, 12),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
    uniforms: { top: { value: new THREE.Color(0x3f78c4) }, horizon: { value: HORIZON } },
    vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: 'uniform vec3 top; uniform vec3 horizon; varying vec3 vP; void main(){ float h = clamp(normalize(vP).y, 0.0, 1.0); gl_FragColor = vec4(mix(horizon, top, pow(h, 0.55)), 1.0); }',
  })
);
sky.renderOrder = -10;
sky.frustumCulled = false;
scene.add(sky);

const hemi = new THREE.HemisphereLight(0xcfe2ff, 0x6b6a58, 1.1);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xfff1dc, 2.6);
const SUN_DIR = new THREE.Vector3(0.5, 0.75, 0.35).normalize();
sun.castShadow = true;
sun.shadow.mapSize.set(COARSE ? 1024 : 2048, COARSE ? 1024 : 2048);
const sc = sun.shadow.camera;
sc.left = sc.bottom = -110; sc.right = sc.top = 110; sc.near = 1; sc.far = 500;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.3;
scene.add(sun, sun.target);

// ground
const groundTex = getGroundTexture().clone();
groundTex.needsUpdate = true;
groundTex.repeat.set(1000, 1000);
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(8000, 8000).rotateX(-Math.PI / 2),
  new THREE.MeshStandardMaterial({ color: 0xa3b08a, map: groundTex, roughness: 1 })
);
ground.receiveShadow = true;
scene.add(ground);

// ---------- car ----------
function buildCar() {
  const car = new THREE.Group();
  const paint = new THREE.MeshStandardMaterial({ color: 0xc1121f, roughness: 0.25, metalness: 0.6 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x1b2a38, roughness: 0.05, metalness: 0.8 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.8 });
  const add = (geo, mat, x, y, z) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.castShadow = true; car.add(m); return m; };
  add(new THREE.BoxGeometry(1.8, 0.55, 4.2), paint, 0, 0.62, 0);
  add(new THREE.BoxGeometry(1.6, 0.5, 2.0), glass, 0, 1.12, 0.2);
  add(new THREE.BoxGeometry(1.5, 0.06, 1.7), paint, 0, 1.4, 0.2);
  const wheelGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.25, 16).rotateZ(Math.PI / 2);
  car.userData.wheels = [];
  for (const [x, z] of [[-0.9, -1.3], [0.9, -1.3], [-0.9, 1.3], [0.9, 1.3]]) {
    const w = add(wheelGeo, dark, x, 0.34, z);
    car.userData.wheels.push(w);
  }
  const head = new THREE.MeshStandardMaterial({ color: 0xffffee, emissive: 0xffffcc, emissiveIntensity: 1.5 });
  const tail = new THREE.MeshStandardMaterial({ color: 0xff2020, emissive: 0xff0000, emissiveIntensity: 0.6 });
  car.userData.tail = tail;
  for (const x of [-0.6, 0.6]) {
    add(new THREE.BoxGeometry(0.4, 0.15, 0.06), head, x, 0.68, -2.12);
    add(new THREE.BoxGeometry(0.4, 0.15, 0.06), tail, x, 0.68, 2.12);
  }
  // turn signals: front and rear corners plus a repeater on each side (left = -x)
  car.userData.blinkers = {};
  for (const side of [-1, 1]) {
    const mat = new THREE.MeshStandardMaterial({ color: 0xff9a1a, emissive: 0xff8800, emissiveIntensity: 0 });
    car.userData.blinkers[side < 0 ? 'left' : 'right'] = mat;
    add(new THREE.BoxGeometry(0.1, 0.13, 0.06), mat, side * 0.85, 0.68, -2.12);
    add(new THREE.BoxGeometry(0.1, 0.13, 0.06), mat, side * 0.85, 0.68, 2.12);
    add(new THREE.BoxGeometry(0.04, 0.08, 0.2), mat, side * 0.91, 0.75, -1.4);
  }
  return car;
}
const carMesh = buildCar();
scene.add(carMesh);

// ---------- state ----------
let proj = new Projection(DEFAULT.lat, DEFAULT.lon);
const world = new World(scene, proj, (s) => { $('status').textContent = s; });
const car = { x: 0, y: 0, z: 0, heading: 0, speed: 0, steer: 0, pitch: 0, vx: 0, vz: 0, spin: 0, braking: false };
const turn = { left: 0, right: 0, idle: 0 }; // accumulated heading change of the current turn
const downloadedTiles = new Set();
let pendingSnap = true;
let arrival = { wait: 0, elapsed: 0 };

function placeCar(x, z, heading) {
  car.x = x; car.z = z; car.heading = heading; car.speed = 0; car.steer = 0; car.pitch = 0;
  car.vx = car.vz = car.spin = 0;
}

function goTo(place) {
  proj = new Projection(place.lat, place.lon);
  world.reset(proj);
  placeCar(0, 0, 0);
  pendingSnap = true;
  arrival = { wait: 0, elapsed: 0 };
  $('place').textContent = place.name;
  history.replaceState(null, '', `?lat=${place.lat.toFixed(5)}&lon=${place.lon.toFixed(5)}`);
}

// ---------- input ----------
const keys = new Set();
const dialog = $('dialog');
const input = $('placeInput');
window.addEventListener('keydown', (e) => {
  if (!dialog.classList.contains('hidden')) { if (e.key === 'Escape') closeDialog(); return; }
  if (e.code === 'KeyM') { e.preventDefault(); if (!e.repeat) toggleMap(); return; }
  if (mapOpen) return;
  if (e.code === 'KeyP') { e.preventDefault(); openDialog(); return; }
  if (e.code === 'KeyR') { pendingSnap = true; car.speed = car.vx = car.vz = car.spin = 0; return; }
  keys.add(e.code);
  if (e.code === 'Space') e.preventDefault();
});
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => keys.clear());

function openDialog() { keys.clear(); dialog.classList.remove('hidden'); input.value = ''; $('results').innerHTML = ''; $('dialogMsg').textContent = ''; input.focus(); }
function closeDialog() { dialog.classList.add('hidden'); }
$('changePlace').addEventListener('click', openDialog);
$('downloadTile').addEventListener('click', () => {
  const tile = world.tileAt(car.x, car.z);
  if (!tile?.ready) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify({ elements: tile.elements })], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = tile.filename.split('/').pop();
  link.click();
  downloadedTiles.add(tile.filename);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('cancelPlace').addEventListener('click', closeDialog);
$('placeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = input.value.trim();
  if (!q) return;
  $('dialogMsg').textContent = 'Searching…';
  $('results').innerHTML = '';
  try {
    const found = await geocode(q);
    if (!found.length) { $('dialogMsg').textContent = 'Nothing found.'; return; }
    if (found.length === 1) { closeDialog(); goTo(found[0]); return; }
    $('dialogMsg').textContent = '';
    for (const f of found) {
      const d = document.createElement('div');
      d.textContent = f.name;
      d.addEventListener('click', () => { closeDialog(); goTo(f); });
      $('results').appendChild(d);
    }
  } catch (err) {
    $('dialogMsg').textContent = 'Search failed: ' + err.message;
  }
});

// touch controls: on-screen buttons feed the same key set as the keyboard
for (const btn of document.querySelectorAll('#touch button')) {
  const code = btn.dataset.key;
  const down = (e) => { e.preventDefault(); btn.setPointerCapture(e.pointerId); keys.add(code); btn.classList.add('active'); };
  const up = () => { keys.delete(code); btn.classList.remove('active'); };
  btn.addEventListener('pointerdown', down);
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) btn.addEventListener(ev, up);
}
$('touch').addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- simulation ----------
const WHEELBASE = 2.6;
function simulate(dt) {
  const turbo = keys.has('ShiftLeft') || keys.has('ShiftRight');
  const fwd = keys.has('KeyW') || keys.has('ArrowUp');
  const back = keys.has('KeyS') || keys.has('ArrowDown');
  const left = keys.has('KeyA') || keys.has('ArrowLeft');
  const right = keys.has('KeyD') || keys.has('ArrowRight');
  const maxSpeed = turbo ? 110 : 28;
  const accel = turbo ? 70 : 12;

  if (fwd) car.speed += (car.speed < 0 ? 30 : accel) * dt;
  else if (back) car.speed -= (car.speed > 0 ? 25 : 8) * dt;
  else car.speed -= Math.sign(car.speed) * Math.min(Math.abs(car.speed), (2 + Math.abs(car.speed) * 0.05) * dt);
  if (keys.has('Space')) car.speed -= Math.sign(car.speed) * Math.min(Math.abs(car.speed), 30 * dt);
  car.braking = keys.has('Space') || (back && car.speed > 0.3) || (fwd && car.speed < -0.3);
  car.speed = Math.max(-8, car.speed);
  if (car.speed > maxSpeed) car.speed = Math.max(maxSpeed, car.speed - 40 * dt);

  const maxSteer = 0.6 / (1 + Math.abs(car.speed) / 10);
  const target = (left ? 1 : 0) * maxSteer - (right ? 1 : 0) * maxSteer;
  car.steer += (target - car.steer) * Math.min(1, dt * 8);

  const turnRate = car.speed * Math.tan(car.steer) / WHEELBASE;
  car.heading += (turnRate + car.spin) * dt;
  car.spin -= Math.sign(car.spin) * Math.min(Math.abs(car.spin), 3 * dt);
  trackTurn(turnRate * dt, dt);
  const fx = -Math.sin(car.heading), fz = -Math.cos(car.heading);
  const nx = car.x + fx * car.speed * dt, nz = car.z + fz * car.speed * dt;
  const frontHit = world.hitsBuilding(nx + fx * 2.1, nz + fz * 2.1);
  const rearHit = world.hitsBuilding(nx - fx * 2.1, nz - fz * 2.1);
  // trees and pedestrians stop the car just like houses
  if (frontHit || rearHit || world.hitsObstacle(nx, nz, car.heading, Math.sign(car.speed))) car.speed *= -0.25;
  else { car.x = nx; car.z = nz; }
  // sliding after hitting another vehicle
  const slide = Math.hypot(car.vx, car.vz);
  if (slide > 0) {
    const sx = car.x + car.vx * dt, sz = car.z + car.vz * dt;
    if (world.hitsBuilding(sx, sz)) car.vx = car.vz = 0;
    else { car.x = sx; car.z = sz; }
    const k = Math.max(0, slide - 7 * dt) / slide;
    car.vx *= k; car.vz *= k;
  }
  world.collideTraffic(car);
  const hf = world.heightAt(car.x + fx * 2.1, car.z + fz * 2.1), hb = world.heightAt(car.x - fx * 2.1, car.z - fz * 2.1);
  car.y = (hf + hb) / 2;
  car.pitch += (Math.atan2(hf - hb, 4.2) - car.pitch) * Math.min(1, dt * 10);
  const slope = Math.sin(car.pitch);
  car.speed -= slope * 9.81 * 0.6 * dt;
}

// Blinker: on once the car has turned more than 30° to one side, off shortly after the turn ends.
const BLINK_ANGLE = Math.PI / 6;
function trackTurn(dh, dt) {
  if (Math.abs(car.steer) > 0.02 && Math.abs(dh) > 1e-5) {
    turn.idle = 0;
    if (dh > 0) { turn.left += dh; turn.right = 0; } else { turn.right -= dh; turn.left = 0; }
  } else if ((turn.idle += dt) > 0.6) {
    turn.left = turn.right = 0;
  }
}

function updateLights(now) {
  const { tail, blinkers } = carMesh.userData;
  tail.emissiveIntensity = car.braking ? 4 : 0.6;
  const on = (now % 700) < 350;
  blinkers.left.emissiveIntensity = turn.left > BLINK_ANGLE && on ? 3 : 0;
  blinkers.right.emissiveIntensity = turn.right > BLINK_ANGLE && on ? 3 : 0;
}

function snapToRoad() {
  if (!world.isTileReady(car.x, car.z)) return;
  const r = world.nearestRoad(car.x, car.z);
  pendingSnap = false;
  if (!r) return;
  const l = Math.hypot(r.dx, r.dz) || 1;
  car.x = r.x; car.z = r.z; car.speed = 0;
  car.heading = Math.atan2(-r.dx / l, -r.dz / l);
}

// ---------- minimap ----------
const map = $('map');
const mapContext = map.getContext('2d');
let mapOpen = false;
let mapCenter = { x: 0, z: 0 };
let mapScale = 220 / 400;
let mapDrag = null;
let fullMapTiles = null;

function resizeMap() {
  map.width = mapOpen ? window.innerWidth : 220;
  map.height = mapOpen ? window.innerHeight : 220;
}

function toggleMap() {
  mapOpen = !mapOpen;
  keys.clear();
  mapDrag = null;
  if (mapOpen) {
    mapCenter = { x: car.x, z: car.z };
    mapScale = 220 / 400;
    fullMapTiles = new Map(world.mapTiles);
  } else fullMapTiles = null;
  $('minimap').classList.toggle('fullscreen', mapOpen);
  document.body.classList.toggle('map-open', mapOpen);
  resizeMap();
  drawMap();
}

map.addEventListener('wheel', (e) => {
  if (!mapOpen) return;
  e.preventDefault();
  const rect = map.getBoundingClientRect();
  const x = e.clientX - rect.left - map.width / 2;
  const y = e.clientY - rect.top - map.height / 2;
  const scale = Math.max(0.05, Math.min(4, mapScale * Math.exp(-e.deltaY * 0.001)));
  mapCenter.x += x * (1 / mapScale - 1 / scale);
  mapCenter.z += y * (1 / mapScale - 1 / scale);
  mapScale = scale;
  drawMap();
}, { passive: false });
map.addEventListener('pointerdown', (e) => {
  if (!mapOpen || e.button !== 0) return;
  mapDrag = { x: e.clientX, y: e.clientY };
  map.setPointerCapture(e.pointerId);
});
map.addEventListener('pointermove', (e) => {
  if (!mapOpen || !mapDrag) return;
  mapCenter.x -= (e.clientX - mapDrag.x) / mapScale;
  mapCenter.z -= (e.clientY - mapDrag.y) / mapScale;
  mapDrag = { x: e.clientX, y: e.clientY };
  drawMap();
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  map.addEventListener(event, () => { mapDrag = null; });
}

function drawMap() {
  const ctx = mapContext, width = map.width, height = map.height;
  const scale = mapOpen ? mapScale : width / 400;
  const center = mapOpen ? mapCenter : car;
  const screen = ([x, z]) => [width / 2 + (x - center.x) * scale, height / 2 + (z - center.z) * scale];
  const inside = (x, y, margin) => mapOpen
    ? x >= margin && x <= width - margin && y >= margin && y <= height - margin
    : Math.hypot(x - width / 2, y - height / 2) <= width / 2 - margin;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#dce5d2';
  ctx.fillRect(0, 0, width, height);
  const features = new Map();
  for (const tileFeatures of (mapOpen ? fullMapTiles : world.mapTiles).values()) {
    for (const feature of tileFeatures) features.set(feature.id, feature);
  }
  const drawPath = (pts) => {
    ctx.beginPath();
    pts.forEach((p, i) => { const [x, y] = screen(p); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
  };
  for (const { pts, tags } of features.values()) {
    if (tags.highway) continue;
    drawPath(pts);
    ctx.fillStyle = tags.building ? '#c6bdb0' : tags.waterway || tags.natural === 'water' ? '#9ecbe0' : '#c4dcb8';
    if (tags.waterway) { ctx.strokeStyle = ctx.fillStyle; ctx.lineWidth = 3; ctx.stroke(); }
    else { ctx.closePath(); ctx.fill(); }
  }
  const labels = new Map();
  for (const { pts, tags } of features.values()) {
    if (!tags.highway) continue;
    drawPath(pts);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3;
    ctx.stroke();
    if (!tags.name) continue;
    for (let i = 1; i < pts.length; i++) {
      const a = screen(pts[i - 1]), b = screen(pts[i]);
      const x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (inside(x, y, 15) && length > (labels.get(tags.name)?.length || 0)) {
        labels.set(tags.name, { x, y, length });
      }
    }
  }
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#fff';
  ctx.fillStyle = '#333';
  const [carX, carY] = screen([car.x, car.z]);
  const occupied = [{ left: carX - 10, right: carX + 10, top: carY - 12, bottom: carY + 12 }];
  for (const [name, { x, y }] of [...labels].sort((a, b) => b[1].length - a[1].length)) {
    const halfWidth = ctx.measureText(name).width / 2 + 3;
    for (const offset of [0, -16, 16]) {
      const labelY = y + offset;
      const box = { left: x - halfWidth, right: x + halfWidth, top: labelY - 11, bottom: labelY + 3 };
      if (!inside(box.left, box.top, 4) || !inside(box.right, box.bottom, 4)) continue;
      if (occupied.some((b) => box.left < b.right && box.right > b.left && box.top < b.bottom && box.bottom > b.top)) continue;
      occupied.push(box);
      ctx.strokeText(name, x, labelY); ctx.fillText(name, x, labelY);
      break;
    }
  }
  ctx.save();
  ctx.translate(carX, carY);
  ctx.rotate(-car.heading);
  ctx.beginPath();
  ctx.moveTo(0, -8); ctx.lineTo(5, 6); ctx.lineTo(0, 4); ctx.lineTo(-5, 6); ctx.closePath();
  ctx.fillStyle = '#d32323';
  ctx.fill();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();

  const tile = world.tileAt(car.x, car.z);
  const source = !tile?.ready ? ['#888', 'Map tile loading'] :
    tile.source === 'cache' ? ['#28a745', 'Loaded from mapdata cache'] :
    downloadedTiles.has(tile.filename) ? ['#f39c12', 'Map tile downloaded'] : ['#d32f2f', 'Loaded from OpenStreetMap'];
  $('mapSource').style.background = source[0];
  $('mapSource').setAttribute('aria-label', source[1]);
  $('mapSource').title = source[1];
  const { lat, lon } = proj.toGeo(car.x, car.z);
  const road = world.nearestRoad(car.x, car.z, 40);
  $('location').textContent = `${road?.name || 'Unknown street'} · ${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

// ---------- main loop ----------
function resize() {
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  if (mapOpen) { resizeMap(); drawMap(); }
}
window.addEventListener('resize', resize);
resize();

const camPos = new THREE.Vector3();
let last = performance.now();
let lastMap = 0;
function frame(now) {
  const frameTime = Math.min(0.25, (now - last) / 1000);
  const dt = Math.min(0.05, frameTime);
  last = now;
  if (mapOpen) {
    if (now - lastMap >= 250) { drawMap(); lastMap = now; }
    requestAnimationFrame(frame);
    return;
  }
  if (pendingSnap) snapToRoad();
  if (arrival) {
    car.y = world.heightAt(car.x, car.z);
    if (pendingSnap && arrival.wait < 3) arrival.wait += frameTime;
    else arrival.elapsed = Math.min(4, arrival.elapsed + frameTime);
  } else {
    simulate(dt);
  }
  world.update(car, car.x, car.z, dt);
  $('downloadTile').disabled = !world.isTileReady(car.x, car.z);
  if (now - lastMap >= 250) { drawMap(); lastMap = now; }

  carMesh.position.set(car.x, car.y, car.z);
  carMesh.rotation.order = 'YXZ';
  carMesh.rotation.set(car.pitch, car.heading, 0);
  for (const w of carMesh.userData.wheels) w.rotation.x -= car.speed * dt / 0.34;
  updateLights(now);

  const fx = -Math.sin(car.heading), fz = -Math.cos(car.heading);
  const dist = 8 + Math.min(Math.abs(car.speed) * 0.12, 8);
  const cx = car.x - fx * dist, cz = car.z - fz * dist;
  const target = new THREE.Vector3(cx, Math.max(car.y + 3.6 + Math.abs(car.speed) * 0.03, world.heightAt(cx, cz) + 1.8), cz);
  const look = new THREE.Vector3(car.x + fx * 6, car.y + 1.4 + Math.sin(car.pitch) * 6, car.z + fz * 6);
  if (arrival) {
    const t = arrival.elapsed / 4;
    const smooth = t * t * (3 - 2 * t);
    camPos.set(car.x - fx * 0.1, car.y + 500, car.z - fz * 0.1).lerp(target, smooth);
    look.lerpVectors(new THREE.Vector3(car.x, car.y + 1.4, car.z), look, smooth);
    if (t === 1) arrival = null;
  } else {
    camPos.lerp(target, Math.min(1, dt * 6));
  }
  camera.position.copy(camPos);
  camera.lookAt(look);
  camera.fov = 65 + Math.min(Math.abs(car.speed) * 0.2, 25);
  camera.updateProjectionMatrix();

  sky.position.copy(camera.position);
  ground.position.set(Math.round(car.x / 8) * 8, car.y - 3, Math.round(car.z / 8) * 8);
  const snap = 4;
  sun.target.position.set(Math.round(car.x / snap) * snap, car.y, Math.round(car.z / snap) * snap);
  sun.position.copy(sun.target.position).addScaledVector(SUN_DIR, 220);

  $('speed').textContent = `${Math.round(Math.abs(car.speed) * 3.6)} km/h`;
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

// ---------- start ----------
const params = new URLSearchParams(location.search);
const qLat = parseFloat(params.get('lat')), qLon = parseFloat(params.get('lon'));
if (Number.isFinite(qLat) && Number.isFinite(qLon) && Math.abs(qLat) <= 90 && Math.abs(qLon) <= 180) {
  goTo({ lat: qLat, lon: qLon, name: `${qLat.toFixed(5)}, ${qLon.toFixed(5)}` });
} else {
  $('place').textContent = DEFAULT.name;
}
requestAnimationFrame(frame);
