// Prototype: same physics as ../src/sim.js, but cheaper for a big pile.
// 1) collisions use a 3D grid (x, y and height), so a tall mountain doesn't compare every link in a column;
// 2) only links that are awake are walked over in the collision, stretch and floor passes;
// 3) "focus": links far from the finger (and not on, or touching, the held necklace) are kept asleep, so a pull
//    only moves the part of the heap near the hand and the rest of the mountain costs (almost) nothing.
//    sim.focus = 0 turns this off (then it behaves like the current sim, only faster).
// The top-down grid (buildGrid) stays for crossings() and tangleCheck(), which need everything seen from above.
// ===== Necklace physics core (Verlet + PBD, 3D capsules, top-down) =====
const R = 4;          // chain radius (world px)
const D = 8;          // link length
// chains that are built differently: thick Cuban-style gold uses fat, long links
const CHAIN_SIZE = { kihei: { r: 6.5, d: 12 } };
function sizeOf(kind) { return CHAIN_SIZE[kind] || { r: R, d: D }; }
// pendants: a stone hanging off the middle link. It is a real body that snags on other chains.
const PEND_R = 4.6, PEND_L = 9;
// true: a necklace counts as free only with no overlaps at all; false: lying on top / loose kinks are allowed
let STRICT_FREE = true;
const hasPendant = c => c.pendant !== undefined ? c.pendant : c.kind !== 'kihei';
// how many stones hang along a necklace (spread evenly between the ends)
const stonesOf = c => c.stones !== undefined ? c.stones : (hasPendant(c) ? 1 : 0);
const stoneLinks = (n, m) => Array.from({ length: m }, (_, j) => Math.max(3, Math.min(n - 4, Math.round((j + 1) * (n - 1) / (m + 1)))));
const SUB = 8;        // substeps per frame
const DT = 1 / 60 / SUB;
let GRAV_ACC = 300;  // low gravity: piles stay put instead of creeping
const VMAX = 1.8;     // max move per substep (anti-tunnelling)
const GRAB_STEP = 1.1;
let SLIP = 0.06;   // link stretch at which a finger starts to slip
const SLEEP = 40;
const NEAR_HELD = 25;   // links either side of a finger that follow it without easing
const WAKE_EASE = 4;   // frames a woken link takes to get going
const WAKE_SPEED = 60;  // px/s it may move during that time   // substeps of stillness before a link stops being simulated
const GRAB_W = 0.06;  // grabbed point is heavy, but the chain can still hold it back
const LIFT = 30;
const LIFT_TIME = 0.3; // seconds to lift a grabbed link
const MU = 3.0;      // chain-on-chain friction
let GRIP = 0.9;          // share of sliding between touching chains that is cancelled outright (rope-like grip)
const FRIC_MAX = 0.35; // px a single contact may drag per substep: more than this and links can be pushed through each other
let MU_TRAY = 3.0;   // chain-on-velvet friction
let GROUND_KEEP = 0.85; // velocity kept per substep when lying on the tray

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// where two 2D segments cross: [u along the first, v along the second], or null
function segHit(ax, ay, bx, by, cx, cy, dx, dy) {
  const rx = bx - ax, ry = by - ay, qx = dx - cx, qy = dy - cy;
  const den = rx * qy - ry * qx; if (Math.abs(den) < 1e-9) return null;
  const wx = cx - ax, wy = cy - ay;
  const u = (wx * qy - wy * qx) / den, v = (wx * ry - wy * rx) / den;
  return u > 0 && u < 1 && v > 0 && v < 1 ? [u, v] : null;
}
// knot determinant of a closed curve given its crossings as positions along the curve ({ over, under });
// 1 for an unknot (and for almost nothing else). Computed modulo two primes so it stays exact.
function knotDet(X) {
  const n = X.length; if (n < 2) return 1;
  const ord = X.map((e, i) => i).sort((a, b) => X[a].under - X[b].under), U = ord.map(i => X[i].under);
  const arcOf = x => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (U[m] < x) lo = m + 1; else hi = m; } return lo % n; };
  const rows = ord.map((xi, j) => ({ o: arcOf(X[xi].over), a: j, b: (j + 1) % n }));
  const det = P => {
    const N = n - 1, M = Array.from({ length: N }, () => new Array(N).fill(0));
    rows.forEach((r, j) => { if (j >= N) return; const add = (c, v) => { if (c < N) M[j][c] = (M[j][c] + v + P) % P; }; add(r.o, 2); add(r.a, -1); add(r.b, -1); });
    let d = 1;
    for (let col = 0; col < N; col++) {
      let piv = -1; for (let r = col; r < N; r++) if (M[r][col]) { piv = r; break; }
      if (piv < 0) return 0;
      if (piv !== col) { const tmp = M[piv]; M[piv] = M[col]; M[col] = tmp; d = P - d; }
      const pv = M[col][col]; d = mulmod(d, pv, P);
      const inv = powmod(pv, P - 2, P);
      for (let r = col + 1; r < N; r++) {
        const f = M[r][col]; if (!f) continue;
        const k = mulmod(f, inv, P), Rr = M[r], Rc = M[col];
        for (let c2 = col; c2 < N; c2++) if (Rc[c2]) Rr[c2] = (Rr[c2] - mulmod(k, Rc[c2], P) + P) % P;
      }
    }
    return d % P;
  };
  const ok = P => { const d = det(P); return d === 1 || d === P - 1; };
  return ok(67108859) && ok(67108837) ? 1 : 0;
}
function mulmod(a, b, P) { return (a * b) % P; } // a, b < 2^26: the product stays exact in a double
function powmod(a, e, P) { let r = 1; a %= P; while (e > 0) { if (e & 1) r = mulmod(r, a, P); a = mulmod(a, a, P); e = Math.floor(e / 2); } return r; }

class Sim {
  constructor(W, H, spec, seed, preset) {
    this.W = W; this.H = H;
    const rnd = mulberry32(seed);
    this.rnd = rnd;
    const chainParticles = spec.chains.reduce((s, c) => s + c.links + 1, 0);
    const nPend = spec.chains.reduce((s, c) => s + stonesOf(c), 0);
    const total = chainParticles + nPend;
    this.N = total;
    this.px = new Float64Array(total); this.py = new Float64Array(total); this.pz = new Float64Array(total);
    this.ox = new Float64Array(total); this.oy = new Float64Array(total); this.oz = new Float64Array(total);
    this.w = new Float64Array(total).fill(1);
    this.chains = [];
    const sa = [], sb = [], sc = [], sk = [];
    let base = 0;
    const cx = W / 2, cy = H / 2;
    const Rxy = 14 + Math.sqrt(total) * 1.5;
    const Zmax = R + 30 + total * 0.35;
    this.pocket = { cx, cy, r: Rxy, z: Zmax };
    const placed = [];
    for (let ci = 0; ci < spec.chains.length; ci++) {
      const c = spec.chains[ci];
      const n = c.links + 1;
      const { r: cr, d: cd } = sizeOf(c.kind);
      let x = cx + (rnd() - 0.5) * Rxy, y = cy + (rnd() - 0.5) * Rxy, z = R + rnd() * (Zmax - R);
      let dx = rnd() - 0.5, dy = rnd() - 0.5, dz = rnd() - 0.5;
      for (let k = 0; k < n; k++) {
        if (k > 0 && !preset) {
          let best = null, bestD = -1;
          for (let tr = 0; tr < 48; tr++) {
            let ex = dx + (rnd() - 0.5) * 1.3, ey = dy + (rnd() - 0.5) * 1.3, ez = dz + (rnd() - 0.5) * 1.3;
            const ddx = cx - x, ddy = cy - y, ddz = (R + Zmax) / 2 - z;
            const rr = Math.hypot(ddx, ddy);
            if (rr > Rxy * 0.7) { ex += ddx / rr * 0.9; ey += ddy / rr * 0.9; }
            if (z > Zmax - 10 || z < R + 6) ez += ddz * 0.04;
            const l = Math.hypot(ex, ey, ez) || 1;
            ex /= l; ey /= l; ez /= l;
            const qx = x + ex * cd, qy = y + ey * cd, qz = Math.max(cr, Math.min(Zmax, z + ez * cd));
            let mn = 1e9;
            for (let j = 0; j < placed.length; j++) {
              const p = placed[j];
              if (p.c === ci && p.k >= k - 2) continue;
              const d2 = (p.x - qx) ** 2 + (p.y - qy) ** 2 + (p.z - qz) ** 2;
              if (d2 < mn) mn = d2;
            }
            mn = Math.sqrt(mn);
            if (mn > bestD) { bestD = mn; best = [qx, qy, qz, ex, ey, ez]; }
            if (mn >= 2.4 * cr) break;
          }
          [x, y, z, dx, dy, dz] = best;
        }
        const i = base + k;
        if (preset) { x = preset[i * 3]; y = preset[i * 3 + 1]; z = preset[i * 3 + 2]; }
        this.px[i] = this.ox[i] = x; this.py[i] = this.oy[i] = y; this.pz[i] = this.oz[i] = z;
        if (!preset) placed.push({ x, y, z, c: ci, k });
        if (k < n - 1) { sa.push(i); sb.push(i + 1); sc.push(ci); sk.push(k); }
      }
      this.chains.push({ start: base, n, kind: c.kind, r: cr, d: cd });
      base += n;
    }
    // stone particles come after all chain particles, each one segment off its link
    this.pendIdx = []; this.pendAt = new Int32Array(total).fill(-1);
    for (let ci = 0; ci < this.chains.length; ci++) {
      const ch = this.chains[ci]; ch.pends = [];
      const m = stonesOf(spec.chains[ci]);
      if (!m) { this.pendIdx.push(-1); continue; }
      for (const kmid of stoneLinks(ch.n, m)) {
        const i = base++, at = ch.start + kmid;
        if (preset && preset.length >= (i + 1) * 3) { this.px[i] = preset[i * 3]; this.py[i] = preset[i * 3 + 1]; this.pz[i] = preset[i * 3 + 2]; }
        else { const a = ch.start + Math.max(0, kmid - 1), b = ch.start + Math.min(ch.n - 1, kmid + 1);
          let dx = this.px[b] - this.px[a], dy = this.py[b] - this.py[a]; const l = Math.hypot(dx, dy) || 1;
          const side = ch.pends.length & 1 ? -1 : 1; // alternate sides so neighbours don't start on top of each other
          this.px[i] = this.px[at] - side * dy / l * PEND_L; this.py[i] = this.py[at] + side * dx / l * PEND_L; this.pz[i] = Math.max(PEND_R, this.pz[at]); }
        this.ox[i] = this.px[i]; this.oy[i] = this.py[i]; this.oz[i] = this.pz[i];
        ch.pends.push(i); this.pendAt[i] = at;
        sa.push(at); sb.push(i); sc.push(ci); sk.push(kmid);
      }
      ch.pend = ch.pends[0]; this.pendIdx.push(ch.pend);
    }
    // which necklace each particle belongs to
    this.ci = new Int32Array(total);
    this.chains.forEach((ch, k) => { for (let i = ch.start; i < ch.start + ch.n; i++) this.ci[i] = k; for (const i of ch.pends) this.ci[i] = k; });
    this.sa = Int32Array.from(sa); this.sb = Int32Array.from(sb);
    this.sc = Int32Array.from(sc); this.sk = Int32Array.from(sk);
    this.S = sa.length;
    this.rad = new Float64Array(total); this.len = new Float64Array(this.S); this.srad = new Float64Array(this.S);
    for (const ch of this.chains) for (let i = ch.start; i < ch.start + ch.n; i++) this.rad[i] = ch.r;
    this.pendSeg = new Uint8Array(this.S);
    for (let q = 0; q < this.S; q++) {
      const ch = this.chains[sc[q]];
      if (sb[q] >= chainParticles) { this.len[q] = PEND_L; this.srad[q] = PEND_R; this.pendSeg[q] = 1; this.rad[sb[q]] = PEND_R; }
      else { this.len[q] = ch.d; this.srad[q] = ch.r; }
    }
    this.broken = new Uint8Array(this.S);
    this.stretch = new Float32Array(this.S);
    // spatial grid
    // grid cells must cover the largest contact reach (two half-links plus both radii)
    const maxR = Math.max(...this.chains.map(ch => ch.r)), maxD = Math.max(...this.chains.map(ch => ch.d));
    this.C = Math.max(16, Math.ceil(16 * (maxD + 2 * maxR + 0.5) / (D + 2 * R + 0.5)));
    this.gw = Math.ceil(W / this.C) + 1; this.gh = Math.ceil(H / this.C) + 1;
    this.head = new Int32Array(this.gw * this.gh);
    this.next = new Int32Array(this.S);
    this.focus = 170;          // px around a finger that is simulated freely (0 = everything, like the current sim)
    this.focusKeep = 120;      // frames the area stays live after the finger lets go, so a dropped chain can land
    this.spots = [];           // recent finger spots {x, y, t}
    this.GDMAX = 96; this.GD = 1;
    this.GD0 = 96; // height layers of the 3D collision grid (everything higher shares the top layer)
    this.head3 = new Int32Array(this.gw * this.gh * this.GDMAX).fill(-1);
    this.next3 = new Int32Array(this.S);
    this.smx = new Float64Array(this.S); this.smy = new Float64Array(this.S); this.smz = new Float64Array(this.S); // segment midpoints at the start of a pass
    this.used3 = new Int32Array(this.S); this.nUsed3 = 0;
    this.act = new Int32Array(this.S); this.nAct = 0; // awake, unbroken segments in index order
    this.grabs = [];
    this.held = new Uint8Array(total);
    this.gone = new Uint8Array(total); // belongs to a necklace already taken away
    this.touch = new Uint8Array(total); // resting on another link this substep
    this.rest = new Uint16Array(total);
    this.waking = new Uint16Array(total); // substeps of gentle start left after waking up
    this.nearHeld = new Uint8Array(total); // on a held chain close to the finger: never eased   // substeps spent (almost) still
    this.awake = new Uint8Array(sa.length);
    this.twoPass = sa.length < 300;
    // big tangles use fewer, larger substeps to stay at 60fps
    this.sub = sa.length < 300 ? SUB : 6;
    const dt = 1 / 60 / this.sub;
    this.grav = GRAV_ACC * dt * dt;
    this.vmax = VMAX * SUB / this.sub;
    this.gstep = GRAB_STEP * SUB / this.sub;
    this.box = null; // confinement used while generating a tangle
    this.maxStretch = 0;
  }

  setGrab(i, x, y, z) {
    const g = { i, tx: x, ty: y, tz: z === undefined ? LIFT : z };
    this.held[i]++; this.w[i] = GRAB_W; this.rest[i] = 0; this.grabs.push(g); return g;
  }
  release(g) {
    const k = this.grabs.indexOf(g); if (k < 0) return;
    this.grabs.splice(k, 1);
    if (--this.held[g.i] <= 0) { this.held[g.i] = 0; this.w[g.i] = 1; this.ox[g.i] = this.px[g.i]; this.oy[g.i] = this.py[g.i]; this.oz[g.i] = this.pz[g.i]; }
  }
  releaseAll() { for (const g of this.grabs.slice()) this.release(g); }

  pick(x, y, radius) {
    let best = -1, bz = -1e9;
    const r2 = radius * radius;
    for (let i = 0; i < this.N; i++) {
      const d2 = (this.px[i] - x) ** 2 + (this.py[i] - y) ** 2;
      if (d2 < r2 && !this.gone[i]) {
        const score = this.pz[i] * 2 - Math.sqrt(d2);
        if (score > bz) { bz = score; best = i; }
      }
    }
    return best;
  }

  buildGrid() {
    const { C, gw, head, next, px, py, sa, sb } = this;
    head.fill(-1);
    for (let s = 0; s < this.S; s++) {
      if (this.broken[s]) continue;
      const mx = (px[sa[s]] + px[sb[s]]) * 0.5, my = (py[sa[s]] + py[sb[s]]) * 0.5;
      const gx = Math.max(0, Math.min(gw - 1, (mx / C) | 0));
      const gy = Math.max(0, Math.min(this.gh - 1, (my / C) | 0));
      const h = gy * gw + gx;
      next[s] = head[h]; head[h] = s;
    }
  }

  buildGrid3() {
    const { C, gw, gh, GD, head3, next3, used3, px, py, pz, sa, sb, broken, smx, smy, smz } = this;
    for (let k = 0; k < this.nUsed3; k++) head3[used3[k]] = -1;
    let nu = 0;
    for (let s = 0; s < this.S; s++) {
      if (broken[s]) continue;
      const a = sa[s], b = sb[s];
      const mx = (px[a] + px[b]) * 0.5, my = (py[a] + py[b]) * 0.5, mz = (pz[a] + pz[b]) * 0.5;
      smx[s] = mx; smy[s] = my; smz[s] = mz;
      let gx = (mx / C) | 0, gy = (my / C) | 0, gz = (mz / C) | 0;
      if (gx < 0) gx = 0; else if (gx >= gw) gx = gw - 1;
      if (gy < 0) gy = 0; else if (gy >= gh) gy = gh - 1;
      if (gz < 0) gz = 0; else if (gz >= GD) gz = GD - 1;
      const h = (gz * gh + gy) * gw + gx;
      if (head3[h] === -1) used3[nu++] = h;
      next3[s] = head3[h]; head3[h] = s;
    }
    this.nUsed3 = nu;
  }

  solveConstraints(rev) {
    const { px, py, pz, w, sa, sb, act, nAct } = this;
    for (let q = 0; q < nAct; q++) {
      const s = act[rev ? nAct - 1 - q : q];
      const a = sa[s], b = sb[s];
      const wa = w[a], wb = w[b];
      const ws = wa + wb; if (ws === 0) continue;
      const dx = px[b] - px[a], dy = py[b] - py[a], dz = pz[b] - pz[a];
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
      const k = (l - this.len[s]) / l / ws;
      px[a] += dx * k * wa; py[a] += dy * k * wa; pz[a] += dz * k * wa;
      px[b] -= dx * k * wb; py[b] -= dy * k * wb; pz[b] -= dz * k * wb;
    }
  }

  // metal doesn't stretch: hard limit, the grabbed point gets dragged back too
  strainLimit(rev) {
    const { px, py, pz, sa, sb, held, act, nAct } = this;
    for (let q = 0; q < nAct; q++) {
      const s = act[rev ? nAct - 1 - q : q];
      const LIM = this.len[s] * 1.04;
      const a = sa[s], b = sb[s];
      const dx = px[b] - px[a], dy = py[b] - py[a], dz = pz[b] - pz[a];
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (l <= LIM) continue;
      const wa = held[a] ? 0.5 : 1, wb = held[b] ? 0.5 : 1;
      const k = (l - LIM) / l / (wa + wb);
      px[a] += dx * k * wa; py[a] += dy * k * wa; pz[a] += dz * k * wa;
      px[b] -= dx * k * wb; py[b] -= dy * k * wb; pz[b] -= dz * k * wb;
    }
  }

  solveCollisions() {
    this.buildGrid3();
    const { px, py, pz, ox, oy, oz, w, sa, sb, sc, sk, C, gw, gh, GD, head3: head, next3: next, awake, act, nAct, smx, smy, smz } = this;
    const { len, srad } = this;
    // every pair with at least one awake segment is solved once: awake-awake from the lower index, awake-asleep from the awake one
    for (let qa = 0; qa < nAct; qa++) {
      const s = act[qa];
      const a0 = sa[s], a1 = sb[s];
      const mx = (px[a0] + px[a1]) * 0.5, my = (py[a0] + py[a1]) * 0.5, mz = (pz[a0] + pz[a1]) * 0.5;
      let gx = (mx / C) | 0, gy = (my / C) | 0, gz = (mz / C) | 0;
      if (gx < 0) gx = 0; else if (gx >= gw) gx = gw - 1;
      if (gy < 0) gy = 0; else if (gy >= gh) gy = gh - 1;
      if (gz < 0) gz = 0; else if (gz >= GD) gz = GD - 1;
      for (let zz = Math.max(0, gz - 1); zz <= Math.min(GD - 1, gz + 1); zz++)
      for (let yy = Math.max(0, gy - 1); yy <= Math.min(gh - 1, gy + 1); yy++)
        for (let xx = Math.max(0, gx - 1); xx <= Math.min(gw - 1, gx + 1); xx++) {
          for (let t = head[(zz * gh + yy) * gw + xx]; t !== -1; t = next[t]) {
            if (t === s) continue;
            if (awake[t] && t < s) continue;
            if (sc[t] === sc[s] && Math.abs(sk[t] - sk[s]) <= 2) continue;
            const minD = srad[s] + srad[t], minD2 = minD * minD;
            const reach = (len[s] + len[t]) * 0.5 * 1.05 + minD + 2;
            const qz = mz - smz[t];
            if (qz > reach || qz < -reach) continue;
            const qx = mx - smx[t], qy = my - smy[t];
            if (qx * qx + qy * qy > reach * reach) continue;
            const b0 = sa[t], b1 = sb[t];
            // closest points between segments
            const d1x = px[a1] - px[a0], d1y = py[a1] - py[a0], d1z = pz[a1] - pz[a0];
            const d2x = px[b1] - px[b0], d2y = py[b1] - py[b0], d2z = pz[b1] - pz[b0];
            const rx = px[a0] - px[b0], ry = py[a0] - py[b0], rz = pz[a0] - pz[b0];
            const A = d1x * d1x + d1y * d1y + d1z * d1z, E = d2x * d2x + d2y * d2y + d2z * d2z;
            const F = d2x * rx + d2y * ry + d2z * rz, Cc = d1x * rx + d1y * ry + d1z * rz;
            const B = d1x * d2x + d1y * d2y + d1z * d2z;
            const den = A * E - B * B;
            let u = den > 1e-8 ? Math.min(1, Math.max(0, (B * F - Cc * E) / den)) : 0.5;
            let v = (B * u + F) / E;
            if (v < 0) { v = 0; u = Math.min(1, Math.max(0, -Cc / A)); }
            else if (v > 1) { v = 1; u = Math.min(1, Math.max(0, (B - Cc) / A)); }
            const cax = px[a0] + d1x * u, cay = py[a0] + d1y * u, caz = pz[a0] + d1z * u;
            const cbx = px[b0] + d2x * v, cby = py[b0] + d2y * v, cbz = pz[b0] + d2z * v;
            let nx = cax - cbx, ny = cay - cby, nz = caz - cbz;
            const d2 = nx * nx + ny * ny + nz * nz;
            if (d2 >= minD2) continue;
            // sticky normal: which side were they on at the start of this substep?
            let pxn = (ox[a0] + (ox[a1] - ox[a0]) * u) - (ox[b0] + (ox[b1] - ox[b0]) * v);
            let pyn = (oy[a0] + (oy[a1] - oy[a0]) * u) - (oy[b0] + (oy[b1] - oy[b0]) * v);
            let pzn = (oz[a0] + (oz[a1] - oz[a0]) * u) - (oz[b0] + (oz[b1] - oz[b0]) * v);
            const pl = Math.sqrt(pxn * pxn + pyn * pyn + pzn * pzn);
            let d;
            if (pl > 1e-3) {
              nx = pxn / pl; ny = pyn / pl; nz = pzn / pl;
              d = (cax - cbx) * nx + (cay - cby) * ny + (caz - cbz) * nz; // signed separation along old normal
              if (d >= minD) continue;
            } else {
              d = Math.sqrt(d2);
              if (d < 1e-5) { nx = 0; ny = 0; nz = 1; d = 0; } else { nx /= d; ny /= d; nz /= d; }
            }
            const pen = minD - d;
            this.touch[a0] = this.touch[a1] = this.touch[b0] = this.touch[b1] = 1;
            const wa0 = w[a0], wa1 = w[a1], wb0 = w[b0], wb1 = w[b1];
            const ca0 = (1 - u) * wa0, ca1 = u * wa1, cb0 = (1 - v) * wb0, cb1 = v * wb1;
            const sw = (1 - u) * ca0 + u * ca1 + (1 - v) * cb0 + v * cb1;
            if (sw < 1e-8) continue;
            const lam = pen / sw;
            px[a0] += nx * lam * ca0; py[a0] += ny * lam * ca0; pz[a0] += nz * lam * ca0;
            px[a1] += nx * lam * ca1; py[a1] += ny * lam * ca1; pz[a1] += nz * lam * ca1;
            px[b0] -= nx * lam * cb0; py[b0] -= ny * lam * cb0; pz[b0] -= nz * lam * cb0;
            px[b1] -= nx * lam * cb1; py[b1] -= ny * lam * cb1; pz[b1] -= nz * lam * cb1;
            // friction: damp tangential relative motion at the contact
            const vax = (px[a0] - ox[a0]) * (1 - u) + (px[a1] - ox[a1]) * u;
            const vay = (py[a0] - oy[a0]) * (1 - u) + (py[a1] - oy[a1]) * u;
            const vaz = (pz[a0] - oz[a0]) * (1 - u) + (pz[a1] - oz[a1]) * u;
            const vbx = (px[b0] - ox[b0]) * (1 - v) + (px[b1] - ox[b1]) * v;
            const vby = (py[b0] - oy[b0]) * (1 - v) + (py[b1] - oy[b1]) * v;
            const vbz = (pz[b0] - oz[b0]) * (1 - v) + (pz[b1] - oz[b1]) * v;
            let tx = vax - vbx, ty = vay - vby, tz = vaz - vbz;
            const vn = tx * nx + ty * ny + tz * nz;
            tx -= vn * nx; ty -= vn * ny; tz -= vn * nz;
            const fl = Math.min(MU * pen + GRIP * Math.hypot(tx, ty, tz), Math.hypot(tx, ty, tz), FRIC_MAX);
            const tl = Math.hypot(tx, ty, tz);
            if (tl > 1e-6) {
              const k = fl / tl / sw;
              tx *= k; ty *= k; tz *= k;
              px[a0] -= tx * ca0; py[a0] -= ty * ca0; pz[a0] -= tz * ca0;
              px[a1] -= tx * ca1; py[a1] -= ty * ca1; pz[a1] -= tz * ca1;
              px[b0] += tx * cb0; py[b0] += ty * cb0; pz[b0] += tz * cb0;
              px[b1] += tx * cb1; py[b1] += ty * cb1; pz[b1] += tz * cb1;
            }
          }
        }
    }
  }

  bounds() {
    const { px, py, pz, W, H, box } = this;
    const { ox, oy, held, rest, touch } = this;
    for (let i = 0; i < this.N; i++) {
      if (rest[i] >= SLEEP && !touch[i] && !held[i]) continue; // asleep and nobody pushed it: it hasn't moved
      const ri = this.rad[i];
      if (pz[i] < ri) {
        // Coulomb friction with the velvet: the harder it is pressed down, the less it slides
        const press = ri - pz[i];
        pz[i] = ri;
        if (!held[i] && this.w[i] > 0) {
          const dx = px[i] - ox[i], dy = py[i] - oy[i], d = Math.hypot(dx, dy);
          const hold = MU_TRAY * press;
          if (d <= hold) { px[i] = ox[i]; py[i] = oy[i]; }
          else { const k = hold / d; px[i] -= dx * k; py[i] -= dy * k; }
        }
      }
      if (px[i] < ri) px[i] = ri; else if (px[i] > W - ri) px[i] = W - ri;
      if (py[i] < ri) py[i] = ri; else if (py[i] > H - ri) py[i] = H - ri;
      if (box) {
        const dx = px[i] - box.cx, dy = py[i] - box.cy, d = Math.hypot(dx, dy);
        if (d > box.r) { px[i] = box.cx + dx / d * box.r; py[i] = box.cy + dy / d * box.r; }
        if (pz[i] > box.z) pz[i] = box.z;
      }
    }
  }

  substep() {
    const { px, py, pz, ox, oy, oz } = this;
    for (let i = 0; i < this.N; i++) {
      if (this.held[i]) continue;
      if (this.rest[i] >= SLEEP) { ox[i] = px[i]; oy[i] = py[i]; oz[i] = pz[i]; continue; }
      let vx = px[i] - ox[i], vy = py[i] - oy[i], vz = pz[i] - oz[i];
      if (this.waking[i] && this.nearHeld[i]) this.waking[i] = 0;
      if (this.waking[i]) {
        // just woke up: bleed off the stored push instead of springing
        this.waking[i]--;
        const cap = WAKE_SPEED / 60 / this.sub;
        vx *= 0.6; vy *= 0.6; vz *= 0.6;
        const v = Math.sqrt(vx * vx + vy * vy + vz * vz);
        if (v > cap) { const k = cap / v; vx *= k; vy *= k; vz *= k; }
      }
      if (pz[i] <= this.rad[i] + 0.6) { vx *= this.gk || (this.gk = Math.pow(GROUND_KEEP, SUB / this.sub)); vy *= this.gk; } else { vx *= 0.995; vy *= 0.995; vz *= 0.995; }
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (sp > this.vmax) { const k = this.vmax / sp; vx *= k; vy *= k; vz *= k; }
      ox[i] = px[i]; oy[i] = py[i]; oz[i] = pz[i];
      px[i] += vx; py[i] += vy; pz[i] += vz - this.grav;
    }
    this.touch.fill(0);
    const rest = this.rest, sa = this.sa, sb = this.sb, aw = this.awake;
    const act = this.act, broken = this.broken; let na = 0;
    for (let q = 0; q < this.S; q++) { const on = !broken[q] && (rest[sa[q]] < SLEEP || rest[sb[q]] < SLEEP); aw[q] = on ? 1 : 0; if (on) act[na++] = q; }
    this.nAct = na;
    for (const gr of this.grabs) {
      const g = gr.i;
      ox[g] = px[g]; oy[g] = py[g]; oz[g] = pz[g];
      let dx = gr.tx - px[g], dy = gr.ty - py[g], dz = gr.tz - pz[g];
      const l = Math.hypot(dx, dy);
      const st = (gr.step || GRAB_STEP) * SUB / this.sub;
      if (l > st) { dx *= st / l; dy *= st / l; }
      if (gr.step) { if (dz > st) dz = st; else if (dz < -st) dz = -st; }
      else {
        // lift over LIFT_TIME with an ease-in-out curve so the chain is raised, not flicked
        if (gr.lt === undefined) { gr.lt = 0; gr.z0 = pz[g]; }
        gr.lt = Math.min(1, gr.lt + 1 / (60 * this.sub * LIFT_TIME));
        const e = gr.lt * gr.lt * (3 - 2 * gr.lt);
        dz = gr.z0 + (gr.tz - gr.z0) * e - pz[g];
      }
      gr.bx = px[g]; gr.by = py[g]; gr.bz = pz[g];
      px[g] += dx; py[g] += dy; pz[g] += dz;
    }
    this.solveConstraints(false);
    this.solveConstraints(true);
    this.solveCollisions();
    this.solveConstraints(false);
    this.solveConstraints(true);
    if (this.twoPass) this.solveCollisions();
    this.strainLimit(false);
    this.strainLimit(true);
    this.strainLimit(false);
    this.strainLimit(true);
    this.solveCollisions();
    this.bounds();
    // taut chain: the finger slips instead of stretching the metal
    for (const gr of this.grabs) {
      const g = gr.i;
      const ch = this.chainOf(g);
      let mx = 0;
      for (let k = Math.max(ch.start, g - 4); k < Math.min(ch.start + ch.n - 1, g + 4); k++) {
        const l = Math.hypot(px[k + 1] - px[k], py[k + 1] - py[k], pz[k + 1] - pz[k]) / ch.d - 1;
        if (l > mx) mx = l;
      }
      gr.taut = mx;
      this.w[g] = mx > SLIP ? 1 : GRAB_W; // slipping finger gives way to the chain
      if (mx > SLIP * 1.6) {
        const back = Math.min(1, (mx - SLIP * 1.6) / 0.05);
        px[g] += (gr.bx - px[g]) * back; py[g] += (gr.by - py[g]) * back; pz[g] += (gr.bz - pz[g]) * back;
      }
    }
    for (let i = 0; i < this.N; i++) {
      const m = Math.abs(px[i] - ox[i]) + Math.abs(py[i] - oy[i]) + Math.abs(pz[i] - oz[i]);
      const supported = pz[i] <= this.rad[i] + 0.6 || this.touch[i];
      if (this.held[i] || m > (supported ? 0.03 : 0.004)) {
        if (rest[i] >= SLEEP) this.waking[i] = WAKE_EASE * this.sub;
        this.rest[i] = 0;
      }
      else if (rest[i] < 60000) rest[i]++;
    }
  }
  wakeAll() { this.rest.fill(0); }
  // take a finished necklace off the tray: it stops colliding and is never picked again
  removeChain(ci) {
    const c = this.chains[ci]; if (c.removed) return;
    c.removed = true;
    for (let k = 0; k < c.n - 1; k++) this.broken[this.chainSeg(ci) + k] = 1;
    for (let i = c.start; i < c.start + c.n; i++) { this.held[i] = 1; this.w[i] = 0; this.gone[i] = 1; }
    for (const i of c.pends) { this.held[i] = 1; this.w[i] = 0; this.gone[i] = 1; for (let q = 0; q < this.S; q++) if (this.sb[q] === i) this.broken[q] = 1; }
  }
  chainSeg(ci) { let s = 0; for (let k = 0; k < ci; k++) s += this.chains[k].n - 1; return s; }
  chainOf(i) { return this.chains[this.ci[i]]; }

  markNearHeld() {
    this.nearHeld.fill(0);
    for (const gr of this.grabs) {
      const c = this.chainOf(gr.i), at = this.pendAt[gr.i] >= 0 ? this.pendAt[gr.i] : gr.i;
      const a = Math.max(c.start, at - NEAR_HELD), b = Math.min(c.start + c.n - 1, at + NEAR_HELD);
      for (let j = a; j <= b; j++) this.nearHeld[j] = 1;
      for (const p of c.pends) if (this.pendAt[p] >= a && this.pendAt[p] <= b) this.nearHeld[p] = 1;
    }
  }

  // which part of the tray is simulated this frame
  markFocus() {
    if (!this.focus) return;
    const { px, py, rest, held, chains, ci } = this;
    // the live area is kept on its own fine grid (8 px), so it can hug the pulled necklace closely
    const ZC = 8, zw = Math.ceil(this.W / ZC) + 1, zh = Math.ceil(this.H / ZC) + 1;
    const zone = this.zoneF || (this.zoneF = new Uint8Array(zw * zh)); this.zw = zw; this.zh = zh; this.ZC = ZC;
    zone.fill(0);
    const disc = (cx, cy, r, v) => {
      const gx = (cx / ZC) | 0, gy = (cy / ZC) | 0, rc = Math.ceil(r / ZC);
      for (let y = Math.max(0, gy - rc); y <= Math.min(zh - 1, gy + rc); y++) for (let x = Math.max(0, gx - rc); x <= Math.min(zw - 1, gx + rc); x++)
        if ((x - gx) ** 2 + (y - gy) ** 2 <= rc * rc && zone[y * zw + x] < v) zone[y * zw + x] = v;
    };
    // a finger that just let go leaves a live spot behind for a while, so the dropped chain can land
    const now = new Set(this.grabs);
    for (const g of this._lastGrabs || []) if (!now.has(g)) this.spots.push({ x: g.tx, y: g.ty, t: this.focusKeep });
    this._lastGrabs = [...this.grabs];
    for (const g of this.grabs) this.spots.push({ x: g.tx, y: g.ty, t: 1 });
    const keep = new Map();
    for (const p of this.spots) { if (p.t <= 0) continue; const k = ((p.x / 32) | 0) + ',' + ((p.y / 32) | 0); const o = keep.get(k); if (!o || o.t < p.t) keep.set(k, p); }
    this.spots = [...keep.values()]; for (const p of this.spots) p.t--;
    // zone values: 2 = live, 1 = edge band (wakes only when actually shoved, so nothing can sink through a frozen link)
    for (const p of this.spots) disc(p.x, p.y, this.focus + 16, 1);
    for (const p of this.spots) disc(p.x, p.y, this.focus, 2);
    // the held necklace is always live, and so is whatever lies within contact reach of its moving links
    const live = new Uint8Array(chains.length);
    for (const g of this.grabs) live[ci[g.i]] = 1;
    const reach = this.reachLive || 20;
    for (let c = 0; c < chains.length; c++) {
      if (!live[c] || this.focusChain === false) continue;
      const ch = chains[c];
      for (let i = ch.start; i < ch.start + ch.n; i++) {
        if (rest[i] >= SLEEP && !held[i]) continue;
        disc(px[i], py[i], reach + 16, 1);
      }
      for (let i = ch.start; i < ch.start + ch.n; i++) {
        if (rest[i] >= SLEEP && !held[i]) continue;
        disc(px[i], py[i], reach, 2);
      }
    }
    this.liveChain = live;
  }
  // tiers: only the necklaces in `free` can move; the rest of the mountain is fixed scenery (it still blocks, but never
  // moves and costs nothing) until it is unlocked. lockTiers(null) unlocks everything.
  lockTiers(free) {
    this.locked = free ? Uint8Array.from(this.chains, (c, k) => free.has(k) ? 0 : 1) : null;
    for (let i = 0; i < this.N; i++) { const L = this.locked && this.locked[this.ci[i]]; if (!this.held[i]) this.w[i] = L ? 0 : 1; if (L) this.rest[i] = 60000; }
  }
  topChains(k) { // the k necklaces lying highest on average
    return new Set(this.chains.map((c, ci) => { let z = 0; for (let i = c.start; i < c.start + c.n; i++) z += this.pz[i]; return [z / c.n, ci]; }).sort((a, b) => b[0] - a[0]).slice(0, k).map(x => x[1]));
  }
  // links outside the live area stay asleep (they can still be pushed, but don't move by themselves)
  holdOutside() {
    if (!this.focus) { if (this.locked) for (let i = 0; i < this.N; i++) if (this.locked[this.ci[i]]) this.rest[i] = 60000; return; }
    const { zoneF: zone, zw, zh, ZC, px, py, rest, ci, liveChain, touch } = this;
    for (let i = 0; i < this.N; i++) {
      if (this.locked && this.locked[ci[i]]) { rest[i] = 60000; continue; }
      if (rest[i] >= SLEEP || liveChain[ci[i]]) continue;
      let gx = (px[i] / ZC) | 0, gy = (py[i] / ZC) | 0;
      if (gx < 0) gx = 0; else if (gx >= zw) gx = zw - 1; if (gy < 0) gy = 0; else if (gy >= zh) gy = zh - 1;
      const z = zone[gy * zw + gx];
      if (!z || (z === 1 && !touch[i])) rest[i] = SLEEP;
    }
  }

  step() {
    this.markNearHeld();
    this.markFocus();
    // stack the collision grid in height only when the heap is tall enough for it to pay off
    let zt = 0; for (let i = 0; i < this.N; i++) if (this.pz[i] > zt) zt = this.pz[i];
    this.GD = zt > (this.tallAt || 6) * this.C ? this.GD0 : 1;
    let mx = 0, ms = -1;
    for (let k = 0; k < this.sub; k++) { this.holdOutside(); this.substep(); }
    const { px, py, pz, sa, sb } = this;
    for (let s = 0; s < this.S; s++) {
      if (this.broken[s]) { this.stretch[s] = 0; continue; }
      const a = sa[s], b = sb[s];
      const l = Math.hypot(px[b] - px[a], py[b] - py[a], pz[b] - pz[a]);
      const st = l / this.len[s] - 1;
      this.stretch[s] = st;
      if (st > mx) { mx = st; ms = s; }
    }
    this.maxStretch = mx; this.maxSeg = ms;
    return mx;
  }


  // ---- is a necklace really untangled? (so it may be closed into a loop) ----
  // Against each other necklace: every crossing between the two goes the same way, so one simply lies on top of
  // the other and can be lifted off. With itself: closing it with a strand that passes over everything gives an
  // unknotted loop (knot determinant 1). Loose twists, kinks and a chain lying across another don't count.
  // Returns { free, woven: [[x, y], ...] spots worth pointing at when it isn't }.
  tangleCheck(ci) {
    const c = this.chains[ci], { px, py, pz, sa, sb, sc, sk, C, gw, gh, head, next, broken, pendSeg } = this;
    const seg0 = this.chainSeg(ci), nS = c.n - 1;
    this.buildGrid();
    const side = new Map(), spots = new Map(), self = [];
    for (let k = 0; k < nS; k++) {
      const s = seg0 + k; if (broken[s]) continue;
      const a0 = sa[s], a1 = sb[s];
      const mx = (px[a0] + px[a1]) * 0.5, my = (py[a0] + py[a1]) * 0.5;
      const gx = (mx / C) | 0, gy = (my / C) | 0;
      for (let yy = Math.max(0, gy - 1); yy <= Math.min(gh - 1, gy + 1); yy++)
        for (let xx = Math.max(0, gx - 1); xx <= Math.min(gw - 1, gx + 1); xx++)
          for (let t = head[yy * gw + xx]; t !== -1; t = next[t]) {
            if (t === s || pendSeg[t] || broken[t]) continue;
            const mine = sc[t] === ci;
            if (mine && (t < s || Math.abs(sk[t] - k) <= 1)) continue;
            const b0 = sa[t], b1 = sb[t];
            const hit = segHit(px[a0], py[a0], px[a1], py[a1], px[b0], py[b0], px[b1], py[b1]); if (!hit) continue;
            const [u, v] = hit;
            const za = pz[a0] + (pz[a1] - pz[a0]) * u, zb = pz[b0] + (pz[b1] - pz[b0]) * v;
            if (mine) self.push({ p: k + u, q: sk[t] + v, pOver: za > zb, x: px[a0] + (px[a1] - px[a0]) * u, y: py[a0] + (py[a1] - py[a0]) * u });
            else {
              const o = sc[t]; side.set(o, (side.get(o) || 0) | (za > zb ? 1 : 2));
              if (!spots.has(o)) spots.set(o, []);
              spots.get(o).push([px[a0] + (px[a1] - px[a0]) * u, py[a0] + (py[a1] - py[a0]) * u]);
            }
          }
    }
    // strict rule: the clasp only closes once the necklace crosses nothing at all, seen from above
    if (STRICT_FREE) {
      const other = []; for (const v of spots.values()) other.push(...v);
      if (other.length) return { free: false, woven: other, reason: 'woven' };
      if (self.length) return { free: false, woven: self.map(e => [e.x, e.y]), reason: 'knot' };
      return { free: true, woven: [] };
    }
    const woven = [];
    for (const [o, m] of side) if (m === 3) woven.push(...spots.get(o));
    if (woven.length) return { free: false, woven, reason: 'woven' };
    // closing strand from the last link straight back to the first, above everything: it crosses the chain only as the over-strand
    const ex = px[c.start + nS], ey = py[c.start + nS], bx = px[c.start], by = py[c.start];
    const X = self.map(e => e.pOver ? { over: e.p, under: e.q, x: e.x, y: e.y } : { over: e.q, under: e.p, x: e.x, y: e.y });
    for (let k = 1; k < nS - 1; k++) {
      const a0 = c.start + k, a1 = a0 + 1;
      const hit = segHit(ex, ey, bx, by, px[a0], py[a0], px[a1], py[a1]);
      if (hit) X.push({ over: nS + hit[0], under: k + hit[1], x: 0, y: 0 });
    }
    if (knotDet(X) === 1) return { free: true, woven: [] };
    return { free: false, woven: X.filter(e => e.over < nS).map(e => [e.x, e.y]), reason: 'knot' };
  }

  // number of crossings in the top-down projection
  crossings() {
    this.buildGrid();
    const { px, py, sa, sb, sc, sk, C, gw, gh, head, next } = this;
    let count = 0;
    const flags = this.crossFlag || (this.crossFlag = new Uint8Array(this.S));
    flags.fill(0);
    const pendSeg = this.pendSeg;
    for (let s = 0; s < this.S; s++) {
      if (this.broken[s] || pendSeg[s]) continue; // a stone lying on its chain isn't a tangle
      const a0 = sa[s], a1 = sb[s];
      const mx = (px[a0] + px[a1]) * 0.5, my = (py[a0] + py[a1]) * 0.5;
      const gx = (mx / C) | 0, gy = (my / C) | 0;
      for (let yy = Math.max(0, gy - 1); yy <= Math.min(gh - 1, gy + 1); yy++)
        for (let xx = Math.max(0, gx - 1); xx <= Math.min(gw - 1, gx + 1); xx++)
          for (let t = head[yy * gw + xx]; t !== -1; t = next[t]) {
            if (t <= s || pendSeg[t]) continue;
            if (sc[t] === sc[s] && Math.abs(sk[t] - sk[s]) <= 1) continue;
            const b0 = sa[t], b1 = sb[t];
            const o1 = orient(px[a0], py[a0], px[a1], py[a1], px[b0], py[b0]);
            const o2 = orient(px[a0], py[a0], px[a1], py[a1], px[b1], py[b1]);
            const o3 = orient(px[b0], py[b0], px[b1], py[b1], px[a0], py[a0]);
            const o4 = orient(px[b0], py[b0], px[b1], py[b1], px[a1], py[a1]);
            if (o1 * o2 < 0 && o3 * o4 < 0) { count++; flags[s] = 1; flags[t] = 1; }
          }
    }
    return count;
  }

  energy() {
    let e = 0;
    for (let i = 0; i < this.N; i++) e += Math.abs(this.px[i] - this.ox[i]) + Math.abs(this.py[i] - this.oy[i]) + Math.abs(this.pz[i] - this.oz[i]);
    return e / this.N;
  }
}
function orient(ax, ay, bx, by, cx, cy) { return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax); }

if (typeof module !== 'undefined') module.exports = { knotDet, PEND_R, PEND_L, setTune: (a, b, c) => { SLIP = a; GROUND_KEEP = b; if (c !== undefined) GRAV_ACC = c; }, Sim, R, D, LIFT, mulberry32 };
