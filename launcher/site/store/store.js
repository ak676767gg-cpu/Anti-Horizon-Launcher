// What every store page shares: talking to the cosmetics service, signing in, the cart (kept in this browser), the
// header's account and cart buttons, the cart drawer, the sign-in dialog, item names and pictures, and small helpers.
"use strict";

const Store = (() => {
  const LOCAL = /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
  const API = LOCAL ? "http://127.0.0.1:8787" : "https://cosmetics.anti-horizon.com";
  const KEY = "ah-store-token", CART = "ah-store-cart";
  const ASSETS = "/store/cosmetics/";
  // Public settings for signing in: Google's client ID for this site, and the Turnstile widget's site key (on this PC,
  // Cloudflare's always-pass test key, which the local copy of the service accepts).
  const GOOGLE_CLIENT_ID = "726307728004-44ig2vo5hp3ce1b5u8glmurhembgq4hf.apps.googleusercontent.com";
  const TURNSTILE_SITE_KEY = LOCAL ? "1x00000000000000000000AA" : "0x4AAAAAAGZPf7M5K0JSOI_v";

  // ---------------------------------------------------------------- little helpers
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "html") el.innerHTML = v;
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : String(kid));
    return el;
  }
  const $ = (s, r = document) => r.querySelector(s);
  const ICONS = {
    bag: '<path d="M5 8h14l-1.2 11.2a2 2 0 0 1-2 1.8H8.2a2 2 0 0 1-2-1.8z"/><path d="M9 8V6.5a3 3 0 0 1 6 0V8"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
    spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/>',
    shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
    send: '<path d="M4 12l16-8-6 16-2.5-6.5z"/>',
    turn: '<path d="M4 12a8 8 0 0 1 14-5.3M20 4v4h-4M20 12a8 8 0 0 1-14 5.3M4 20v-4h4"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
  };
  const icon = (n) => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"); s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", "1.8"); s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round"); s.setAttribute("aria-hidden", "true"); s.innerHTML = ICONS[n]; return s; };
  const money = (cents) => `A$${(cents / 100).toFixed(2)}`;
  const when = (ms) => new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const day = (ms) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  let toastTimer = 0;
  function toast(text) {
    let t = $(".toast");
    if (!t) document.body.append((t = h("div", { class: "toast", role: "status" })));
    t.textContent = text;
    t.classList.add("on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("on"), 3200);
  }

  // ---------------------------------------------------------------- the items
  const ABOUT = {
    angel: "Moon-white wings on a silver frame",
    aurora: "Deep green sails edged in northern-lights violet",
    autumn: "Rust and amber, like a forest in October",
    drake: "Blood-red dragon wings with black bones",
    frost: "Ice-blue wings that look cut from a glacier",
    gold: "Burnished gold wings with a claw at each tip",
    horizon: "Black as a black hole, rimmed with glowing gold",
    nebula: "A violet night sky full of shining stars",
    phoenix: "Wings of fire that burn brighter toward the tips",
    void: "Deep navy wings, scattered with stars",
    amethyst: "Violet crystal wings that shed sparks",
    dragon: "Dragon black, with magenta sparks drifting off",
    endstone: "Pale end stone in a dark obsidian frame",
    pearl: "Ender pearl green, glowing along the edges",
    purpur: "Purpur pink, tile by tile",
    shulker: "Shulker purple with little golden lights",
    blub: "Sky-blue wings on a silver frame",
    carapace: "Sand and bark, patterned like a moth",
    ichor: "Colours that shift and flow while you watch",
    "sift-blossom": "Cherry-blossom pink on silver",
    "sift-gate": "Dark teal with pink lights, like a gate at night",
    "singers-meadow": "Meadow green with yellow fireflies",
    snowfall: "Soft white feathers with snow drifting off",
    evergreen: "Pine branches on a bark frame, dusted with snow",
    "northern-lights": "Violet and green light that slowly shifts",
    halo: "A glowing white ring above your head",
    accretion: "A black hole's disk, turning around your head",
    orbit: "Three little worlds circling your head",
    starlight: "A ring of twinkling stars",
    singularity: "A tiny black hole floating above you",
    horns: "Curved void horns with glowing tips",
    ears: "Fox ears, soft and orange",
    wizard: "A tall starry hat with a glowing tip",
    antlers: "Antlers on a red band, strung with blinking lights",
    "frost-crown": "A crown of ice spikes with snow drifting round it",
    "snow-globe": "A snow globe floating above you, snow falling inside",
  };
  // The light behind each item's card, from its own colours.
  const GLOW = {
    angel: "rgba(225,230,245,.28)", aurora: "rgba(70,200,150,.3)", autumn: "rgba(220,110,40,.32)", drake: "rgba(210,50,40,.3)",
    frost: "rgba(150,200,250,.32)", gold: "rgba(216,170,80,.32)", horizon: "rgba(216,188,141,.3)", nebula: "rgba(180,90,220,.32)",
    phoenix: "rgba(255,130,40,.34)", void: "rgba(90,100,200,.3)", amethyst: "rgba(170,100,230,.32)", dragon: "rgba(200,70,220,.28)",
    endstone: "rgba(225,222,160,.3)", pearl: "rgba(70,200,160,.3)", purpur: "rgba(200,140,200,.3)", shulker: "rgba(160,100,200,.3)",
    blub: "rgba(110,170,240,.32)", carapace: "rgba(210,190,150,.3)", ichor: "rgba(240,120,190,.32)", "sift-blossom": "rgba(240,130,180,.32)",
    "sift-gate": "rgba(50,170,170,.3)", "singers-meadow": "rgba(110,220,170,.3)", snowfall: "rgba(225,232,245,.3)", evergreen: "rgba(60,150,90,.3)",
    "northern-lights": "rgba(80,220,170,.32)", halo: "rgba(240,244,255,.28)", accretion: "rgba(216,188,141,.32)",
    orbit: "rgba(230,140,80,.28)", starlight: "rgba(255,226,150,.3)", singularity: "rgba(216,188,141,.3)", horns: "rgba(170,100,255,.3)",
    ears: "rgba(240,130,50,.28)", wizard: "rgba(110,120,255,.28)", antlers: "rgba(220,60,60,.28)",
    "frost-crown": "rgba(140,200,240,.32)", "snow-globe": "rgba(225,200,120,.28)",
  };
  const SLOT_NAME = { cape: "Cape", wings: "Wings", head: "Hat" };
  let catalogP = null;
  const catalog = () => (catalogP ||= fetch(`${ASSETS}catalog.json`).then((r) => r.json()));
  const thumb = (slot, id) => (slot === "cape" ? `${ASSETS}cape/${id}-face-far.png` : `${ASSETS}thumb/${slot}-${id}.png`);
  async function nameOf(slot, id) {
    const c = await catalog();
    return (c[slot] || []).find((x) => x.id === id)?.name || id;
  }

  // ---------------------------------------------------------------- the service
  const token = () => { try { return localStorage.getItem(KEY) || ""; } catch { return ""; } };
  const setToken = (t) => { try { t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY); } catch {} };
  async function api(method, path, body) {
    const headers = { "Content-Type": "application/json" };
    if (token()) headers.Authorization = `Bearer ${token()}`;
    let res;
    try {
      res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new Error("Couldn't reach the store. Check your connection and try again.");
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (res.status === 401 && token()) { setToken(""); me = null; }
    if (!res.ok) { const e = new Error(data?.error || "Something went wrong. Try again in a moment."); e.status = res.status; throw e; }
    return data;
  }
  let shopP = null;
  const shop = (fresh) => (fresh || !shopP ? (shopP = api("GET", "/v1/store")) : shopP);

  let me = null;
  async function account(fresh) {
    if (!token()) return (me = null);
    if (me && !fresh) return me;
    try { me = await api("GET", "/v1/store/account"); } catch (e) { if (e.status === 401) me = null; else throw e; }
    paintHeader();
    return me;
  }
  async function signOut() {
    try { await api("POST", "/v1/store/logout"); } catch {}
    setToken("");
    me = null;
    paintHeader();
  }

  /** A player's face (8x8 with the hat layer), drawn from their skin, as a data URL. */
  const faces = new Map();
  function face(name) {
    if (!name) return Promise.resolve(null);
    if (faces.has(name)) return faces.get(name);
    const p = skin(name).then((s) => new Promise((ok) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = c.height = 8;
        const g = c.getContext("2d");
        g.drawImage(img, 8, 8, 8, 8, 0, 0, 8, 8);
        g.drawImage(img, 40, 8, 8, 8, 0, 0, 8, 8);
        ok(c.toDataURL());
      };
      img.onerror = () => ok(null);
      img.src = s.skin;
    })).catch(() => null);
    faces.set(name, p);
    return p;
  }
  const skins = new Map();
  function skin(name) {
    if (!skins.has(name)) skins.set(name, api("GET", `/v1/skin/${encodeURIComponent(name)}`));
    return skins.get(name);
  }

  // ---------------------------------------------------------------- the cart
  const cart = {
    all() { try { return JSON.parse(localStorage.getItem(CART) || "[]").filter((x) => x && x.slot && x.id); } catch { return []; } },
    save(list) { try { localStorage.setItem(CART, JSON.stringify(list)); } catch {} paintHeader(); document.dispatchEvent(new Event("cart")); },
    has(slot, id) { return this.all().some((x) => x.slot === slot && x.id === id); },
    add(slot, id) { if (!this.has(slot, id)) this.save([...this.all(), { slot, id }]); },
    remove(slot, id) { this.save(this.all().filter((x) => !(x.slot === slot && x.id === id))); },
    clear() { this.save([]); },
  };

  // ---------------------------------------------------------------- the header: the account menu (menu.js)
  function paintHeader() {
    window.AccountMenu?.update(me);
  }

  function header() {
    const tools = $(".nav-tools");
    if (!tools || !window.AccountMenu) return;
    AccountMenu.mount(tools, {
      account: (fresh) => account(fresh),
      openCart,
      cartCount: () => cart.all().length,
      signOut: async () => { await signOut(); location.reload(); },
    });
  }

  // ---------------------------------------------------------------- the cart drawer
  async function openCart() {
    let d = $("#cart");
    if (!d) {
      d = h("div", { class: "drawer", id: "cart", "aria-hidden": "true" });
      d.addEventListener("click", (e) => { if (e.target === d) closeCart(); });
      document.body.append(d);
      document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeCart(); });
      document.addEventListener("cart", () => d.classList.contains("open") && paintCart());
    }
    await paintCart();
    requestAnimationFrame(() => { d.classList.add("open"); d.setAttribute("aria-hidden", "false"); d.querySelector(".x")?.focus(); });
  }
  function closeCart() {
    const d = $("#cart");
    if (d) { d.classList.remove("open"); d.setAttribute("aria-hidden", "true"); }
  }
  async function paintCart() {
    const d = $("#cart");
    const [s, items] = await Promise.all([shop().catch(() => null), Promise.resolve(cart.all())]);
    const priced = await Promise.all(items.map(async (it) => {
      const st = s?.items[it.slot]?.find((x) => x.id === it.id);
      return { ...it, name: await nameOf(it.slot, it.id), price: st?.status === "paid" ? st.price : null };
    }));
    const total = priced.reduce((t, x) => t + (x.price || 0), 0);
    const err = h("p", { class: "err", role: "alert" });
    const place = h("button", { class: "btn btn-gold btn-lg", type: "button", disabled: !priced.length || priced.some((x) => x.price === null) }, "Place order");
    place.addEventListener("click", async () => {
      err.textContent = "";
      place.disabled = true;
      try {
        const acct = await account();
        if (!acct) { place.disabled = false; return signIn("to place your order", () => place.click()); }
        if (!acct.minecraft) { place.disabled = false; return askMinecraft(() => place.click()); }
        const o = await api("POST", "/v1/store/orders", { items: cart.all() });
        cart.clear();
        location.href = `/store/account/#order-${o.id}`;
      } catch (e) {
        err.textContent = e.message;
        place.disabled = false;
      }
    });
    d.replaceChildren(h("div", { class: "panel", role: "dialog", "aria-label": "Your cart" },
      h("header", {}, h("h2", {}, "Cart"), h("button", { class: "x", type: "button", "aria-label": "Close", onclick: closeCart }, icon("close"))),
      h("div", { class: "list" }, priced.length ? priced.map((x) => h("div", { class: "line-item" },
        h("img", { src: thumb(x.slot, x.id), alt: "" }),
        h("div", {}, h("b", {}, x.name), h("small", {}, x.price === null ? "Not for sale any more" : `${SLOT_NAME[x.slot]} · ${money(x.price)}`)),
        h("button", { class: "x", type: "button", "aria-label": `Remove ${x.name}`, onclick: () => cart.remove(x.slot, x.id) }, icon("close")),
      )) : h("p", { class: "empty" }, "Your cart is empty. Wings and hats you add show up here.")),
      h("footer", {},
        h("div", { class: "total" }, h("span", {}, "Total"), h("b", {}, money(total))),
        h("p", { class: "muted", style: { fontSize: ".86rem" } }, "Nothing is charged here. After you order, we message you in your order's chat about how to pay, and your items unlock once it's paid."),
        err, place)));
  }

  // ---------------------------------------------------------------- dialogs: signing in, a Minecraft name
  function modal(title, body) {
    const d = h("dialog", { class: "modal" }, h("div", { class: "in" },
      h("div", { class: "row", style: { display: "flex", justifyContent: "space-between", alignItems: "center" } }, h("h2", {}, title),
        h("button", { class: "x", type: "button", "aria-label": "Close", onclick: () => d.close() }, icon("close"))),
      body));
    d.addEventListener("close", () => d.remove());
    document.body.append(d);
    d.showModal();
    return d;
  }

  // ---------------------------------------------------------------- signing in: Google, Turnstile, email and password
  const scripts = new Map();
  function load(src) {
    if (!scripts.has(src)) scripts.set(src, new Promise((ok, fail) => {
      const el = h("script", { src, async: true });
      el.onload = ok;
      el.onerror = () => { scripts.delete(src); fail(new Error("didn't load")); };
      document.head.append(el);
    }));
    return scripts.get(src);
  }
  const turnstile = () => load("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit").then(() => window.turnstile);
  // Google's library is set up once; each sign-in panel points its answer at itself.
  let gisAnswer = null, gisReady = false;
  const gis = () => load("https://accounts.google.com/gsi/client").then(() => {
    const g = window.google.accounts.id;
    if (!gisReady) {
      g.initialize({ client_id: GOOGLE_CLIENT_ID, ux_mode: "popup", callback: (r) => gisAnswer?.(r) });
      gisReady = true;
    }
    return g;
  });

  /**
   * The sign-in panel: Continue with Google, or an email and password (signing in or making an account), with a
   * Turnstile check above the button. `staff` hides making an ordinary account; `setup` is a staff setup code (making
   * the staff account). Calls then(account) once signed in.
   */
  function authPanel({ mode = "in", why, staff, setup, then } = {}) {
    if (setup) mode = "up";
    const root = h("div", { class: "auth-panel" });
    let widget = null;
    const done = (r) => {
      setToken(r.token);
      me = r.account;
      paintHeader();
      then?.(me);
    };
    const paint = () => {
      // The old check goes first, while its box is still on the page.
      if (widget !== null && window.turnstile) { try { window.turnstile.remove(widget); } catch {} widget = null; }
      const action = mode === "in" ? "login" : "signup";
      const err = h("p", { class: "err", role: "alert" });
      const email = h("input", { type: "email", id: "au-email", autocomplete: "email", required: true });
      const pass = h("input", { type: "password", id: "au-pass", autocomplete: mode === "in" ? "current-password" : "new-password", required: true, minlength: mode === "in" ? null : "8" });
      const again = setup ? h("input", { type: "password", id: "au-again", autocomplete: "new-password", required: true, minlength: "8" }) : null;
      const mc = mode === "up" && !setup ? h("input", { type: "text", id: "au-mc", maxlength: "16", autocomplete: "off", placeholder: "Your Minecraft: Java Edition name" }) : null;
      const go = h("button", { class: "btn btn-gold btn-lg", type: "submit" }, mode === "in" ? "Sign in" : setup ? "Make my staff account" : "Create account");
      const check = h("div", { class: "cf-box" });
      const gbox = h("div", { class: "gbox" });
      const gnote = h("p", { class: "err", role: "alert" });
      // A sign-in waiting for the security check: it carries on by itself once the check is done.
      let pending = null;
      const token = () => (widget !== null && window.turnstile ? window.turnstile.getResponse(widget) || "" : "");
      const fresh = () => { if (widget !== null && check.isConnected) try { window.turnstile.reset(widget); } catch {} };
      const busy = (on) => { go.disabled = on; root.classList.toggle("busy", on); };
      const send = async (path, payload, out = err) => {
        err.textContent = gnote.textContent = "";
        const t = token();
        if (!t) {
          pending = () => send(path, payload, out);
          out.textContent = "Almost there: finish the security check above and you'll be signed in straight away.";
          check.scrollIntoView({ block: "center", behavior: "smooth" });
          return;
        }
        busy(true);
        try {
          done(await api("POST", path, { ...payload, turnstile: t }));
        } catch (ex) {
          out.textContent = ex.message;
        } finally {
          busy(false);
          fresh();
        }
      };
      const form = h("form", { class: "stack", onsubmit: (e) => {
        e.preventDefault();
        if (again && again.value !== pass.value) { err.textContent = "The passwords don't match"; return; }
        if (mode === "in") send("/v1/store/login", { email: email.value, password: pass.value });
        else send("/v1/store/signup", { email: email.value, password: pass.value, minecraft: mc?.value.trim() || undefined, setup: setup || undefined });
      } },
        h("div", { class: "field" }, h("label", { for: "au-email" }, staff ? "Staff email" : "Email"), email),
        h("div", { class: "field" }, h("label", { for: "au-pass" }, mode === "in" ? "Password" : "Password (8 characters or more)"), pass),
        again ? h("div", { class: "field" }, h("label", { for: "au-again" }, "The same password again"), again) : null,
        mc ? h("div", { class: "field" }, h("label", { for: "au-mc" }, "Minecraft name (who your cosmetics go to)"), mc) : null,
        err, go);
      root.replaceChildren(...[
        why ? h("p", { class: "muted" }, why) : null,
        staff ? null : h("div", { class: "tabs", role: "tablist" },
          h("button", { type: "button", role: "tab", "aria-selected": String(mode === "in"), onclick: () => { mode = "in"; paint(); } }, "Sign in"),
          h("button", { type: "button", role: "tab", "aria-selected": String(mode === "up"), onclick: () => { mode = "up"; paint(); } }, "Create account")),
        check,
        gbox,
        gnote,
        h("div", { class: "or" }, h("span", {}, "or with your email")),
        form].filter(Boolean));
      // The check: one widget at a time, for this form's action.
      turnstile().then((ts) => {
        if (!check.isConnected) return;
        widget = ts.render(check, {
          sitekey: TURNSTILE_SITE_KEY, action, theme: "dark", size: "flexible", "refresh-expired": "auto",
          callback: () => { if (pending) { const run = pending; pending = null; run(); } },
        });
      }).catch(() => { check.replaceChildren(h("p", { class: "err" }, "The security check couldn't load. Check your connection or turn off anything blocking it, then reload.")); });
      // Google's own button; its answer goes to the service with this form's check.
      gis().then((g) => {
        gisAnswer = (r) => send("/v1/store/google", { credential: r.credential }, gnote);
        g.renderButton(gbox, { theme: "filled_black", size: "large", shape: "pill", text: "continue_with", logo_alignment: "left", width: Math.max(240, Math.min(400, gbox.clientWidth || 320)) });
      }).catch(() => { gbox.replaceChildren(h("p", { class: "muted" }, "Google sign-in couldn't load here.")); });
      email.focus();
    };
    paint();
    return root;
  }

  /** Sign in or make an account in a dialog, then `then()`. */
  function signIn(why, then) {
    const d = modal("Your account", authPanel({ why: why ? `Sign in ${why}.` : null, then: () => { d.close(); then?.(); } }));
  }

  function askMinecraft(then) {
    const err = h("p", { class: "err", role: "alert" });
    const name = h("input", { type: "text", id: "mc-name", maxlength: "16", autocomplete: "off", required: true });
    const go = h("button", { class: "btn btn-gold btn-lg", type: "submit" }, "Save");
    const d = modal("Your Minecraft name", h("form", { class: "stack", onsubmit: async (e) => {
      e.preventDefault();
      go.disabled = true;
      err.textContent = "";
      try {
        me = await api("PUT", "/v1/store/account", { minecraft: name.value.trim() });
        paintHeader();
        d.close();
        then?.();
      } catch (ex) {
        err.textContent = ex.message;
        go.disabled = false;
      }
    } },
      h("p", { class: "muted" }, "Your cosmetics unlock for this Minecraft: Java Edition account in the Anti-Horizon launcher."),
      h("div", { class: "field" }, h("label", { for: "mc-name" }, "Minecraft name"), name), err, go));
    name.focus();
    return d;
  }

  return { API, h, $, icon, money, when, day, toast, ABOUT, GLOW, SLOT_NAME, catalog, thumb, nameOf, api, shop, account, signOut, signIn, authPanel, askMinecraft, face, skin, cart, header, openCart, setToken, me: () => me, modal, ASSETS };
})();
window.Store = Store;
