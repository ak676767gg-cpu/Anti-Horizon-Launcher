// The three pages, side by side, and what's behind them. Play stands in front of its version's Minecraft art; everywhere
// else is a black sky full of stars, with a shooting star every twenty seconds. One number says where you are (0 = Play,
// 1 = Versions, 2 = Mods) and the pages, the art and the stars are placed from it, so they always move as one. Wheel,
// trackpad, dragging and keys all push that number; a spring lets it settle, and a harder push springs further.
"use strict";

const DECK = ["play", "versions", "mods"];

const deck = {
  x: 0, v: 0, target: 0, // where the pages are, in pages
  bounce: 1, // 1 settles without overshoot; lower springs past and comes back
  held: false, room: "", frame: 0, last: 0, size: null,
};

const clampTo = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------------------------------------------------------------- placing things

/** Sizes that only change with the window, so nothing is measured while the pages move. */
function measureDeck() {
  const W = innerWidth, H = innerHeight;
  if (!deck.size) drawStars(W, H);
  else if (deck.size.W !== W || deck.size.H !== H) {
    clearTimeout(deck.redraw);
    deck.redraw = setTimeout(() => drawStars(innerWidth, innerHeight), 120); // once the window stops being dragged
  }
  deck.size = { W, H };
  const tall = Math.round(H * 1.12); // taller than the window, with room over the head for tall hats
  $("#you").style.width = $("#you").style.height = `${tall}px`;
  youSize(tall);
  placeDeck();
}

/** Puts everything where `deck.x` says. Only transforms and opacity change. */
function placeDeck() {
  const s = deck.size;
  if (!s) return;
  const x = deck.x;
  DECK.forEach((name, i) => {
    const page = $(`#view-${name}`);
    const off = i - x;
    const seen = !deck.room && Math.abs(off) < 0.999;
    page.style.visibility = seen ? "visible" : "hidden";
    if (seen) page.style.transform = `translate3d(${(off * s.W).toFixed(2)}px,0,0)`;
  });
  // The art slides a little and lets the stars through. Pulled the other way it stretches, like the sling it is.
  const art = $("#art-in"), gone = clampTo(x / 0.86, 0, 1);
  $("#art-fade").style.visibility = gone < 1 ? "visible" : "hidden";
  $("#art-fade").style.opacity = (1 - gone * gone * (3 - 2 * gone)).toFixed(3);
  const along = clampTo(x, 0, 1);
  art.style.transform = `translate3d(${(-along * s.W * 0.12).toFixed(2)}px,0,0) scale(${(1 + along * 0.14 + Math.max(0, -x) * 0.5).toFixed(4)})`;
  // Near stars pass faster than far ones.
  $("#stars-far").style.transform = `translate3d(${(-(0.02 + x * 0.03) * s.W).toFixed(2)}px,0,0)`;
  $("#stars-near").style.transform = `translate3d(${(-(0.02 + x * 0.07) * s.W).toFixed(2)}px,0,0)`;
}

// ---------------------------------------------------------------- moving

function wakeDeck() {
  if (deck.frame) return;
  deck.last = performance.now();
  deck.frame = requestAnimationFrame(stepDeck);
}

function stepDeck(now) {
  let dt = Math.min(0.05, (now - deck.last) / 1000);
  deck.last = now;
  // Small fixed steps, so the spring feels the same at 60 and 240 frames a second.
  while (dt > 0 && !deck.held) {
    const d = Math.min(dt, 1 / 240), w = 10.5;
    dt -= d;
    deck.v += (-w * w * (deck.x - deck.target) - 2 * deck.bounce * w * deck.v) * d;
    deck.x += deck.v * d;
  }
  const still = !deck.held && Math.abs(deck.v) < 0.002 && Math.abs(deck.x - deck.target) < 0.0004;
  if (still) Object.assign(deck, { x: deck.target, v: 0 });
  placeDeck();
  deck.frame = still ? 0 : requestAnimationFrame(stepDeck);
}

/** Sends the pages to one of the three, with a push (pages a second). A harder push springs further past it. */
function goTo(page, push = 0) {
  deck.target = clampTo(page, 0, DECK.length - 1);
  deck.v = clampTo(push, -14, 14);
  deck.bounce = clampTo(1 - (Math.abs(push) - 1.2) * 0.1, 0.52, 1);
  if (calm()) {
    Object.assign(deck, { x: deck.target, v: 0 });
    placeDeck();
  } else wakeDeck();
}

/** Opens or leaves a room: the pages step aside for it. */
function setRoom(name) {
  deck.room = name;
  document.body.classList.toggle("in-room", !!name);
  youSeen(name === "wardrobe");
  placeDeck();
}

/** The page nearest to where a throw would come to rest; never more than two away. */
function landing(from, v) {
  const reach = deck.x + clampTo(v * 0.22, -1.6, 1.6);
  let to = Math.round(reach);
  if (Math.abs(v) > 0.9 && to === from) to = from + Math.sign(v); // a quick flick always turns the page
  return clampTo(to, Math.max(0, from - 2), Math.min(DECK.length - 1, from + 2));
}

// ---------------------------------------------------------------- the hand

/** Can something under the pointer still scroll this way? Then the wheel is for it. */
function scrolls(el, dx, dy) {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    if (dy && n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)) {
      if (dy < 0 ? n.scrollTop > 0 : n.scrollTop + n.clientHeight < n.scrollHeight - 1) return true;
    }
    if (dx && n.scrollWidth > n.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(n).overflowX)) {
      if (dx < 0 ? n.scrollLeft > 0 : n.scrollLeft + n.clientWidth < n.scrollWidth - 1) return true;
    }
  }
  return false;
}

const busyElsewhere = () => !!deck.room || document.body.matches(".opening-on,.welcoming") || !!document.querySelector("dialog[open]");

function wireDeck() {
  // The wheel: a notch turns a page, and how fast you spin it is how hard the page is thrown. One spin is one throw,
  // however long a trackpad keeps coasting afterwards.
  const roll = { sum: 0, fast: 0, done: false, twice: false, at: 0, listing: false };
  const turnTo = (way, push) => show(DECK[clampTo(deck.target + way, 0, DECK.length - 1)], { push });
  addEventListener("wheel", (ev) => {
    if (ev.ctrlKey || busyElsewhere()) return;
    const unit = ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? innerHeight : 1;
    const dx = ev.deltaX * unit, dy = ev.deltaY * unit;
    const along = Math.abs(dx) > Math.abs(dy) ? dx : dy;
    const gap = ev.timeStamp - roll.at;
    roll.at = ev.timeStamp;
    if (gap > 160) Object.assign(roll, { sum: 0, fast: 0, done: false, twice: false, listing: false });
    // A list that was being scrolled keeps the wheel until it rests, so reaching its end doesn't throw the page.
    if (scrolls(ev.target, Math.abs(dx) > Math.abs(dy) ? dx : 0, Math.abs(dy) >= Math.abs(dx) ? dy : 0)) roll.listing = true;
    if (roll.listing) return;
    ev.preventDefault();
    roll.sum += along;
    if (gap < 160 && gap > 0) roll.fast = Math.max(roll.fast * 0.8, Math.abs(along) / Math.max(8, gap));
    else roll.fast = Math.abs(along) / 60;
    const way = Math.sign(roll.sum);
    if (!roll.done && Math.abs(roll.sum) >= 70) {
      roll.done = true;
      turnTo(way, deck.v + way * clampTo(1.2 + roll.fast * 1.1, 1.2, 8));
    } else if (roll.done && gap < 160 && Math.abs(roll.sum) >= 420 && !roll.twice) {
      // Still spinning hard: carry on to the page after.
      roll.twice = true;
      turnTo(way, deck.v + way * clampTo(roll.fast, 1, 7));
    }
  }, { passive: false });

  // Dragging: the page sticks to the pointer, pulls back like a sling past either end, and is thrown at the speed it was let go.
  let drag = null;
  const main = $("main");
  main.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || busyElsewhere() || ev.target.closest("input, select, textarea, [data-nodrag]")) return;
    const r = ev.target.getBoundingClientRect();
    if (ev.target.scrollHeight > ev.target.clientHeight && ev.clientX > r.right - 12) return; // its scrollbar
    drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, from: deck.x, page: deck.target, on: false, trail: [] };
  });
  addEventListener("pointermove", (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const dx = ev.clientX - drag.x;
    if (!drag.on) {
      if (Math.abs(dx) < 7 || Math.abs(dx) < Math.abs(ev.clientY - drag.y) * 1.2) return;
      drag.on = true;
      drag.x = ev.clientX;
      drag.from = deck.x;
      deck.held = true;
      deck.v = 0;
      document.body.classList.add("is-throwing");
      main.setPointerCapture?.(drag.id);
      wakeDeck();
      return;
    }
    let to = drag.from - dx / deck.size.W;
    if (to < 0) to = -0.24 * (1 - Math.exp(to * 3));
    else if (to > 2) to = 2 + 0.24 * (1 - Math.exp((2 - to) * 3));
    deck.x = to;
    drag.trail.push([ev.timeStamp, ev.clientX]);
    while (drag.trail.length > 2 && ev.timeStamp - drag.trail[0][0] > 90) drag.trail.shift();
  });
  const end = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    if (!d.on) return;
    deck.held = false;
    document.body.classList.remove("is-throwing");
    const [a, b] = [d.trail[0], d.trail[d.trail.length - 1]];
    const resting = !b || ev.timeStamp - b[0] > 80;
    const v = resting || b[0] === a[0] ? 0 : -(b[1] - a[1]) / (b[0] - a[0]) * 1000 / deck.size.W;
    const stretched = deck.x < 0 ? -deck.x : deck.x > 2 ? deck.x - 2 : 0;
    const to = stretched ? (deck.x < 0 ? 0 : 2) : landing(d.page, v);
    show(DECK[to], { push: stretched ? Math.sign(1 - deck.x) * stretched * 14 : v });
    // The click that ends a throw isn't a click on what was under it.
    const eat = (c) => { c.stopPropagation(); c.preventDefault(); };
    addEventListener("click", eat, { capture: true, once: true });
    setTimeout(() => removeEventListener("click", eat, true), 40);
  };
  addEventListener("pointerup", end);
  addEventListener("pointercancel", end);
  main.addEventListener("dragstart", (ev) => ev.preventDefault());

  addEventListener("keydown", (ev) => {
    if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey || busyElsewhere()) return;
    if (ev.target.closest?.("input, select, textarea, [role=listbox], [role=menu], [role=option]")) return;
    const step = { ArrowRight: 1, ArrowLeft: -1 }[ev.key];
    if (!step || !DECK[deck.target + step]) return;
    ev.preventDefault();
    show(DECK[deck.target + step], { push: step * 2.2 });
  });
  addEventListener("resize", measureDeck);
  for (const b of $$(".nav-item")) b.addEventListener("click", () => show(b.dataset.view));
}

// ---------------------------------------------------------------- the stars

// Like the real thing: thousands you barely see, gathered in a faint band across the sky, a few hundred you do, and a
// handful that are bright. The same numbers every time, so it stays the same sky.
const STAR_TINTS = ["255,255,255", "255,255,255", "214,226,255", "196,214,255", "255,240,220", "255,222,188"];

function drawStars(W, H) {
  let seed = 1371;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const dpr = Math.min(2, devicePixelRatio || 1);
  const sheet = (id, wide) => {
    const c = $(id);
    c.width = Math.round(W * wide * dpr);
    c.height = Math.round(H * dpr);
    c.style.width = `${W * wide}px`;
    c.style.height = `${H}px`;
    const g = c.getContext("2d");
    g.scale(dpr, dpr);
    return [g, W * wide];
  };
  const dot = (g, x, y, r, a) => {
    g.fillStyle = `rgba(${STAR_TINTS[Math.floor(rnd() * STAR_TINTS.length)]},${a.toFixed(3)})`;
    g.beginPath();
    g.arc(x, y, r, 0, 7);
    g.fill();
  };

  const [far, farW] = sheet("#stars-far", 1.14);
  const band = (x) => H * (0.86 - 0.62 * (x / farW)); // the band climbs from the bottom left to the top right
  for (let i = 0, n = (farW * H) / 330; i < n; i++) {
    const x = rnd() * farW;
    const near = rnd() < 0.45;
    const y = near ? band(x) + (rnd() + rnd() + rnd() - 1.5) * H * 0.34 : rnd() * H;
    const m = rnd();
    dot(far, x, y, 0.28 + m * m * 0.5, 0.1 + m * m * m * 0.62);
  }

  const [close, closeW] = sheet("#stars-near", 1.22);
  for (let i = 0, n = (closeW * H) / 7200; i < n; i++) {
    const m = rnd();
    dot(close, rnd() * closeW, rnd() * H, 0.55 + m * m * 0.65, 0.45 + m * 0.5);
  }
  for (let i = 0, n = 9 + (closeW * H) / 160000; i < n; i++) {
    const x = rnd() * closeW, y = rnd() * H, r = 1.1 + rnd() * 0.7, tint = STAR_TINTS[Math.floor(rnd() * STAR_TINTS.length)];
    const glow = close.createRadialGradient(x, y, 0, x, y, r * 6);
    glow.addColorStop(0, `rgba(${tint},.5)`);
    glow.addColorStop(0.25, `rgba(${tint},.14)`);
    glow.addColorStop(1, `rgba(${tint},0)`);
    close.fillStyle = glow;
    close.fillRect(x - r * 6, y - r * 6, r * 12, r * 12);
    dot(close, x, y, r, 1);
  }
}

/** A small still of the same sky, for versions that have no picture. */
let starStill = "";
function starPiece() {
  if (!starStill) {
    const c = document.createElement("canvas");
    c.width = 640;
    c.height = 360;
    const g = c.getContext("2d");
    g.fillStyle = "#0a0b10";
    g.fillRect(0, 0, 640, 360);
    for (const id of ["#stars-far", "#stars-near"]) g.drawImage($(id), 120, 200, 640, 360, 0, 0, 640, 360);
    starStill = c.toDataURL("image/webp", 0.85);
  }
  return starStill;
}

const METEOR_EVERY = 20000;
const meteor = { at: -Infinity, timer: 0 };
const starsOut = () => !!deck.room || deck.target !== 0 || !artNow;

/** Plans the next shooting star: the first a moment after the stars come out, then one every twenty seconds. */
function meteorSoon() {
  clearTimeout(meteor.timer);
  meteor.timer = setTimeout(() => {
    if (!starsOut()) return; // back on Play; show() starts it again
    if (!you.rest && !calm() && remember("still") !== "on") flyMeteor();
    meteor.at = performance.now();
    meteorSoon();
  }, Math.max(2200, meteor.at + METEOR_EVERY - performance.now()));
}

/** One shooting star, somewhere else each time: it lights up, streaks down and burns out. */
function flyMeteor() {
  const { W, H } = deck.size;
  const right = Math.random() < 0.5;
  const slope = 12 + Math.random() * 22;
  const x = W * (right ? 0.04 + Math.random() * 0.4 : 0.56 + Math.random() * 0.4), y = H * (0.05 + Math.random() * 0.3);
  const reach = W * (0.36 + Math.random() * 0.2);
  const at = (far, long) => `translate(${x}px,${y}px) rotate(${right ? slope : 180 - slope}deg) translateX(${far * reach}px) scaleX(${long})`;
  $("#sky .meteor").animate([
    { transform: at(0, 0.05), opacity: 0 },
    { transform: at(0.2, 0.7), opacity: 1, offset: 0.2 },
    { transform: at(0.72, 1), opacity: 0.9, offset: 0.68 },
    { transform: at(1, 0.5), opacity: 0 },
  ], { duration: 780 + Math.random() * 320, easing: "linear" });
}

// ---------------------------------------------------------------- snow (the Christmas theme)

// Flakes of three sizes, the big ones nearer, so faster and brighter, each swaying on its own slow wave. It stops (one
// still frame of snow) with reduced motion, "Moving background" off, or while a game runs or the window is hidden.
const snow = { on: false, frame: 0, last: 0, flakes: [], W: 0, H: 0 };

function letItSnow(on) {
  snow.on = on;
  $("#snow").hidden = !on;
  cancelAnimationFrame(snow.frame);
  snow.frame = 0;
  if (on) { sizeSnow(); snowGo(); }
}

function sizeSnow() {
  const c = $("#snow"), dpr = Math.min(2, devicePixelRatio || 1), W = innerWidth, H = innerHeight;
  if (W === snow.W && H === snow.H && snow.flakes.length) return;
  c.width = Math.round(W * dpr);
  c.height = Math.round(H * dpr);
  c.getContext("2d").setTransform(dpr, 0, 0, dpr, 0, 0);
  const n = Math.round((W * H) / 8500);
  snow.flakes = Array.from({ length: n }, (_, i) => {
    const near = i % 7 === 0 ? 1 : i % 3 === 0 ? 0.55 : 0.2; // a few big near flakes, more small far ones
    return { x: Math.random() * W, y: Math.random() * H, r: 0.7 + near * 1.9 + Math.random() * 0.5, v: 14 + near * 38 + Math.random() * 8, a: 0.3 + near * 0.55, w: Math.random() * 7, s: 0.25 + Math.random() * 0.5 };
  });
  snow.W = W;
  snow.H = H;
}

const snowStill = () => calm() || remember("still") === "on" || you.rest;

function drawSnow(dt) {
  const g = $("#snow").getContext("2d"), { W, H } = snow;
  g.clearRect(0, 0, W, H);
  for (const f of snow.flakes) {
    if (dt) {
      f.y += f.v * dt;
      f.w += f.s * dt;
      f.x += Math.sin(f.w) * f.v * 0.35 * dt;
      if (f.y > H + 4) { f.y = -4; f.x = Math.random() * W; }
      if (f.x < -4) f.x = W + 4; else if (f.x > W + 4) f.x = -4;
    }
    g.globalAlpha = f.a;
    g.fillStyle = "#fff";
    g.beginPath();
    g.arc(f.x, f.y, f.r, 0, 7);
    g.fill();
  }
  g.globalAlpha = 1;
}

function snowGo() {
  if (!snow.on || snow.frame) return;
  snow.last = performance.now();
  const step = (now) => {
    snow.frame = 0;
    if (!snow.on) return;
    if (snowStill()) return drawSnow(0); // one still frame; snowGo() starts it again
    drawSnow(Math.min(0.05, (now - snow.last) / 1000));
    snow.last = now;
    snow.frame = requestAnimationFrame(step);
  };
  snow.frame = requestAnimationFrame(step);
}
addEventListener("resize", () => { if (snow.on) { snow.W = 0; sizeSnow(); drawSnow(0); } });
document.addEventListener("visibilitychange", () => { if (!document.hidden) setTimeout(snowGo, 50); });

// ---------------------------------------------------------------- fireworks (the New Year theme)

// Fireworks as Minecraft lets them off: a rocket climbs on a trail of sparks and bursts into pixel sparks, in the game's
// dye colours and its shapes (small ball, large ball, star, creeper, burst), some with trails, some twinkling. On Play
// they never pause and go off all over the page; elsewhere now and then, high up, so lists stay easy to read. They stop
// with reduced motion, "Moving background" off, or while a game runs or the window is hidden, and then the sky is plain
// (a still firework would only look like a stain).
const fire = { on: false, frame: 0, last: 0, next: 0, shots: [], quiet: null };
const FIRE_COLOURS = ["#f0f0f0", "#decf2a", "#eb8844", "#e0443a", "#d88198", "#c354cd", "#9a55d8", "#6689d3", "#3fb6c9", "#41cd34"];
const FIRE_GOLD = ["#f2c572", "#ffd98f"]; // the theme's own colour comes up more often than any other
const FIRE_LIFE = 2.7, FIRE_DRAG = 1.9, FIRE_FALL = 26;

// One spark in four sizes, smaller as it burns out, a dot to each letter.
const SPARKS = [
  ["..x..", "..x..", "xxxxx", "..x..", "..x.."],
  [".....", "..x..", ".xxx.", "..x..", "....."],
  [".....", ".....", ".xx..", ".xx..", "....."],
  [".....", ".....", "..x..", ".....", "....."],
];
const sparkArt = new Map();
function sparkOf(colour) {
  let c = sparkArt.get(colour);
  if (c) return c;
  c = document.createElement("canvas");
  c.width = 5 * SPARKS.length;
  c.height = 5;
  const g = c.getContext("2d");
  SPARKS.forEach((rows, i) => rows.forEach((row, y) => [...row].forEach((dot, x) => {
    if (dot !== "x") return;
    g.fillStyle = colour;
    g.fillRect(i * 5 + x, y, 1, 1);
    if (i < 2 && x === 2 && y === 2) { g.fillStyle = "rgba(255,255,255,.75)"; g.fillRect(i * 5 + x, y, 1, 1); }
  })));
  sparkArt.set(colour, c);
  return c;
}

// The two drawn shapes, as the right half of an outline from top to bottom; the left half mirrors it.
const FIRE_STAR = [[0, 1], [0.35, 0.31], [0.95, 0.31], [0.38, -0.13], [0.61, -0.8], [0, -0.36]];
const FIRE_CREEPER = [[0, 0.2], [0.2, 0.2], [0.2, 0.6], [0.6, 0.6], [0.6, 0.2], [0.2, 0.2], [0.2, 0], [0.4, 0], [0.4, -0.6], [0.2, -0.6], [0.2, -0.4], [0, -0.4]];
const outline = (points) => points.slice(1).flatMap(([x, y], i) => [0, 1, 2, 3].flatMap((k) => {
  const [a, b] = points[i], px = a + (x - a) * k / 4, py = b + (y - b) * k / 4;
  return px ? [[px, -py], [-px, -py]] : [[px, -py]];
}));

/** Which way each spark of a burst flies, and how hard (1 is the edge of the burst). */
function burst(shape) {
  if (shape === "star") return outline(FIRE_STAR);
  if (shape === "creeper") return outline(FIRE_CREEPER).map(([x, y]) => [x * 1.15, y * 1.15]);
  if (shape === "burst") {
    const lean = (Math.random() - 0.5) * 0.7;
    return Array.from({ length: 46 }, () => [lean + (Math.random() - 0.5) * 0.8, -0.15 - Math.random() * 0.95]);
  }
  // A ball: points spread evenly over a sphere, seen from the front.
  const n = shape === "large" ? 92 : 44;
  return Array.from({ length: n }, (_, i) => {
    const y = 1 - (2 * i + 1) / n, r = Math.sqrt(1 - y * y), a = i * 2.39996, hard = 0.88 + Math.random() * 0.16;
    return [Math.cos(a) * r * hard, y * hard];
  });
}

const anyOf = (list) => list[Math.floor(Math.random() * list.length)];

function newShot(W, H, home) {
  const shape = anyOf(["small", "small", "large", "large", "large", "star", "creeper", "burst"]);
  const colour = () => (Math.random() < 0.3 ? anyOf(FIRE_GOLD) : anyOf(FIRE_COLOURS));
  const drawn = shape === "star" || shape === "creeper"; // kept off the edges and the title, or nobody sees what it is
  // The next one goes off away from the last, so they cover the page instead of bunching up.
  let x, y, far = 0;
  for (let i = 0; i < 4; i++) {
    const px = W * (drawn ? 0.15 + Math.random() * 0.7 : 0.04 + Math.random() * 0.92), py = H * (home ? (drawn ? 0.24 + Math.random() * 0.2 : 0.1 + Math.random() * 0.68) : 0.08 + Math.random() * 0.2);
    const d = Math.min(...fire.shots.slice(-3).map((s) => Math.hypot(s.x - px, s.y - py)), 1e6);
    if (i === 0 || d > far) { x = px; y = py; far = d; }
  }
  const size = Math.min(W, H) * (shape === "small" ? 0.11 : shape === "burst" ? 0.2 : 0.17 + Math.random() * 0.06);
  return { t: 0, up: 0.55 + Math.random() * 0.35, x, y, size, from: Math.min(H - y + 10, H * 0.42), drift: (Math.random() - 0.5) * 50, sparks: burst(shape), colours: [colour(), colour()], fade: colour(), trail: Math.random() < 0.45, twinkle: Math.random() < 0.4 };
}

function lightFireworks(on) {
  fire.on = on;
  $("#fire").hidden = !on;
  cancelAnimationFrame(fire.frame);
  fire.frame = 0;
  fire.next = 0;
  fire.shots = [];
  if (on) { sizeFire(); fireGo(); }
}

function sizeFire() {
  const c = $("#fire"), dpr = Math.min(2, devicePixelRatio || 1);
  c.width = Math.round(innerWidth * dpr);
  c.height = Math.round(innerHeight * dpr);
  c.getContext("2d").setTransform(dpr, 0, 0, dpr, 0, 0);
}

function drawFire(dt) {
  const g = $("#fire").getContext("2d"), W = innerWidth, H = innerHeight;
  const home = document.body.dataset.view === "play";
  g.clearRect(0, 0, W, H);
  g.imageSmoothingEnabled = false;
  fire.next -= dt;
  if (fire.next <= 0) {
    fire.next = home ? 0.24 + Math.random() * 0.3 : 2.5 + Math.random() * 2.5;
    fire.shots.push(newShot(W, H, home));
    const text = home ? $("#hero").getBoundingClientRect() : null;
    fire.quiet = text && { l: text.left - 16, t: text.top - 16, r: text.right + 16, b: text.bottom + 16 };
  }
  fire.shots = fire.shots.filter((s) => (s.t += dt) < s.up + FIRE_LIFE);
  const dot = W > 1700 ? 3 : 2, q = fire.quiet;
  // Behind the words on Play a spark is faint, so they stay easy to read.
  const spark = (art, stage, x, y, alpha) => {
    if (q && x > q.l && x < q.r && y > q.t && y < q.b) alpha *= 0.28;
    if (alpha <= 0.02) return;
    g.globalAlpha = alpha;
    g.drawImage(art, stage * 5, 0, 5, 5, Math.round(x / dot) * dot - 2 * dot, Math.round(y / dot) * dot - 2 * dot, 5 * dot, 5 * dot);
  };
  for (const s of fire.shots) {
    if (s.t < s.up) {
      const rocket = sparkOf("#ffd98f");
      for (let k = 0; k < 7; k++) {
        const t = s.t - k * 0.035;
        if (t < 0) break;
        const p = 1 - (1 - t / s.up) ** 2;
        spark(rocket, k ? (k < 4 ? 2 : 3) : 1, s.x - s.drift * (1 - p) + (k ? Math.sin(k * 9 + s.x) * 3 : 0), s.y + s.from * (1 - p), 0.85 - k * 0.11);
      }
      continue;
    }
    const age = s.t - s.up, u = age / FIRE_LIFE;
    if (age < 0.16) {
      const r = s.size * 0.7, glow = g.createRadialGradient(s.x, s.y, 0, s.x, s.y, r);
      glow.addColorStop(0, "rgba(255,244,214,.3)");
      glow.addColorStop(1, "rgba(255,244,214,0)");
      g.globalAlpha = 1 - age / 0.16;
      g.fillStyle = glow;
      g.fillRect(s.x - r, s.y - r, r * 2, r * 2);
    }
    const art = [sparkOf(s.colours[0]), sparkOf(s.colours[1])], late = sparkOf(s.fade);
    for (let k = s.trail ? 2 : 0; k >= 0; k--) {
      const t = age - k * 0.09;
      if (t < 0) continue;
      // Air holds the sparks back while they start to fall.
      const out = (1 - Math.exp(-FIRE_DRAG * t)) * 1.12, sink = FIRE_FALL * t * t * 0.5;
      const lit = (u < 0.5 ? 1 : 2 - 2 * u) * (1 - k * 0.35);
      s.sparks.forEach(([dx, dy], i) => {
        if (s.twinkle && u > 0.45 && Math.floor(age * 12 + i * 1.7) % 3 === 0) return;
        spark(u > 0.55 ? late : art[i % 2], Math.min(3, Math.floor(u * 3.4) + (k ? 1 : 0)), s.x + dx * s.size * out, s.y + dy * s.size * out + sink, lit);
      });
    }
  }
  g.globalAlpha = 1;
}

function fireGo() {
  if (!fire.on || fire.frame) return;
  fire.last = performance.now();
  const step = (now) => {
    fire.frame = 0;
    if (!fire.on) return;
    if (snowStill()) {
      fire.shots = [];
      return $("#fire").getContext("2d").clearRect(0, 0, innerWidth, innerHeight); // fireGo() starts them again
    }
    drawFire(Math.min(0.05, (now - fire.last) / 1000));
    fire.last = now;
    fire.frame = requestAnimationFrame(step);
  };
  fire.frame = requestAnimationFrame(step);
}
addEventListener("resize", () => { if (fire.on) sizeFire(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) setTimeout(fireGo, 50); });

// ---------------------------------------------------------------- the art behind Play

/** Shows a picture behind the Play page (or the stars, with none), fading from the one before. */
let artNow = "";
function setArt(src, spot = "50% 50%") {
  if ((src || "") === artNow) return;
  artNow = src || "";
  const box = $("#art-in");
  const old = [...box.children];
  const leave = () => {
    for (const el of old) {
      el.classList.remove("on");
      setTimeout(() => el.remove(), 700);
    }
    $("#art").classList.toggle("none", !src);
  };
  if (!src) {
    leave();
    return meteorSoon();
  }
  const img = new Image(1280, 720);
  img.alt = "";
  img.draggable = false;
  img.fetchPriority = "high";
  img.style.objectPosition = spot;
  img.src = src;
  img.decode().then(() => {
    if (artNow !== src) return;
    box.append(img);
    void img.offsetWidth;
    img.classList.add("on");
    leave();
  }, () => { if (artNow === src) setArt(""); });
}

// ---------------------------------------------------------------- you, in the Wardrobe

// The player's own character: their skin and what they wear. What you try on is tried on you. Nothing is drawn while it
// can't be seen, and nothing at all while Minecraft is running.
const you = { viewer: null, seen: false, rest: false, ready: false };

function youSize(px) {
  const box = $("#you");
  const dots = Math.round(px * Math.min(1.5, devicePixelRatio || 1));
  const c = $("canvas", box);
  if (c.width === dots) return;
  // A new size wipes the canvas: drawn again at once, even while it's paused (a game running, the window minimised).
  c.width = c.height = dots;
  if (you.viewer && you.ready) you.viewer.draw((performance.now() - you.viewer.started) / 50);
}

function youStart(catalog) {
  if (you.viewer) return you.viewer;
  const canvas = $("#you canvas");
  const v = new Preview3D.Viewer(canvas, { catalog, video: clipUrl, night: true, hands: false, spin: false, yaw: 28, pitch: 3, zoom: 0.81, target: 8 });
  v.home = 28;
  v.onReady = () => { you.ready = true; $("#you").classList.add("on"); };
  // Standing, not posing: they look around a little.
  v.onFrame = (now) => { if (!v.held && v.turnTo == null && !calm() && remember("still") !== "on") v.yaw = v.home + Math.sin(now / 2600) * 5; };
  you.viewer = v;
  youSeen(you.seen, true);
  return v;
}

function youSeen(seen, force) {
  if (seen === you.seen && !force) return;
  you.seen = seen;
  youRun();
}

/** Draws only when it's on screen, the window can be seen and no game is running. */
function youRun() {
  if (!you.viewer) return;
  if (you.seen && !you.rest) you.viewer.run();
  else you.viewer.paused = true;
}

/** Turns the character: 0 to 60 is facing you, around 200 shows the back (capes and wings). */
function youFace(yaw) {
  const v = you.viewer;
  if (!v) return;
  v.home = yaw;
  if (calm()) v.yaw = yaw;
  else v.turnTo = yaw;
}

function wireYou() {
  for (const el of $$(".you-hands")) {
    let from = null;
    el.addEventListener("pointerdown", (ev) => {
      if (!you.viewer || ev.button !== 0) return;
      from = { x: ev.clientX, y: ev.clientY, yaw: you.viewer.yaw, pitch: you.viewer.pitch };
      el.setPointerCapture(ev.pointerId);
      you.viewer.held = true;
      you.viewer.turnTo = null;
    });
    el.addEventListener("pointermove", (ev) => {
      if (!from) return;
      you.viewer.yaw = from.yaw + (ev.clientX - from.x) * 0.6;
      you.viewer.pitch = clampTo(from.pitch + (ev.clientY - from.y) * 0.2, -14, 26);
    });
    const drop = () => {
      if (!from) return;
      from = null;
      you.viewer.held = false;
      you.viewer.home = you.viewer.yaw;
    };
    el.addEventListener("pointerup", drop);
    el.addEventListener("pointercancel", drop);
  }
}
