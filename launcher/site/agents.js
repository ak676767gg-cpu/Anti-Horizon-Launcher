// The page builds itself. A swarm of gold cursors puts each part of the page in as it comes into view: a crew flies to
// the part, stretches a sketch box over it from the middle, then types its words or drops it into place, while a small
// Skip button waits in the corner. The hero's parts are marked data-build="Name"; the sections below are picked out by PARTS.
// Once per visit (an address ending in #build: every time), with Skip or Escape. Nothing happens with reduced motion or
// for search engines, and a part that isn't in six seconds after it comes into view simply shows.
(function () {
  const root = document.documentElement;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!("IntersectionObserver" in window) || /bot|crawl|spider|lighthouse|pagespeed/i.test(navigator.userAgent)) return;
  try {
    if (sessionStorage.getItem("ah-built") && location.hash !== "#build") return;
    sessionStorage.setItem("ah-built", "1");
  } catch (e) {
    // no storage (private window): build every time
  }
  root.classList.add("ah-build", "ah-built");

  const SWARM = 18;
  // Below the hero: [selector, what its crew calls it, typed (words) or placed].
  const PARTS = [
    [".stills h2, .get h2, .trust h2, .questions h2, .end h2", "heading", true],
    [".stills .lede, .get .lede, .trust .lede", "intro", true],
    [".stills li, .get li, .trust li", "card", false],
    [".get .more", "note", true],
    [".trust .more", "button", false],
    [".faq details", "question", false],
    [".end-in > p", "line", true],
    [".end .cta", "buttons", false],
    [".foot", "footer", false],
  ];
  // Where a crew stands round its box: the corners first, then the middles of the sides.
  const SPOTS = [[0, 0], [1, 1], [1, 0], [0, 1], [0.5, 0], [0.5, 1], [0, 0.5], [1, 0.5]];
  const CURSOR = '<svg viewBox="0 0 20 24"><path d="M2 1.5v18.2l4.8-4.6 3.2 7.1 3.1-1.4-3.2-7h6.6z"/></svg>';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const div = (cls, html) => { const d = document.createElement("div"); d.className = cls; if (html) d.innerHTML = html; return d; };

  const parts = [];
  const byEl = new Map();
  const queue = [];
  const boxes = new Set();
  let layer, hud, skip, cursors, observer;
  let frame = 0, last = 0, done = 0, busy = 0, ended = false, restTimer = 0;

  function begin() {
    const add = (el, what, text) => {
      if (byEl.has(el)) return;
      const p = { el, what, text, state: "wait" };
      byEl.set(el, p);
      parts.push(p);
    };
    for (const el of document.querySelectorAll("[data-build]")) add(el, el.dataset.build.toLowerCase(), el.dataset.type === "text");
    for (const [sel, what, text] of PARTS) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.hasAttribute("data-build")) el.setAttribute("data-build", "");
        add(el, what, text);
      }
    }
    parts.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    parts.forEach((p, i) => (p.i = i));
    // Parts this screen doesn't show (the menu on a phone) count as in.
    for (const p of parts) {
      const r = p.el.getBoundingClientRect();
      if (!r.width || !r.height) show(p);
    }

    layer = div("agents");
    layer.setAttribute("aria-hidden", "true");
    hud = div("agents-hud");
    skip = document.createElement("button");
    skip.type = "button";
    skip.className = "agents-skip";
    skip.textContent = "Skip";
    skip.tabIndex = -1;
    skip.addEventListener("click", stop);
    hud.append(skip);
    document.body.append(layer, hud);
    addEventListener("keydown", onKey);
    addEventListener("scroll", onScroll, { passive: true });

    cursors = Array.from({ length: SWARM }, (_, i) => {
      const node = div("agent", CURSOR + '<span class="agent-tag"></span>');
      layer.append(node);
      const c = { i, node, tag: node.lastChild, k: 7 + ((i * 7) % 5), job: null, x: 0, y: 0, to: null };
      park(c);
      c.x = c.to.x;
      c.y = c.to.y;
      return c;
    });
    observer = new IntersectionObserver(inView, { threshold: 0.12 });
    for (const p of parts) if (p.state === "wait") observer.observe(p.el);
  }

  function inView(entries) {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      observer.unobserve(e.target);
      const p = byEl.get(e.target);
      if (p.state !== "wait") continue;
      p.state = "queued";
      queue.push(p);
      setTimeout(() => show(p), 6000);
    }
    queue.sort((a, b) => a.i - b.i);
    pump();
  }

  // Hand the waiting parts to free cursors, the nearest ones first.
  function pump() {
    if (ended) return;
    // A part scrolled past before its turn just shows.
    for (let i = queue.length - 1; i >= 0; i--) if (away(queue[i].el)) show(queue.splice(i, 1)[0]);
    // Nothing new starts while the page flies past (a jump to a section); it does once the scrolling slows.
    while (queue.length && !fast()) {
      const free = cursors.filter((c) => !c.job);
      if (free.length < 3) break;
      const part = queue.shift();
      if (part.state === "done") continue;
      const r = part.el.getBoundingClientRect();
      const cx = r.left + r.width / 2 + scrollX;
      const cy = r.top + r.height / 2 + scrollY;
      free.forEach(bringIn);
      free.sort((a, b) => Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy));
      const share = Math.min(1, (r.width * r.height) / (innerWidth * innerHeight * 0.14));
      run(part, free.slice(0, 3 + Math.round(3 * Math.sqrt(share))));
    }
    clearTimeout(restTimer);
    if (!queue.length && !busy) restTimer = setTimeout(rest, 900);
    else {
      hud.classList.add("on");
      skip.tabIndex = 0;
    }
    wake();
  }

  async function run(part, crew) {
    part.state = "busy";
    busy++;
    const lead = crew[0];
    let box = null;
    const built = await work(part, crew, lead, (b) => (box = b));
    // Built, or it left the screen first: it shows either way, and the crew is free for the next part.
    show(part);
    if (box) {
      box.node.classList.add("gone");
      setTimeout(() => { boxes.delete(box); box.node.remove(); }, 420);
    }
    lead.node.classList.remove("lead");
    for (const c of crew) {
      c.node.classList.remove("tap");
      c.job = null;
      if (!ended) c.to = { x: c.x, y: c.y };
    }
    busy--;
    pump();
  }

  async function work(part, crew, lead, keep) {
    // 1. Gather in the middle of the part.
    crew.forEach((c, i) => {
      c.job = part;
      c.to = { el: part.el, ax: 0.5, ay: 0.5, ox: ((i % 3) - 1) * 16 - 2, oy: (((i / 3) | 0) - 1) * 14 - 2 };
    });
    lead.node.classList.add("lead");
    lead.tag.textContent = `Sketching ${part.what}`;
    wake();
    if (await hold(part, 400)) return false;
    // 2. Stretch the box from there out to its edges.
    const box = { node: div("agents-box"), el: part.el };
    keep(box);
    layer.prepend(box.node);
    place(box, part.el.getBoundingClientRect());
    boxes.add(box);
    requestAnimationFrame(() => box.node.classList.add("open"));
    crew.forEach((c, i) => {
      const [ax, ay] = SPOTS[i % SPOTS.length];
      c.to = { el: part.el, ax, ay, ox: (ax - 0.5) * 12 - 2, oy: (ay - 0.5) * 12 - 2 };
    });
    if (await hold(part, 320)) return false;
    // 3. Put it in: its words typed with the lead gliding along them, anything else dropped into place.
    lead.tag.textContent = `${part.text ? "Typing" : "Placing"} ${part.what}`;
    if (part.text) {
      part.el.classList.add("b-type");
      lead.to = { el: part.el, ax: 0, ay: 0.5, ox: 2, oy: -6, glide: { from: performance.now(), ms: 440 } };
      return !(await hold(part, 470));
    }
    part.el.classList.add("b-place");
    for (const c of crew) c.node.classList.add("tap");
    if (await hold(part, 170)) return false;
    for (const c of crew) c.node.classList.remove("tap");
    return !(await hold(part, 200));
  }

  // Waits, but gives up (true) as soon as the part is scrolled well off the screen, shown anyway, or skipped.
  async function hold(part, ms) {
    const until = performance.now() + ms;
    for (let left = ms; left > 0; left = until - performance.now()) {
      await wait(Math.min(100, left));
      if (ended || part.state === "done" || away(part.el)) return true;
    }
    return false;
  }

  function away(el) {
    const r = el.getBoundingClientRect();
    return r.bottom < 0 || r.top > innerHeight;
  }

  function show(p) {
    if (p.state === "done") return;
    p.state = "done";
    p.el.classList.add("b-done");
    p.el.classList.remove("b-type", "b-place");
    done++;
  }

  // Nothing to do: the swarm drops out of sight below until more of the page comes into view.
  function rest() {
    if (done >= parts.length) return finish();
    hud.classList.remove("on");
    skip.tabIndex = -1;
    for (const c of cursors) if (!c.job) park(c);
    wake();
  }

  function park(c) {
    c.to = { x: (innerWidth * (c.i + 0.5)) / SWARM + ((c.i * 37) % 23) - 11, y: scrollY + innerHeight + 40 + (c.i % 4) * 24 };
  }

  // A cursor far off the screen comes back in from the nearest edge.
  function bringIn(c) {
    const top = scrollY - 40;
    const bottom = scrollY + innerHeight + 40;
    if (c.y < top - 200) c.y = top;
    else if (c.y > bottom + 200) c.y = bottom;
  }

  function place(box, r) {
    const s = box.node.style;
    s.transform = `translate3d(${r.left - 6}px,${r.top - 6}px,0)`;
    s.width = `${r.width + 12}px`;
    s.height = `${r.height + 12}px`;
  }

  function wake() {
    if (!frame && layer && layer.isConnected) {
      last = 0;
      frame = requestAnimationFrame(tick);
    }
  }

  // Cursors live in page coordinates, so ones working on a part scroll with it; each eases towards its target.
  function tick(now) {
    frame = 0;
    if (!layer.isConnected) return;
    try {
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
      last = now;
      const sx = scrollX;
      const sy = scrollY;
      const rects = new Map();
      const rect = (el) => {
        let r = rects.get(el);
        if (!r) rects.set(el, (r = el.getBoundingClientRect()));
        return r;
      };
      let moving = false;
      for (const c of cursors) {
        const t = c.to;
        let tx = t.x;
        let ty = t.y;
        if (t.el) {
          if (t.glide) t.ax = Math.min(1, (now - t.glide.from) / t.glide.ms);
          const r = rect(t.el);
          tx = r.left + sx + t.ax * r.width + t.ox;
          ty = r.top + sy + t.ay * r.height + t.oy;
        }
        const f = 1 - Math.exp(-c.k * dt);
        c.x += (tx - c.x) * f;
        c.y += (ty - c.y) * f;
        if (Math.abs(tx - c.x) + Math.abs(ty - c.y) > 0.4) moving = true;
        c.node.style.transform = `translate3d(${(c.x - sx).toFixed(1)}px,${(c.y - sy).toFixed(1)}px,0)`;
      }
      for (const b of boxes) place(b, rect(b.el));
      if (moving || boxes.size || busy) frame = requestAnimationFrame(tick);
    } catch (e) {
      stop();
    }
  }

  // How fast the page is scrolling, in pixels a second; the queue is looked at again once it settles.
  let lastY = scrollY, lastT = 0, speed = 0, settle = 0;
  function onScroll() {
    const now = performance.now();
    speed = (Math.abs(scrollY - lastY) * 1000) / Math.max(8, now - lastT);
    lastY = scrollY;
    lastT = now;
    clearTimeout(settle);
    settle = setTimeout(() => { speed = 0; pump(); }, 120);
  }
  const fast = () => speed > 1600 && performance.now() - lastT < 120;

  function onKey(e) {
    if (e.key === "Escape" && hud.classList.contains("on")) stop();
  }

  // Skip: everything shows at once.
  function stop() {
    if (ended) return;
    ended = true;
    for (const p of parts) show(p);
    teardown();
  }

  function finish() {
    ended = true;
    setTimeout(teardown, 900);
  }

  function teardown() {
    ended = true;
    clearTimeout(restTimer);
    clearTimeout(settle);
    observer.disconnect();
    removeEventListener("keydown", onKey);
    removeEventListener("scroll", onScroll);
    root.classList.remove("ah-build");
    hud.classList.remove("on");
    layer.classList.add("leaving");
    for (const c of cursors) {
      c.job = null;
      park(c);
    }
    wake();
    setTimeout(() => { layer.remove(); hud.remove(); }, 650);
  }

  function start() {
    try {
      begin();
    } catch (e) {
      root.classList.remove("ah-build");
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
