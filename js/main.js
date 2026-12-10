import * as THREE from 'three';
import { Projection, geocode } from './geo.js';
import { World, TILE } from './world.js';
import { buildVehicle } from './actors.js';
import { bodies } from './traffic.js';
import { countCachedTiles, exportCachedTilesZip, clearCachedTiles } from './tilecache.js';
import { logEvent } from './log.js';

const $ = (id) => document.getElementById(id);
const COARSE = window.matchMedia('(pointer: coarse)').matches;
const DEFAULT = { lat: 51.34366, lon: 12.38193, name: 'Willy-Brandt-Platz, Leipzig, Germany' }; // near Leipzig Hauptbahnhof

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

// ---------- car ----------
// Same model as the traffic cars, but with its own switchable brake lights and blinkers.
const carMesh = buildVehicle('car', 0xc1121f, { player: true });
scene.add(carMesh);

// ---------- state ----------
let proj = new Projection(DEFAULT.lat, DEFAULT.lon);
const world = new World(scene, proj, (s) => { $('status').textContent = s; });
const car = { x: 0, y: 0, z: 0, heading: 0, speed: 0, steer: 0, pitch: 0, vx: 0, vz: 0, spin: 0, braking: false };
const turn = { left: 0, right: 0, idle: 0 }; // accumulated heading change of the current turn
let pendingSnap = true;
let arrival = { wait: 0, elapsed: 0 };
const stuck = { x: 0, z: 0, time: 0 };
let money = 0;
const lastImpact = new Map();
let contacts = new Set(), frameContacts = new Set();

function changeMoney(amount, kind, reason) {
  money += amount;
  $('money').textContent = `${money.toLocaleString()} €`;
  logEvent(`${amount > 0 ? '+' : '−'}${Math.abs(amount).toLocaleString()} € · ${reason}`, kind);
}

function impact(key, amount, reason) {
  if (frameContacts.has(key)) return;
  frameContacts.add(key);
  if (contacts.has(key)) return;
  const now = performance.now();
  if (now - (lastImpact.get(key) ?? -Infinity) < 1000) return;
  for (const [k, t] of lastImpact) if (now - t >= 1000) lastImpact.delete(k);
  lastImpact.set(key, now);
  changeMoney(-amount, 'err', reason);
}

function placeCar(x, z, heading) {
  car.x = x; car.z = z; car.heading = heading; car.speed = 0; car.steer = 0; car.pitch = 0;
  car.vx = car.vz = car.spin = 0;
  resetStuck();
}

function goTo(place) {
  proj = new Projection(place.lat, place.lon);
  world.reset(proj);
  lastImpact.clear();
  contacts.clear();
  placeCar(0, 0, 0);
  viewTouch.yaw = 0; viewTouch.pitch = 0;
  pendingSnap = true;
  arrival = { wait: 0, elapsed: 0 };
  history.replaceState(null, '', `?lat=${place.lat.toFixed(5)}&lon=${place.lon.toFixed(5)}`);
}

// ---------- input ----------
const keys = new Set();
const dialog = $('dialog');
const input = $('placeInput');
const touch = { pointer: null, x: 0, y: 0, startX: 0, startY: 0 };
const viewTouch = { pointer: null, x: 0, y: 0, yaw: 0, pitch: 0 };
const tiltButton = $('tiltSteering');
const tilt = { enabled: false, neutral: null, steering: 0, acceleration: 0, timer: null };
function resetTilt() { tilt.neutral = null; tilt.steering = 0; tilt.acceleration = 0; }
function stopTilt(message = 'Tilt controls: off') {
  tilt.enabled = false;
  resetTilt();
  clearTimeout(tilt.timer);
  window.removeEventListener('deviceorientation', onTilt);
  tiltButton.textContent = message;
  tiltButton.setAttribute('aria-pressed', 'false');
}
function waitForTilt() {
  clearTimeout(tilt.timer);
  tilt.timer = setTimeout(() => stopTilt('Tilt unavailable'), 3000);
}
function onTilt(e) {
  if (!Number.isFinite(e.beta) || !Number.isFinite(e.gamma) || document.hidden) return;
  const beta = e.beta * Math.PI / 180, gamma = e.gamma * Math.PI / 180;
  const angle = (screen.orientation?.angle ?? window.orientation ?? 0) * Math.PI / 180;
  const horizontal = Math.sin(gamma) * Math.cos(beta) * Math.cos(angle) + Math.sin(beta) * Math.sin(angle);
  const degrees = Math.asin(Math.max(-1, Math.min(1, horizontal))) * 180 / Math.PI;
  const vertical = Math.sin(beta) * Math.cos(angle) - Math.sin(gamma) * Math.cos(beta) * Math.sin(angle);
  const acceleration = - Math.atan2(vertical, Math.cos(beta) * Math.cos(gamma)) * 180 / Math.PI;
  if (tilt.neutral === null) tilt.neutral = { steering: degrees, acceleration };
  const steeringDelta = degrees - tilt.neutral.steering;
  const accelerationDelta = acceleration - tilt.neutral.acceleration;
  tilt.steering = Math.abs(steeringDelta) < 3 ? 0 : THREE.MathUtils.clamp(steeringDelta / 30, -1, 1);
  tilt.acceleration = Math.abs(accelerationDelta) < 3 ? 0 : THREE.MathUtils.clamp(accelerationDelta / 30, -1, 1);
  tiltButton.textContent = 'Tilt controls: on';
  waitForTilt();
}
tiltButton.addEventListener('click', async () => {
  if (tilt.enabled) { stopTilt(); return; }
  if (!window.isSecureContext || !window.DeviceOrientationEvent) { stopTilt('Tilt unavailable'); return; }
  tiltButton.disabled = true;
  try {
    if (typeof DeviceOrientationEvent.requestPermission === 'function' &&
        await DeviceOrientationEvent.requestPermission() !== 'granted') {
      stopTilt('Tilt permission denied');
      return;
    }
    resetTilt();
    tilt.enabled = true;
    tiltButton.textContent = 'Hold phone steady…';
    tiltButton.setAttribute('aria-pressed', 'true');
    window.addEventListener('deviceorientation', onTilt);
    waitForTilt();
  } catch {
    stopTilt('Tilt unavailable');
  } finally {
    tiltButton.disabled = false;
  }
});
window.addEventListener('orientationchange', resetTilt);
document.addEventListener('visibilitychange', () => {
  resetTilt();
  clearTimeout(tilt.timer);
  if (!document.hidden && tilt.enabled) waitForTilt();
});
function clearTouch() {
  touch.pointer = null; touch.x = 0; touch.y = 0;
  viewTouch.pointer = null;
  $('touchStick').style.transform = '';
  $('touch').classList.remove('visible');
}
window.addEventListener('keydown', (e) => {
  if (!dialog.classList.contains('hidden')) { if (e.key === 'Escape') closeDialog(); return; }
  if (e.code === 'KeyM' || (e.key === 'Escape' && mapOpen)) { e.preventDefault(); if (!e.repeat) toggleMap(); return; }
  if (mapOpen) return;
  if (e.code === 'KeyP') { e.preventDefault(); openDialog(); return; }
  if (e.code === 'KeyR') { pendingSnap = true; car.speed = car.vx = car.vz = car.spin = 0; return; }
  keys.add(e.code);
  if (e.code === 'Space') e.preventDefault();
});
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => { keys.clear(); clearTouch(); resetTilt(); });

function openDialog() { keys.clear(); clearTouch(); dialog.classList.remove('hidden'); input.value = ''; $('results').innerHTML = ''; $('dialogMsg').textContent = ''; input.focus(); }
function closeDialog() { dialog.classList.add('hidden'); }
$('changePlace').addEventListener('click', openDialog);
async function updateExportButton() {
  try {
    const n = await countCachedTiles();
    $('exportCache').textContent = `🗜 Export browser cache (${n})`;
    $('exportCache').disabled = n === 0;
    $('clearCache').disabled = n === 0;
  } catch {
    $('exportCache').textContent = '🗜 Browser cache unavailable';
    $('exportCache').disabled = true;
    $('clearCache').disabled = true;
  }
}
$('clearCache').addEventListener('click', async () => {
  if (!confirm('Delete all map tiles stored in the browser cache?')) return;
  $('clearCache').disabled = true;
  try {
    await clearCachedTiles();
  } catch (e) {
    console.warn('clear cache failed', e);
  } finally {
    updateExportButton();
  }
});
updateExportButton();
setInterval(updateExportButton, 5000);
$('exportCache').addEventListener('click', async () => {
  const btn = $('exportCache');
  btn.disabled = true;
  btn.textContent = '🗜 Packing…';
  try {
    const { blob } = await exportCachedTilesZip();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'mapdata.zip';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    console.warn('export failed', e);
  } finally {
    updateExportButton();
  }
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

// ---------- touch controls ----------
// Touches on the left half of the screen spawn a joystick centred at the touch
// position; touches on the right half (and mouse drags anywhere) rotate the view.
const touchPad = $('touch');
function releaseJoystick() {
  touch.pointer = null; touch.x = 0; touch.y = 0;
  $('touchStick').style.transform = '';
  touchPad.classList.remove('visible');
}
canvas.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (e.pointerType === 'touch' && e.clientX < window.innerWidth / 2) {
    if (touch.pointer !== null) return;
    e.preventDefault();
    touch.pointer = e.pointerId; touch.startX = e.clientX; touch.startY = e.clientY;
    touchPad.style.left = `${e.clientX}px`; touchPad.style.top = `${e.clientY}px`;
    touchPad.classList.add('visible');
    canvas.setPointerCapture(e.pointerId);
    return;
  }
  if (viewTouch.pointer !== null) return;
  e.preventDefault();
  viewTouch.pointer = e.pointerId; viewTouch.x = e.clientX; viewTouch.y = e.clientY;
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (e.pointerId === touch.pointer) {
    const radius = touchPad.clientWidth / 2;
    const dx = (e.clientX - touch.startX) / radius, dy = (e.clientY - touch.startY) / radius;
    const scale = Math.max(1, Math.hypot(dx, dy));
    touch.x = dx / scale; touch.y = dy / scale;
    $('touchStick').style.transform = `translate(${touch.x * radius}px, ${touch.y * radius}px)`;
    return;
  }
  if (e.pointerId !== viewTouch.pointer) return;
  viewTouch.yaw = THREE.MathUtils.euclideanModulo(viewTouch.yaw - (e.clientX - viewTouch.x) * 0.008 + Math.PI, 2 * Math.PI) - Math.PI;
  viewTouch.pitch = THREE.MathUtils.clamp(viewTouch.pitch + (e.clientY - viewTouch.y) * 0.008, -0.7, 1.1);
  viewTouch.x = e.clientX; viewTouch.y = e.clientY;
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  canvas.addEventListener(event, (e) => {
    if (e.pointerId === touch.pointer) releaseJoystick();
    if (e.pointerId === viewTouch.pointer) viewTouch.pointer = null;
  });
}
touchPad.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- simulation ----------
const WHEELBASE = 2.6;
function resetStuck() {
  stuck.x = car.x; stuck.z = car.z; stuck.time = 0;
}

function recoverStuck(throttle) {
  const fx = -Math.sin(car.heading), fz = -Math.cos(car.heading);
  const back = -Math.sign(throttle);
  const directions = [[fx * back, fz * back], [-fz, fx], [fz, -fx], [-fx * back, -fz * back]];
  for (const distance of [5, 10, 15, 25, 50]) {
    for (const [dx, dz] of directions) {
      const x = car.x + dx * distance, z = car.z + dz * distance;
      if (!world.isTileReady(x, z) ||
          world.hitsBuilding(x, z) || world.hitsBuilding(x + fx * 2.1, z + fz * 2.1) ||
          world.hitsBuilding(x - fx * 2.1, z - fz * 2.1) ||
          world.hitsObstacle(x, z, car.heading, 1) || world.hitsObstacle(x, z, car.heading, -1) ||
          world.traffic.cars.some((other) => bodies(other).some((o) => Math.hypot(o.x - x, o.z - z) < o.hl + 2.3))) continue;
      car.x = x; car.z = z;
      car.speed = car.vx = car.vz = car.spin = car.steer = 0;
      resetStuck();
      return;
    }
  }
}

function simulate(dt) {
  frameContacts = new Set();
  const turbo = keys.has('ShiftLeft') || keys.has('ShiftRight');
  const fwd = keys.has('KeyW') || keys.has('ArrowUp');
  const back = keys.has('KeyS') || keys.has('ArrowDown');
  const left = keys.has('KeyA') || keys.has('ArrowLeft');
  const right = keys.has('KeyD') || keys.has('ArrowRight');
  const touchThrottle = Math.abs(touch.y) > 0.1 ? touch.y : 0;
  const manualThrottle = (fwd ? 1 : back ? -1 : 0) - touchThrottle;
  const tiltThrottle = tilt.enabled && dialog.classList.contains('hidden') && !fwd && !back && !touchThrottle
    ? tilt.acceleration : 0;
  const throttle = THREE.MathUtils.clamp(manualThrottle || tiltThrottle, -1, 1);
  const steering = THREE.MathUtils.clamp((left ? 1 : 0) - (right ? 1 : 0) - (tilt.enabled ? (dialog.classList.contains('hidden') ? tilt.steering : 0) : Math.abs(touch.x) > 0.1 ? touch.x * 0.5 : 0), -1, 1);
  const maxSpeed = turbo ? 110 : 28;
  const accel = turbo ? 70 : 12;
  const traction = world.isOnRoad(car.x, car.z) ? 1 : 0.4;

  if (throttle > 0) car.speed += (car.speed < 0 ? 30 : accel * traction) * throttle * dt;
  else if (throttle < 0) car.speed += (car.speed > 0 ? 25 : 8 * traction) * throttle * dt;
  else car.speed -= Math.sign(car.speed) * Math.min(Math.abs(car.speed), (2 + Math.abs(car.speed) * 0.05) * dt);
  if (keys.has('Space')) car.speed -= Math.sign(car.speed) * Math.min(Math.abs(car.speed), 30 * dt);
  car.braking = keys.has('Space') || (throttle < -0.1 && car.speed > 0.3) || (throttle > 0.1 && car.speed < -0.3);
  car.speed = Math.max(-8, car.speed);
  if (car.speed > maxSpeed) car.speed = Math.max(maxSpeed, car.speed - 40 * dt);

  const maxSteer = 0.6 / (1 + Math.abs(car.speed) / 10);
  const target = steering * maxSteer;
  car.steer += (target - car.steer) * Math.min(1, dt * 8);

  const turnRate = car.speed * Math.tan(car.steer) / WHEELBASE;
  car.heading += (turnRate + car.spin) * dt;
  car.spin -= Math.sign(car.spin) * Math.min(Math.abs(car.spin), 3 * dt);
  trackTurn(turnRate * dt, dt);
  const fx = -Math.sin(car.heading), fz = -Math.cos(car.heading);
  const nx = car.x + fx * car.speed * dt, nz = car.z + fz * car.speed * dt;
  const frontHit = world.hitsBuilding(nx + fx * 2.1, nz + fz * 2.1);
  const rearHit = world.hitsBuilding(nx - fx * 2.1, nz - fz * 2.1);
  const obstacle = world.hitsObstacle(nx, nz, car.heading, Math.sign(car.speed));
  // trees and pedestrians stop the car just like houses
  if (frontHit || rearHit || obstacle) {
    if (frontHit) impact(frontHit, 500, 'House');
    if (rearHit) impact(rearHit, 500, 'House');
    if (obstacle?.kind === 'tree') impact(obstacle.object, 500, 'Tree');
    if (obstacle?.kind === 'pedestrian') impact(obstacle.object, 5000, 'Pedestrian');
    car.speed *= -0.25;
  }
  else { car.x = nx; car.z = nz; }
  // sliding after hitting another vehicle
  const slide = Math.hypot(car.vx, car.vz);
  if (slide > 0) {
    const sx = car.x + car.vx * dt, sz = car.z + car.vz * dt;
    const slideHit = world.hitsBuilding(sx, sz);
    if (slideHit) { impact(slideHit, 500, 'House'); car.vx = car.vz = 0; }
    else { car.x = sx; car.z = sz; }
    const k = Math.max(0, slide - 7 * dt) / slide;
    car.vx *= k; car.vz *= k;
  }
  world.collideTraffic(car, (other) => impact(other, 1000, 'Car'));
  contacts = frameContacts;
  if (Math.abs(throttle) <= 0.1 || keys.has('Space') || Math.hypot(car.x - stuck.x, car.z - stuck.z) >= 1) resetStuck();
  else if ((stuck.time += dt) >= 1) { recoverStuck(throttle); stuck.time = 0; }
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
  resetStuck();
}

// ---------- minimap ----------
const map = $('map');
const mapContext = map.getContext('2d');
let mapOpen = false;
let mapCenter = { x: 0, z: 0 };
let mapScale = 220 / 400;
let mapDrag = null;
let fullMapTiles = null;
let fullMapNames = null;

function resizeMap() {
  map.width = mapOpen ? window.innerWidth : 220;
  map.height = mapOpen ? window.innerHeight : 220;
}

function toggleMap() {
  mapOpen = !mapOpen;
  keys.clear();
  clearTouch();
  mapDrag = null;
  mapPointers.clear();
  if (mapOpen) {
    mapCenter = { x: car.x, z: car.z };
    mapScale = 220 / 400;
    fullMapTiles = new Map(world.mapTiles);
    fullMapNames = new Map(world.mapTileNames);
  } else fullMapTiles = fullMapNames = null;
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
// Pointer handling: mouse drag pans the full map; on touch, one finger pans,
// two fingers pinch-zoom, and a double tap opens (minimap) or closes (full map).
const mapPointers = new Map();
let mapTap = null;      // the touch currently down, if it may still be a tap
let lastMapTap = null;  // the last completed tap, for double-tap detection
function mapGesture() {
  const points = [...mapPointers.values()];
  if (points.length === 1) return { x: points[0].x, y: points[0].y, dist: 0 };
  const [a, b] = points;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, dist: Math.hypot(a.x - b.x, a.y - b.y) };
}
map.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (e.pointerType === 'touch') {
    e.preventDefault();
    if (lastMapTap && mapPointers.size === 0 && e.timeStamp - lastMapTap.time < 350 &&
        Math.hypot(e.clientX - lastMapTap.x, e.clientY - lastMapTap.y) < 40) {
      lastMapTap = mapTap = null;
      toggleMap();
      return;
    }
    mapTap = mapPointers.size === 0 ? { id: e.pointerId, x: e.clientX, y: e.clientY, time: e.timeStamp } : null;
  }
  if (!mapOpen || mapPointers.size >= 2) return;
  mapPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  mapDrag = mapGesture();
  map.setPointerCapture(e.pointerId);
});
map.addEventListener('pointermove', (e) => {
  if (mapTap && mapTap.id === e.pointerId && Math.hypot(e.clientX - mapTap.x, e.clientY - mapTap.y) > 12) mapTap = null;
  if (!mapOpen || !mapPointers.has(e.pointerId)) return;
  mapPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const g = mapGesture();
  const rect = map.getBoundingClientRect();
  const cx = rect.left + map.width / 2, cy = rect.top + map.height / 2;
  const scale = mapDrag.dist > 0 && g.dist > 0
    ? Math.max(0.05, Math.min(4, mapScale * g.dist / mapDrag.dist)) : mapScale;
  // keep the world point under the previous gesture centre under the new one
  mapCenter.x += (mapDrag.x - cx) / mapScale - (g.x - cx) / scale;
  mapCenter.z += (mapDrag.y - cy) / mapScale - (g.y - cy) / scale;
  mapScale = scale;
  mapDrag = g;
  drawMap();
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  map.addEventListener(event, (e) => {
    if (event === 'pointerup' && mapTap && mapTap.id === e.pointerId && e.timeStamp - mapTap.time < 300)
      lastMapTap = { x: e.clientX, y: e.clientY, time: e.timeStamp };
    if (mapTap && mapTap.id === e.pointerId) mapTap = null;
    if (!mapPointers.delete(e.pointerId)) return;
    mapDrag = mapPointers.size ? mapGesture() : null;
  });
}

// full map only: outline each loaded tile and label it with its mapdata filename
function drawTileFrames(ctx, screen, scale) {
  const size = TILE * scale;
  ctx.save();
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(60, 60, 60, .6)';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `${Math.max(9, Math.min(16, size / 14))}px ui-monospace, Consolas, monospace`;
  for (const [key, filename] of fullMapNames) {
    const [i, j] = key.split(',').map(Number);
    const [x, y] = screen([i * TILE, j * TILE]);
    ctx.strokeRect(x, y, size, size);
    if (size < 80) continue;
    const name = filename.replace(/^mapdata\//, '').replace(/\.json$/, '');
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255, 255, 255, .85)';
    ctx.strokeText(name, x + size / 2, y + size / 2);
    ctx.fillStyle = '#333';
    ctx.fillText(name, x + size / 2, y + size / 2);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(60, 60, 60, .6)';
  }
  ctx.restore();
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
  for (const { pts, tags, routes } of features.values()) {
    if (tags.highway || tags.railway || routes?.length) continue;
    drawPath(pts);
    ctx.fillStyle = tags.building ? '#c6bdb0' : tags.waterway || tags.natural === 'water' ? '#9ecbe0' : '#c4dcb8';
    if (tags.waterway) { ctx.strokeStyle = ctx.fillStyle; ctx.lineWidth = 3; ctx.stroke(); }
    else { ctx.closePath(); ctx.fill(); }
  }
  const labels = new Map();
  const styles = {
    other: { color: '#8b9287', width: 1.5, dash: [2, 3] },
    car: { color: '#454a4e', width: 3, dash: [] },
    pedestrian: { color: '#a05424', width: 1.8, dash: [3, 3] },
    tram: { color: '#f0c72f', width: 2.5, dash: [6, 2] },
  };
  for (const type of ['other', 'car', 'pedestrian', 'tram']) {
    const style = styles[type];
    ctx.strokeStyle = style.color;
    ctx.lineWidth = style.width;
    ctx.setLineDash(style.dash);
    for (const { pts, tags, routes = [] } of features.values()) {
      if (type === 'other' ? !tags.highway || routes.length : !routes.includes(type)) continue;
      drawPath(pts);
      if (type === 'tram') {
        ctx.strokeStyle = '#777';
        ctx.lineWidth = 4;
        ctx.stroke();
        ctx.strokeStyle = style.color;
        ctx.lineWidth = style.width;
      }
      ctx.stroke();
    }
  }
  ctx.setLineDash([]);
  for (const { pts, tags } of features.values()) {
    if (!tags.highway) continue;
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
  if (mapOpen) drawTileFrames(ctx, screen, scale);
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
    tile.source === 'browser' ? ['#2d7ff9', 'Loaded from browser cache'] :
    ['#d32f2f', 'Loaded from OpenStreetMap'];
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
let playTime = 0;
let helpHidden = false;
let fpsFrames = 0, fpsSince = 0;
function frame(now) {
  const frameTime = Math.min(0.25, (now - last) / 1000);
  const dt = Math.min(0.05, frameTime);
  last = now;
  fpsFrames++;
  if (now - fpsSince >= 500) {
    if (fpsSince) $('fps').textContent = `${Math.round(fpsFrames * 1000 / (now - fpsSince))} FPS`;
    fpsFrames = 0; fpsSince = now;
  }
  if (mapOpen) {
    if (now - lastMap >= 250) { drawMap(); lastMap = now; }
    requestAnimationFrame(frame);
    return;
  }
  if (pendingSnap) snapToRoad();
  const previous = { x: car.x, z: car.z };
  if (arrival) {
    car.y = world.heightAt(car.x, car.z);
    if (pendingSnap && arrival.wait < 3) arrival.wait += frameTime;
    else arrival.elapsed = Math.min(4, arrival.elapsed + frameTime);
  } else {
    simulate(dt);
    playTime += frameTime;
    if (!helpHidden && playTime >= 60) {
      helpHidden = true;
      $('help').classList.add('faded');
    }
  }
  world.update(car, car.x, car.z, dt);
  for (const value of world.traffic.updateCoins(dt, car, previous, (x, z) => world.heightAt(x, z))) {
    changeMoney(value, value === 500 ? 'silver' : 'gold', 'Coin');
  }
  if (now - lastMap >= 250) { drawMap(); lastMap = now; }

  carMesh.position.set(car.x, car.y, car.z);
  carMesh.rotation.order = 'YXZ';
  carMesh.rotation.set(car.pitch, car.heading, 0);
  for (const w of carMesh.userData.wheels) w.rotation.x -= car.speed * dt / 0.34;
  updateLights(now);

  const fx = -Math.sin(car.heading), fz = -Math.cos(car.heading);
  const dist = 8 + Math.min(Math.abs(car.speed) * 0.12, 8);
  if (!arrival && viewTouch.pointer === null && (Math.abs(touch.x) > 0.1 || Math.abs(touch.y) > 0.1 ||
      keys.has('KeyW') || keys.has('KeyS') || keys.has('KeyA') || keys.has('KeyD') ||
      keys.has('ArrowUp') || keys.has('ArrowDown') || keys.has('ArrowLeft') || keys.has('ArrowRight'))) {
    const blend = Math.min(1, dt * 3);
    viewTouch.yaw *= 1 - blend;
    viewTouch.pitch *= 1 - blend;
  }
  const angle = car.heading + viewTouch.yaw;
  const cx = car.x + Math.sin(angle) * dist * Math.cos(viewTouch.pitch);
  const cz = car.z + Math.cos(angle) * dist * Math.cos(viewTouch.pitch);
  const target = new THREE.Vector3(cx, Math.max(car.y + 3.6 + Math.abs(car.speed) * 0.03 + dist * Math.sin(viewTouch.pitch), world.heightAt(cx, cz) + 1.8), cz);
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
}
requestAnimationFrame(frame);
