// A small 3D player for the Cosmetics tab: the player's own skin with a cape, wings, head piece, trail and pet, drawn with WebGL.
// It uses the same shapes, sizes and motion as the Anti-Horizon client mod draws in game (CosmeticsLayer.java), so
// what you see here is what others see. Model space is Minecraft's: 1 unit = 1 skin pixel, y down, the face at -z.
"use strict";

const Preview3D = (() => {
  // ---------------------------------------------------------------- maths (column-major 4x4)
  const I = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  function mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++)
      for (let r = 0; r < 4; r++)
        o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    return o;
  }
  const T = (x, y, z) => { const m = I(); m[12] = x; m[13] = y; m[14] = z; return m; };
  const S = (x, y, z) => { const m = I(); m[0] = x; m[5] = y; m[10] = z; return m; };
  const RX = (a) => { const c = Math.cos(a), s = Math.sin(a), m = I(); m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m; };
  const RY = (a) => { const c = Math.cos(a), s = Math.sin(a), m = I(); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m; };
  const RZ = (a) => { const c = Math.cos(a), s = Math.sin(a), m = I(); m[0] = c; m[1] = s; m[4] = -s; m[5] = c; return m; };
  const chain = (...ms) => ms.reduce((a, b) => mul(a, b));
  const deg = (d) => (d * Math.PI) / 180;
  function point(m, x, y, z) {
    return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
  }
  function dir(m, x, y, z) {
    const v = [m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z];
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  }
  function perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2), m = new Float32Array(16);
    m[0] = f / aspect; m[5] = f; m[10] = (far + near) / (near - far); m[11] = -1; m[14] = (2 * far * near) / (near - far);
    return m;
  }
  // Minecraft's model space (y down, face at -z) into WebGL's (y up, the camera looking down -z at the face).
  const FLIP = S(1, -1, -1);

  // ---------------------------------------------------------------- drawing batches

  class Batch {
    constructor(tex, mode) { this.tex = tex; this.mode = mode; this.v = []; }
    // Four corners (a, b, c, d) in the given matrix, with their texture coordinates, at an opacity.
    quad(m, a, b, c, d, ua, ub, uc, ud, n, alpha = 1) {
      const nn = dir(m, n[0], n[1], n[2]);
      const pa = point(m, ...a), pb = point(m, ...b), pc = point(m, ...c), pd = point(m, ...d);
      for (const [p, uv] of [[pa, ua], [pb, ub], [pc, uc], [pa, ua], [pc, uc], [pd, ud]]) this.v.push(p[0], p[1], p[2], uv[0], uv[1], nn[0], nn[1], nn[2], alpha);
    }
  }

  /**
   * A Minecraft box (as in a skin) of w x h x d at (x, y, z), its texture laid out from (u, v) on a texW x texH sheet,
   * grown by `grow` on every side (the skin's outer layer).
   */
  function skinBox(b, m, x, y, z, w, h, d, u, v, grow = 0, texW = 64, texH = 64) {
    const x0 = x - grow, y0 = y - grow, z0 = z - grow, x1 = x + w + grow, y1 = y + h + grow, z1 = z + d + grow;
    const uv = (pu, pv) => [pu / texW, pv / texH];
    // A hair inside each patch: right on its edge, the neighbour's pixels would show as thin stray lines.
    const e = 0.12;
    const r = (pu, pv, pw, ph) => [uv(pu + e, pv + e), uv(pu + pw - e, pv + e), uv(pu + pw - e, pv + ph - e), uv(pu + e, pv + ph - e)];
    let q;
    q = r(u + d, v + d, w, h); b.quad(m, [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], ...q, [0, 0, -1]); // front
    q = r(u + d + w + d, v + d, w, h); b.quad(m, [x1, y0, z1], [x0, y0, z1], [x0, y1, z1], [x1, y1, z1], ...q, [0, 0, 1]); // back
    q = r(u, v + d, d, h); b.quad(m, [x0, y0, z1], [x0, y0, z0], [x0, y1, z0], [x0, y1, z1], ...q, [-1, 0, 0]); // right side
    q = r(u + d + w, v + d, d, h); b.quad(m, [x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0], ...q, [1, 0, 0]); // left side
    q = r(u + d, v, w, d); b.quad(m, [x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0], ...q, [0, -1, 0]); // top
    q = r(u + d + w, v, w, d); b.quad(m, [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], ...q, [0, 1, 0]); // bottom
  }

  // ---------------------------------------------------------------- the player and the cosmetics

  /** Draws the player, posed (an emote blended in, if one plays); returns the body's and head's matrices. */
  function player(batches, skinTex, slim, t, play, seconds, walk) {
    const base = batches.get(skinTex, 0);
    const swing = Math.sin(t * 0.067) * 0.05, out = Math.cos(t * 0.09) * 0.05 + 0.05;
    const P = posed(play, seconds, swing, out, walk);
    const M = (q) => chain(T(q.p[0], q.p[1], q.p[2]), RZ(q.r[2]), RY(q.r[1]), RX(q.r[0]));
    const aw = slim ? 3 : 4;
    const parts = [
      // matrix, box, inner uv, outer uv
      [M(P.head), [-4, -8, -4, 8, 8, 8], [0, 0], [32, 0], 0.5], // head + hat
      [M(P.body), [-4, 0, -2, 8, 12, 4], [16, 16], [16, 32], 0.25], // body + jacket
      [M(P.rightArm), [slim ? -2 : -3, -2, -2, aw, 12, 4], [40, 16], [40, 32], 0.25], // right arm
      [M(P.leftArm), [-1, -2, -2, aw, 12, 4], [32, 48], [48, 48], 0.25], // left arm
      [M(P.rightLeg), [-2, 0, -2, 4, 12, 4], [0, 16], [0, 32], 0.25], // right leg
      [M(P.leftLeg), [-2, 0, -2, 4, 12, 4], [16, 48], [0, 48], 0.25], // left leg
    ];
    const outer = batches.get(skinTex, 0);
    for (const [m, [x, y, z, w, h, d], [u, v], [ou, ov], grow] of parts) {
      skinBox(base, mul(FLIP, m), x, y, z, w, h, d, u, v);
      skinBox(outer, mul(FLIP, m), x, y, z, w, h, d, ou, ov, grow);
    }
    return { body: mul(FLIP, M(P.body)), head: mul(FLIP, M(P.head)) };
  }

  // ---------------------------------------------------------------- emotes
  // Played exactly as the client mod plays them (Emotes.java), from the same emotes.json: keys eased into each other,
  // blended in over a quarter second and out over 0.3.
  const FADE_IN = 0.25, FADE_OUT = 0.3;

  function emoteValue(e, ch, t) {
    let before = null, after = null;
    for (const k of e.keys) {
      if (!(ch in k)) continue;
      if (k.t <= t) before = k;
      else { after = k; break; }
    }
    const v = (k) => (Array.isArray(k[ch]) ? k[ch] : [k[ch]]);
    if (!before && !after) return null;
    if (!before) return v(after);
    if (!after) return v(before);
    const f = smooth((t - before.t) / (after.t - before.t));
    const a = v(before), b = v(after);
    return a.map((x, i) => x + (b[i] - x) * f);
  }

  /** Each part's place (pixels) and turn (radians, x y z): standing still, with the emote playing blended in. */
  function posed(play, seconds, swing, out, walk) {
    const P = {
      head: { p: [0, 0, 0], r: [0, 0, 0] },
      body: { p: [0, 0, 0], r: [0, 0, 0] },
      rightArm: { p: [-5, 2, 0], r: [swing, 0, out] },
      leftArm: { p: [5, 2, 0], r: [-swing, 0, -out] },
      rightLeg: { p: [-1.9, 12, 0], r: [0, 0, 0] },
      leftLeg: { p: [1.9, 12, 0], r: [0, 0, 0] },
    };
    if (walk != null) {
      // Minecraft's walk: legs swing 0.6 radians each way, arms the other way a little less.
      const c = Math.cos(walk);
      P.rightLeg.r[0] = c * 0.6; P.leftLeg.r[0] = -c * 0.6;
      P.rightArm.r[0] = -c * 0.45 + swing; P.leftArm.r[0] = c * 0.45 - swing;
    }
    if (!play) return P;
    const e = play.emote, age = seconds - play.start;
    let w = smooth(age / FADE_IN);
    if (!e.loop) w *= smooth((e.length - age) / FADE_OUT);
    if (play.stopped) w *= 1 - smooth((seconds - play.stopped) / FADE_OUT);
    if (w <= 0) return P;
    const t = e.loop ? age % e.length : Math.min(age, e.length);
    for (const [name, part] of Object.entries(P)) {
      const r = emoteValue(e, name, t);
      if (r) part.r = part.r.map((v, i) => v + (deg(r[i]) - v) * w);
      const o = emoteValue(e, `${name}Pos`, t);
      if (o) part.p = part.p.map((v, i) => v + o[i] * w);
    }
    const lean = emoteValue(e, "lean", t);
    if (lean) {
      // Bends forward at the hips: the body turns there, and the head and arms go with it.
      const a = deg(lean[0]) * w, down = 1 - Math.cos(a), fwd = Math.sin(a);
      for (const [name, dist] of [["body", 12], ["head", 12], ["rightArm", 10], ["leftArm", 10]]) {
        P[name].r[0] += a;
        P[name].p[1] += dist * down;
        P[name].p[2] -= dist * fwd;
      }
    }
    const bob = emoteValue(e, "bob", t);
    if (bob) for (const part of Object.values(P)) part.p[1] += bob[0] * w;
    return P;
  }

  // What's worn moves with the body and the head (both are FLIP standing still).
  let BODY = FLIP, HEAD = FLIP;

  // The cape, as the client mod draws it (CosmeticsLayer.java): hung 2 pixels behind the body and swung like
  // Minecraft's, the inside and edges still, the outside the sharp face picture with a second copy over it that turns
  // around the black hole, shown only where the disk is.
  const COLS = 24, ROWS = 38, TURN_SECONDS = 8;
  const smooth = (x) => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  function disk(f, s, t, turn) {
    const aspect = 1.6, dx = s - f.x, dy = (t - f.y) * aspect;
    const tilt = deg(f.tilt), ca = Math.cos(tilt), sa = Math.sin(tilt);
    const ex = dx * ca + dy * sa, ey = (-dx * sa + dy * ca) / f.ratio;
    const r = Math.hypot(ex, ey);
    const inner = smooth((Math.hypot(dx, dy) - f.hole * 1.15) / (f.hole * 0.45));
    const outer = 1 - smooth((r - f.outer * 0.6) / (f.outer * 0.4));
    const c = Math.cos(turn), sn = Math.sin(turn);
    const rx = ex * c - ey * sn, ry = (ex * sn + ey * c) * f.ratio;
    const u = f.x + rx * ca - ry * sa, v = f.y + (rx * sa + ry * ca) / aspect;
    const edge = Math.min(u, 1 - u, v, 1 - v);
    return [u, v, inner * outer * smooth(edge / 0.22)];
  }

  /** A Minecraft cape: the plain 10 by 16 cloth from its own sheet, swaying like the others. */
  function minecraftCape(batches, sheet, t) {
    if (!sheet) return;
    const lean = 5 + Math.sin(t * 0.05) * 3, lean2 = Math.sin(t * 0.031) * 5;
    const m = chain(BODY, T(0, 0, 2), RX(deg(6 + lean / 2)), RZ(deg(lean2 / 2)), RY(deg(180 - lean2 / 2)));
    const r = (u, v, w, h) => [[u / 64, v / 32], [(u + w) / 64, v / 32], [(u + w) / 64, (v + h) / 32], [u / 64, (v + h) / 32]];
    const sb = batches.get(sheet, 0);
    sb.quad(m, [-5, 0, -1], [5, 0, -1], [5, 16, -1], [-5, 16, -1], ...r(1, 1, 10, 16), [0, 0, -1]); // outside
    sb.quad(m, [5, 0, 0], [-5, 0, 0], [-5, 16, 0], [5, 16, 0], ...r(12, 1, 10, 16), [0, 0, 1]); // inside
    sb.quad(m, [-5, 0, 0], [-5, 0, -1], [-5, 16, -1], [-5, 16, 0], ...r(0, 1, 1, 16), [-1, 0, 0]);
    sb.quad(m, [5, 0, -1], [5, 0, 0], [5, 16, 0], [5, 16, -1], ...r(11, 1, 1, 16), [1, 0, 0]);
    sb.quad(m, [-5, 0, 0], [5, 0, 0], [5, 0, -1], [-5, 0, -1], ...r(1, 0, 10, 1), [0, -1, 0]);
    sb.quad(m, [-5, 16, -1], [5, 16, -1], [5, 16, 0], [-5, 16, 0], ...r(11, 0, 10, 1), [0, 1, 0]);
  }

  function cape(batches, sheet, face, f, t, seconds) {
    if (!sheet || !face || !f) return;
    // The game swings it from the player's movement; here it sways gently.
    const lean = 5 + Math.sin(t * 0.05) * 3, lean2 = Math.sin(t * 0.031) * 5;
    const m = chain(BODY, T(0, 0, 2), RX(deg(6 + lean / 2)), RZ(deg(lean2 / 2)), RY(deg(180 - lean2 / 2)));
    const U = (u) => u / 64, V = (v) => v / 32;
    const r = (u, v, w, h) => [[U(u), V(v)], [U(u + w), V(v)], [U(u + w), V(v + h)], [U(u), V(v + h)]];
    const sb = batches.get(sheet, 0);
    sb.quad(m, [5, 0, 0], [-5, 0, 0], [-5, 16, 0], [5, 16, 0], ...r(12, 1, 10, 16), [0, 0, 1]); // inside
    sb.quad(m, [-5, 0, -1], [-5, 0, 0], [-5, 16, 0], [-5, 16, -1], ...r(0, 1, 1, 16), [-1, 0, 0]);
    sb.quad(m, [5, 0, 0], [5, 0, -1], [5, 16, -1], [5, 16, 0], ...r(11, 1, 1, 16), [1, 0, 0]);
    sb.quad(m, [-5, 0, 0], [5, 0, 0], [5, 0, -1], [-5, 0, -1], ...r(1, 0, 10, 1), [0, -1, 0]);
    sb.quad(m, [-5, 16, -1], [5, 16, -1], [5, 16, 0], [-5, 16, 0], ...r(11, 0, 10, 1), [0, 1, 0]);
    const turn = 2 * Math.PI * ((seconds / TURN_SECONDS) % 1) * f.spin;
    const at = [];
    for (let j = 0; j <= ROWS; j++) for (let i = 0; i <= COLS; i++) at.push(disk(f, i / COLS, j / ROWS, turn));
    // The still picture, dimmed where the disk is; then the turning copy added on top as light, only there.
    const still = batches.get(face, 0), glow = batches.get(face, 2);
    const nn = dir(m, 0, 0, -1);
    for (let j = 0; j < ROWS; j++)
      for (let i = 0; i < COLS; i++) {
        const k = j * (COLS + 1) + i, p = [at[k], at[k + 1], at[k + COLS + 2], at[k + COLS + 1]];
        const x0 = -5 + (10 * i) / COLS, x1 = -5 + (10 * (i + 1)) / COLS, y0 = (16 * j) / ROWS, y1 = (16 * (j + 1)) / ROWS;
        const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        const any = p[0][2] + p[1][2] + p[2][2] + p[3][2] > 0;
        for (const [i1, i2, i3] of [[0, 1, 2], [0, 2, 3]]) {
          for (const q of [i1, i2, i3]) {
            const mm = p[q][2] * (f.mix ?? 1);
            const w = point(m, pts[q][0], pts[q][1], -1);
            still.v.push(w[0], w[1], w[2], (pts[q][0] + 5) / 10, pts[q][1] / 16, nn[0], nn[1], nn[2], 1 - mm);
            if (any) {
              const g = point(m, pts[q][0], pts[q][1], -1.02);
              glow.v.push(g[0], g[1], g[2], p[q][0], p[q][1], nn[0], nn[1], nn[2], mm);
            }
          }
        }
      }
  }

  /** A live cape: the same hang and sway, its outside a clip (the `crop` part of it: [x0, y0, x1, y1]). */
  function liveCape(batches, sheet, face, crop, t) {
    if (!sheet || !face) return;
    const lean = 5 + Math.sin(t * 0.05) * 3, lean2 = Math.sin(t * 0.031) * 5;
    const m = chain(BODY, T(0, 0, 2), RX(deg(6 + lean / 2)), RZ(deg(lean2 / 2)), RY(deg(180 - lean2 / 2)));
    const U = (u) => u / 64, V = (v) => v / 32;
    const r = (u, v, w, h) => [[U(u), V(v)], [U(u + w), V(v)], [U(u + w), V(v + h)], [U(u), V(v + h)]];
    const sb = batches.get(sheet, 0);
    sb.quad(m, [5, 0, 0], [-5, 0, 0], [-5, 16, 0], [5, 16, 0], ...r(12, 1, 10, 16), [0, 0, 1]);
    sb.quad(m, [-5, 0, -1], [-5, 0, 0], [-5, 16, 0], [-5, 16, -1], ...r(0, 1, 1, 16), [-1, 0, 0]);
    sb.quad(m, [5, 0, 0], [5, 0, -1], [5, 16, -1], [5, 16, 0], ...r(11, 1, 1, 16), [1, 0, 0]);
    sb.quad(m, [-5, 0, 0], [5, 0, 0], [5, 0, -1], [-5, 0, -1], ...r(1, 0, 10, 1), [0, -1, 0]);
    sb.quad(m, [-5, 16, -1], [5, 16, -1], [5, 16, 0], [-5, 16, 0], ...r(11, 0, 10, 1), [0, 1, 0]);
    // Its picture at full brightness, as in the game: a black face (it hides the inside), then the picture added as light.
    const [x0, y0, x1, y1] = crop;
    batches.get(face, 0).quad(m, [-5, 0, -1], [5, 0, -1], [5, 16, -1], [-5, 16, -1], [x0, y0], [x1, y0], [x1, y1], [x0, y1], [0, 0, -1], 0);
    batches.get(face, 2).quad(m, [-5, 0, -1.02], [5, 0, -1.02], [5, 16, -1.02], [-5, 16, -1.02], [x0, y0], [x1, y0], [x1, y1], [x0, y1], [0, 0, -1]);
  }

  // Jointed pixel wings, as the client mod draws them (CosmeticsLayer.java): shoulder, forearm and hand.
  // Drawn 1.25 times wider than the art; on the back, out to the sides, the tips about level with the shoulders.
  const WIDE = 1.25;
  const PIECES = [[6 * WIDE, 12, 0, 12, 24], [8 * WIDE, 15, 12, 16, 30], [11 * WIDE, 18, 28, 22, 36]];
  const REST = [[26, 16], [14, -6], [12, -12]];
  function wings(batches, tex, glow, t) {
    if (!tex) return;
    const b = batches.get(tex, 0), g = glow ? batches.get(glow, 2) : null;
    const pulse = 0.78 + 0.22 * Math.sin(t * 0.12);
    const rate = 0.07, beat = 3;
    for (const side of [-1, 1]) {
      let m = chain(BODY, T(side * 1.5, 2.0, 2.4));
      for (let k = 0; k < 3; k++) {
        const yaw = REST[k][0], roll = REST[k][1] + Math.sin(t * rate - k * 0.7) * beat * (k === 0 ? 1 : 0.7);
        if (k > 0) m = mul(m, T(side * PIECES[k - 1][0], 0, 0));
        m = chain(m, RY(deg(-side * yaw)), RZ(deg(-side * roll)));
        const [w, h, ax, aw, ah] = PIECES[k];
        const x = side * w, u0 = ax / 64, u1 = (ax + aw) / 64, v1 = ah / 64;
        b.quad(m, [0, -0.5, 0], [x, -0.5, 0], [x, h, 0], [0, h, 0], [u0, 0], [u1, 0], [u1, v1], [u0, v1], [0, 0, 1]);
        g?.quad(m, [0, -0.5, 0], [x, -0.5, 0], [x, h, 0], [0, h, 0], [u0, 0], [u1, 0], [u1, v1], [u0, v1], [0, 0, 1], pulse);
      }
    }
  }

  // ---------------------------------------------------------------- rigged wings
  // Wings made in Blockbench (tools/wings-import.py in the client): bones turning about absolute pivots, quads at their
  // rest places, and "idle" and "flap" animations. CosmeticsLayer.java plays them the same way.

  /** A channel's value at time t: its keyframes [t, x, y, z, ...], straight between them or smoothly (Catmull-Rom). */
  function sample(flat, t, smooth) {
    const n = flat.length / 4;
    const at = (i) => { const k = Math.max(0, Math.min(n - 1, i)) * 4; return [flat[k + 1], flat[k + 2], flat[k + 3]]; };
    if (n === 1 || t <= flat[0]) return at(0);
    if (t >= flat[(n - 1) * 4]) return at(n - 1);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (flat[mid * 4] <= t) lo = mid; else hi = mid; }
    const t0 = flat[lo * 4], t1 = flat[hi * 4], f = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    const a = at(lo), b = at(hi);
    if (!smooth) return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    const p0 = at(lo - 1), p3 = at(hi + 1), f2 = f * f, f3 = f2 * f;
    return [0, 1, 2].map((k) => 0.5 * (2 * a[k] + (-p0[k] + b[k]) * f + (2 * p0[k] - 5 * a[k] + 4 * b[k] - p3[k]) * f2 + (-p0[k] + 3 * a[k] - 3 * b[k] + p3[k]) * f3));
  }

  /** Every bone's matrix (body space) for an animation at a time in seconds. */
  function rigPose(rig, name, seconds) {
    const anim = rig.anims[name] || rig.anims.idle;
    const moved = rig.bones.map(() => [[0, 0, 0], [0, 0, 0], [1, 1, 1]]);
    if (anim) {
      const t = anim.loop ? seconds % anim.len : Math.min(seconds, anim.len);
      for (const [bone, kind, smooth, flat] of anim.ch) moved[bone][kind] = sample(flat, t, smooth);
    }
    const out = [];
    rig.bones.forEach(([parent, px, py, pz, rx, ry, rz], i) => {
      const [r, d, sc] = moved[i]; // per channel kind: 0 turn, 1 move, 2 scale (as the rig file and Rig.java have them)
      const local = chain(T(px + d[0], py + d[1], pz + d[2]), RZ(rz + r[2]), RY(ry + r[1]), RX(rx + r[0]), S(sc[0], sc[1], sc[2]), T(-px, -py, -pz));
      out.push(parent >= 0 ? mul(out[parent], local) : local);
    });
    return out;
  }

  function rigWings(batches, rig, tex, base, seconds, flying) {
    rigDraw(batches, rig, tex, base, seconds, flying ? "flap" : "idle");
  }

  /** A Blockbench rig (wings, or a hat) in one of its animations: solid faces, see-through ones (glass), glowing ones. */
  function rigDraw(batches, rig, tex, base, seconds, anim) {
    if (!rig || !tex) return;
    const solid = batches.get(tex, 0), clear = batches.get(tex, 1), light = batches.get(tex, 2);
    const see = rig.clearSet || (rig.clearSet = new Set(rig.clear || []));
    const pose = rigPose(rig, anim, seconds);
    const frames = rig.frames || 1;
    const frame = frames > 1 ? Math.floor((seconds * 20) / Math.max(1, rig.frametime)) % frames : 0;
    const v = (x) => (frames > 1 ? (frame + x) / frames : x);
    rig.quads.forEach((q, i) => {
      const bone = q[0], m = mul(base, pose[bone]);
      const glow = rig.bones[bone][7];
      (glow ? light : see.has(i) ? clear : solid).quad(m, [q[1], q[2], q[3]], [q[6], q[7], q[8]], [q[11], q[12], q[13]], [q[16], q[17], q[18]],
        [q[4], v(q[5])], [q[9], v(q[10])], [q[14], v(q[15])], [q[19], v(q[20])], [q[21], q[22], q[23]]);
    });
  }

  // Shapes the head pieces are made of (CosmeticsLayer.java has the same).
  function torus(b, m, r, a, alpha = 1, n = 40, k = 8) {
    const at = (i, j) => {
      const u = (2 * Math.PI * i) / n, v = (2 * Math.PI * j) / k;
      return [(r + a * Math.cos(v)) * Math.cos(u), a * Math.sin(v), (r + a * Math.cos(v)) * Math.sin(u)];
    };
    for (let i = 0; i < n; i++)
      for (let j = 0; j < k; j++)
        b.quad(m, at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1), [i / n, j / k], [(i + 1) / n, j / k], [(i + 1) / n, (j + 1) / k], [i / n, (j + 1) / k], [0, -1, 0], alpha);
  }
  /** A flat ring in x-z from `inner` to `r`, its texture mapped from the middle (a disk seen from above). */
  function flatRing(b, m, r, inner, alpha = 1, n = 48) {
    const k = inner / r;
    for (let i = 0; i < n; i++) {
      const a0 = (2 * Math.PI * i) / n, a1 = (2 * Math.PI * (i + 1)) / n;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      b.quad(m, [c0 * r, 0, s0 * r], [c1 * r, 0, s1 * r], [c1 * inner, 0, s1 * inner], [c0 * inner, 0, s0 * inner],
        [0.5 + c0 / 2, 0.5 + s0 / 2], [0.5 + c1 / 2, 0.5 + s1 / 2], [0.5 + (c1 * k) / 2, 0.5 + (s1 * k) / 2], [0.5 + (c0 * k) / 2, 0.5 + (s0 * k) / 2], [0, -1, 0], alpha);
    }
  }
  /** A box with one texture square ([u0, v0, u1, v1], 0 to 1) on all six faces. */
  function box(b, m, [x0, y0, z0, x1, y1, z1], [u0, v0, u1, v1], alpha = 1) {
    const q = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
    b.quad(m, [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], ...q, [0, 0, -1], alpha);
    b.quad(m, [x1, y0, z1], [x0, y0, z1], [x0, y1, z1], [x1, y1, z1], ...q, [0, 0, 1], alpha);
    b.quad(m, [x0, y0, z1], [x0, y0, z0], [x0, y1, z0], [x0, y1, z1], ...q, [-1, 0, 0], alpha);
    b.quad(m, [x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0], ...q, [1, 0, 0], alpha);
    b.quad(m, [x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0], ...q, [0, -1, 0], alpha);
    b.quad(m, [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], ...q, [0, 1, 0], alpha);
  }
  function sphere(b, m, r, n = 14, k = 9) {
    const at = (i, j) => {
      const u = (2 * Math.PI * i) / n, v = (Math.PI * j) / k - Math.PI / 2;
      return [r * Math.cos(v) * Math.cos(u), r * Math.sin(v), r * Math.cos(v) * Math.sin(u)];
    };
    for (let i = 0; i < n; i++)
      for (let j = 0; j < k; j++)
        b.quad(m, at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1), [0.5, 0.5], [0.5, 0.5], [0.5, 0.5], [0.5, 0.5], [0, -1, 0]);
  }
  // The three little worlds of Orbit: size, distance, the tilt of its path, speed (degrees a tick), where it starts.
  const PLANETS = [[1.3, 7.6, 14, 8, 2.2, 0], [1.0, 6.4, -22, -12, 3.1, 120], [0.7, 8.8, 30, 20, 1.6, 240]];
  const STARS = 10;

  function head(batches, item, tex, extra, t) {
    if (!tex || !item) return;
    const kind = item.kind || item.id;
    if (kind === "halo") {
      torus(batches.get(tex, 2), chain(HEAD, T(0, -11.6 + Math.sin(t * 0.08) * 0.35, 0)), 4.4, 0.55);
    } else if (kind === "accretion") {
      flatRing(batches.get(tex, 2), chain(HEAD, T(0, -4.5, 0), RX(deg(18)), RZ(deg(-9)), RY(deg(t * 1.8))), 11, 6.6);
    } else if (kind === "orbit") {
      const b = batches.get(tex, 0);
      PLANETS.forEach(([size, r, tx, tz, speed, phase], i) => {
        const m = chain(HEAD, T(0, -5, 0), RX(deg(tx)), RZ(deg(tz)), RY(deg(phase + t * speed)), T(r, 0, 0), RY(deg(t * 4)), RX(deg(t * 2.5)));
        box(b, m, [-size, -size, -size, size, size, size], [(i * 8) / 32, 0, (i * 8 + 8) / 32, 1]);
      });
    } else if (kind === "stars") {
      const b = batches.get(tex, 2);
      for (let i = 0; i < STARS; i++) {
        const size = 1.9 * (0.75 + 0.3 * Math.sin(t * 0.22 + i * 1.9));
        const m = chain(HEAD, T(0, -9.8 + Math.sin(t * 0.07 + i) * 0.35, 0), RY(deg(t * 1.2 + (i * 360) / STARS)), T(5.4, 0, 0), RY(deg(-t * 1.2 - (i * 360) / STARS)));
        const tw = 0.7 + 0.3 * Math.sin(t * 0.3 + i * 2.3);
        b.quad(m, [-size, -size, 0], [size, -size, 0], [size, size, 0], [-size, size, 0], [0, 0], [1, 0], [1, 1], [0, 1], [0, 0, -1], tw);
        b.quad(m, [0, -size, -size], [0, -size, size], [0, size, size], [0, size, -size], [0, 0], [1, 0], [1, 1], [0, 1], [1, 0, 0], tw);
      }
    } else if (kind === "singularity") {
      const at = chain(HEAD, T(0, -14.2 + Math.sin(t * 0.06) * 0.4, 0));
      if (extra.core) sphere(batches.get(extra.core, 0), at, 1.7);
      if (extra.ring) {
        const rb = batches.get(extra.ring, 2);
        torus(rb, chain(at, RX(deg(90))), 2.0, 0.16, 1, 32, 6);
        torus(rb, chain(at, RX(deg(90)), RZ(deg(90))), 2.0, 0.16, 0.55, 32, 6);
      }
      flatRing(batches.get(tex, 2), chain(at, RX(deg(24)), RZ(deg(-8)), RY(deg(t * 3))), 6.0, 2.2, 1.7);
    } else if (kind === "model") {
      const solid = batches.get(tex, 0), light = batches.get(tex, 2);
      for (const bx of item.boxes || []) {
        const [px, py, pz] = bx.p || [0, 0, 0], [rx, ry, rz] = bx.r || [0, 0, 0];
        const m = chain(HEAD, T(px, py, pz), RZ(deg(rz)), RY(deg(ry)), RX(deg(rx)), T(-px, -py, -pz));
        box(bx.glow ? light : solid, m, bx.b, bx.uv.map((v) => v / 32), bx.glow ? 0.85 + 0.15 * Math.sin(t * 0.15) : 1);
      }
    }
  }

  // ---------------------------------------------------------------- trails and pets
  // Trails follow your footsteps and pets float at your shoulder, as the client mod draws them (TrailsLayer.java,
  // PetLayer.java read the same catalog entries). The game moves particles in the world; here the player walks on the
  // spot and the world slides past at walking speed, so a trail streams out behind just as it would.
  //
  // A trail in the catalog: { sheet (cells across its sprite sheet), head?, emit: [...], ribbon? }
  //   head:   a Blockbench rig (rigs/trail/<id>.json) that rides behind your heels: { at, scale, spin (degrees a second
  //           it rolls), face and sway (degrees it turns about y, and swings either side of that), bob, glow }
  //   emit:   particle emitters: { rate (a second), life [min, max], size [start, end], cells [...], at [x, y, z] and
  //           spread [x, y, z] (pixels, your model space), vel [x, y, z] and vary (pixels a second), gravity, drag,
  //           spin [min, max] (degrees a second), blend (1 see-through, 2 glow), fade (0..1, the share of its life
  //           spent fading out), jitter: { every, x, y } (snaps sideways every so often), flicker (chance of hiding
  //           at each snap), from: "head" (emit from where the head piece is) }
  //   ribbon: curtains that hang from the footsteps: { band: [v0, v1] (rows of the sheet), every (seconds between
  //           points), life, layers: [{ height, side, sway, wave, speed, phase, band, alpha }] }

  const WALK_SPEED = 69; // pixels a second: Minecraft's walking speed (4.317 blocks a second)
  const rnd = (a, b) => a + Math.random() * (b - a);
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  /** A camera-facing square: centre (GL space), half size, turn (radians), cell of an n x n sheet, opacity. */
  function sprite(b, cam, c, half, turn, cell, n, alpha, stretch = 1) {
    const cs = Math.cos(turn), sn = Math.sin(turn);
    const r = cam.right.map((v, i) => (v * cs + cam.up[i] * sn) * half * stretch);
    const u = cam.up.map((v, i) => (v * cs - cam.right[i] * sn) * half);
    const at = (sx, sy) => [c[0] + r[0] * sx + u[0] * sy, c[1] + r[1] * sx + u[1] * sy, c[2] + r[2] * sx + u[2] * sy];
    b.noHalo = true; // particles don't get the Wardrobe's starlight rim
    const e = 0.004, cx = (cell % n) / n, cy = Math.floor(cell / n) / n, w = 1 / n;
    b.quad(I(), at(-1, 1), at(1, 1), at(1, -1), at(-1, -1),
      [cx + e, cy + e], [cx + w - e, cy + e], [cx + w - e, cy + w - e], [cx + e, cy + w - e], cam.toward, alpha);
  }

  /** Particles in the world (model space, y down; the player stands at z = -walked). */
  class Particles {
    constructor() { this.list = []; }
    add(p) { if (this.list.length < 900) this.list.push(p); }
    step(dt, seconds) {
      for (const p of this.list) {
        p.age += dt;
        const drag = Math.exp(-(p.drag || 0) * dt);
        p.v[0] *= drag; p.v[1] *= drag; p.v[2] *= drag;
        p.v[1] += (p.gravity || 0) * dt;
        p.p[0] += p.v[0] * dt; p.p[1] += p.v[1] * dt; p.p[2] += p.v[2] * dt;
        p.turn += (p.spin || 0) * dt;
        if (p.wobble) p.p[0] += Math.sin(seconds * 7 + p.seed * 9) * p.wobble * dt;
        if (p.jitter && seconds >= p.nextJitter) {
          p.nextJitter = seconds + p.jitter.every * rnd(0.6, 1.4);
          p.off = [rnd(-1, 1) * p.jitter.x, rnd(-1, 1) * (p.jitter.y || 0)];
          p.hidden = Math.random() < (p.flicker || 0);
        }
      }
      this.list = this.list.filter((p) => p.age < p.life);
    }
    draw(batches, cam, walked) {
      for (const p of this.list) {
        if (p.hidden || !p.tex) continue;
        const k = p.age / p.life;
        const size = p.size[0] + (p.size[1] - p.size[0]) * k;
        const fade = p.fade ? Math.min(1, (1 - k) / p.fade) : 1;
        const fadeIn = Math.min(1, p.age / 0.06);
        const o = p.off || [0, 0];
        const c = point(FLIP, p.p[0] + o[0], p.p[1] + o[1], p.p[2] + walked);
        sprite(batches.get(p.tex, p.blend), cam, c, size / 2, p.turn, p.cell, p.sheet, fade * fadeIn * (p.alpha ?? 1), p.stretch || 1);
      }
    }
  }

  /** The player's body turn (radians about y) is 0 here: "behind" is +z and "your right" is -x, as in model space. */
  function emitFrom(e, origin) {
    const s = e.spread || [0, 0, 0];
    return [origin[0] + rnd(-1, 1) * s[0], origin[1] + rnd(-1, 1) * s[1], origin[2] + rnd(-1, 1) * s[2]];
  }

  function emitter(parts, e, tex, sheet, dt, seconds, walked, origin) {
    if (!tex) return;
    e._acc = (e._acc || 0) + e.rate * dt;
    while (e._acc >= 1) {
      e._acc -= 1;
      const at = emitFrom(e, origin || e.at);
      const vary = e.vary || [0, 0, 0];
      parts.add({
        p: [at[0], at[1], at[2] - walked],
        v: (e.vel || [0, 0, 0]).map((v, i) => v + rnd(-1, 1) * vary[i]),
        age: 0, life: rnd(e.life[0], e.life[1]), size: [e.size[0] * rnd(0.8, 1.2), e.size[1] * rnd(0.8, 1.2)],
        cell: pick(e.cells), sheet, tex, blend: e.blend ?? 1, gravity: e.gravity, drag: e.drag,
        spin: e.spin ? (rnd(e.spin[0], e.spin[1]) * Math.PI) / 180 : 0, turn: e.turn ? rnd(0, Math.PI * 2) : 0,
        fade: e.fade ?? 0.4, jitter: e.jitter, flicker: e.flicker, nextJitter: 0, seed: Math.random(),
        wobble: e.wobble, stretch: e.stretch ? rnd(e.stretch[0], e.stretch[1]) : 1, alpha: e.alpha,
      });
    }
  }

  /** Aurora curtains: a strip of points left behind the feet, each a hanging band that waves and fades. */
  function ribbon(batches, tex, rib, points, seconds, walked) {
    if (!tex) return;
    const n = rib.sheet || 1;
    for (const L of rib.layers) {
      const b = batches.get(tex, 2);
      b.noHalo = true;
      const [v0, v1] = L.band || rib.band;
      const col = (pt) => {
        const age = seconds - pt.t;
        const k = age / rib.life;
        const grow = Math.min(1, age / 0.18); // rises out of the step
        const env = grow * Math.max(0, 1 - k) ** 1.4;
        const sway = Math.sin(age * L.speed - pt.z * L.wave + L.phase) * L.sway;
        const x = pt.x + L.side + sway, z = pt.z + walked;
        const h = L.height * (0.55 + 0.45 * grow) * (0.85 + 0.15 * Math.sin(pt.z * 0.21 + seconds * 2.1 + L.phase));
        const lift = L.lift || 0;
        return { bottom: point(FLIP, x, pt.y - lift, z), top: point(FLIP, x + sway * 0.6, pt.y - lift - h, z), a: env * (L.alpha ?? 1) * (0.7 + 0.3 * Math.sin(pt.z * 0.37 - seconds * 3 + L.phase)) };
      };
      let prev = null;
      points.forEach((pt, i) => {
        const c = col(pt);
        if (prev) {
          const u0 = ((i - 1) % 8) / 8, u1 = u0 + 1 / 8;
          const a = (prev.a + c.a) / 2;
          if (a > 0.003) b.quad(I(), prev.top, c.top, c.bottom, prev.bottom, [u0, v0], [u1, v0], [u1, v1], [u0, v1], [0, 0, 1], a);
        }
        prev = c;
      });
    }
  }

  /** Where the pet floats (model space), wandering a little round its spot at your shoulder. */
  function petSpot(pet, seconds) {
    const at = pet.follow?.at || [-15, -5, 5];
    if (pet.follow?.sit) return at; // it sits on the shoulder itself
    return [at[0] + Math.sin(seconds * 0.7) * 1.6, at[1] + Math.sin(seconds * 1.3) * 1.2, at[2] + Math.cos(seconds * 0.5) * 1.4];
  }

  // ---------------------------------------------------------------- WebGL

  const VS = `attribute vec3 p; attribute vec2 uv; attribute vec3 n; attribute float al; uniform mat4 vp; uniform vec2 nudge;
    varying vec2 vUv; varying vec3 vN; varying float vA;
    void main() { vUv = uv; vN = n; vA = al; gl_Position = vp * vec4(p, 1.0); gl_Position.xy += nudge * gl_Position.w; }`;
  const FS = `precision mediump float; varying vec2 vUv; varying vec3 vN; varying float vA; uniform sampler2D tex; uniform int mode;
    uniform float night; uniform vec3 sun; uniform vec3 sky; uniform vec4 halo;
    void main() {
      vec4 c = texture2D(tex, vUv);
      if (halo.a > 0.0) { if (c.a < 0.5) discard; gl_FragColor = halo; return; }
      if (mode == 2) { gl_FragColor = vec4(c.rgb * c.a * vA, c.a); return; }
      if (c.a < (mode == 0 ? 0.5 : 0.04)) discard;
      // Both faces lit, like the game: flip the normal on the side facing away from it.
      vec3 n = normalize(gl_FrontFacing ? vN : -vN);
      float l = 0.58 + 0.42 * max(dot(n, normalize(vec3(-0.4, 0.8, 0.6))), 0.0) + 0.12 * max(dot(n, normalize(vec3(0.6, 0.2, -0.8))), 0.0);
      if (night > 0.5) {
        // Under the stars: a clear light from the front so a skin keeps its colours, and a cooler one from the side.
        vec3 lit = vec3(0.56, 0.57, 0.61) + vec3(0.44, 0.43, 0.42) * max(dot(n, sky), 0.0) + vec3(0.20, 0.27, 0.42) * max(dot(n, sun), 0.0);
        gl_FragColor = mode == 0 ? vec4(c.rgb * lit * vA, 1.0) : vec4(c.rgb * lit, c.a * vA);
        return;
      }
      // Solid parts use the corner value as a brightness (the cape dims where its disk turns), others as opacity.
      gl_FragColor = mode == 0 ? vec4(c.rgb * min(l, 1.1) * vA, 1.0) : vec4(c.rgb * min(l, 1.1), c.a * vA);
    }`;

  class Viewer {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      const gl = (this.gl = canvas.getContext("webgl", { alpha: true, antialias: true, premultipliedAlpha: false, preserveDrawingBuffer: !!opts.still }));
      if (!gl) throw new Error("WebGL isn't available");
      this.setup();
      // Windows can take the drawing away (a game starting, a driver update, waking from sleep). Without this the
      // character stays blank until the launcher restarts; with it, everything is made again and drawn once it's back.
      canvas.addEventListener("webglcontextlost", (ev) => { ev.preventDefault(); this.lost = true; });
      canvas.addEventListener("webglcontextrestored", () => {
        this.lost = false;
        for (const v of this.videos.values()) v.el.pause();
        this.videos.clear();
        this.setup();
        this.onReady?.();
        if (!this.running) this.draw((performance.now() - this.started) / 50);
      });
      this.look = {};
      const cat = opts.catalog;
      this.flows = opts.flows || (cat ? Object.fromEntries(cat.cape.filter((c) => c.flow).map((c) => [c.id, c.flow])) : {});
      this.clips = opts.clips || (cat ? Object.fromEntries(cat.cape.filter((c) => c.clip).map((c) => [c.id, c.clip])) : {});
      this.heads = cat ? Object.fromEntries((cat.head || []).map((c) => [c.id, c])) : {};
      this.glowing = new Set(cat ? (cat.wings || []).filter((c) => c.glow).map((c) => c.id) : []);
      this.rigged = new Set(cat ? (cat.wings || []).filter((c) => c.rig).map((c) => c.id) : []);
      this.rigs = new Map();
      this.flying = !!opts.flying;
      this.trails = cat ? Object.fromEntries((cat.trail || []).map((c) => [c.id, c])) : {};
      this.pets = cat ? Object.fromEntries((cat.pet || []).map((c) => [c.id, c])) : {};
      // Walking on the spot (the world sliding past) shows a trail as others see it; a trail turns it on by itself.
      this.walking = opts.walking;
      this.walked = 0;
      this.parts = new Particles();
      this.steps = [];
      this.lastSeconds = null;
      this.nextBubble = 0;
      this.base = opts.base || "cosmetics/";
      this.videoUrl = opts.video;
      this.videos = new Map();
      this.slim = false;
      this.skin = null;
      this.yaw = opts.yaw ?? 155;
      this.pitch = opts.pitch ?? 8;
      this.spin = opts.spin ?? true;
      this.zoom = opts.zoom ?? 1;
      this.target = opts.target ?? 8;
      // In the launcher's Wardrobe the player stands under the stars and is lit for it (see the shader). `hands: false` leaves
      // turning to the page.
      this.night = !!opts.night;
      this.paused = false;
      this.started = performance.now();
      if (!opts.still && opts.hands !== false) this.interact();
    }

    /** The shaders, the shape buffer and the picture cache: made at the start and again after the drawing was lost. */
    setup() {
      const gl = this.gl;
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
      const prog = (this.prog = gl.createProgram());
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
      gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(prog);
      this.buf = gl.createBuffer();
      this.textures = new Map();
      this.tries = new Map(); // how often each one failed to load
      this.slots = {}; // where the shader keeps each setting
    }

    texture(url, smooth, skin = false) {
      if (!url) return null;
      let t = this.textures.get(url);
      if (t) return t.ready ? t : null;
      const gl = this.gl;
      t = { tex: gl.createTexture(), ready: false };
      this.textures.set(url, t);
      const img = new Image();
      img.onload = () => {
        gl.bindTexture(gl.TEXTURE_2D, t.tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, smooth ? img : skin ? wholeSkin(plainHat(img)) : plainHat(img));
        const f = smooth ? gl.LINEAR : gl.NEAREST;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        t.ready = true;
        t.height = img.height;
        this.onReady?.();
      };
      img.onerror = () => this.again(url, () => { if (this.textures.get(url) === t) { this.textures.delete(url); gl.deleteTexture(t.tex); } });
      img.src = url;
      return null;
    }

    /** A picture or clip that didn't load is dropped after a moment, so the next frame asks for it again: soon at first, then once a minute. */
    again(key, drop) {
      const tries = (this.tries.get(key) || 0) + 1;
      this.tries.set(key, tries);
      setTimeout(() => {
        drop();
        this.onReady?.();
      }, tries > 3 ? 60_000 : 2000 * tries);
    }

    /** A rigged wing's rig, fetched the first time it's needed (null until it's here). */
    rig(id) {
      const r = this.rigs.get(id);
      if (r) return r === "loading" ? null : r;
      this.rigs.set(id, "loading");
      fetch(`${this.base}rigs/${id}.json`).then((res) => res.json()).then((j) => { this.rigs.set(id, j); this.onReady?.(); }).catch(() => this.again(`rig ${id}`, () => this.rigs.delete(id)));
      return null;
    }

    /** Plays an emote (from emotes.json); the same looping one again stops it. */
    play(emote) {
      const now = (performance.now() - this.started) / 1000;
      const em = this.emote;
      if (em && !em.stopped && em.emote === emote && emote.loop) em.stopped = now;
      else {
        this.emote = { emote, start: now, stopped: 0 };
        // Turn round to face the viewer, a little to the side.
        this.spin = false;
        this.turnTo = 25;
      }
    }

    /** The emote playing now (not stopping), or null. */
    playing() {
      return this.emote && !this.emote.stopped ? this.emote.emote : null;
    }

    set(skin, slim, look) {
      this.skin = skin;
      this.slim = !!slim;
      this.look = look || {};
    }

    interact() {
      let drag = null;
      // With the keyboard: the arrow keys turn it.
      this.canvas.tabIndex = 0;
      this.canvas.setAttribute("role", "img");
      this.canvas.setAttribute("aria-label", "The character. Turn it with the arrow keys.");
      this.canvas.addEventListener("keydown", (ev) => {
        const [yaw, pitch] = { ArrowLeft: [-15, 0], ArrowRight: [15, 0], ArrowUp: [0, -6], ArrowDown: [0, 6] }[ev.key] || [];
        if (yaw == null || ev.ctrlKey || ev.altKey || ev.metaKey) return;
        ev.preventDefault();
        this.spin = false;
        this.turnTo = null;
        this.yaw += yaw;
        this.pitch = Math.max(-30, Math.min(40, this.pitch + pitch));
      });
      this.canvas.addEventListener("pointerdown", (ev) => {
        drag = { x: ev.clientX, y: ev.clientY, yaw: this.yaw, pitch: this.pitch };
        this.canvas.setPointerCapture(ev.pointerId);
        this.spin = false;
        this.turnTo = null;
      });
      this.canvas.addEventListener("pointermove", (ev) => {
        if (!drag) return;
        this.yaw = drag.yaw + (ev.clientX - drag.x) * 0.6;
        this.pitch = Math.max(-30, Math.min(40, drag.pitch + (ev.clientY - drag.y) * 0.3));
      });
      const end = () => (drag = null);
      this.canvas.addEventListener("pointerup", end);
      this.canvas.addEventListener("pointercancel", end);
    }

    /** Draws one frame; `t` is the game time in ticks (20 a second). */
    draw(t) {
      const gl = this.gl, cv = this.canvas;
      if (this.lost || gl.isContextLost()) return;
      const w = cv.width, h = cv.height;
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const skin = this.texture(this.skin, false, true);
      if (!skin) return;
      const L = this.look;
      const tex = (kind, id, smooth = true) => (id ? this.texture(`${this.base}${kind}/${id}.png`, smooth) : null);
      const groups = new Map();
      const batches = { get: (tx, mode) => { const k = `${mode}|${this.textureKey(tx)}`; if (!groups.has(k)) groups.set(k, new Batch(tx, mode)); return groups.get(k); } };
      const seconds = (performance.now() - this.started) / 1000;
      const em = this.emote;
      if (em && ((!em.emote.loop && seconds - em.start > em.emote.length) || (em.stopped && seconds - em.stopped > FADE_OUT))) {
        this.emote = null;
        this.onEmoteEnd?.();
      }
      const trail = this.trails[L.trail];
      const walking = this.walking ?? !!trail;
      const dt = this.lastSeconds == null ? 0 : Math.min(0.1, Math.max(0, seconds - this.lastSeconds));
      this.lastSeconds = seconds;
      if (walking) this.walked += WALK_SPEED * dt;
      ({ body: BODY, head: HEAD } = player(batches, skin, this.slim, t, this.emote, seconds, walking && !this.emote ? (this.walked / WALK_SPEED) * Math.PI * 1.8 : null));
      const clip = this.clips[L.cape];
      const playing = clip ? this.video(clip.video) : null;
      if (clip) liveCape(batches, tex("cape", L.cape), playing || tex("cape", `${L.cape}-face`), playing ? clip.crop : [0, 0, 1, 1], t);
      else if (!L.cape) minecraftCape(batches, L.minecraft ? this.texture(L.minecraft, false) : null, t);
      else cape(batches, tex("cape", L.cape), L.cape ? tex("cape", `${L.cape}-face`) : null, this.flows[L.cape], t, (performance.now() - this.started) / 1000);
      if (this.rigged.has(L.wings)) rigWings(batches, this.rig(L.wings), tex("wings", L.wings, false), BODY, (performance.now() - this.started) / 1000, this.flying);
      else wings(batches, tex("wings", L.wings, false), this.glowing.has(L.wings) ? tex("wings", `${L.wings}-glow`, false) : null, t);
      const item = this.heads[L.head] || (L.head ? { id: L.head } : null);
      const pixel = item && item.kind === "model" || item?.kind === "orbit";
      if (item?.kind === "rig") rigDraw(batches, this.rig(`head/${L.head}`), tex("head", L.head, false), HEAD, (performance.now() - this.started) / 1000, walking && !this.emote ? "walk" : "idle");
      else head(batches, item, tex("head", L.head, !pixel), item?.kind === "singularity" ? { core: tex("head", `${L.head}-core`), ring: tex("head", `${L.head}-ring`) } : {}, t);

      // Trails and pets.
      const turned = chain(RY(-deg(this.yaw)), RX(-deg(this.pitch)));
      const cam = { right: dir(turned, 1, 0, 0), up: dir(turned, 0, 1, 0), toward: dir(turned, 0, 0, 1) };
      if (trail) {
        const sheet = tex("trail", L.trail, !!trail.smooth);
        let headAt = null;
        if (trail.head) {
          const H = trail.head;
          headAt = [H.at[0], H.at[1] + Math.sin(seconds * 2.2) * (H.bob || 0), H.at[2]];
          const sc = H.scale || 1;
          const base = mul(FLIP, chain(T(...headAt), RY(deg((H.face || 0) + Math.sin(seconds * 0.9) * (H.sway || 0))), RZ(deg(seconds * (H.spin || 0))), RX(deg(H.tilt || 0)), S(sc, sc, sc)));
          if (H.glow && sheet) sprite(batches.get(sheet, 2), cam, point(FLIP, ...headAt), H.glow.size / 2, 0, H.glow.cell, trail.sheet, H.glow.alpha * (0.85 + 0.15 * Math.sin(seconds * 5)));
          rigDraw(batches, this.rig(`trail/${L.trail}`), tex("trail", `${L.trail}-model`, false), base, seconds, "idle");
        }
        if (walking) for (const e of trail.emit || []) emitter(this.parts, e, sheet, trail.sheet, dt, seconds, this.walked, e.from === "head" && headAt ? headAt.map((v, i) => v + (e.at?.[i] || 0)) : e.at);
        const rib = trail.ribbon;
        if (rib) {
          const last = this.steps[this.steps.length - 1];
          if (walking && (!last || seconds - last.t >= rib.every)) this.steps.push({ x: rib.at[0], y: rib.at[1], z: rib.at[2] - this.walked, t: seconds });
          this.steps = this.steps.filter((p) => seconds - p.t < rib.life);
          // The newest point rides along with the feet so the curtain starts right at them.
          const live = walking ? [...this.steps, { x: rib.at[0], y: rib.at[1], z: rib.at[2] - this.walked, t: seconds }] : this.steps;
          ribbon(batches, sheet, { ...rib, sheet: trail.sheet }, live.slice().reverse(), seconds, this.walked);
        }
      } else this.steps = [];
      const pet = this.pets[L.pet];
      if (pet) {
        const spot = petSpot(pet, seconds), sc = pet.scale || 1;
        const sit = !!pet.follow?.sit;
        const place = chain(T(...spot), RY(deg(pet.follow?.turn ?? 0) + (sit ? 0 : Math.sin(seconds * 0.6) * 0.15)), S(sc, sc, sc));
        rigDraw(batches, this.rig(`pet/${L.pet}`), tex("pet", L.pet, false), mul(sit ? BODY : FLIP, place), seconds, walking ? "swim" : "idle");
        const bub = pet.bubbles;
        if (bub && seconds >= this.nextBubble && tex("pet", L.pet, false)) {
          this.nextBubble = seconds + rnd(bub.every[0], bub.every[1]);
          const from = point(place, ...bub.at);
          for (let i = 0, n = 1 + Math.floor(Math.random() * (bub.burst || 1)); i < n; i++)
            this.parts.add({ p: [from[0], from[1] - i * 1.4, from[2] - this.walked], v: [rnd(-1, 1), -bub.rise * rnd(0.8, 1.2), walking ? 0 : rnd(-1, 1)], age: 0, life: rnd(bub.life[0], bub.life[1]),
              size: [bub.size[0] * rnd(0.8, 1.2), bub.size[1]], cell: bub.cell, sheet: bub.sheet, tex: tex("pet", L.pet, false), blend: 1, fade: 0.25, turn: 0, wobble: 4, seed: Math.random() });
        }
      }
      this.parts.step(dt, seconds);
      this.parts.draw(batches, cam, this.walked);

      const dist = 96 / this.zoom;
      const view = chain(T(0, 0, -dist), RX(deg(this.pitch)), RY(deg(this.yaw)), T(0, this.target, 0));
      const vp = mul(perspective(deg(30), w / h, 1, 400), view);
      gl.useProgram(this.prog);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.prog, "vp"), false, vp);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.disable(gl.CULL_FACE);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
      const attr = (name, size, off) => {
        const loc = gl.getAttribLocation(this.prog, name);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 36, off);
      };
      // Solid first, then see-through, then glowing (added on top, not hiding what's behind).
      const order = [...groups.values()].sort((a, b) => a.mode - b.mode);
      const at = (name) => {
        if (!(name in this.slots)) this.slots[name] = gl.getUniformLocation(this.prog, name);
        return this.slots[name];
      };
      // Every shape goes over in one piece, then each group draws its own part of it, as often as it needs to.
      let total = 0;
      for (const g of order) { g.from = total / 9; g.n = g.v.length / 9; total += g.v.length; }
      const all = new Float32Array(total);
      for (const g of order) all.set(g.v, g.from * 9);
      gl.bufferData(gl.ARRAY_BUFFER, all, gl.STREAM_DRAW);
      attr("p", 3, 0); attr("uv", 2, 12); attr("n", 3, 20); attr("al", 1, 32);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(at("tex"), 0);
      const drawGroup = (g) => { gl.bindTexture(gl.TEXTURE_2D, g.tex.tex); gl.drawArrays(gl.TRIANGLES, g.from, g.n); };
      const fixed = (x, y, z) => { // a direction that stays put on screen while the player turns
        const m = chain(RY(-deg(this.yaw)), RX(-deg(this.pitch))), l = Math.hypot(x, y, z);
        return [(m[0] * x + m[4] * y + m[8] * z) / l, (m[1] * x + m[5] * y + m[9] * z) / l, (m[2] * x + m[6] * y + m[10] * z) / l];
      };
      gl.uniform1f(at("night"), this.night ? 1 : 0);
      gl.uniform4f(at("halo"), 0, 0, 0, 0);
      gl.uniform2f(at("nudge"), 0, 0);
      if (this.night) {
        gl.uniform3fv(at("sun"), fixed(-0.85, 0.45, 0.28));
        gl.uniform3fv(at("sky"), fixed(0.35, 0.5, 0.8));
        // A thin rim of starlight round the edges, so dark skins stand out from the dark: the same shapes in one colour, nudged every way on screen and drawn
        // behind the player, so it hugs sleeves, hair and wings however they stand.
        gl.disable(gl.BLEND);
        gl.depthMask(false);
        const px = h / 775;
        for (const [far, alpha] of [[2.8, 0.12], [1.2, 0.6]]) {
          for (let i = 0; i < 8; i++) {
            const a = deg(i * 45), up = 0.62 + 0.38 * Math.sin(a); // brightest along the top
            gl.uniform4f(at("halo"), 0.76, 0.84, 1, alpha * up);
            gl.uniform2f(at("nudge"), (Math.cos(a) * far * px * 2) / w, (Math.sin(a) * far * px * 2) / h);
            for (const g of order) if (g.n && g.mode !== 2 && !g.noHalo) drawGroup(g);
          }
        }
        gl.uniform4f(at("halo"), 0, 0, 0, 0);
        gl.uniform2f(at("nudge"), 0, 0);
      }
      for (const g of order) {
        if (!g.n) continue;
        gl.uniform1i(at("mode"), g.mode);
        if (g.mode === 0) { gl.disable(gl.BLEND); gl.depthMask(true); }
        else if (g.mode === 1) { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(true); }
        else { gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); gl.depthMask(false); }
        drawGroup(g);
      }
      gl.depthMask(true);
    }

    /** A clip playing as a texture (its newest frame each draw), or null until it has a frame. */
    video(id) {
      if (!this.videoUrl) return null;
      let v = this.videos.get(id);
      if (!v) {
        const gl = this.gl;
        v = { tex: gl.createTexture(), ready: false, el: document.createElement("video") };
        this.videos.set(id, v);
        this.textures.set(`video:${id}`, v);
        Object.assign(v.el, { muted: true, loop: true, playsInline: true });
        const failed = () => this.again(`video:${id}`, () => {
          if (this.videos.get(id) !== v) return;
          this.videos.delete(id);
          this.textures.delete(`video:${id}`);
          gl.deleteTexture(v.tex);
        });
        v.el.onerror = failed;
        this.videoUrl(id).then((src) => { v.el.src = src; v.el.play().catch(() => {}); }).catch(failed);
      }
      if (v.el.readyState < 2) return v.ready ? v : null;
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, v.tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v.el);
      if (!v.ready) {
        for (const [k, val] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, val);
        v.ready = true;
      }
      return v;
    }

    textureKey(t) {
      for (const [k, v] of this.textures) if (v === t) return k;
      return "?";
    }

    /** Keeps drawing while the canvas is on the page. */
    run() {
      this.paused = false;
      if (this.running) return;
      this.running = true;
      let last = performance.now();
      const frame = (now) => {
        if (!this.canvas.isConnected || this.paused) { this.running = false; return; }
        if (this.turnTo != null) {
          const d = ((((this.turnTo - this.yaw) % 360) + 540) % 360) - 180;
          this.yaw += d * Math.min(1, ((now - last) / 1000) * 6);
          if (Math.abs(d) < 0.5) this.turnTo = null;
        } else if (this.spin) this.yaw += ((now - last) / 1000) * 14;
        last = now;
        this.onFrame?.(now);
        this.draw((now - this.started) / 50);
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    }
  }

  /** A plain dark suit with a gold trim, for previewing before an account is added. */
  function mannequin() {
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 64;
    const g = c.getContext("2d");
    const fill = (col, x, y, w, h) => { g.fillStyle = col; g.fillRect(x, y, w, h); };
    fill("#8592a5", 0, 0, 32, 16); // head
    fill("#33435b", 16, 16, 24, 16); // body
    fill("#33435b", 40, 16, 16, 16); // right arm
    fill("#33435b", 32, 48, 16, 16); // left arm
    fill("#27344a", 0, 16, 16, 16); // right leg
    fill("#27344a", 16, 48, 16, 16); // left leg
    fill("#d8bc8d", 20, 20, 8, 1); // collar
    fill("#d8bc8d", 4, 20, 4, 1); fill("#d8bc8d", 20, 52, 4, 1); // belt line on legs
    return c.toDataURL("image/png");
  }

  /** Old skins (64 by 32) often have their whole hat part painted over. The game leaves the hat off then, and so does this. */
  function plainHat(img) {
    if (img.width !== 64 || img.height !== 32) return img;
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 32;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    if (!g.getImageData(32, 0, 32, 32).data.some((v, n) => n % 4 === 3 && v < 128)) g.clearRect(32, 0, 32, 32);
    return c;
  }

  /** Skins from before 2014 (64 by 32) have one arm and one leg: the game mirrors them for the left side, and so does this. */
  function wholeSkin(img) {
    if (img.width !== 64 || img.height !== 32) return img;
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    const flip = (x, y, dx, dy, w, h) => {
      g.save();
      g.translate(x + dx + w, y + dy);
      g.scale(-1, 1);
      g.drawImage(img, x, y, w, h, 0, 0, w, h);
      g.restore();
    };
    // Each patch of the right leg, then of the right arm, to its place on the left one.
    flip(4, 16, 16, 32, 4, 4); flip(8, 16, 16, 32, 4, 4);
    flip(0, 20, 24, 32, 4, 12); flip(4, 20, 16, 32, 4, 12); flip(8, 20, 8, 32, 4, 12); flip(12, 20, 16, 32, 4, 12);
    flip(44, 16, -8, 32, 4, 4); flip(48, 16, -8, 32, 4, 4);
    flip(40, 20, 0, 32, 4, 12); flip(44, 20, -8, 32, 4, 12); flip(48, 20, -16, 32, 4, 12); flip(52, 20, -8, 32, 4, 12);
    return c;
  }

  return { Viewer, mannequin };
})();
