// Times the necklace physics on big heaps: the current sim (../src/sim.js) against the prototype (simfast.js).
// usage: node bench.js [necklaces, e.g. 10,20,40] [which: old,fast] [frames per test = 240]
// One "frame" is one sim.step() = 1/60 s of game time. To keep 60 fps the step has to fit well inside 16.7 ms
// together with drawing; 30 fps leaves 33 ms.
const { Sim: SimOld, LIFT } = require('../src/sim.js');
const { Sim: SimFast } = require('./simfast.js');
const { heap } = require('./pile.js');
const { performance } = require('perf_hooks');

const NS = (process.argv[2] || '10,20,40').split(',').map(Number);
const WHICH = (process.argv[3] || 'old,fast0,fast').split(',');
const FR = +process.argv[4] || 240;
const DEEP = process.env.DEEP === '1';
// old = current sim, fast0 = prototype without the focus area, fast = prototype with it
const SIMS = { old: [SimOld], fast0: [SimFast, { focus: 0 }], fast: [SimFast, {}], fast90: [SimFast, { focus: 90 }], fast120: [SimFast, { focus: 120 }], disc90: [SimFast, { focus: 90, focusChain: false }], disc120: [SimFast, { focus: 120, focusChain: false }], disc60: [SimFast, { focus: 60, focusChain: false }], fast60: [SimFast, { focus: 60 }], tier10: [SimFast, { focus: 90, tiers: 10 }] };

const stats = a => { const s = [...a].sort((x, y) => x - y); return { avg: a.reduce((x, y) => x + y, 0) / a.length, p95: s[Math.floor(s.length * 0.95)], max: s[s.length - 1] }; };
const f1 = v => v.toFixed(1).padStart(6);

const movable = (s, i) => !(s.locked && s.locked[s.ci[i]]);
function topChain(s) { let bi = -1; for (let i = 0; i < s.N; i++) if (movable(s, i) && (bi < 0 || s.pz[i] > s.pz[bi])) bi = i; return s.ci[bi]; }
function lowChain(s, cx, cy) { // a necklace buried near the middle of the heap
  let bi = -1, bd = 1e9;
  for (let i = 0; i < s.N; i++) { if (!movable(s, i)) continue; const d = Math.hypot(s.px[i] - cx, s.py[i] - cy) + s.pz[i] * 3; if (d < bd) { bd = d; bi = i; } }
  return bi;
}
// drag a grabbed link outward at about 2 px per frame (120 px/s), lifted 30 px above where it was picked up
function dragTest(s, i, W, H, frames, extra) {
  const g = s.setGrab(i, s.px[i], s.py[i], s.pz[i] + LIFT);
  let dx = s.px[i] - W / 2, dy = s.py[i] - H / 2; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
  const t = [], awake = [];
  for (let f = 0; f < frames; f++) {
    g.tx = Math.max(10, Math.min(W - 10, g.tx + dx * 2)); g.ty = Math.max(10, Math.min(H - 10, g.ty + dy * 2));
    const t0 = performance.now(); s.step(); if (extra) extra(s, f); t.push(performance.now() - t0);
    let a = 0; for (let k = 0; k < s.N; k++) if (s.rest[k] < 40) a++; awake.push(a / s.N);
  }
  s.release(g);
  return { ...stats(t), awake: awake.reduce((x, y) => x + y, 0) / awake.length };
}
// links sunk deep into each other (more than half a thickness): a sign that chains are passing through each other
function deepOverlaps(s) {
  let n = 0; const { px, py, pz, sa, sb, sc, sk, S, srad, broken } = s;
  s.buildGrid();
  for (let a = 0; a < S; a++) { if (broken[a]) continue;
    for (let b = a + 1; b < S; b++) { if (broken[b] || (sc[a] === sc[b] && Math.abs(sk[a] - sk[b]) <= 2)) continue;
      const mx = (px[sa[a]] + px[sb[a]] - px[sa[b]] - px[sb[b]]) / 2, my = (py[sa[a]] + py[sb[a]] - py[sa[b]] - py[sb[b]]) / 2, mz = (pz[sa[a]] + pz[sb[a]] - pz[sa[b]] - pz[sb[b]]) / 2;
      if (mx * mx + my * my + mz * mz < (0.5 * (srad[a] + srad[b])) ** 2) n++; } }
  return n;
}
function idleTest(s, frames) { const t = []; for (let f = 0; f < frames; f++) { const t0 = performance.now(); s.step(); t.push(performance.now() - t0); } return stats(t); }
function allAwakeTest(s, frames) { const t = []; for (let f = 0; f < frames; f++) { s.wakeAll(); const t0 = performance.now(); s.step(); t.push(performance.now() - t0); } return stats(t); }
// what the game also does every 6th frame: count crossings and check one necklace
function checksTest(s) { let a = 0, b = 0; for (let k = 0; k < 6; k++) { const t0 = performance.now(); s.crossings(); const t1 = performance.now(); s.tangleCheck(k % s.chains.length); const t2 = performance.now(); if (k) { a += t1 - t0; b += t2 - t1; } } return { cross: a / 5, tangle: b / 5 }; }

console.log(`frames per test: ${FR}  node ${process.version}  times in ms per frame (avg / p95)`);
console.log('necklaces links  sim  | still heap | drag top necklace (awake%) | pull buried one (awake%) | everything moving | crossings+check (every 6th frame) | sunk-in links after the pull');
for (const n of NS) {
  const h = heap(n, +process.env.LINKS || 100, process.env.STONES !== undefined ? +process.env.STONES : 2);
  for (const w of WHICH) {
    const [S, opt] = SIMS[w];
    const mk = () => { const s = new S(h.W, h.H, h.spec, 1, h.pos); Object.assign(s, opt); if (opt && opt.tiers) s.lockTiers(s.topChains(opt.tiers)); for (let f = 0; f < 60; f++) s.step(); return s; };
    let s = mk();
    const idle = idleTest(s, FR);
    const chk = checksTest(s);
    const top = dragTest(s, s.chains[topChain(s)].start, h.W, h.H, FR);
    s = mk();
    const low = dragTest(s, lowChain(s, h.W / 2, h.H / 2), h.W, h.H, FR);
    const deep = DEEP ? deepOverlaps(s) : '-';
    s = mk();
    const all = allAwakeTest(s, Math.min(FR, 90));
    const links = h.spec.chains.reduce((a, c) => a + c.links, 0);
    console.log(`${String(n).padStart(4)}本 ${String(links).padStart(6)}輪 ${w.padEnd(5)} |${f1(idle.avg)}/${f1(idle.p95)} |${f1(top.avg)}/${f1(top.p95)} (${(top.awake * 100).toFixed(0).padStart(2)}%) |${f1(low.avg)}/${f1(low.p95)} (${(low.awake * 100).toFixed(0).padStart(2)}%) |${f1(all.avg)}/${f1(all.p95)} |${f1(chk.cross)} +${f1(chk.tangle)} | deep ${deep}`);
  }
}
