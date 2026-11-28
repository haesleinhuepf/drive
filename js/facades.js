// Procedural facade textures for building walls.
import * as THREE from 'three';

// Deterministic pseudo random numbers (mulberry32), so textures look the same on every visit.
function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function noise(g, rand, n, alpha, size = 2) {
  for (let i = 0; i < n; i++) {
    g.fillStyle = `rgba(0,0,0,${rand() * alpha})`;
    g.fillRect(rand() * 128, rand() * 128, size, size);
  }
}

function glassGradient(g, y0, y1, top = '#9fb7cc', bottom = '#3d5163') {
  const grad = g.createLinearGradient(0, y0, 0, y1);
  grad.addColorStop(0, top);
  grad.addColorStop(1, bottom);
  return grad;
}

function plaster(g, rand, color, n = 800, alpha = 0.05) {
  g.fillStyle = color; g.fillRect(0, 0, 128, 128);
  noise(g, rand, n, alpha);
}

// Rectangular window with frame, optional centre mullion and transom (offset from the top).
function win(g, x, y, w, h, { frame = '#e9e6df', fw = 5, top, bottom, mullion = true, transom = null, bar = 4 } = {}) {
  if (frame) { g.fillStyle = frame; g.fillRect(x - fw, y - fw, w + 2 * fw, h + 2 * fw); }
  g.fillStyle = glassGradient(g, y, y + h, top, bottom); g.fillRect(x, y, w, h);
  g.fillStyle = frame || '#e9e6df';
  if (mullion) g.fillRect(x + w / 2 - bar / 2, y, bar, h);
  if (transom != null) g.fillRect(x, y + transom, w, 3);
}

// Window with a round (or pointed) top.
function archPath(g, cx, y, w, h, pointed) {
  const r = w / 2;
  g.beginPath();
  g.moveTo(cx - r, y + h);
  if (pointed) {
    g.lineTo(cx - r, y + r);
    g.quadraticCurveTo(cx - r, y, cx, y - r * 0.6);
    g.quadraticCurveTo(cx + r, y, cx + r, y + r);
  } else {
    g.lineTo(cx - r, y + r);
    g.arc(cx, y + r, r, Math.PI, 0);
  }
  g.lineTo(cx + r, y + h);
  g.closePath();
}
function archWin(g, cx, y, w, h, { frame = '#ece5d8', fw = 5, top = '#8ea4b6', bottom = '#2f3e4c', pointed = false, bar = 3 } = {}) {
  g.fillStyle = frame; archPath(g, cx, y - fw, w + 2 * fw, h + 2 * fw, pointed); g.fill();
  g.fillStyle = glassGradient(g, y, y + h, top, bottom); archPath(g, cx, y, w, h, pointed); g.fill();
  g.fillStyle = frame; g.fillRect(cx - bar / 2, y + w / 2, bar, h - w / 2);
}

// Bricks or stone blocks in running bond; color(v) returns a CSS colour for v in [0, 1).
function masonry(g, rand, mortar, color, bw = 16, bh = 8, gap = 1) {
  g.fillStyle = mortar; g.fillRect(0, 0, 128, 128);
  for (let row = 0; row < 128 / bh; row++) {
    const off = row % 2 ? bw / 2 : 0;
    for (let col = -1; col <= 128 / bw; col++) {
      g.fillStyle = color(rand());
      g.fillRect(col * bw + off + gap, row * bh + gap, bw - 2 * gap, bh - 2 * gap);
    }
  }
}

function sill(g, x, y, w, color = '#c9c4ba', h = 5) {
  g.fillStyle = color; g.fillRect(x, y, w, h);
}

// Each texture covers one bay of 4 m width and one storey of 3.2 m height and tiles in both directions.
// tint: multiply with the building colour (otherwise a near-white tint is used);
// far: colour of the untextured walls in distant tiles.
export const FACADES = {
  classic: {
    tint: true, far: 0xe6e2da,
    draw(g, rand) {
      g.fillStyle = '#f2efe9'; g.fillRect(0, 0, 128, 128);
      noise(g, rand, 600, 0.04);
      g.fillStyle = '#ddd8cf'; g.fillRect(0, 118, 128, 10); // floor slab
      g.fillStyle = '#e9e6df'; g.fillRect(26, 22, 76, 84); // frame
      g.fillStyle = glassGradient(g, 28, 100); g.fillRect(32, 28, 64, 72);
      g.fillStyle = '#e9e6df'; g.fillRect(62, 28, 4, 72); g.fillRect(32, 62, 64, 4);
      g.fillStyle = '#c9c4ba'; g.fillRect(24, 106, 80, 5); // sill
    },
  },
  oldTown: { // ornamented 19th century town house: tall windows with lintel, pilasters, cornice band
    tint: true, far: 0xe4ddd0,
    draw(g, rand) {
      g.fillStyle = '#f4eee4'; g.fillRect(0, 0, 128, 128);
      noise(g, rand, 900, 0.05);
      g.fillStyle = '#e0d7c8'; g.fillRect(0, 112, 128, 16); // cornice band
      g.fillStyle = '#cfc5b4'; g.fillRect(0, 112, 128, 3);
      g.fillStyle = '#e6ddcf'; g.fillRect(34, 2, 60, 18); // lintel
      g.fillStyle = '#d4c9b7'; g.fillRect(30, 2, 68, 4); g.fillRect(40, 10, 48, 3);
      g.fillStyle = '#ece5d8'; g.fillRect(38, 18, 52, 86); // window surround
      g.fillStyle = glassGradient(g, 22, 100, '#8ea4b6', '#2f3e4c'); g.fillRect(43, 22, 42, 78);
      g.fillStyle = '#f6f2ea'; g.fillRect(62, 22, 4, 78); g.fillRect(43, 44, 42, 3); // casement & transom
      g.fillStyle = '#c8bda9'; g.fillRect(34, 102, 60, 6); // sill
      g.fillStyle = '#d9cfbf'; g.fillRect(0, 0, 6, 112); g.fillRect(122, 0, 6, 112); // pilasters
    },
  },
  glass: { // office curtain wall
    tint: false, glossy: true, far: 0x6f8496,
    draw(g, rand) {
      g.fillStyle = glassGradient(g, 0, 100, '#a9c0d2', '#34495c'); g.fillRect(0, 0, 128, 100);
      for (let i = 0; i < 40; i++) { // reflections
        g.fillStyle = `rgba(255,255,255,${rand() * 0.08})`;
        g.fillRect(rand() * 128, 0, 6 + rand() * 18, 100);
      }
      g.fillStyle = '#4a5560'; g.fillRect(0, 100, 128, 28); // spandrel panel
      g.fillStyle = '#b8c0c6'; // mullions
      g.fillRect(0, 0, 4, 128); g.fillRect(124, 0, 4, 128); g.fillRect(62, 0, 4, 100);
      g.fillRect(0, 98, 128, 4); g.fillRect(0, 126, 128, 2);
    },
  },
  panel: { // prefabricated concrete slab building
    tint: true, far: 0xd6d4cf,
    draw(g, rand) {
      g.fillStyle = '#e4e2dd'; g.fillRect(0, 0, 128, 128);
      noise(g, rand, 1500, 0.05, 1);
      g.fillStyle = '#b5b2ab'; g.fillRect(0, 0, 128, 2); g.fillRect(0, 0, 2, 128); // panel joints
      g.fillStyle = '#d2cfc8'; g.fillRect(12, 34, 104, 60); // window opening
      g.fillStyle = glassGradient(g, 38, 90); g.fillRect(16, 38, 96, 52);
      g.fillStyle = '#f0eee9'; g.fillRect(46, 38, 4, 52); g.fillRect(80, 38, 4, 52);
      g.fillStyle = '#a9a59d'; g.fillRect(10, 94, 108, 4);
    },
  },
  brick: { // red brick with white framed windows
    tint: false, far: 0x9a5444,
    draw(g, rand) {
      g.fillStyle = '#c9c0b4'; g.fillRect(0, 0, 128, 128); // mortar
      for (let row = 0; row < 16; row++) {
        const off = row % 2 ? 8 : 0;
        for (let col = -1; col < 9; col++) {
          const v = rand();
          g.fillStyle = `rgb(${150 + v * 40},${70 + v * 22},${52 + v * 16})`;
          g.fillRect(col * 16 + off + 1, row * 8 + 1, 14, 6);
        }
      }
      g.fillStyle = '#f1eee8'; g.fillRect(30, 22, 68, 82); // frame
      g.fillStyle = glassGradient(g, 26, 100, '#93aabd', '#34414e'); g.fillRect(35, 27, 58, 72);
      g.fillStyle = '#f1eee8'; g.fillRect(62, 27, 4, 72); g.fillRect(35, 50, 58, 3);
      g.fillStyle = '#7c3c30'; g.fillRect(28, 14, 72, 8); // brick lintel
      g.fillStyle = '#d8d2c8'; g.fillRect(28, 104, 72, 5);
    },
  },
  industrial: { // corrugated metal cladding with ribbon window
    tint: true, far: 0xc8cacb,
    draw(g, rand) {
      for (let x = 0; x < 128; x += 8) {
        g.fillStyle = '#d9dcdd'; g.fillRect(x, 0, 4, 128);
        g.fillStyle = '#bfc3c5'; g.fillRect(x + 4, 0, 4, 128);
      }
      noise(g, rand, 300, 0.05);
      g.fillStyle = '#8f9496'; g.fillRect(0, 14, 128, 30); // ribbon window frame
      g.fillStyle = glassGradient(g, 17, 41, '#a6bccb', '#4b5e6d'); g.fillRect(0, 17, 128, 24);
      g.fillStyle = '#8f9496'; g.fillRect(0, 17, 3, 24); g.fillRect(63, 17, 3, 24);
    },
  },
  timber: { // half-timbered house with shutters
    tint: true, far: 0xe9e3d6,
    draw(g, rand) {
      g.fillStyle = '#f5f0e6'; g.fillRect(0, 0, 128, 128);
      noise(g, rand, 700, 0.04);
      g.fillStyle = '#5b4232';
      g.fillRect(0, 0, 8, 128); g.fillRect(0, 0, 128, 7); g.fillRect(0, 118, 128, 10);
      g.beginPath(); g.moveTo(8, 118); g.lineTo(30, 96); g.lineTo(36, 102); g.lineTo(14, 124); g.fill(); // brace
      g.fillStyle = '#4a3529'; g.fillRect(44, 28, 48, 66); // window frame
      g.fillStyle = glassGradient(g, 32, 90); g.fillRect(48, 32, 40, 58);
      g.fillStyle = '#f5f0e6'; g.fillRect(66, 32, 4, 58); g.fillRect(48, 58, 40, 3);
      g.fillStyle = '#6a7d58'; g.fillRect(34, 28, 10, 66); g.fillRect(92, 28, 10, 66); // shutters
    },
  },
  mediterranean: { // warm plaster, arched window with louvred shutters
    tint: true, far: 0xeadfcc,
    draw(g, rand) {
      plaster(g, rand, '#f3e6cf', 1200, 0.06);
      archWin(g, 64, 26, 36, 72, { frame: '#efe7d8' });
      g.fillStyle = '#3f6e5a'; g.fillRect(20, 30, 20, 72); g.fillRect(88, 30, 20, 72);
      g.fillStyle = '#2f5545';
      for (let y = 34; y < 100; y += 6) { g.fillRect(22, y, 16, 2); g.fillRect(90, y, 16, 2); }
      sill(g, 40, 102, 48, '#d9cbb1');
    },
  },
  artNouveau: { // ornamented arch window with keystone and frieze
    tint: true, far: 0xe8e0d0,
    draw(g, rand) {
      plaster(g, rand, '#f1e9dc');
      g.fillStyle = '#ddd2bf'; g.fillRect(0, 0, 128, 10);
      for (let x = 8; x < 128; x += 16) { g.beginPath(); g.arc(x, 5, 3, 0, Math.PI * 2); g.fillStyle = '#c9bca6'; g.fill(); }
      archWin(g, 64, 20, 48, 80, { frame: '#e6dccb', fw: 6 });
      g.fillStyle = '#d2c5ae'; g.fillRect(58, 10, 12, 12); // keystone
      g.fillStyle = '#e6dccb'; g.fillRect(40, 62, 48, 3);
      sill(g, 34, 104, 60, '#cbbfa9', 6);
      g.fillStyle = '#e2d8c6'; g.fillRect(0, 118, 128, 10);
    },
  },
  bauhaus: { // white modernist wall with continuous ribbon window
    tint: false, far: 0xeeeeec,
    draw(g, rand) {
      plaster(g, rand, '#f7f7f5', 400, 0.03);
      g.fillStyle = '#2b2f33'; g.fillRect(0, 38, 128, 52);
      g.fillStyle = glassGradient(g, 41, 87, '#a7bccc', '#46596a'); g.fillRect(0, 41, 128, 46);
      g.fillStyle = '#2b2f33'; for (let x = 0; x < 128; x += 32) g.fillRect(x, 41, 3, 46);
      g.fillRect(0, 62, 128, 2);
      sill(g, 0, 90, 128, '#1f2225', 3);
    },
  },
  balcony: { // residential block with balcony slab and railing on every storey
    tint: true, far: 0xd8d4cc,
    draw(g, rand) {
      plaster(g, rand, '#e6e3dc', 1000, 0.04);
      win(g, 28, 18, 72, 80, { frame: '#d4d0c8', fw: 4, transom: 20 });
      g.fillStyle = '#b9b5ad'; g.fillRect(6, 98, 116, 9); // slab
      g.fillStyle = '#8c8a86'; g.fillRect(6, 74, 116, 3); // hand rail
      for (let x = 8; x < 122; x += 7) g.fillRect(x, 77, 2, 21);
      g.fillStyle = '#9d9a94'; g.fillRect(6, 107, 116, 2);
    },
  },
  loggia: { // recessed loggia with solid parapet
    tint: true, far: 0xcfcac2,
    draw(g, rand) {
      plaster(g, rand, '#e8e4dc', 900, 0.04);
      g.fillStyle = '#5d5a55'; g.fillRect(10, 6, 108, 100); // recess shadow
      win(g, 30, 16, 68, 80, { frame: '#d9d5cd', fw: 3, top: '#8aa0b3', bottom: '#2e3c49' });
      g.fillStyle = '#dcd7ce'; g.fillRect(10, 70, 108, 36); // parapet
      g.fillStyle = '#c4beb3'; g.fillRect(10, 70, 108, 3); g.fillRect(10, 104, 108, 2);
    },
  },
  sandstone: { // ashlar sandstone with arched window
    tint: false, far: 0xd9c49a,
    draw(g, rand) {
      masonry(g, rand, '#b9a27a', (v) => `rgb(${212 + v * 22},${188 + v * 20},${140 + v * 18})`, 32, 16, 1);
      archWin(g, 64, 24, 44, 76, { frame: '#e2cfa8', fw: 6, top: '#8d9faa', bottom: '#2f3a40' });
      sill(g, 36, 104, 56, '#c4ad83', 7);
    },
  },
  gothic: { // grey stone with tall pointed-arch window and tracery
    tint: false, far: 0xa9a49b,
    draw(g, rand) {
      masonry(g, rand, '#8f8a82', (v) => `rgb(${160 + v * 30},${155 + v * 28},${145 + v * 26})`, 24, 12, 1);
      archWin(g, 64, 30, 40, 82, { frame: '#bdb7ad', fw: 6, top: '#6f7f98', bottom: '#2b3040', pointed: true, bar: 3 });
      g.fillStyle = '#bdb7ad'; g.fillRect(44, 64, 40, 2); g.fillRect(44, 88, 40, 2);
      sill(g, 38, 112, 52, '#a39d93', 5);
    },
  },
  clinker: { // dark clinker brick with tall white window and soldier course
    tint: false, far: 0x6e4630,
    draw(g, rand) {
      masonry(g, rand, '#5a4a40', (v) => `rgb(${95 + v * 40},${55 + v * 22},${36 + v * 14})`);
      g.fillStyle = '#5a3424'; g.fillRect(36, 10, 56, 10);
      g.fillStyle = '#3e2418'; for (let x = 36; x < 92; x += 4) g.fillRect(x, 10, 1, 10);
      win(g, 44, 24, 40, 78, { frame: '#f1eee8', fw: 3, transom: 22, bar: 3 });
      sill(g, 38, 106, 52, '#4a2f22', 5);
    },
  },
  yellowBrick: { // yellow brick with red brick band
    tint: false, far: 0xd8c48a,
    draw(g, rand) {
      masonry(g, rand, '#cfc6b2', (v) => `rgb(${214 + v * 24},${190 + v * 22},${120 + v * 24})`);
      g.fillStyle = '#9b4a38'; g.fillRect(0, 112, 128, 8);
      win(g, 36, 26, 56, 74, { frame: '#f3f0ea', fw: 4, transom: 24 });
      sill(g, 32, 102, 64, '#e0d8c8');
    },
  },
  warehouseBrick: { // old red brick warehouse with segmental arch and small steel panes
    tint: false, far: 0x8e4a3a,
    draw(g, rand) {
      masonry(g, rand, '#a99c8c', (v) => `rgb(${140 + v * 36},${62 + v * 20},${46 + v * 14})`);
      g.fillStyle = '#6e3125'; g.beginPath(); g.ellipse(64, 28, 38, 12, 0, Math.PI, 0); g.fill();
      g.fillStyle = '#2f3336'; g.fillRect(30, 26, 68, 76);
      for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) {
          g.fillStyle = glassGradient(g, 28 + row * 18, 44 + row * 18, '#9db0bb', '#4a5a63');
          g.fillRect(33 + col * 16.5, 29 + row * 18, 14, 15);
        }
      }
      sill(g, 28, 102, 72, '#8b8378', 5);
    },
  },
  officeGrid: { // punched windows, two per bay
    tint: true, far: 0xd8d6d0,
    draw(g, rand) {
      plaster(g, rand, '#ebe9e4', 700, 0.04);
      win(g, 14, 32, 40, 52, { frame: '#3a3e42', fw: 3, mullion: false });
      win(g, 74, 32, 40, 52, { frame: '#3a3e42', fw: 3, mullion: false });
      sill(g, 10, 87, 48, '#c8c5bf', 3); sill(g, 70, 87, 48, '#c8c5bf', 3);
      g.fillStyle = '#dcd9d3'; g.fillRect(0, 122, 128, 6);
    },
  },
  darkGlass: { // dark tinted glass tower with silver frames
    tint: false, glossy: true, far: 0x2f3d44,
    draw(g, rand) {
      g.fillStyle = glassGradient(g, 0, 128, '#4f6a76', '#152027'); g.fillRect(0, 0, 128, 128);
      for (let i = 0; i < 30; i++) {
        g.fillStyle = `rgba(200,230,240,${rand() * 0.07})`;
        g.fillRect(rand() * 128, 0, 4 + rand() * 20, 128);
      }
      g.fillStyle = '#9aa5ab';
      g.fillRect(0, 0, 3, 128); g.fillRect(42, 0, 2, 128); g.fillRect(84, 0, 2, 128);
      g.fillRect(0, 0, 128, 3); g.fillRect(0, 108, 128, 2);
    },
  },
  bronzeGlass: { // bronze tinted glass with dark anodised frames
    tint: false, glossy: true, far: 0x7a6448,
    draw(g, rand) {
      g.fillStyle = glassGradient(g, 0, 110, '#c9a675', '#4a3a28'); g.fillRect(0, 0, 128, 110);
      for (let i = 0; i < 30; i++) {
        g.fillStyle = `rgba(255,240,210,${rand() * 0.08})`;
        g.fillRect(rand() * 128, 0, 6 + rand() * 16, 110);
      }
      g.fillStyle = '#3b3128'; g.fillRect(0, 110, 128, 18);
      g.fillStyle = '#2a231c'; g.fillRect(0, 0, 4, 128); g.fillRect(62, 0, 4, 110); g.fillRect(0, 108, 128, 3);
    },
  },
  brutalist: { // raw concrete with deep window and vertical fins
    tint: true, far: 0xb7b4ad,
    draw(g, rand) {
      plaster(g, rand, '#bdbab3', 2500, 0.08);
      g.fillStyle = '#6f6c67'; g.fillRect(14, 24, 100, 68); // reveal shadow
      win(g, 22, 30, 86, 60, { frame: null, mullion: true, top: '#8b9da9', bottom: '#2c3741' });
      g.fillStyle = '#cfccc5'; g.fillRect(0, 0, 12, 128); g.fillRect(116, 0, 12, 128); // fins
      g.fillStyle = '#8f8c86'; g.fillRect(12, 0, 3, 128);
      g.fillStyle = '#a9a69f'; g.fillRect(0, 100, 128, 3);
    },
  },
  timberLouvers: { // glass behind vertical timber fins
    tint: false, far: 0xa47a50,
    draw(g, rand) {
      g.fillStyle = glassGradient(g, 0, 118, '#8da2b2', '#2f3c48'); g.fillRect(0, 0, 128, 118);
      for (let x = 0; x < 128; x += 11) {
        const v = rand();
        g.fillStyle = `rgb(${165 + v * 30},${118 + v * 24},${74 + v * 18})`;
        g.fillRect(x, 0, 6, 118);
      }
      g.fillStyle = '#4b4a48'; g.fillRect(0, 118, 128, 10);
    },
  },
  woodCladding: { // horizontal timber boards with small window
    tint: false, far: 0x9c7a55,
    draw(g, rand) {
      for (let y = 0; y < 128; y += 8) {
        const v = rand();
        g.fillStyle = `rgb(${150 + v * 30},${112 + v * 24},${76 + v * 18})`;
        g.fillRect(0, y, 128, 7);
        g.fillStyle = '#5b4330'; g.fillRect(0, y + 7, 128, 1);
      }
      noise(g, rand, 500, 0.06, 1);
      win(g, 42, 32, 44, 54, { frame: '#f2efe8', fw: 4 });
      sill(g, 38, 90, 52, '#e0dbd2', 4);
    },
  },
  parkingDeck: { // open parking garage storey
    tint: true, far: 0x9a9894,
    draw(g, rand) {
      plaster(g, rand, '#c9c6bf', 1500, 0.07);
      g.fillStyle = '#2a2b2d'; g.fillRect(0, 14, 128, 66); // open deck
      g.fillStyle = '#3a3b3e'; g.fillRect(0, 60, 128, 20);
      g.fillStyle = '#b4b1aa'; g.fillRect(0, 14, 10, 66); // column
      g.fillStyle = '#d4d1ca'; g.fillRect(0, 80, 128, 34); // parapet
      g.fillStyle = '#e6c84a'; g.fillRect(0, 84, 128, 2);
      g.fillStyle = '#a9a69f'; g.fillRect(0, 112, 128, 2);
    },
  },
  tiled: { // ceramic tiles in blue-green shades
    tint: false, far: 0x7fa3a0,
    draw(g, rand) {
      g.fillStyle = '#d8dcd8'; g.fillRect(0, 0, 128, 128);
      for (let y = 0; y < 128; y += 8) {
        for (let x = 0; x < 128; x += 8) {
          const v = rand();
          g.fillStyle = `rgb(${100 + v * 40},${150 + v * 30},${145 + v * 30})`;
          g.fillRect(x + 1, y + 1, 7, 7);
        }
      }
      win(g, 32, 28, 64, 68, { frame: '#b9bfc2', fw: 4 });
      sill(g, 28, 100, 72, '#9aa3a6', 4);
    },
  },
  twinWindows: { // plastered house with two narrow windows per bay
    tint: true, far: 0xe6e0d6,
    draw(g, rand) {
      plaster(g, rand, '#f0ebe2');
      win(g, 22, 24, 28, 74, { frame: '#e3ddd2', fw: 4, mullion: false, transom: 22 });
      win(g, 78, 24, 28, 74, { frame: '#e3ddd2', fw: 4, mullion: false, transom: 22 });
      sill(g, 16, 102, 40); sill(g, 72, 102, 40);
      g.fillStyle = '#e1dacd'; g.fillRect(0, 120, 128, 8);
    },
  },
  baroque: { // coloured plaster, white surrounds with pediment, rusticated corners
    tint: true, far: 0xead9c0,
    draw(g, rand) {
      plaster(g, rand, '#f2e1c6');
      g.fillStyle = '#fbf6ee';
      g.beginPath(); g.moveTo(32, 20); g.lineTo(64, 4); g.lineTo(96, 20); g.closePath(); g.fill(); // pediment
      g.fillStyle = '#e4d6bf'; g.fillRect(32, 19, 64, 3);
      win(g, 42, 28, 44, 70, { frame: '#fbf6ee', fw: 6, transom: 20 });
      sill(g, 34, 102, 60, '#e8dccb', 6);
      g.fillStyle = '#e7d4b4';
      for (let y = 0; y < 128; y += 16) g.fillRect(0, y + 1, y % 32 ? 8 : 12, 14); // rustication
    },
  },
};
export const FACADE_NAMES = Object.keys(FACADES);

const textures = new Map();
export function getFacadeTexture(name) {
  if (textures.has(name)) return textures.get(name);
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  FACADES[name].draw(c.getContext('2d'), seededRandom(FACADE_NAMES.indexOf(name) + 1));
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  textures.set(name, tex);
  return tex;
}

// Picks a facade matching the building type; r in [0, 1) is a per-building random number.
export function chooseFacade(tags, height, r) {
  const type = tags.building;
  const material = tags['building:material'] || tags['building:facade:material'];
  const pick = (pool) => pool[Math.floor(r * pool.length) % pool.length];
  if (material === 'brick') return pick(['brick', 'clinker', 'yellowBrick', 'warehouseBrick']);
  if (material === 'glass') return pick(['glass', 'darkGlass', 'bronzeGlass']);
  if (material === 'timber_framing') return 'timber';
  if (material === 'wood') return pick(['woodCladding', 'timberLouvers']);
  if (material === 'stone' || material === 'sandstone') return pick(['sandstone', 'gothic']);
  if (material === 'concrete') return pick(['brutalist', 'panel']);
  if (material === 'tiles') return 'tiled';
  if (material === 'metal') return 'industrial';
  if (type === 'parking') return 'parkingDeck';
  if (/^(industrial|warehouse|factory|manufacture|hangar|garage|garages|shed|service|storage_tank|transportation|barn|farm_auxiliary)$/.test(type)) {
    return pick(['industrial', 'industrial', 'warehouseBrick', 'brutalist']);
  }
  if (height > 35) return pick(['glass', 'glass', 'darkGlass', 'bronzeGlass', 'panel', 'brutalist']);
  if (/^(office|commercial|retail|supermarket|hospital|hotel|train_station)$/.test(type)) {
    return pick(['glass', 'darkGlass', 'bronzeGlass', 'officeGrid', 'bauhaus', 'panel', 'classic', 'oldTown', 'brutalist', 'timberLouvers']);
  }
  if (/^(house|detached|semidetached_house|farm|bungalow|cabin|terrace)$/.test(type)) {
    return pick(['timber', 'classic', 'brick', 'mediterranean', 'woodCladding', 'twinWindows', 'clinker', 'yellowBrick']);
  }
  if (/^(church|cathedral|chapel|monastery)$/.test(type)) return pick(['gothic', 'gothic', 'sandstone']);
  if (/^(civic|public|government|townhall|museum)$/.test(type)) return pick(['oldTown', 'baroque', 'sandstone', 'brick', 'officeGrid']);
  if (/^(school|kindergarten|university|college)$/.test(type)) return pick(['brick', 'yellowBrick', 'officeGrid', 'bauhaus', 'panel', 'tiled']);
  if (/^(apartments|residential|dormitory)$/.test(type)) {
    return pick(['classic', 'oldTown', 'panel', 'balcony', 'loggia', 'twinWindows', 'artNouveau', 'baroque', 'clinker', 'bauhaus', 'brick']);
  }
  return pick(['classic', 'oldTown', 'oldTown', 'artNouveau', 'baroque', 'twinWindows', 'panel', 'balcony', 'loggia',
    'brick', 'clinker', 'yellowBrick', 'sandstone', 'officeGrid', 'tiled', 'mediterranean']);
}
