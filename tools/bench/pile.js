// Makes a big settled heap of necklaces for timing tests (not a real level: the tangle is random, not designed).
// usage: node pile.js <necklaces> [links per necklace = 100] [stones per necklace = 2]
const { Sim: SimFast } = require('./simfast.js');
const { mulberry32 } = require('../src/sim.js');
const fs = require('fs'), path = require('path'), os = require('os');

const KINDS = ['gold', 'silver', 'rose', 'pearl'];
function specOf(n, links = 100, stones = 2) {
  return { chains: Array.from({ length: n }, (_, k) => ({ kind: KINDS[k % KINDS.length], links, stones })) };
}
// a heap shaped like a low cone: radius grows with the cube root of the link count
function heapSize(nLinks) {
  const vol = nLinks * 1300;                     // px^3 a loosely piled link takes up
  const Rm = Math.cbrt(vol / (Math.PI * 0.2));   // cone with height 0.6 x radius
  const W = Math.max(560, Math.ceil(Rm * 2.6 / 16) * 16), H = Math.max(880, W);
  return { Rm, Hm: Rm * 0.6, W, H };
}
function makeHeap(n, links = 100, stones = 2, seed = 1) {
  const spec = specOf(n, links, stones), nLinks = n * (links + 1);
  const { Rm, Hm, W, H } = heapSize(nLinks), cx = W / 2, cy = H / 2;
  const rnd = mulberry32(seed);
  const pos = new Float32Array(nLinks * 3);
  // hashed grid of placed points so placing stays fast for thousands of links
  const CELL = 10, grid = new Map();
  const key = (x, y, z) => ((x / CELL) | 0) + ',' + ((y / CELL) | 0) + ',' + ((z / CELL) | 0);
  const near = (x, y, z, skipC, skipK) => {
    let mn = 1e9;
    const gx = (x / CELL) | 0, gy = (y / CELL) | 0, gz = (z / CELL) | 0;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
      const l = grid.get((gx + a) + ',' + (gy + b) + ',' + (gz + c)); if (!l) continue;
      for (const p of l) { if (p.c === skipC && p.k >= skipK - 2) continue; const d = (p.x - x) ** 2 + (p.y - y) ** 2 + (p.z - z) ** 2; if (d < mn) mn = d; }
    }
    return Math.sqrt(mn);
  };
  const inside = (x, y, z) => { const r = Math.hypot(x - cx, y - cy); return z >= 4 && z <= 4 + Hm * (1 - r / Rm); };
  let i = 0;
  for (let ci = 0; ci < n; ci++) {
    let x, y, z;
    do { const a = rnd() * 6.283, r = Math.sqrt(rnd()) * Rm * 0.8; x = cx + Math.cos(a) * r; y = cy + Math.sin(a) * r; z = 4 + rnd() * Hm; } while (!inside(x, y, z));
    let dx = rnd() - 0.5, dy = rnd() - 0.5, dz = (rnd() - 0.5) * 0.5;
    for (let k = 0; k <= links; k++) {
      if (k > 0) {
        let best = null, bd = -1;
        for (let tr = 0; tr < 24; tr++) {
          let ex = dx + (rnd() - 0.5) * 1.2, ey = dy + (rnd() - 0.5) * 1.2, ez = dz + (rnd() - 0.5) * 1.2;
          const l = Math.hypot(ex, ey, ez) || 1; ex /= l; ey /= l; ez /= l;
          let qx = x + ex * 8, qy = y + ey * 8, qz = z + ez * 8;
          if (!inside(qx, qy, qz)) { // steer back inside the cone
            const r = Math.hypot(qx - cx, qy - cy) || 1; qx -= (qx - cx) / r * 8; qy -= (qy - cy) / r * 8; qz = Math.max(4, Math.min(qz, 4 + Hm * Math.max(0, 1 - r / Rm)));
          }
          const d = near(qx, qy, qz, ci, k);
          if (d > bd) { bd = d; best = [qx, qy, qz, ex, ey, ez]; }
          if (d >= 9.6) break;
        }
        [x, y, z, dx, dy, dz] = best;
      }
      pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
      const kk = key(x, y, z); if (!grid.has(kk)) grid.set(kk, []); grid.get(kk).push({ x, y, z, c: ci, k });
      i++;
    }
  }
  // let it fall and come to rest
  const s = new SimFast(W, H, spec, 1, pos); s.focus = 0; // simulate everything while it settles
  // until (almost) every link has gone to sleep, like a level that was resettled before shipping
  const MAXF = +process.env.SETTLE_FRAMES || 5000;
  for (let f = 0; f < MAXF; f++) {
    s.step();
    if (f > 200 && f % 30 === 0) { let a = 0; for (let j = 0; j < s.N; j++) if (s.rest[j] < 40) a++; if (a < s.N * 0.003) break; }
  }
  const out = new Float32Array(s.N * 3);
  for (let j = 0; j < s.N; j++) { out[j * 3] = s.px[j]; out[j * 3 + 1] = s.py[j]; out[j * 3 + 2] = s.pz[j]; }
  return { spec, W, H, pos: out, Rm, Hm };
}
// cached on disk so every timing run starts from the same heap
function heap(n, links = 100, stones = 2) {
  const f = path.join(os.tmpdir(), `hodokenai-heap-${n}x${links}x${stones}.json`);
  if (fs.existsSync(f)) { const j = JSON.parse(fs.readFileSync(f)); j.pos = Float32Array.from(j.pos); return j; }
  const h = makeHeap(n, links, stones);
  fs.writeFileSync(f, JSON.stringify({ ...h, pos: Array.from(h.pos) }));
  return h;
}
module.exports = { specOf, heapSize, makeHeap, heap };
if (require.main === module) {
  const n = +process.argv[2] || 10, t = Date.now(), h = heap(n, +process.argv[3] || 100, +process.argv[4] || 2);
  let zmax = 0; for (let j = 2; j < h.pos.length; j += 3) zmax = Math.max(zmax, h.pos[j]);
  console.log(`${n}本 tray ${h.W}x${h.H} cone r=${h.Rm.toFixed(0)} h=${h.Hm.toFixed(0)} settled top z=${zmax.toFixed(0)} ${((Date.now() - t) / 1000).toFixed(1)}s`);
}
